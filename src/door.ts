// SPDX-License-Identifier: Apache-2.0
// The door: every request of the browser stops here last before the network, whoever made it: page, worker, frame,
// beacon or a script's own interceptor. It is refused or written down, and gets its secrets.
import type { Line, Params } from "./line.ts";
import { NOT_A_SITE, type RoomRecord } from "./record.ts";
import type { StandIns } from "./secrets.ts";
import type { Sites } from "./sites.ts";

interface Paused {
  readonly requestId: string;
  readonly networkId?: string;
  readonly redirectedRequestId?: string;
  readonly resourceType: string;
  readonly request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly hasPostData?: boolean;
    readonly postData?: string;
    readonly postDataEntries?: readonly { readonly bytes?: string }[];
  };
  readonly responseStatusCode?: number;
  readonly responseErrorReason?: string;
  readonly responseHeaders?: readonly { readonly name: string; readonly value: string }[];
}

const HARMLESS = /^(?:about|data|blob):/;
const READS = /^(?:GET|HEAD|OPTIONS)$/;
/** They may never end, so they cannot be looked through first. */
const STREAM = /^(?:text\/event-stream|application\/(?:x-ndjson|jsonl|x-jsonlines|stream\+json|grpc))/i;
const TEXT = /^(?:text\/|application\/(?:[\w.+-]*(?:json|xml|javascript)))/i;
/** What a page of its own shows. Anything else it goes to becomes a file. */
const SHOWN =
  /^(?:text\/(?:html|plain|xml|css|javascript)|application\/(?:json|xml|xhtml\+xml|javascript))\b/i;
/** More than this is not held in memory to be looked through. */
const MAX_LOOK = 64 * 1024 * 1024;
const bytes = (text: string) => Buffer.from(text, "latin1").toString("base64");

export class Door {
  readonly #open = new Map<string, number>();

  constructor(
    private readonly line: Line,
    private readonly sites: Sites,
    private readonly secrets: StandIns,
    private readonly record: RoomRecord,
    /** Why nothing may leave any more, if so. */
    private readonly spent: () => string | undefined,
  ) {}

  onPaused(params: Params): void {
    const paused = params as unknown as Paused;
    const isAnswer = paused.responseStatusCode !== undefined || paused.responseErrorReason !== undefined;
    (isAnswer ? this.#comeIn(paused) : this.#goOut(paused)).catch(() =>
      // The page was closed meanwhile, or Chrome does not take the change: then nothing goes.
      this.line
        .send("Fetch.failRequest", { requestId: paused.requestId, errorReason: "Aborted" })
        .catch(() => {}),
    );
  }

  async #goOut({ requestId, request, redirectedRequestId }: Paused): Promise<void> {
    const { method, headers } = request;
    if (HARMLESS.test(request.url))
      return void (await this.line.send("Fetch.continueRequest", { requestId }));
    const url = new URL(request.url);
    const { origin } = url;
    const parts = (request.postDataEntries ?? []).map(({ bytes }) => bytes);
    // Latin-1 keeps every byte as it is.
    const body = parts.map((part) => Buffer.from(part ?? "", "base64").toString("latin1")).join("");
    const text = Buffer.from(body, "latin1").toString();
    const all = `${url.href}\n${Object.values(headers).join("\n")}\n${text}`;
    const why =
      this.spent() ??
      (this.sites.allowsUrl(url) ? undefined : NOT_A_SITE) ??
      // A redirect takes the filled body along.
      (this.secrets.leaks(origin, all) ? "a secret may not go there" : undefined);
    const shown = this.secrets.hide(url.href);
    if (why) {
      this.record.held(method, shown, why);
      return void (await this.line.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }));
    }
    const change: Params = {};
    if (!redirectedRequestId) {
      const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1];
      const filled = this.secrets.fill(url, body, type);
      // Parts without bytes are files, which would be lost.
      if (filled !== undefined && parts.every((part) => part !== undefined)) change.postData = bytes(filled);
      const address = this.secrets.fillAddress(url);
      if (address) change.url = address;
      const own = Object.entries(headers).map(([name, value]) => ({
        name,
        value,
        real: this.secrets.fillHeader(url, value),
      }));
      if (own.some(({ real }) => real))
        change.headers = own.map(({ name, value, real }) => ({ name, value: real ?? value }));
    }
    const interceptResponse = !READS.test(method) || this.secrets.isNeeded(origin);
    const n = this.record.left(
      method,
      shown,
      this.secrets.hide(text) || (request.hasPostData && !body ? "(a file)" : ""),
      this.secrets.asStandIns(url, all),
    );
    if (interceptResponse) this.#open.set(requestId, READS.test(method) ? 0 : n);
    await this.line.send("Fetch.continueRequest", { requestId, interceptResponse, ...change });
  }

  async #comeIn({
    requestId,
    request,
    responseStatusCode,
    responseErrorReason,
    responseHeaders = [],
    resourceType,
  }: Paused): Promise<void> {
    const n = this.#open.get(requestId);
    this.#open.delete(requestId);
    if (responseErrorReason !== undefined || responseStatusCode === undefined) {
      if (n) this.record.answered(n, `none: ${responseErrorReason}`);
      return void (await this.line.send("Fetch.continueRequest", { requestId }));
    }
    const header = (wanted: string) =>
      responseHeaders.find(({ name }) => name.toLowerCase() === wanted)?.value ?? "";
    const type = header("content-type");
    const isEmpty = /^(?:204|205|3..)$/.test(String(responseStatusCode));
    const isNeeded = this.secrets.isNeeded(new URL(request.url).origin);
    // A link that saves its target asks without this header, which every visit to a page has.
    const isVisit = "Upgrade-Insecure-Requests" in request.headers && SHOWN.test(type);
    const isFile =
      resourceType === "Document" && (!isVisit || /^\s*attachment/i.test(header("content-disposition")));
    // A file may be of any size, and one of unknown size is not held in memory either.
    const isLarge = Number(header("content-length") || (isFile ? Number.POSITIVE_INFINITY : 0)) > MAX_LOOK;
    if (isLarge && isNeeded && !isFile) {
      const why = "too large to be looked through for secrets: save it as a file";
      this.record.held(request.method, this.secrets.hide(request.url), why);
      return void (await this.line.send("Fetch.failRequest", {
        requestId,
        errorReason: "BlockedByResponse",
      }));
    }
    const isRead = !isEmpty && !isLarge && !STREAM.test(type) && (isNeeded || TEXT.test(type));
    const reply = isRead
      ? await this.line.send<{ body: string; base64Encoded: boolean }>("Fetch.getResponseBody", { requestId })
      : undefined;
    // One character per byte, so that nothing changes but the secret.
    const body = reply && Buffer.from(reply.body, reply.base64Encoded ? "base64" : "utf8").toString("latin1");
    const seen = body && this.secrets.hide(body);
    if (n) {
      const text = TEXT.test(type) && seen ? Buffer.from(seen, "latin1").toString() : "";
      this.record.answered(n, responseStatusCode, text || header("location"));
    }
    const isHidden = responseHeaders.some(({ value }) => this.secrets.hide(value) !== value);
    if (seen === body && !isHidden)
      return void (await this.line.send("Fetch.continueRequest", { requestId }));
    await this.line.send("Fetch.fulfillRequest", {
      requestId,
      responseCode: responseStatusCode,
      responseHeaders: responseHeaders
        .filter(({ name }) => !/^content-(?:length|encoding)$/i.test(name))
        .map(({ name, value }) => ({ name, value: this.secrets.hide(value) })),
      body: bytes(seen ?? ""),
    });
  }
}
