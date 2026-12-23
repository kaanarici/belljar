// SPDX-License-Identifier: Apache-2.0
// Looks at requests before they leave the browser: for secrets on their way to the wrong place, writes from a
// read-only session, things nobody wants loaded, and whatever the session's own hook decides.
import type * as Contracts from "@belljar/contracts";
import { ignored, READ_ONLY_EGRESS_BLOCKED, READ_ONLY_EGRESS_METHODS } from "@belljar/contracts";
import type { Params, QuietCdpClient } from "./cdp.ts";
import { leavesSite, parseTargetUrl, resolveAndValidateTarget } from "./egress.ts";
import { type RequestLog, resourceTypeOf, type SentRequest } from "./request-log.ts";
import { SentHeaders } from "./sent-headers.ts";
import type { ControlOptions, Rules, Target, Targets } from "./targets.ts";

export const EVERY_REQUEST = ["http://*", "https://*"].map((urlPattern) => ({
  urlPattern,
  requestStage: "Request",
}));
/**
 * Fetch never pauses a WebSocket, and Chrome (158) ignores `Network.setBlockedURLs` and an added CSP for them.
 * Being offline for their address does keep them from connecting.
 */
const SOCKET = { latency: 0, downloadThroughput: -1, uploadThroughput: -1 };
const NO_SOCKETS = ["ws://*:*/*", "wss://*:*/*"].map((urlPattern) => ({
  ...SOCKET,
  urlPattern,
  offline: true,
}));
/** Routing, framing and proxy credentials are not a hook's to set. */
const FORBIDDEN_HEADER =
  /^(?::.*|host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|proxy-.*)$/i;

interface HeaderEntry {
  readonly name: string;
  readonly value: string;
}
interface Paused {
  readonly requestId: string;
  readonly networkId?: string;
  readonly frameId?: string;
  readonly resourceType: string;
  readonly request: SentRequest & { readonly postDataEntries?: readonly { readonly bytes?: string }[] };
  /** These come once the answer is there. */
  readonly responseStatusCode?: number;
  readonly responseHeaders?: readonly HeaderEntry[];
  readonly responseErrorReason?: string;
}
/** How to go on: the CDP command that ends the pause. */
type Verdict = readonly [method: string, params?: object];

const GO: Verdict = ["Fetch.continueRequest"];
const allowed = (headers: Record<string, string> = {}): HeaderEntry[] =>
  Object.entries(headers)
    .filter(([name]) => !FORBIDDEN_HEADER.test(name))
    .map(([name, value]) => ({ name, value: String(value) }));

