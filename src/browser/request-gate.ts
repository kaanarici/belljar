// SPDX-License-Identifier: Apache-2.0
// Every HTTP request of the browser stops here last before the network, whoever made it: page, worker, frame or beacon.
// It is refused, or logged and sent on with its secrets.
import { type Allowlist, NOT_ALLOWED } from "../policy/allowlist.ts";
import type { Secrets } from "../policy/secrets.ts";
import { isWrite, type RequestLog } from "../storage/request-log.ts";
import type { DevTools, Params } from "./devtools.ts";

interface PausedRequest {
  readonly requestId: string;
  /** The same request as Chrome's Network events name it. */
  readonly networkId?: string;
  readonly redirectedRequestId?: string;
  readonly request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly hasPostData?: boolean;
    /** Parts without bytes are files. */
    readonly postDataEntries?: readonly { readonly bytes?: string }[];
  };
}
interface Response {
  readonly status: number;
}

/** What never comes to a network. */
const LOCAL = /^(?:about|data|blob|chrome-extension):/;

interface RequestGateOptions {
  readonly devtools: DevTools;
  readonly allowlist: Allowlist;
  readonly secrets: Secrets;
  readonly log: RequestLog;
  /** How many requests may leave in all. */
  readonly maxRequests: number;
}
interface UnansweredRequest {
  readonly n: number;
  readonly isWrite: boolean;
}

export class RequestGate {
  /** Requests without an answer yet, by Chrome's name for them. One that is redirected keeps its name. */
  readonly #unanswered = new Map<string, UnansweredRequest[]>();
  /** Writes whose answer is still coming in: their numbers in the log. */
  readonly #answering = new Map<string, number>();

  constructor(private readonly options: RequestGateOptions) {
    options.devtools.listen((method, params, sessionId) => this.#onEvent(method, params, sessionId));
  }

  /** From here on nothing leaves without it. */
  open(): Promise<unknown> {
    return this.options.devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  }

  #onEvent(method: string, params: Params, sessionId: string): void {
    const id = String(params.requestId);
    if (method === "Fetch.requestPaused") {
      const paused = params as unknown as PausedRequest;
      // The page was closed meanwhile, or Chrome does not take the change: then nothing goes.
      this.#check(paused).catch(() => this.#refuse(paused.requestId).catch(() => {}));
    } else if (method === "Network.requestWillBeSent" && params.redirectResponse)
      this.#onStatus(id, (params.redirectResponse as Response).status);
    else if (method === "Network.responseReceived") {
      const sent = this.#onStatus(id, (params.response as Response).status);
      if (sent?.isWrite) this.#answering.set(id, sent.n);
    } else if (method === "Network.loadingFinished") void this.#keepText(id, sessionId);
    else if (method === "Network.loadingFailed") {
      this.#answering.delete(id);
      if (!params.canceled) this.#onStatus(id, `none: ${params.errorText}`);
    }
  }

  #refuse(requestId: string): Promise<unknown> {
    return this.options.devtools.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" });
  }

  async #check(paused: PausedRequest): Promise<void> {
    const { devtools, allowlist, secrets, log, maxRequests } = this.options;
    const { requestId, networkId = requestId, request, redirectedRequestId } = paused;
    const { method, headers, postDataEntries = [] } = request;
    if (LOCAL.test(request.url)) return void (await devtools.send("Fetch.continueRequest", { requestId }));
    const url = new URL(request.url);
    const isWhole = postDataEntries.every(({ bytes }) => bytes !== undefined);
    const body = Buffer.concat(postDataEntries.map(({ bytes = "" }) => Buffer.from(bytes, "base64")));
    const text = body.toString();
    const leaked = secrets.leakIn(url.origin, `${url.href}\n${Object.values(headers).join("\n")}\n${text}`);
    const why =
      (allowlist.allowsUrl(url) ? undefined : NOT_ALLOWED) ??
      (leaked && `$${leaked} may not go there`) ??
      (log.count >= maxRequests ? `all ${maxRequests} requests are used` : undefined);
    if (why) {
      log.refused(method, secrets.redact(url.href), why);
      return void (await this.#refuse(requestId));
    }
    // A redirect has what was put in the first time, and Chrome lets nobody change it.
    const { changes, injected, withheld } = redirectedRequestId
      ? { changes: {}, injected: [], withheld: [] }
      : await secrets.inject({ url, headers, body, isWhole });
    const n = log.sent({
      method,
      url: secrets.redact(url.href),
      body: secrets.redact(text) || (request.hasPostData && !isWhole ? "(a file)" : undefined),
      secrets: injected,
      withheld,
    });
    const sent = { n, isWrite: isWrite(method) };
    this.#unanswered.set(networkId, [...(this.#unanswered.get(networkId) ?? []), sent]);
    const { url: newUrl, headers: newHeaders, body: newBody } = changes;
    await devtools.send("Fetch.continueRequest", {
      requestId,
      url: newUrl,
      headers: newHeaders,
      postData: newBody?.toString("base64"),
    });
  }

  /** The log has the answers of reads only if they failed: the others say nothing that the page does not. */
  #onStatus(id: string, status: number | string): UnansweredRequest | undefined {
    const [request, ...later] = this.#unanswered.get(id) ?? [];
    if (later.length) this.#unanswered.set(id, later);
    else this.#unanswered.delete(id);
    if (!request) return undefined;
    const isFailure = typeof status === "string" || status >= 400;
    if (isFailure || request.isWrite) this.options.log.answered(request.n, status);
    return request;
  }
  async #keepText(id: string, sessionId: string): Promise<void> {
    const n = this.#answering.get(id);
    this.#answering.delete(id);
    if (!n) return;
    const { devtools, log, secrets } = this.options;
    const { body, base64Encoded } = await devtools
      .send<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: id }, sessionId)
      .catch(() => ({ body: "", base64Encoded: false }));
    // What is not a text says nothing here, and of a page that is gone already Chrome has none.
    if (!base64Encoded) log.answerText(n, secrets.redact(body));
  }
}
