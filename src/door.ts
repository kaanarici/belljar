// SPDX-License-Identifier: Apache-2.0
// The door: every request of the browser stops here last before the network, whoever made it: page, worker, frame,
// beacon or a script's own interceptor. It is refused or written down, and gets its secrets.
import type { Line, Params } from "./line.ts";
import { NOT_A_SITE, READ_ONLY, READS, type RoomRecord } from "./record.ts";
import type { StandIns } from "./secrets.ts";
import type { Sites } from "./sites.ts";

interface Paused {
  readonly requestId: string;
  /** The same request as Chrome's Network events name it. */
  readonly networkId?: string;
  readonly redirectedRequestId?: string;
  readonly frameId: string;
  readonly resourceType: string;
  readonly request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly hasPostData?: boolean;
    readonly postDataEntries?: readonly { readonly bytes?: string }[];
  };
  readonly responseStatusCode?: number;
  readonly responseErrorReason?: string;
  readonly responseHeaders?: readonly { readonly name: string; readonly value: string }[];
}
/** The same for all that is told of one request. */
const nameOf = ({ networkId, requestId }: Paused) => networkId ?? requestId;
interface Body {
  readonly body: string;
  readonly base64Encoded: boolean;
}

/** What never comes to a network. */
const HARMLESS = /^(?:about|data|blob|chrome-extension):/;
/** They may never end, so they cannot be looked through first. */
const STREAM = /^(?:text\/event-stream|application\/(?:x-ndjson|jsonl|x-jsonlines|stream\+json|grpc))/i;
const TEXT = /^(?:text\/|application\/(?:[\w.+-]*(?:json|xml|javascript|x-www-form-urlencoded)))/i;
/** What a page of its own shows. Anything else it goes to becomes a file. */
const SHOWN =
  /^(?:text\/(?:html|plain|xml|css|javascript)|application\/(?:json|xml|xhtml\+xml|javascript))\b/i;
