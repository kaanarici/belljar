// SPDX-License-Identifier: Apache-2.0
// What the lease's tabs asked the network for. A request is one object from the moment Chrome announces it, and
// becomes a receipt when it is over.
import {
  createEmptyResourceByteMap,
  defined,
  type NetworkReceipt,
  RESOURCE_TYPES,
  type ResourceType,
} from "@belljar/contracts";
import type { QuietCdpClient } from "./cdp.ts";
import {
  MAX_RECEIPTS_PER_LEASE,
  parseTargetUrl,
  Ring,
  redactHeaders,
  redactUrl,
  scrubHeaderValues,
} from "./egress.ts";
import type { ControlOptions, Target, Targets } from "./targets.ts";

const MAX_OPEN_REQUESTS = 1000;

type Headers = Record<string, string>;

/** A request as Chrome describes it. */
export interface SentRequest {
  readonly url: string;
  readonly method: string;
  readonly headers?: Headers;
  readonly hasPostData?: boolean;
  readonly postData?: string;
}
/** What its Network events say. Each says some of it. */
interface NetworkEvent {
  readonly requestId: string;
  readonly type?: string;
  readonly frameId?: string;
  readonly initiator?: unknown;
  /** In seconds. */
  readonly wallTime?: number;
  readonly request: SentRequest;
  /** The answer to the request this one follows, under the same id. */
  readonly redirectResponse?: NetworkEvent["response"];
  readonly response: { readonly status: number; readonly headers?: Headers; readonly mimeType?: string };
  readonly encodedDataLength?: number;
  readonly errorText?: string;
  readonly canceled?: boolean;
}

/** A request of a tab. It is updated in place until it is over. */
export interface PageRequest extends SentRequest {
  readonly id: string;
  /** The tab, or the frame if that has a session of its own. */
  readonly tab: Target;
  /** Chrome's word for what it loads, in lower case. */
  readonly type: string;
  readonly frameId?: string;
  /** What in the page sent it. */
  readonly initiator?: unknown;
  readonly startedAtMs: number;
  /** When the page sent it, by the clock that the page has too. */
  readonly sentAtMs?: number;
  answer?: NetworkEvent["response"];
  /** Set once it is over. A redirected request goes on as another one with its id. */
  end?: {
    readonly bytes: number;
    readonly error?: string;
    readonly isCanceled?: boolean;
    readonly isRedirected?: boolean;
  };
}

/** The kinds of resources that receipts tell apart. */
export const resourceTypeOf = (type: unknown): ResourceType =>
  RESOURCE_TYPES.find((name) => name === String(type).toLowerCase()) ?? "other";

