import { debuglog } from "node:util";
// SPDX-License-Identifier: Apache-2.0
import type { BrowserControl, HandoffDetection, HandoffKind } from "@belljar/contracts";
import { buildDetectHandoffExpression } from "@belljar/engine/internal";
import { type CdpSessionBridge, extractCdpBridge } from "./cdp-bridge.ts";

interface PageHandoffSignals {
  url: string;
  title: string;
  visibleTextLength?: number;
  challengeSignal: string | null;
  blockSignal?: string | null;
  authSignal: string | null;
}

export interface PortableStorageProbe {
  url: string;
  origin: string;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
  documentCookie: string;
}

const AKAMAI_SENSOR_COOKIES = new Set(["bm_sc", "bm_so", "_abck", "ak_bmsc"]);

const CHALLENGE_KINDS = new Map<string, HandoffKind>([
  ["datadome_interstitial", "datadome_challenge"],
  ["kasada_challenge", "challenge"],
  ["akamai_sensor_shell", "challenge"],
  ["turnstile_or_challenge_dom", "cloudflare_challenge"],
  ["hcaptcha_widget", "hcaptcha"],
  ["recaptcha_widget", "recaptcha"],
]);

function hasKasadaHeader(headers?: Record<string, string>): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => /^x-kpsdk-c[td]$/i.test(key));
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
      kind: CHALLENGE_KINDS.get(signals.challengeSignal) ?? "challenge_interstitial",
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

      debuglog("belljar")("handoff-detection: Optional handoff signal unavailable");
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
