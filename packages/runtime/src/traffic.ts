// SPDX-License-Identifier: Apache-2.0
// What the page in front asks the network for: which requests are still open, which ones the current step may have
// caused, and the API answers worth keeping.

import type { CapturedApiExchange, SecretResolver } from "@belljar/contracts";
import { defined, ignored } from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { type PageRequest, Ring } from "@belljar/engine/internal";
import { Downloads } from "./downloads.ts";
import { redactSecrets, shownHeaders, shownUrl, withoutCredentials } from "./redaction.ts";
import { until } from "./waiting.ts";

/** Chrome goes on reporting for `lingerMs` after a step, so that what the page does late is seen too. */
const LIMITS = { exchanges: 500, bytes: 16 * 1024 * 1024, lingerMs: 1_000 };
/** What the page says without a request. */
const TALK = ["webSocketCreated", "webSocketFrameSent", "webTransportCreated"];
const MAX_STEP_REQUESTS = 256;
const MAX_HABITS = 256;
const MAX_TEXT_RESPONSE = 4_096;
const MAX_TEXT_REQUEST = 2_048;

const STREAMING = /text\/event-stream|application\/x-ndjson|multipart\/x-mixed-replace/i;
const QUIET_TYPES = new Set(["eventsource", "websocket", "media", "ping", "beacon"]);
const QUIET_PATH =
  /(?:^|\/)(?:analytics|telemetry|beacon|collect|metrics|heartbeat|ping|sse|stream|events)(?:\/|$|\?)/i;
const ICON_PATH = /(?:^|\/)(?:favicon\.ico|apple-touch-icon[^/]*|site\.webmanifest)$/i;
/** Parts of a page. When one is missing the error is often JSON, but that makes it no API. */
const ASSET_TYPES = new Set([
  "image",
  "font",
  "stylesheet",
  "media",
  "script",
  "manifest",
  "texttrack",
  "cspviolationreport",
  "preflight",
]);
const CREDENTIALS = /^(?:(?:proxy-)?authorization|cookie|x-api-key|x-(?:auth|access)-token)$/i;

/** A request as the session sees it. */
export interface Call extends ReturnType<typeof shownUrl> {
  readonly request: PageRequest;
  /** The code that sent it and where to, for a request the page may repeat by itself. */
  readonly habit?: string;
  /** It carries data rather than a part of the page. */
  isApi: boolean;
  /** No step has to wait for it: a stream, a beacon, an icon. */
  isQuiet: boolean;
}

/** Where in the page's code a request comes from: its first three callers. */
function callerOf(initiator: unknown): string {
  type Place = {
    scriptId?: string;
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
    functionName?: string;
  };
  const {
    type = "other",
    stack,
    ...place
  } = Object(initiator) as Place & {
    type?: string;
    stack?: { callFrames?: Place[] };
  };
  const places = stack?.callFrames?.length ? stack.callFrames.slice(0, 3) : [place];
  const shown = places.map(({ scriptId, url, lineNumber, columnNumber, functionName }) =>
    [scriptId ?? url, lineNumber, columnNumber, functionName].join(":"),
  );
  return [type, ...shown].join(">");
}

