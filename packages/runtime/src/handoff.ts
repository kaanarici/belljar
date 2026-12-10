import {
  type BrowserControl,
  ControlAuthError,
  type HandoffDetection,
  type HandoffEvent,
  type HandoffKind,
  type HandoffReason,
  type HandoffState,
  type PortableSessionState,
  type SessionCookieState,
} from "@belljar/contracts";
import { buildDetectHandoffExpression, READ_PORTABLE_STORAGE_EXPR } from "@belljar/engine/internal";
import { type CdpSessionBridge, extractCdpBridge } from "./cdp-bridge.ts";

interface PageHandoffSignals {
  url: string;
  title: string;
  visibleTextLength?: number;
  challengeSignal: string | null;
  blockSignal?: string | null;
  authSignal: string | null;
}

const AKAMAI_SENSOR_COOKIES = new Set(["bm_sc", "bm_so", "_abck", "ak_bmsc"]);

function classifyChallengeKind(signal: string): HandoffKind {
  switch (signal) {
    case "datadome_interstitial":
      return "datadome_challenge";
    case "kasada_challenge":
    case "akamai_sensor_shell":
      return "challenge";
    case "turnstile_or_challenge_dom":
      return "cloudflare_challenge";
    case "hcaptcha_widget":
      return "hcaptcha";
    case "recaptcha_widget":
      return "recaptcha";
    default:
      return "challenge_interstitial";
  }
}

function hasKasadaHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === "x-kpsdk-ct" || lower === "x-kpsdk-cd") {
      return true;
    }
  }
  return false;
}

function resolveMainDocumentResponseHeaders(
  control: BrowserControl,
  bridge: CdpSessionBridge | null,
): Record<string, string> | undefined {
  const direct = control.getLastMainDocumentHeaders?.() ?? bridge?.getLastMainDocumentHeaders?.();
  if (direct && Object.keys(direct).length > 0) {
    return direct;
  }
  const receipts = control.networkReceipts?.();
  if (!receipts || receipts.length === 0) return undefined;
  for (let i = receipts.length - 1; i >= 0; i--) {
    const r = receipts[i];
    if (r?.resourceType === "document" && r.responseHeaders && Object.keys(r.responseHeaders).length > 0) {
      return r.responseHeaders;
    }
  }
  return undefined;
}

