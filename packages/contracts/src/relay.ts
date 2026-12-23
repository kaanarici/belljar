// SPDX-License-Identifier: Apache-2.0
// Passes a session's requests and sockets on to the server that runs it.
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { BoundedSocket } from "./bounded-socket.ts";
import { UPLOAD_FILENAME_HEADER } from "./file-transfer.ts";
import { badRequest, HttpError } from "./http-server.ts";
import {
  ATTEMPT_HEADER,
  EFFECT_RUN_HEADER,
  HTTP_V1_ROUTES,
  WIRE_LIMITS,
  WS_CLOSE_CODES,
} from "./http-types.ts";
import { liveStreamBody } from "./http-v1.ts";
import { isLoopbackHost } from "./ip.ts";

const PASSED_ON = [
  "authorization",
  "content-type",
  "accept",
  "if-match",
  "idempotency-key",
  EFFECT_RUN_HEADER,
  ATTEMPT_HEADER,
  UPLOAD_FILENAME_HEADER,
];
/** Say something about one connection, or between servers. */
const NOT_PASSED_BACK = [
  "connection",
  "keep-alive",
  "transfer-encoding",
  "date",
  "x-belljar-boot-id",
  "x-belljar-principal",
];

/** Whether it never got as far as the server: no connection, no trust in it, or sent elsewhere. */
export function isUnsent(error: unknown): boolean {
  // Node wraps the reason, Bun does not.
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown; message?: unknown } };
  return /^(?:ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ConnectionRefused|FailedToOpenSocket)$|CERT|TLS|VERIFY|unexpected ?redirect/i.test(
    String(code ?? cause?.code ?? cause?.message),
  );
}

/**
 * This machine and a port on it, as a digest. A tunnel, a router or a container that a client talks to instead is in
 * another place, so it can go while the server is still there. Python and Go do the same.
 */
export const placeOf = (port: number | string): string =>
  createHash("sha256").update(`${hostname()}:${port}`).digest("hex");

/** Nothing listens at the address. */
export function isRefused(error: unknown): boolean {
  const { code, cause } = error as { code?: unknown; cause?: { code?: unknown } };
  return /^(?:ECONNREFUSED|ConnectionRefused)$/.test(String(code ?? cause?.code));
}