/** A body as data if it is JSON, and otherwise the start of its text. */
function readBody(
  text: string | undefined,
  maxText: number,
  left: Set<string>,
): { json: boolean; body: unknown } {
  if (!text) return { json: false, body: undefined };
  if (/^\s*[[{]/.test(text))
    try {
      return { json: true, body: withoutCredentials(JSON.parse(text), left) };
    } catch (error) {
      ignored("traffic: body")(error);
    }
  // The mark says that there is more, and keeps the beginning of a secret from standing at the end as if it were none.
  return { json: false, body: text.length > maxText ? `${text.slice(0, maxText)}…` : text };
}

export class Traffic {
  readonly downloads = new Downloads();
  /** Names of the fields whose values were left out so far. */
  readonly left = new Set<string>();
  readonly #open = new Map<PageRequest, Call>();
  readonly #kept: Ring<CapturedApiExchange>;
  readonly #reads = new Set<Promise<void>>();
  readonly #listeners = new Set<() => void>();
  /** What the documents in each frame do without being asked: they poll, or change their own address. */
  readonly #habits = new Map<string, Set<string>>();
  readonly #timesInStep = new Map<string, number>();
  #caused: Call[] = [];
  #isInStep = false;
  /** The frame of another site that the step acts in, if that has a session of its own. */
  #frame?: PageRequest["tab"];
  #hasTalked = false;
  /** Until then what the page does may still be the late end of a step. */
  #lateUntilMs = 0;
  #lingering?: ReturnType<typeof setTimeout>;
  #resting?: Promise<void>;
  #lastChangeMs = Date.now();
  #isClosed = false;

  constructor(
    private readonly control: QuietBrowserControl,
    private readonly vault: SecretResolver | undefined,
    private readonly limits = LIMITS,
  ) {
    this.#kept = new Ring(limits.exchanges, limits.bytes);
    const offs = [
      control.onRequest((request) => this.#onRequest(request)),
      control.cdp.on("Page.frameNavigated", ({ frame }) => {
        const { id, parentId } = frame as { id: string; parentId?: string };
        if (parentId) return;
        this.#habits.delete(id);
        this.#timesInStep.clear();
      }),
      control.on("Page.navigatedWithinDocument", ({ frameId }) => {
        if (frameId === this.#mainFrame) this.#noteHabit(this.#mainFrame, "address");
      }),
      ...TALK.map((event) =>
        control.on(`Network.${event}`, () => {
          this.#hasTalked = true;
        }),
      ),
    ];
    for (const off of offs) control.onClose(off);
    this.downloads.follow(control);
  }

  /** Calls back whenever a request starts, gets its answer, is over, or was read. */
  readonly onChange = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };
  #changed(): void {
    this.#lastChangeMs = Date.now();
    for (const listener of this.#listeners) listener();
  }

  get #mainFrame(): string {
    return this.control.targets.active.mainFrameId ?? "";
  }

  // What the page does by itself

  /** Something done while nobody acts is a habit of the page, and so is what it does twice because of one step. */
  #noteHabit(frameId: string, what: string): void {
    const times = (this.#timesInStep.get(`${frameId} ${what}`) ?? 0) + 1;
    const isOfStep = this.#isInStep || Date.now() < this.#lateUntilMs;
    if (isOfStep) this.#timesInStep.set(`${frameId} ${what}`, times);
    if (isOfStep ? times < 2 : this.control.writers.paused) return;
    const habits = this.#habits.get(frameId) ?? new Set();
    if (this.#habits.size > MAX_HABITS) this.#habits.clear();
    if (habits.size < MAX_HABITS) this.#habits.set(frameId, habits.add(what));
  }
  isHabit({ habit, request }: Call): boolean {
    return habit !== undefined && this.#habits.get(request.frameId ?? "")?.has(habit) === true;
  }
  /** The page changes its own address, so a new one proves nothing. */
  get changesOwnAddress(): boolean {
    return this.#habits.get(this.#mainFrame)?.has("address") === true;
  }

  /** From now on requests may be the doing of a step, until `endStep`. */
  beginStep(): void {
    this.#isInStep = true;
    this.#hasTalked = false;
    this.#timesInStep.clear();
    this.#caused = [];
  }
  endStep(): void {
    if (this.#isInStep) this.#lateUntilMs = Date.now() + this.limits.lingerMs;
    this.#isInStep = false;
    const frame = this.#frame;
    this.#frame = undefined;
    if (!frame?.parent) return;
    // It may go away, and then nobody hears the end of these.
    for (const request of this.#open.keys()) if (request.tab === frame) this.#open.delete(request);
    const { sessionId } = frame;
    this.control.send("Network.disable", undefined, { sessionId }).catch(ignored("traffic: frame"));
  }
  /** A socket said something since the step began, so the page can do things that no request shows. */
  get hasTalked(): boolean {
    return this.#hasTalked;
  }
  /** Since the step began the page has asked nobody for anything, not even for a picture. */
  get isSilent(): boolean {
    return !this.#caused.length && !this.#hasTalked;
  }
  /** Requests that started since the step began. */
  get caused(): readonly Call[] {
    return this.#caused;
  }

  // Following requests

  #onRequest(request: PageRequest): void {
    if (request.answer || request.end) {
      const call = this.#open.get(request);
      if (!call) return;
      if (request.answer) this.#onAnswer(call, request.answer);
      if (request.end) this.#onEnd(call);
    } else if (
      [this.control.targets.active, this.#frame].includes(request.tab) &&
      !/^(?:data|blob):/.test(request.url)
    ) {
      this.#onStart(request);
    }
    this.#changed();
  }

  #onStart(request: PageRequest): void {
    const { type, headers = {}, frameId = "", method } = request;
    const place = shownUrl(request.url, this.left);
    const accept = Object.entries(headers).find(([name]) => name.toLowerCase() === "accept")?.[1] ?? "";
    const isApi = type === "xhr" || type === "fetch";
    const habit = isApi
      ? [method, place.origin, place.pathname, callerOf(request.initiator)].join(" ")
      : undefined;
    const isQuiet =
      QUIET_TYPES.has(type) ||
      STREAMING.test(accept) ||
      ICON_PATH.test(place.pathname) ||
      QUIET_PATH.test(place.pathname);
    if (habit) this.#noteHabit(frameId, habit);
    const call: Call = { ...place, request, habit, isApi, isQuiet };
    this.#open.set(request, call);
    if (this.#isInStep && this.#caused.push(call) > MAX_STEP_REQUESTS) this.#caused.shift();
  }

  #onAnswer(call: Call, { status, headers, mimeType = "" }: NonNullable<PageRequest["answer"]>): void {
    const contentType = shownHeaders(headers, this.left)["content-type"] ?? mimeType;
    if (STREAMING.test(contentType)) call.isQuiet = true;
    const isAsset = ASSET_TYPES.has(call.request.type) || ICON_PATH.test(call.pathname);
    if (/json/i.test(contentType) && !isAsset && status < 400) call.isApi = true;
  }

  #onEnd(call: Call): void {
    this.#open.delete(call.request);
    const { error, isRedirected } = call.request.end ?? {};
    if (!call.isApi || error || isRedirected || this.#isClosed || call.request.tab.parent) return;
    const reading = this.#read(call).catch(ignored("traffic: body"));
    this.#reads.add(reading);
    void reading.finally(() => {
      this.#reads.delete(reading);
      this.#changed();
    });
  }

  async #read({ request, isApi: _, isQuiet: __, habit: ___, ...place }: Call): Promise<void> {
    const { id: requestId, tab, method, type, headers = {}, answer, end, startedAtMs } = request;
    const ask = <T extends object>(what: string) =>
      this.control
        .send<T>(what, { requestId }, { sessionId: tab.sessionId })
        .catch(ignored(`traffic: ${what}`));
    const got = await ask<{ body: string; base64Encoded: boolean }>("Network.getResponseBody");
    const text = got?.base64Encoded ? Buffer.from(got.body, "base64").toString() : got?.body;
    const sent =
      request.postData ??
      (request.hasPostData && (await ask<{ postData: string }>("Network.getRequestPostData"))?.postData);
    const responseHeaders = shownHeaders(answer?.headers, this.left);
    const contentType = responseHeaders["content-type"] ?? answer?.mimeType ?? "application/octet-stream";
    const { json, body: responseBody } = readBody(text, MAX_TEXT_RESPONSE, this.left);
    if (!json && !/json/i.test(contentType) && type !== "xhr" && type !== "fetch") return;
    const status = answer?.status ?? 0;
    const exchange = {
      requestId,
      method,
      ...place,
      status,
      contentType,
      requestHeaders: shownHeaders(headers, this.left),
      responseHeaders,
      requestBody: readBody(sent || undefined, MAX_TEXT_REQUEST, this.left).body,
      responseBody,
      responseBytes: text ? Buffer.byteLength(text) : (end?.bytes ?? 0),
      durationMs: Math.max(0, Date.now() - startedAtMs),
      authRequired: status === 401 || status === 403 || Object.keys(headers).some((n) => CREDENTIALS.test(n)),
      capturedAtMs: Date.now(),
    };
    this.#keep(defined(exchange));
  }

  /** One exchange may be larger than all that fits. Then its bodies stay out. */
  #keep(exchange: CapturedApiExchange): void {
    const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "");
    const size = sizeOf(exchange);
    if (size <= this.limits.bytes) {
      this.#kept.push(exchange, size);
      return;
    }
    const cut = (body: unknown) => (body === undefined ? body : { __truncated: true, bytes: sizeOf(body) });
    const { requestBody, responseBody } = exchange;
    const rest = { ...exchange, requestBody: cut(requestBody), responseBody: cut(responseBody) };
    this.#kept.push(rest, sizeOf(rest));
  }

  /** The API answers since a cursor, and where the next look starts. */
  exchangesSince(cursor = 0): { exchanges: CapturedApiExchange[]; nextCursor: number; dropped: number } {
    const { items, ...rest } = this.#kept.since(cursor);
    return { exchanges: redactSecrets(items, this.vault), ...rest };
  }
  get cursor(): number {
    return this.#kept.total;
  }
  /** API requests nobody has the whole answer to yet. */
  openCalls(): Call[] {
    return [...this.#open.values()].filter(({ isApi }) => isApi);
  }

  // Waiting

  /** Until every answer that is in has been read. */
  async settleReads(timeoutMs = 500): Promise<void> {
    await until(() => (this.#reads.size ? Number.POSITIVE_INFINITY : 0), Date.now() + timeoutMs, [
      this.onChange,
    ]);
  }

  /** Until no API request is open. */
  async settleCalls(timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const isDone = await until(
      () => (this.openCalls().length && !this.#isClosed ? Number.POSITIVE_INFINITY : 0),
      deadline,
      [this.onChange],
    );
    await this.settleReads(isDone ? 400 : 150);
  }

  /** Until nothing was asked or answered for `idleMs`. */
  async settleAll(idleMs: number, timeoutMs: number): Promise<boolean> {
    const msLeft = () => {
      if (this.#isClosed) return 0;
      return this.#open.size ? Number.POSITIVE_INFINITY : idleMs - (Date.now() - this.#lastChangeMs);
    };
    const isIdle = await until(msLeft, Date.now() + timeoutMs, [this.onChange]);
    if (isIdle) await this.settleReads(300);
    return isIdle && !this.#isClosed;
  }

  // Chrome's reports cost the page time, so they are only on while somebody acts, and for a moment after that

  async watch(): Promise<void> {
    const { capability, targets } = this.control;
    clearTimeout(this.#lingering);
    await this.#resting;
    // Whoever acts next finds out by themselves that the browser is gone.
    if (capability !== "read" && !this.#isClosed)
      await targets.watch(targets.active).catch(ignored("traffic: watch"));
  }
  /** Follows a frame too, until the step is over. */
  async watchFrame(target: PageRequest["tab"]): Promise<void> {
    if (!target.parent) return;
    this.#frame = target;
    await this.control.targets.watch(target).catch(ignored("traffic: frame"));
  }

  /** Nobody acts any more. */
  rest(): void {
    clearTimeout(this.#lingering);
    // Another tab may be in front by then.
    const tab = this.control.targets.active;
    const stop = () => {
      this.#resting = this.#stopReports(tab);
    };
    if (!this.#isClosed) this.#lingering = setTimeout(stop, this.limits.lingerMs).unref();
  }
  async #stopReports(tab: PageRequest["tab"]): Promise<void> {
    const isBusy = [...this.#open.values()].some(({ isQuiet }) => !isQuiet);
    if (
      this.control.capability === "read" ||
      this.#isClosed ||
      isBusy ||
      this.#isInStep ||
      this.#reads.size ||
      this.downloads.isBusy
    )
      return;
    const { sessionId } = tab;
    await this.control.send("Network.disable", undefined, { sessionId }).catch(ignored("traffic: rest"));
    // Nobody will hear the end of the quiet ones.
    if (!tab.network)
      for (const request of this.#open.keys()) if (request.tab === tab) this.#open.delete(request);
  }

  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    clearTimeout(this.#lingering);
    this.downloads.close();
    this.#changed();
  }
}