export async function detectHandoff(
  control: BrowserControl,
  lastHttpStatus?: number,
  bridge?: CdpSessionBridge | null,
): Promise<HandoffDetection> {
  const activeBridge = bridge === undefined ? extractCdpBridge(control) : bridge;
  const effectiveStatus =
    control.getLastMainDocumentStatus?.() ?? activeBridge?.getLastMainDocumentStatus?.() ?? lastHttpStatus;
  const signals = activeBridge
    ? await activeBridge.runReadOnlyProbe<PageHandoffSignals>({
        kind: "handoff_signals",
        ...(effectiveStatus !== undefined ? { httpStatus: effectiveStatus } : {}),
      })
    : await control.evaluateIsolated<PageHandoffSignals>(buildDetectHandoffExpression(effectiveStatus));

  if (signals.challengeSignal) {
    return {
      needed: true,
      kind: classifyChallengeKind(signals.challengeSignal),
      reason: "interactive_challenge",
      outcome: "interactive_challenge",
      signal: signals.challengeSignal,
      url: signals.url,
    };
  }

  // Classify Kasada (`x-kpsdk-ct` / `x-kpsdk-cd`) on HTTP 429/403 as `kasada_challenge` (`kind: "challenge"`)
  // BEFORE falling through to plain `rate_limited` or generic HTTP security block.
  if (effectiveStatus === 429 || effectiveStatus === 403) {
    const mainDocHeaders = resolveMainDocumentResponseHeaders(control, activeBridge);
    if (hasKasadaHeader(mainDocHeaders)) {
      return {
        needed: true,
        kind: "challenge",
        reason: "interactive_challenge",
        outcome: "interactive_challenge",
        signal: "kasada_challenge",
        url: signals.url,
      };
    }
  }

  // Catch silent HTTP 200 Akamai sensor shells even when bm_sc/bm_so/_abck are HttpOnly cookies
  // (strictly gated on 0 visible text so normal HTTP 200 pages with _abck + real text have 0 false positives).
  if (
    activeBridge &&
    signals.visibleTextLength === 0 &&
    (effectiveStatus === undefined || (effectiveStatus >= 200 && effectiveStatus < 300)) &&
    signals.url.startsWith("http")
  ) {
    try {
      const cookieRes = await activeBridge.send<{ cookies?: Array<{ name?: string }> }>(
        "Network.getCookies",
        { urls: [signals.url] },
      );
      const hasAkamaiCookie = (cookieRes.cookies ?? []).some(
        (c) => typeof c.name === "string" && AKAMAI_SENSOR_COOKIES.has(c.name.toLowerCase()),
      );
      if (hasAkamaiCookie) {
        return {
          needed: true,
          kind: "challenge",
          reason: "interactive_challenge",
          outcome: "interactive_challenge",
          signal: "akamai_sensor_shell",
          url: signals.url,
        };
      }
    } catch {
      // ignore cookie inspection failure on restricted bridges
    }
  }

  if (signals.blockSignal) {
    const isRateLimit = effectiveStatus === 429 || signals.blockSignal === "http_rate_limit_block";
    return {
      needed: true,
      kind: isRateLimit ? "rate_limited" : "http_security_block",
      reason: "security_block",
      outcome: "source_blocked",
      signal: signals.blockSignal,
      url: signals.url,
    };
  }

  if (signals.authSignal || effectiveStatus === 401) {
    return {
      needed: true,
      kind: "auth_required",
      reason: "auth_required",
      outcome: "source_blocked",
      signal: signals.authSignal ?? `http_${effectiveStatus}`,
      url: signals.url,
    };
  }

  if (effectiveStatus === 403 || effectiveStatus === 429) {
    return {
      needed: true,
      kind: effectiveStatus === 429 ? "rate_limited" : "http_security_block",
      reason: "security_block",
      outcome: "source_blocked",
      signal: `http_${effectiveStatus}`,
      url: signals.url,
    };
  }

  return { needed: false, url: signals.url };
}

export class HandoffController {
  private readonly control: BrowserControl;
  private readonly bridge: CdpSessionBridge | null;
  private _state: HandoffState = "active";
  private readonly _events: HandoffEvent[] = [];

  constructor(control: BrowserControl, bridge: CdpSessionBridge | null) {
    this.control = control;
    this.bridge = bridge;
  }

  get state(): HandoffState {
    return this._state;
  }

  /**
   * Returns sanitized handoff lifecycle events (counts only — NEVER secret cookie/storage values).
   */
  events(): HandoffEvent[] {
    return [...this._events];
  }

  async detect(lastHttpStatus?: number): Promise<HandoffDetection> {
    return detectHandoff(this.control, lastHttpStatus, this.bridge);
  }

  async exportState(): Promise<PortableSessionState> {
    const pageInfo = this.bridge
      ? await this.bridge.runReadOnlyProbe<{
          url: string;
          origin: string;
          localStorage: Record<string, string>;
          sessionStorage: Record<string, string>;
          documentCookie: string;
        }>({ kind: "portable_storage" })
      : await this.control.evaluateIsolated<{
          url: string;
          origin: string;
          localStorage: Record<string, string>;
          sessionStorage: Record<string, string>;
          documentCookie: string;
        }>(READ_PORTABLE_STORAGE_EXPR);

    let cookies: SessionCookieState[] = [];
    if (this.bridge) {
      const res = await this.bridge.send<{
        cookies?: Array<{
          name: string;
          value: string;
          domain: string;
          path: string;
          expires?: number;
          httpOnly?: boolean;
          secure?: boolean;
          sameSite?: "Strict" | "Lax" | "None";
        }>;
      }>("Network.getCookies", { urls: pageInfo.url.startsWith("http") ? [pageInfo.url] : [] });
      cookies = (res.cookies ?? []).map((c) => ({
        name: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path,
        ...(c.expires !== undefined ? { expires: c.expires } : {}),
        ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
        ...(c.secure !== undefined ? { secure: c.secure } : {}),
        ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
      }));
    } else if (pageInfo.documentCookie) {
      const host = new URL(pageInfo.url).hostname;
      cookies = pageInfo.documentCookie
        .split(";")
        .map((part) => part.trim())
        .filter(Boolean)
        .map((pair) => {
          const eq = pair.indexOf("=");
          const name = eq === -1 ? pair : pair.slice(0, eq);
          const value = eq === -1 ? "" : pair.slice(eq + 1);
          return { name, value, domain: host, path: "/" };
        });
    }

    return {
      origin: pageInfo.origin,
      url: pageInfo.url,
      exportedAtMs: Date.now(),
      cookies,
      localStorage: pageInfo.localStorage,
      sessionStorage: pageInfo.sessionStorage,
    };
  }