export class RequestLog {
  /** Of Chrome and of its proxy, in the order they arrived. */
  readonly receipts = new Ring<NetworkReceipt>(MAX_RECEIPTS_PER_LEASE * 2);
  readonly bytes = createEmptyResourceByteMap();
  readonly #open = new Map<string, PageRequest>();
  readonly #listeners = new Set<(request: PageRequest) => void>();
  /** Why the gate refused a request that Chrome will report as failed. */
  readonly #refusals = new Map<string, string>();
  /** Never became a receipt here: requests past the limit, and what the proxy forgot before we came. */
  #missed: number;

  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly targets: Targets,
    private readonly options: ControlOptions,
  ) {
    this.#missed = options.broker.droppedReceipts;
  }

  get dropped(): number {
    return this.receipts.dropped + this.#missed;
  }

  /** Calls back whenever a request of a tab, or of a frame that is watched, starts, gets its answer, or is over. */
  onRequest(listener: (request: PageRequest) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Chrome will not report the end of what this tab has open. */
  forget(tab: Target): void {
    for (const request of this.#open.values()) if (request.tab === tab) this.#open.delete(request.id);
  }

  #changed(request: PageRequest): void {
    for (const listener of this.#listeners) listener(request);
  }

  follow(): (() => void)[] {
    const { leaseId, generation, broker } = this.options;
    const keep = (receipt: NetworkReceipt) => {
      if (receipt.leaseId === leaseId && receipt.generation === generation) this.receipts.push(receipt);
    };
    broker.getReceipts().forEach(keep);
    const on = (method: string, handler: (event: NetworkEvent, tab: Target) => PageRequest | undefined) =>
      this.cdp.on(method, (params, sessionId) => {
        const tab = this.targets.tab(sessionId) ?? this.targets.frameTarget(sessionId);
        const changed = tab && handler(params as unknown as NetworkEvent, tab);
        if (changed) this.#changed(changed);
      });
    return [
      broker.onReceipt(keep),
      // Of what a frame had open nobody hears the end, except of its next document: that goes on where it will be.
      this.cdp.on("Target.detachedFromTarget", ({ sessionId }) => {
        for (const { id, tab, type } of this.#open.values())
          if (tab.sessionId === sessionId && type !== "document") this.#open.delete(id);
      }),
      on("Network.requestWillBeSent", (event, tab) => this.#onSent(event, tab)),
      on("Network.responseReceived", (event, tab) => this.#onAnswered(event, tab)),
      on("Network.loadingFinished", (event) => this.#onOver(event)),
      on("Network.loadingFailed", (event) => this.#onOver(event)),
    ];
  }

  #onSent(event: NetworkEvent, tab: Target) {
    const { requestId: id, type = "other", frameId, initiator, wallTime, request: sent } = event;
    const { redirectResponse } = event;
    const before = this.#open.get(id);
    if (before && redirectResponse) {
      Object.assign(before, { answer: redirectResponse, end: { bytes: 0, isRedirected: true } });
      this.#changed(before);
    } else if (this.#open.size >= MAX_OPEN_REQUESTS) {
      this.#missed += 1;
      return undefined;
    }
    const sentAtMs = wallTime && wallTime * 1000;
    const facts = { id, tab, frameId, initiator, sentAtMs, startedAtMs: Date.now() };
    const names = { type: type.toLowerCase(), method: sent.method.toUpperCase() };
    const request: PageRequest = { ...sent, ...facts, ...names };
    this.#open.set(id, request);
    if (this.#isOfTab(request)) tab.loadingFrom = parseTargetUrl(sent.url)?.origin;
    return request;
  }

  /** The document of the tab itself, not one in a frame. */
  #isOfTab({ type, frameId, tab }: Pick<PageRequest, "type" | "frameId" | "tab">): boolean {
    return type === "document" && (!frameId || !tab.mainFrameId || frameId === tab.mainFrameId);
  }

  #onAnswered({ requestId, type = "", frameId, response }: NetworkEvent, tab: Target) {
    const request = this.#open.get(requestId);
    if (request) request.answer = response;
    if (this.#isOfTab({ type: type.toLowerCase(), ...request, frameId: frameId ?? request?.frameId, tab })) {
      tab.status = response.status;
      tab.method = request?.method;
      tab.headers = this.#clean(response.headers);
    }
    return request;
  }

  #onOver({ requestId: id, encodedDataLength: bytes = 0, errorText, canceled }: NetworkEvent) {
    const request = this.#open.get(id);
    if (!request) return undefined;
    this.#open.delete(id);
    request.end = { bytes, error: this.#refusals.get(id) ?? errorText, isCanceled: canceled === true };
    this.#refusals.delete(id);
    // Of a frame only whoever acts in it wants to know. Its traffic is counted by the proxy.
    if (request.tab.parent) return request;
    const { startedAtMs, answer } = request;
    const { status, mimeType: contentType, headers } = answer ?? {};
    const allowed = errorText === undefined;
    this.bytes[resourceTypeOf(request.type)] += bytes;
    this.#write(id, request, {
      resourceType: request.type,
      allowed,
      blockedReason: errorText,
      bytesReceived: bytes,
      startedAtMs,
      status: allowed ? status : undefined,
      responseHeaders: headers,
      bodyMeta: allowed && contentType ? { contentType, contentLength: bytes } : undefined,
    });
    return request;
  }

  /** Notes a request that never left the browser. */
  refuse(
    { requestId, networkId, request }: { requestId: string; networkId?: string; request: SentRequest },
    blockedReason: string,
    more: { resourceType: string; status?: number; responseHeaders?: Headers },
  ): void {
    if (this.#refusals.size >= MAX_OPEN_REQUESTS) this.#refusals.clear();
    if (networkId) this.#refusals.set(networkId, blockedReason);
    this.#write(requestId, request, { ...more, allowed: false, blockedReason, startedAtMs: Date.now() });
  }

  /** Headers without credentials, or anything the vault holds. */
  #clean(headers: Headers = {}): Headers {
    return scrubHeaderValues(redactHeaders(headers), this.options.secretVault);
  }

  #write(
    requestId: string,
    { method, url, headers }: SentRequest,
    more: Pick<NetworkReceipt, "status" | "allowed" | "blockedReason" | "startedAtMs" | "bodyMeta"> & {
      resourceType: string;
      bytesReceived?: number;
      responseHeaders?: Headers;
    },
  ): void {
    const { leaseId, generation, secretVault: vault } = this.options;
    const shown = (text = "") => vault?.redact(text) ?? text;
    /** Chrome leaves bytes out of some headers, so one may hold a part of a secret that is no copy of it. */
    const cleaned = (all?: Headers) =>
      Object.fromEntries(
        Object.entries(this.#clean(all)).map(([name, value]) => [
          name,
          vault?.showsPart(name, value) ? "[REDACTED]" : value,
        ]),
      );
    const { origin, hostname: host } = parseTargetUrl(url) ?? {};
    const receipt = {
      requestId,
      leaseId,
      generation,
      method: shown(method),
      url: shown(redactUrl(url)),
      origin: shown(origin),
      host: shown(host),
      bytesSent: 0,
      bytesReceived: 0,
      durationMs: Math.max(0, Date.now() - more.startedAtMs),
      ...more,
      resourceType: resourceTypeOf(more.resourceType),
      requestHeaders: cleaned(headers),
      responseHeaders: cleaned(more.responseHeaders),
    };
    this.receipts.push(defined(receipt));
  }
}
