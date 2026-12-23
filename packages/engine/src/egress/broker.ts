// SPDX-License-Identifier: Apache-2.0
// The proxy a browser is made to use: what it asks for leaves by the lease's egress rules, or not at all.
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { debuglog } from "node:util";
import { defined, type ResourceType, type StrippableResourceType } from "@belljar/contracts";
import { EgressStop, endOfHead, take } from "./dial.ts";
import { Egress, type EgressOptions, type Exchange } from "./lease-egress.ts";
import { pushInTurns, SECRET_SCAN_BODY_LIMIT } from "./secret-vault.ts";
import {
  leavesSite,
  parseConnectAuthority,
  parseTargetUrl,
  resolveAndValidateTarget,
} from "./target-policy.ts";

const log = debuglog("belljar");
const TLS_RECORD = 0x16;

const DESTINATIONS: Readonly<Record<string, ResourceType>> = {
  document: "document",
  iframe: "document",
  image: "image",
  font: "font",
  audio: "media",
  video: "media",
  script: "script",
  style: "stylesheet",
};
const EXTENSIONS: ReadonlyArray<readonly [RegExp, ResourceType]> = [
  [/\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp)(?:$|\?)/i, "image"],
  [/\.(?:woff2?|ttf|otf|eot)(?:$|\?)/i, "font"],
  [/\.(?:mp4|webm|ogg|mp3|wav|m4a|m4v|m3u8|ts)(?:$|\?)/i, "media"],
  [/\.(?:m?js|cjs)(?:$|\?)/i, "script"],
  [/\.css(?:$|\?)/i, "stylesheet"],
];
const ACCEPTED: ReadonlyArray<readonly [RegExp, ResourceType]> = [
  [/^image\//i, "image"],
  [/^(?:video|audio)\//i, "media"],
  [/text\/html/i, "document"],
  [/application\/json/i, "fetch"],
];

function resourceTypeOf(url: string, headers: http.IncomingHttpHeaders): ResourceType {
  const matching = (rules: typeof EXTENSIONS, text = "") => rules.find(([rule]) => rule.test(text))?.[1];
  const byDestination = DESTINATIONS[String(headers["sec-fetch-dest"]).toLowerCase()];
  return byDestination ?? matching(EXTENSIONS, url) ?? matching(ACCEPTED, headers.accept) ?? "other";
}

/** A site that hangs up without an answer. */
const HUNG_UP = /ECONNRESET|EPIPE|ECONNABORTED|EOF|hang up|upstream_closed/;

const closed = (socket: net.Socket) =>
  socket.destroyed ? undefined : new Promise((resolve) => socket.once("close", resolve));

export class HostEgressBroker extends Egress {
  readonly #server: http.Server;

  private constructor(options?: EgressOptions) {
    super(options);
    this.#server = http
      .createServer((req, res) => void this.#forward(req, res).catch(log))
      .on("connect", (req, client, head) => void this.#tunnel(req, client as net.Socket, head))
      .on("connection", (socket) => this.track(socket));
  }

  static async start(options?: EgressOptions): Promise<HostEgressBroker> {
    const broker = new HostEgressBroker(options);
    broker.#server.listen(0, "127.0.0.1");
    await once(broker.#server, "listening");
    return broker;
  }

  get port(): number {
    return (this.#server.address() as net.AddressInfo | null)?.port ?? 0;
  }

  async close(): Promise<void> {
    this.revoke();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  /** A plain `http://` request. */
  async #forward(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const { method = "GET", url: rawUrl = "", headers } = req;
    let exchange: Exchange | undefined;
    let socket: net.Socket | undefined;
    try {
      const type = resourceTypeOf(rawUrl, headers);
      exchange = this.begin(method, rawUrl, parseTargetUrl(rawUrl), type, headers);
      // Before the lookup, so that a secret in the host name never reaches a resolver.
      this.scan(exchange, rawUrl, headers);
      this.refuseWrites(exchange, method, rawUrl, headers.upgrade);
      if (exchange.binding.policy.stripResourceTypes?.includes(type as StrippableResourceType))
        throw new EgressStop("asset_stripped");
      const address = await this.admit(exchange);
      const body = await this.#scannedBody(exchange, req);
      socket = await this.connect(exchange, address, false);
      if (res.destroyed) return;
      const upstream = socket;
      res.once("close", () => upstream.destroy());
      const reply = await this.send(exchange, { address, socket, url: new URL(rawUrl), headers, body });
      await this.#relay(exchange, rawUrl, reply, res);
    } catch (error) {
      const { status, reason, cause } = this.fail(exchange, error);
      const isHungUp = !exchange?.proxy && HUNG_UP.test(`${reason} ${(cause as { code?: string })?.code}`);
      // The browser sees a site hang up, and the byte limit, as a failure and not as a page.
      // A plain close would have Bun answer with 200 first.
      if (res.headersSent || isHungUp || status === 413) return void req.socket.resetAndDestroy();
      const isRefusal = status < 500;
      const own = { "content-type": "text/plain", connection: "close" };
      res.writeHead(status, isRefusal ? { ...own, "x-belljar-egress": reason } : own);
      res.end(`${isRefusal ? "egress_refused" : "upstream_error"}: ${reason}`);
    } finally {
      socket?.destroy();
    }
  }

  /** The body, held to the secrets that may not go to this site: none of it leaves before a first look. */
  async #scannedBody(exchange: Exchange, req: http.IncomingMessage): Promise<Readable> {
    const scanner = exchange.binding.vault?.bodyScanner(req.url ?? "");
    if (!scanner) return req;
    const rest = async function* (this: HostEgressBroker) {
      for await (const chunk of req) {
        const { forward, exfil } = await pushInTurns(scanner, chunk);
        if (exfil) throw this.leak(exchange, exfil);
        yield forward;
      }
      yield scanner.end();
    }.call(this);
    const seen: Buffer[] = [];
    for (let size = 0; size < SECRET_SCAN_BODY_LIMIT; size += seen.at(-1)?.length ?? 0) {
      const { value, done } = await rest.next();
      if (done) break;
      seen.push(value);
    }
    return Readable.from(
      (async function* () {
        yield* seen;
        yield* rest;
      })(),
    );
  }

  async #relay(
    exchange: Exchange,
    rawUrl: string,
    reply: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    const { statusCode: status = 502, headers } = reply;
    if (status >= 300 && status < 400 && headers.location !== undefined)
      await this.#checkRedirect(exchange, URL.parse(headers.location, rawUrl)?.href ?? "");
    let contentLength = 0;
    this.meter(exchange, reply, "ingress");
    reply.on("data", (chunk: Buffer) => {
      contentLength += chunk.length;
    });
    reply.once("end", () => {
      const bodyMeta = defined({ contentType: headers["content-type"], contentLength });
      this.record(exchange, status, { bodyMeta });
    });
    // A site must not be able to speak in our name.
    const own = Object.entries(headers).filter(([name]) => !name.startsWith("x-belljar-"));
    res.writeHead(status, Object.fromEntries(own));
    await pipeline(reply, res);
  }

  /** A redirect may only lead where a request may go. */
  async #checkRedirect({ binding: { policy }, target }: Exchange, location: string): Promise<void> {
    const next = parseTargetUrl(location);
    if (!next) throw new EgressStop("offsite_redirect_invalid");
    if (policy.followOffsiteRedirects === false && leavesSite(target, next))
      throw new EgressStop("offsite_redirect_blocked");
    const address = await resolveAndValidateTarget(next, policy, false);
    if (!address.allowed) throw new EgressStop(`redirect_${address.reason}`);
  }

  /** `https://` and WebSockets: a connection whose content only the browser reads. */
  async #tunnel(req: http.IncomingMessage, client: net.Socket, head: Buffer): Promise<void> {
    this.track(client);
    const authority = req.url ?? "";
    const target = parseConnectAuthority(authority);
    const origin = target?.origin ?? authority;
    let exchange: Exchange | undefined;
    let upstream: net.Socket | undefined;
    let isOpen = false;
    try {
      exchange = this.begin("CONNECT", origin, target, "tunnel", req.headers);
      this.scan(exchange, origin, req.headers);
      const address = await this.admit(exchange, true);
      upstream = await this.connect(exchange, address, true);
      if (client.destroyed) return;
      this.count(exchange, head.length, "egress");
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      isOpen = true;
      const first = await this.#firstWords(exchange, authority, client, head);
      this.count(exchange, first.length - head.length, "egress");
      upstream.write(first);
      this.meter(exchange, client, "egress");
      this.meter(exchange, upstream, "ingress");
      client.pipe(upstream);
      upstream.pipe(client);
      const site = upstream;
      site.setTimeout(this.timeoutMs, () => site.destroy());
      await Promise.race([client, site].map(closed));
      if (exchange.stop) throw exchange.stop;
      this.record(exchange, 200);
    } catch (error) {
      const { status, reason } = this.fail(exchange, error);
      if (status === 413) client.destroy();
      if (isOpen || client.destroyed) return;
      const line = `HTTP/1.1 ${status} ${http.STATUS_CODES[status]}`;
      client.end(`${line}\r\nX-Belljar-Egress: ${reason}\r\nContent-Length: 0\r\n\r\n`);
    } finally {
      upstream?.destroy();
      // What the site said last still has to arrive.
      if (isOpen) client.destroySoon();
    }
  }

  /**
   * Chrome sends `ws://` through a tunnel in plaintext. Under a read-only policy, or where a secret may not
   * go, that is read and held to the rules; TLS passes, as the browser checks what is inside it.
   */
  async #firstWords(
    exchange: Exchange,
    authority: string,
    client: net.Socket,
    head: Buffer,
  ): Promise<Buffer> {
    const { policy, vault } = exchange.binding;
    const isOpenToSecrets = !vault || vault.allowsWebSocket(`ws://${authority}`);
    if (isOpenToSecrets && !policy.readOnly) return head;
    const first = await take(
      client,
      (seen) => (seen[0] === TLS_RECORD ? seen.length : endOfHead(seen)),
      head,
    );
    if (first[0] === TLS_RECORD) return first;
    const [requestLine = "", ...lines] = first.toString("latin1").trimEnd().split("\r\n");
    const [method = "", path = "/"] = requestLine.split(" ");
    const headers = Object.fromEntries(
      lines.map((line) => {
        const colon = line.indexOf(":");
        return [line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim()];
      }),
    );
    const url = `http://${authority}${path}`;
    this.scan(exchange, url, headers, first);
    if (!isOpenToSecrets) throw new EgressStop("secret_websocket_blocked");
    this.refuseWrites(exchange, method, url, headers.upgrade);
    return first;
  }
}