  async importState(state: PortableSessionState): Promise<void> {
    if (this.bridge) {
      this.bridge.assertMutation("importState");
    } else if (this.control.role === "observer") {
      throw new ControlAuthError(
        "observer_mutation_forbidden",
        this.control.leaseId,
        'observer role cannot execute "importState"',
      );
    } else if (this.control.capability === "read") {
      throw new ControlAuthError(
        "capability_exceeded",
        this.control.leaseId,
        'read-only capability cannot execute "importState"',
      );
    }

    if (this.bridge && state.cookies.length > 0) {
      await this.bridge.send("Network.setCookies", {
        cookies: state.cookies.map((c) => ({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          ...(c.expires !== undefined && c.expires > 0 ? { expires: c.expires } : {}),
          ...(c.httpOnly !== undefined ? { httpOnly: c.httpOnly } : {}),
          ...(c.secure !== undefined ? { secure: c.secure } : {}),
          ...(c.sameSite !== undefined ? { sameSite: c.sameSite } : {}),
        })),
      });
    }

    const lsJson = JSON.stringify(state.localStorage);
    const ssJson = JSON.stringify(state.sessionStorage);
    await this.control.evaluateIsolated(`(() => {
      try {
        const ls = ${lsJson};
        for (const [k, v] of Object.entries(ls)) window.localStorage.setItem(k, String(v));
      } catch {}
      try {
        const ss = ${ssJson};
        for (const [k, v] of Object.entries(ss)) window.sessionStorage.setItem(k, String(v));
      } catch {}
      return true;
    })()`);
  }

  /**
   * Pauses automation for live human intervention (e.g., challenge or login) and returns
   * portable cookies/storage strictly to the caller (never written into traces/receipts).
   */
  async pause(reason: HandoffReason = "manual"): Promise<{
    state: HandoffState;
    sessionState: PortableSessionState;
  }> {
    if (this._state === "paused_for_human") {
      const sessionState = await this.exportState();
      return { state: this._state, sessionState };
    }
    const sessionState = await this.exportState();
    this._state = "paused_for_human";
    this._events.push({
      state: "paused_for_human",
      reason,
      atMs: Date.now(),
      url: sessionState.url,
      cookieCount: sessionState.cookies.length,
      localStorageKeys: Object.keys(sessionState.localStorage).length,
      sessionStorageKeys: Object.keys(sessionState.sessionStorage).length,
    });
    return { state: this._state, sessionState };
  }

  /**
   * Resumes automation after human handoff, optionally importing updated cookies/storage.
   */
  async resume(updatedState?: PortableSessionState): Promise<{ state: HandoffState }> {
    if (this._state !== "paused_for_human") {
      throw new Error(`Cannot resume handoff from state "${this._state}"`);
    }
    if (updatedState) {
      await this.importState(updatedState);
    }
    const currentUrl = this.bridge
      ? (await this.bridge.runReadOnlyProbe<{ url: string; title: string }>({ kind: "page_location" })).url
      : await this.control.evaluateIsolated<string>("location.href");
    this._state = "resumed";
    this._events.push({
      state: "resumed",
      atMs: Date.now(),
      url: currentUrl,
      cookieCount: updatedState?.cookies.length ?? 0,
      localStorageKeys: updatedState ? Object.keys(updatedState.localStorage).length : 0,
      sessionStorageKeys: updatedState ? Object.keys(updatedState.sessionStorage).length : 0,
    });
    this._state = "active";
    return { state: "resumed" };
  }
}
