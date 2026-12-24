// SPDX-License-Identifier: Apache-2.0
// The last checkpoint before the network for every HTTP request of the browser, whether from a page, worker, frame or
// beacon. A request is either refused, or logged and sent on with its secrets.
import { type Allowlist, NOT_ALLOWED } from "../policy/allowlist.ts";
import type { Secrets } from "../policy/secrets.ts";
import { isWrite, type RequestLog } from "../storage/request-log.ts";
import type { DevTools, Params } from "./devtools.ts";

interface PausedRequest {
  readonly requestId: string;
  /** The ID of the same request in Chrome's Network events. */
  readonly networkId?: string;
  readonly redirectedRequestId?: string;
  readonly request: {
    readonly url: string;
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly hasPostData?: boolean;
    /** Entries without bytes are files. */
    readonly postDataEntries?: readonly { readonly bytes?: string }[];
  };
}
interface Response {
  readonly status: number;
}

/** URL schemes that never reach a network. */
const LOCAL = /^(?:about|data|blob|chrome-extension):/;

interface RequestGateOptions {
  readonly devtools: DevTools;
  readonly allowlist: Allowlist;
  readonly secrets: Secrets;
  readonly log: RequestLog;
  /** How many requests the room may send in all. */
  readonly maxRequests: number;
}
interface UnansweredRequest {
  readonly n: number;
  readonly isWrite: boolean;
}

export class RequestGate {
  /** Requests without a response yet, by Chrome's request ID. A redirected request keeps its ID, hence the list. */
  readonly #unanswered = new Map<string, UnansweredRequest[]>();
  /** Writes whose response body is still arriving, with their numbers in the log. */
  readonly #answering = new Map<string, number>();

  constructor(private readonly options: RequestGateOptions) {
    options.devtools.listen((method, params, sessionId) => this.#onEvent(method, params, sessionId));
  }

  /** From here on, no request leaves without passing the gate. */
  open(): Promise<unknown> {
    return this.options.devtools.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] });
  }

  #onEvent(method: string, params: Params, sessionId: string): void {
    const id = String(params.requestId);
    if (method === "Fetch.requestPaused") {
      const paused = params as unknown as PausedRequest;
      // The page was closed in the meantime, or Chrome rejected the change. In both cases the request must not be sent.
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
    // A redirected request already contains the secrets that were inserted, and Chrome does not allow changes to it.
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

  /** Responses to reads are logged only if they failed. A successful one adds nothing that the page does not show. */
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
    // A binary body is of no use in the log, and Chrome has no body for a page that is already closed.
    if (!base64Encoded) log.answerText(n, secrets.redact(body));
  }
}