/** Asks another server and answers as it does, streaming both ways. Rejects when it cannot be reached. */
export async function relayRequest(
  req: Request,
  url: string,
  options: {
    /** Set on the request, whatever the caller sent under these names. */
    readonly headers?: Readonly<Record<string, string>>;
    /** Changes a JSON answer, such as addresses that only mean something behind this server. */
    readonly rewrite?: (json: string) => string;
    readonly fetch?: typeof globalThis.fetch;
  } = {},
): Promise<Response> {
  const headers = new Headers();
  for (const name of PASSED_ON) {
    const value = req.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  for (const [name, value] of Object.entries(options.headers ?? {})) headers.set(name, value);
  const { method, body, signal } = req;
  const init = {
    method,
    headers,
    body,
    signal,
    duplex: "half",
    redirect: "manual",
    decompress: false,
    timeout: false,
  };
  const answer = await (options.fetch ?? fetch)(url, init as RequestInit);
  const shown = new Headers(answer.headers);
  for (const name of NOT_PASSED_BACK) shown.delete(name);
  const { status } = answer;
  const type = answer.headers.get("content-type") ?? "";
  if (options.rewrite && type.startsWith("application/json")) {
    shown.delete("content-length");
    return new Response(options.rewrite(await answer.text()), { status, headers: shown });
  }
  const isStream = type.startsWith("text/event-stream") && answer.body;
  return new Response(isStream ? liveStreamBody(isStream) : answer.body, { status, headers: shown });
}

export interface LeaseRelay {
  /** The server that has the session, and its id there. */
  readonly inside: string;
  readonly leaseId: string;
  /** Where callers find it instead. Its id is the same for them. */
  readonly outside: string;
  readonly handle: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Passes on a request for `/v1/leases/:handle/...`. Undefined when it became a socket. */
export async function relayLease(
  req: Request,
  url: URL,
  server: Server<RelayData>,
  { inside, leaseId, outside, handle, headers = {} }: LeaseRelay,
): Promise<Response | undefined> {
  const isLocal = [url.href, outside].every((address) => isLoopbackHost(new URL(address).hostname));
  if (url.searchParams.has("ticket") && !isLocal)
    throw new HttpError(403, "forbidden", "loopback_ticket_requires_loopback", undefined, {
      retryable: false,
    });
  const [, path = ""] = /^\/v1\/leases\/[^/]+(.*)$/.exec(url.pathname) ?? [];
  const at = `${inside}${HTTP_V1_ROUTES.lease(leaseId)}`;
  // Strings that are an address of the session. The other server may know itself under another one than here.
  const address = new RegExp(`(?<!\\\\)"(?:(http|ws)s?://[^/"]+)?/v1/leases/${leaseId}(?=[/?"])`, "g");
  const rewrite = (json: string) =>
    json.replace(address, (_, kind?: string) => {
      const origin = kind ? outside.replace(/^http/, kind) : "";
      return `"${origin}${HTTP_V1_ROUTES.lease(handle)}`;
    });
  const ask = (path: string) =>
    relayRequest(req, `${at}${path}${url.search}`, {
      headers,
      rewrite: path === "/ops" ? undefined : rewrite,
    });
  if (path !== "/cdp/ws") return ask(path);
  // Asked first as a plain request, so a caller who may not come in gets an answer that says why.
  const allowed = await ask("/cdp/json/version");
  if (!allowed.ok) return allowed;
  const authorization = req.headers.get("authorization");
  const data = {
    url: `${at.replace(/^http/, "ws")}/cdp/ws${url.search}`,
    headers: { ...(authorization ? { authorization } : {}), ...headers },
  };
  if (server.upgrade(req, { data })) return undefined;
  throw badRequest("websocket_upgrade_required");
}

// Bun's client socket can stop reading while the client here is slower than the server there.
type Upstream = WebSocket & Pick<Bun.WebSocket, "pause" | "resume" | "isPaused" | "terminate">;

export interface RelayData {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  pair?: SocketPair;
}

const CONNECT_MS = 10_000;
const MAX_FRAME = WIRE_LIMITS.MAX_CDP_FRAME_BYTES;
const MAX_BUFFERED = WIRE_LIMITS.MAX_ROUTER_WS_BUFFERED_BYTES;
/** Codes an endpoint may send; others, such as 1005, only report. */
const isSendable = (code: number) => code === 1000 || (code >= 3000 && code <= 4999);

class SocketPair {
  readonly client: BoundedSocket;
  readonly #upstream: Upstream;
  /** What the client said before the other side was there. */
  readonly #early: (string | Uint8Array<ArrayBuffer>)[] = [];
  #earlyBytes = 0;
  #isOver = false;
  readonly #connecting: ReturnType<typeof setTimeout>;
  #resuming?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly ws: ServerWebSocket<RelayData>,
    private readonly onEnd: (code: number) => void,
  ) {
    const { url, headers } = ws.data;
    this.client = new BoundedSocket(ws, {
      maxBufferedBytes: MAX_BUFFERED,
      onShed: (code, reason) => this.end(code, reason),
    });
    const upstream = new WebSocket(url, { headers } as unknown as string[]) as Upstream;
    upstream.binaryType = "arraybuffer";
    this.#upstream = upstream;
    this.#connecting = setTimeout(
      () => this.end(WS_CLOSE_CODES.SHUTDOWN, "upstream_connect_timeout"),
      CONNECT_MS,
    );
    upstream.onopen = () => {
      clearTimeout(this.#connecting);
      for (const message of this.#early.splice(0)) this.#send(message);
    };
    upstream.onmessage = ({ data }) => this.#toClient(typeof data === "string" ? data : new Uint8Array(data));
    upstream.onclose = ({ code, reason }) =>
      this.end(
        code >= 1000 && code !== 1005 && code !== 1006 ? code : WS_CLOSE_CODES.LEASE_ENDED,
        reason || "upstream_closed",
      );
    upstream.onerror = () => this.end(WS_CLOSE_CODES.SHUTDOWN, "upstream_error");
  }

  fromClient(message: string | Buffer<ArrayBuffer>): void {
    if (this.#isOver) return;
    // Bun may use the buffer again once the handler returns.
    const data = typeof message === "string" ? message : new Uint8Array(message);
    const bytes = Buffer.byteLength(data);
    if (bytes > MAX_FRAME) this.end(1009, "message_too_large");
    else if (this.#upstream.readyState === WebSocket.OPEN) this.#send(data);
    else if (this.#earlyBytes + bytes > WIRE_LIMITS.MAX_CDP_BUFFERED_BYTES)
      this.end(WS_CLOSE_CODES.BACKPRESSURE, "preopen_queue_overflow");
    else {
      this.#earlyBytes += bytes;
      this.#early.push(data);
    }
  }

  #send(data: string | Uint8Array<ArrayBuffer>): void {
    const upstream = this.#upstream;
    if (upstream.bufferedAmount + Buffer.byteLength(data) > 2 * MAX_BUFFERED) {
      this.end(WS_CLOSE_CODES.BACKPRESSURE, "upstream_backpressure");
      return;
    }
    upstream.send(data);
    if (upstream.bufferedAmount > MAX_FRAME && !this.ws.isPaused) {
      this.ws.pause();
      this.#resumeClient();
    }
  }
  /** A client socket does not say when it has drained, so this looks. */
  #resumeClient(): void {
    this.#resuming = setTimeout(() => {
      if (this.#isOver) return;
      if (this.#upstream.bufferedAmount > MAX_FRAME / 2) this.#resumeClient();
      else this.ws.resume();
    }, 5);
  }

  #toClient(data: string | Uint8Array): void {
    if (this.#isOver) return;
    if (Buffer.byteLength(data) > MAX_FRAME) {
      this.end(WS_CLOSE_CODES.BACKPRESSURE, "message_too_large");
      return;
    }
    try {
      this.client.send(data);
    } catch {
      return; // The client was cut off, which ended the pair.
    }
    // Without room for one more frame, the other side waits.
    if (this.client.bufferedBytes > MAX_BUFFERED - MAX_FRAME) this.#upstream.pause();
  }
  drained(): void {
    this.client.watch();
    if (this.#upstream.isPaused && this.client.bufferedBytes === 0) this.#upstream.resume();
  }

  end(code: number, reason: string): void {
    if (this.#isOver) return;
    this.#isOver = true;
    clearTimeout(this.#connecting);
    clearTimeout(this.#resuming);
    this.#early.length = 0;
    this.onEnd(code);
    if (this.#upstream.isPaused || !isSendable(code)) this.#upstream.terminate();
    else this.#upstream.close(code, reason);
    this.client.close(code, reason);
  }
}

/** The WebSocket side: upgrade with `RelayData` and each socket is joined to one on the other server. */
export function socketRelay() {
  const stats = { active: 0, total: 0, closes: new Map<number, number>() };
  const websocket: WebSocketHandler<RelayData> = {
    maxPayloadLength: 2 * MAX_FRAME,
    backpressureLimit: 2 * MAX_BUFFERED,
    closeOnBackpressureLimit: true,
    open(ws) {
      stats.active += 1;
      stats.total += 1;
      ws.data.pair = new SocketPair(ws, (code) => {
        stats.active -= 1;
        stats.closes.set(code, (stats.closes.get(code) ?? 0) + 1);
      });
    },
    message: (ws, message) => ws.data.pair?.fromClient(message as string | Buffer<ArrayBuffer>),
    drain: (ws) => ws.data.pair?.drained(),
    close(ws, code, reason) {
      ws.data.pair?.client.gone();
      ws.data.pair?.end(isSendable(code) ? code : 1000, reason || "client_closed");
    },
  };
  return { websocket, stats };
}