/** More than this is not held in memory to be looked through. */
const MAX_LOOK = 64 * 1024 * 1024;
/** So much of what is sent is read for the record, which keeps less. */
const BEGINNING = 16 * 1024;
const fromBody = ({ body, base64Encoded }: Body) => Buffer.from(body, base64Encoded ? "base64" : "utf8");
const MARKS: Record<string, string> = { "\xff\xfe": "utf-16le", "\xfe\xff": "utf-16be" };
/** In the encoding that its first bytes, its type or a page's first lines name. */
function read(bytes: Buffer, type: string): string {
  const head = /html/i.test(type) ? bytes.toString("latin1", 0, 1024) : "";
  const [, named = "utf-8"] = /charset\s*=\s*["']?([\w-]+)/i.exec(`${type}\n${head}`) ?? [];
  try {
    return new TextDecoder(MARKS[bytes.toString("latin1", 0, 2)] ?? named).decode(bytes);
  } catch {
    return bytes.toString();
  }
}

export class Door {
  /** Requests whose answer stops here too, and their numbers in the record; 0 for one whose answer is not kept. */
  readonly #open = new Map<string, number>();
  /** Answers of which the record still owes the text, by name, and their numbers there. */
  readonly #texts = new Map<string, number>();
  /** Requests that only read and have no answer yet, the same way. */
  readonly #reads = new Map<string, number>();

  constructor(
    private readonly line: Line,
    private readonly sites: Sites,
    private readonly secrets: StandIns,
    private readonly record: RoomRecord,
    /** Why nothing may leave any more, if so. */
    private readonly spent: () => string | undefined,
    /** Whether it may look only. */
    private readonly isReadOnly: boolean,
    /** Before a request leaves. */
    private readonly onAsked: (url: URL) => void,
    /** Before a frame goes to another page. */
    private readonly onLeaving: (frameId: string) => Promise<void> | undefined,
  ) {}

  onPaused(params: Params): void {
    const paused = params as unknown as Paused;
    const isAnswer = paused.responseStatusCode !== undefined || paused.responseErrorReason !== undefined;
    (isAnswer ? this.#comeIn(paused) : this.#goOut(paused)).catch(() => {
      // The page was closed meanwhile, or Chrome does not take the change: then nothing goes.
      this.#stop(paused.requestId, "Aborted").catch(() => {});
      this.onCut(nameOf(paused));
    });
  }
  #stop(requestId: string, errorReason: string): Promise<unknown> {
    return this.line.send("Fetch.failRequest", { requestId, errorReason });
  }

  async #goOut(paused: Paused): Promise<void> {
    const { requestId, request, redirectedRequestId } = paused;
    const { method, headers } = request;
    if (HARMLESS.test(request.url))
      return void (await this.line.send("Fetch.continueRequest", { requestId }));
    const url = new URL(request.url);
    const { origin } = url;
    const parts = (request.postDataEntries ?? []).map(({ bytes }) => bytes);
    const body = Buffer.concat(parts.map((part) => Buffer.from(part ?? "", "base64")));
    const unpacked = Object.values(headers).map((header) => this.secrets.unpack(header));
    const head = `${url.href}\n${unpacked.join("\n")}`;
    const has = (words: string) => head.includes(words) || body.includes(words, 0, "latin1");
    const why =
      this.spent() ??
      (this.sites.allowsUrl(url) ? undefined : NOT_A_SITE) ??
      (this.isReadOnly && !READS.test(method) ? READ_ONLY : undefined) ??
      (this.secrets.leaks(origin, has) ? "a secret may not go there" : undefined);
    const shown = this.secrets.hide(url.href);
    if (why) {
      this.record.held(method, shown, why);
      return void (await this.#stop(requestId, "BlockedByClient"));
    }
    // Parts without bytes are files.
    const isWhole = parts.every((part) => part !== undefined);
    const real = this.secrets.fill({ url, headers, body, isWhole });
    const change: Params = redirectedRequestId
      ? {}
      : { url: real.url, headers: real.headers, postData: real.body?.toString("base64") };
    const interceptResponse = !READS.test(method) || this.secrets.isNeeded(origin);
    const n = this.record.left(
      method,
      shown,
      this.secrets.hide(body.toString("utf8", 0, BEGINNING)) ||
        (request.hasPostData && !body.length ? "(a file)" : ""),
      real.secrets,
      body.length > BEGINNING ? body.length : undefined,
    );
    if (interceptResponse) this.#open.set(requestId, READS.test(method) ? 0 : n);
    if (READS.test(method)) this.#reads.set(nameOf(paused), n);
    if (paused.resourceType === "Document") await this.onLeaving(paused.frameId);
    this.onAsked(url);
    await this.line.send("Fetch.continueRequest", { requestId, interceptResponse, ...change });
  }

  async #comeIn(paused: Paused): Promise<void> {
    const { requestId, request, responseHeaders = [], resourceType } = paused;
    const { responseStatusCode: status, responseErrorReason } = paused;
    const n = this.#open.get(requestId);
    this.#open.delete(requestId);
    if (responseErrorReason !== undefined || status === undefined) {
      if (n) this.record.answered(n, `none: ${responseErrorReason}`);
      return void (await this.line.send("Fetch.continueRequest", { requestId }));
    }
    const header = (wanted: string) =>
      responseHeaders.find(({ name }) => name.toLowerCase() === wanted)?.value ?? "";
    const type = header("content-type");
    // Before its text, which may be long in coming, or never come.
    if (n) this.record.answered(n, status, this.secrets.hide(header("location")));
    // Where an answer leads to has the same name as this one, but not its text.
    const isMoved = /^30[12378]$/.test(String(status)) && header("location") !== "";
    const isEmpty = isMoved || request.method === "HEAD" || /^(?:204|205|304)$/.test(String(status));
    const isText = TEXT.test(type) && !STREAM.test(type);
    if (n && !isEmpty) this.#texts.set(nameOf(paused), n);
    if (header("content-length") === "0") this.#said(nameOf(paused), "");
    if (!isText) this.#said(nameOf(paused), `(not kept: ${type || "of no known type"})`);
    if (isEmpty || STREAM.test(type) || !this.secrets.isNeeded(new URL(request.url).origin))
      return void (await this.#pass(requestId, status, responseHeaders));
    // A link that saves its target asks without this header, which every visit to a page has.
    const isVisit = "Upgrade-Insecure-Requests" in request.headers && SHOWN.test(type);
    const isFile =
      resourceType === "Document" && (!isVisit || /^\s*attachment/i.test(header("content-disposition")));
    // A file may be of any size, and one of unknown size is not held in memory either.
    const isLarge = Number(header("content-length") || (isFile ? Number.POSITIVE_INFINITY : 0)) > MAX_LOOK;
    // Films are large, are asked for in pieces, and have nothing to read in them.
    const isMedia = /^(?:audio|video|image|font)\//i.test(type);
    // Half a secret would not be found.
    const isPiece = status === 206 && !isMedia;
    if (isPiece || (isLarge && !isFile && !isMedia)) {
      const why = isPiece
        ? "a piece of an answer cannot be looked through for secrets: ask for all of it"
        : "too large to be looked through for secrets: save it as a file";
      this.record.held(request.method, this.secrets.hide(request.url), why);
      return void (await this.#stop(requestId, "BlockedByResponse"));
    }
    if (isLarge) return void (await this.#pass(requestId, status, responseHeaders));
    const body = fromBody(await this.line.send<Body>("Fetch.getResponseBody", { requestId }));
    const seen = this.secrets.hideInBytes(body);
    // Once it is read a secret may be in it that its bytes did not show.
    if (n) this.#said(nameOf(paused), this.secrets.hide(read(seen, type)));
    await this.#pass(requestId, status, responseHeaders, seen === body ? undefined : seen, body);
  }

  /** On to the page: as it is, unless a real value is in it. */
  async #pass(
    requestId: string,
    responseCode: number,
    headers: NonNullable<Paused["responseHeaders"]>,
    changed?: Buffer,
    body?: Buffer,
  ): Promise<void> {
    const shown = headers.map(({ name, value }) => ({ name, value: this.secrets.hide(value) }));
    const isSame = shown.every(({ value }, i) => value === headers[i]?.value);
    if (changed === undefined && isSame)
      return void (await this.line.send("Fetch.continueRequest", { requestId }));
    if (changed === undefined && body === undefined)
      return void (await this.line.send("Fetch.continueResponse", {
        requestId,
        responseCode,
        responseHeaders: shown,
      }));
    await this.line.send("Fetch.fulfillRequest", {
      requestId,
      responseCode,
      responseHeaders: shown.filter(({ name }) => !/^content-(?:length|encoding)$/i.test(name)),
      body: (changed ?? body)?.toString("base64"),
    });
  }

  /** The text of an answer that is still waited for, or why there is none: one of them, once. */
  #said(name: string, text: string): void {
    const n = this.#texts.get(name);
    this.#texts.delete(name);
    if (n) this.record.said(n, text);
  }
  /** The record has the answers of reads only if they failed: the others say nothing that the page does not. */
  onAnswered({ requestId, response }: Params): void {
    const { status } = response as { status: number };
    this.#read(String(requestId), status >= 400 ? status : undefined);
  }
  onFailed({ requestId, errorText, canceled }: Params): void {
    this.#read(String(requestId), canceled ? undefined : `none: ${errorText}`);
    this.onCut(String(requestId));
  }
  #read(name: string, failure?: number | string): void {
    const n = this.#reads.get(name);
    this.#reads.delete(name);
    if (n && failure !== undefined) this.record.answered(n, failure);
  }
  /** An answer did not come to its end in the page. */
  onCut(name: string): void {
    this.#said(name, "(not kept: it was cut off, or saved as a file)");
  }
  /** Of answers that are still on their way when the room ends. */
  end(): void {
    for (const name of this.#texts.keys()) this.onCut(name);
  }
  /** An answer is through: Chrome still has its text, if it is not too long. */
  async onThrough(networkId: string, sessionId?: string): Promise<void> {
    if (!this.#texts.has(networkId)) return;
    const text = await this.line
      .send<Body>("Network.getResponseBody", { requestId: networkId }, sessionId)
      .then(
        (body) => fromBody(body).toString() || "(not kept: empty, or a service worker handed it on unread)",
      )
      .catch(() => "(not kept: too long, or its page is gone)");
    this.#said(networkId, this.secrets.hide(text));
  }
}