export class RequestGate {
  hook: Contracts.RequestHookHandler | null = null;
  readonly #sent = new SentHeaders();

  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly targets: Targets,
    private readonly log: RequestLog,
    private readonly options: ControlOptions,
  ) {}

  /** Nothing may leave unseen: the session only reads, or has secrets. */
  get #isGuarding(): boolean {
    return Boolean(this.options.egressPolicy.readOnly || this.options.secretVault?.size);
  }

  /** What every tab, frame and worker has to pause for us. */
  rules(): Rules {
    const { egressPolicy, secretVault } = this.options;
    const { readOnly, stripResourceTypes = [], followOffsiteRedirects } = egressPolicy;
    const areVital = this.#isGuarding || this.hook !== null;
    // Sockets cannot be looked into, so they only go where every secret may go.
    const open = readOnly ? [] : (secretVault?.sharedOrigins() ?? []);
    return {
      areVital,
      fetch: [
        ...stripResourceTypes.map((type) => ({
          resourceType: type.charAt(0).toUpperCase() + type.slice(1),
          requestStage: "Request",
        })),
        ...(followOffsiteRedirects === false ? [{ urlPattern: "https://*", requestStage: "Response" }] : []),
        ...(areVital ? EVERY_REQUEST : []),
      ],
      sockets: this.#isGuarding
        ? [
            ...open.map((origin) => ({ ...SOCKET, urlPattern: `${origin.replace("http", "ws")}/*` })),
            ...NO_SOCKETS,
          ]
        : [],
    };
  }

  follow(): (() => void)[] {
    const { secretVault } = this.options;
    const on = (method: string, handler: (params: Params, sessionId: string) => void) =>
      this.cdp.on(method, (params, sessionId = "") => {
        if (this.targets.get(sessionId)) handler(params, sessionId);
      });
    const drop = ({ requestId }: Params) => this.#sent.drop(String(requestId));
    return [
      // Of the browser itself, which pauses for every tab, frame and worker.
      this.cdp.on("Fetch.requestPaused", (params, sessionId) => {
        if (sessionId === undefined) this.#handle(params as unknown as Paused).catch(ignored("gate"));
      }),
      on("Network.requestWillBeSent", (params, sessionId) => {
        const { url } = params.request as SentRequest;
        if (url.startsWith("https:") && secretVault?.guards(url)) this.#sent.add(sessionId, params);
      }),
      on("Network.loadingFinished", drop),
      on("Network.loadingFailed", drop),
      on("Page.frameNavigated", ({ frame }, sessionId) => {
        if (!(frame as { parentId?: string }).parentId) this.#sent.leave(sessionId);
      }),
      this.cdp.on("Target.detachedFromTarget", ({ sessionId }) => this.#sent.leave(String(sessionId))),
    ];
  }

  /** The receipt of a tab or worker that was closed because the rules do not reach it. */
  noteClosed({ type, id = "", url = "" }: Target): void {
    const isTab = type === "page";
    const request = { url: url || "about:blank", method: "GET" };
    const reason = `${isTab ? "new_tab" : type}_closed`;
    this.log.refuse({ requestId: id, request }, reason, { resourceType: isTab ? "document" : "other" });
  }

  async #handle(paused: Paused): Promise<void> {
    const { requestId } = paused;
    const send = (method: string, params?: object) => this.cdp.send(method, { requestId, ...params });
    try {
      const [method, params] = await this.#judge(paused);
      await send(method, params);
    } catch (error) {
      ignored("gate")(error);
      // Whatever went wrong, it does not leave, and it does not hang either.
      await send("Fetch.failRequest", { errorReason: "BlockedByClient" });
    }
  }

  async #judge(paused: Paused): Promise<Verdict> {
    const { request, resourceType, responseStatusCode: status, responseErrorReason: errorReason } = paused;
    if (errorReason) return ["Fetch.failRequest", { errorReason }];
    if (status !== undefined) return this.#judgeRedirect(paused, status);
    const refuse = (reason: string, how = "BlockedByClient"): Verdict => {
      this.log.refuse(paused, reason, { resourceType });
      return ["Fetch.failRequest", { errorReason: how }];
    };
    // A service worker may answer for the page, and its sockets cannot be refused before it runs. Without its script
    // it never does, and the page goes on without it.
    const isWorker = ({ id, type, url }: Target) =>
      id === paused.frameId && type === "service_worker" && url === request.url;
    if (this.#isGuarding && this.targets.find(isWorker)) return refuse("service_worker_refused");
    const exfil = await this.#findSecret(paused);
    if (exfil) {
      const isUnread = exfil.encoding === "unscannable";
      const reason = isUnread ? `exfiltration_unscannable_${exfil.location}` : "exfiltration_blocked";
      const refused = refuse(reason, "AccessDenied");
      this.options.onExfilAttempt?.(exfil);
      return refused;
    }
    const { egressPolicy, broker } = this.options;
    if (egressPolicy.readOnly && !READ_ONLY_EGRESS_METHODS.has(request.method.toUpperCase()))
      return refuse(READ_ONLY_EGRESS_BLOCKED, "AccessDenied");
    const type = resourceTypeOf(resourceType);
    if ((egressPolicy.stripResourceTypes as readonly string[] | undefined)?.includes(type)) {
      if (type === "image" || type === "media" || type === "font") broker.recordExternalStripped(type);
      return refuse("asset_stripped");
    }
    const parsed = parseTargetUrl(request.url);
    if (!parsed || !this.hook) return GO;
    // The hook never sees, and so can never let through, what the policy refuses.
    const checked = await resolveAndValidateTarget(parsed, egressPolicy, parsed.protocol === "https:");
    if (!checked.allowed) return refuse(checked.reason);
    return this.#askHook(this.hook, request, type, refuse);
  }

  async #askHook(
    hook: Contracts.RequestHookHandler,
    { url, method, headers }: SentRequest,
    resourceType: Contracts.ResourceType,
    refuse: (reason: string) => Verdict,
  ): Promise<Verdict> {
    const asked = async () => hook({ url, method, resourceType, headers: { ...headers } });
    const decision = await asked().catch(() => ({ kind: "block", reason: "hook_error" }) as const);
    switch (decision.kind) {
      case "continue":
        return GO;
      case "setHeaders": {
        const added = allowed(decision.headers);
        const isReplaced = (name: string) =>
          added.some((one) => one.name.toLowerCase() === name.toLowerCase());
        const kept = Object.entries(headers ?? {}).flatMap(([name, value]) =>
          isReplaced(name) ? [] : [{ name, value }],
        );
        return ["Fetch.continueRequest", { headers: [...kept, ...added] }];
      }
      case "block":
        return refuse(decision.reason ? `hook_blocked: ${decision.reason}` : "hook_blocked");
      case "fulfill": {
        const { status: responseCode, headers: responseHeaders, body = "" } = decision;
        if (!Number.isInteger(responseCode) || responseCode < 100 || responseCode > 599)
          return refuse("hook_invalid_fulfill_status");
        const answer = Buffer.from(body as Uint8Array).toString("base64");
        return [
          "Fetch.fulfillRequest",
          { responseCode, responseHeaders: allowed(responseHeaders), body: answer },
        ];
      }
      default:
        return refuse("hook_invalid_decision");
    }
  }

  /** The secret a request would carry to a place it is not for. What cannot be read in full counts as one. */
  async #findSecret({ request, networkId }: Paused): Promise<Contracts.ExfilAttemptEvent | null> {
    const { secretVault: vault } = this.options;
    const { url, postDataEntries: entries = [], postData, hasPostData } = request;
    if (!vault?.guards(url)) return null;
    let { headers = {} } = request;
    if (url.startsWith("https:")) {
      // Chrome leaves bytes out of the headers it reports here.
      let exact = this.#sent.take(networkId ?? "", url);
      const hidden = exact ? null : vault.hiddenCopy(url, headers);
      if (hidden && networkId) exact = await this.#sent.wait(networkId, url);
      if (hidden && !exact) return hidden;
      headers = { ...headers, ...exact };
    }
    const body = entries.length
      ? Buffer.concat(entries.map(({ bytes = "" }) => Buffer.from(bytes, "base64")))
      : postData;
    const found = await vault.inspectInTurns({ url, headers, body });
    // An entry without its bytes is a file or a blob.
    const isUnread =
      (hasPostData && body === undefined) || entries.some(({ bytes }) => typeof bytes !== "string");
    return found ?? (isUnread ? vault.unscannableBody(url) : null);
  }

  /** Keeps a page on its origin when the policy says so. Plain HTTP goes through the proxy, which does the same. */
  #judgeRedirect(paused: Paused, status: number): Verdict {
    const { request, resourceType, responseHeaders: entries = [] } = paused;
    const headers = Object.fromEntries(entries.map(({ name, value }) => [name.toLowerCase(), value]));
    const { location } = headers;
    const isRedirect = status >= 300 && status < 400 && location !== undefined;
    if (this.options.egressPolicy.followOffsiteRedirects !== false || !isRedirect)
      return ["Fetch.continueResponse"];
    const next = parseTargetUrl(URL.parse(location, request.url)?.href ?? "");
    const from = parseTargetUrl(request.url);
    if (next && from && !leavesSite(from, next)) return ["Fetch.continueResponse"];
    const reason = next ? "offsite_redirect_blocked" : "offsite_redirect_invalid";
    this.log.refuse(paused, reason, { resourceType, status: 403, responseHeaders: headers });
    return ["Fetch.failRequest", { errorReason: "BlockedByClient" }];
  }
}
