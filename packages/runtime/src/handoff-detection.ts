// SPDX-License-Identifier: Apache-2.0
// Whether a page needs a person: a challenge, a block or a login.

import type { HandoffDetection, HandoffKind } from "@belljar/contracts";
import { ignored } from "@belljar/contracts";
import type { QuietBrowserControl } from "@belljar/engine";
import { PAGE_FACTS } from "@belljar/engine/internal";

interface Signals {
  readonly url: string;
  readonly visibleTextLength: number;
  readonly challengeSignal: string | null;
  readonly blockSignal: string | null;
  readonly authSignal: string | null;
}

const AKAMAI_COOKIES = new Set(["bm_sc", "bm_so", "_abck", "ak_bmsc"]);
const CHALLENGES = new Map<string, HandoffKind>([
  ["datadome_interstitial", "datadome_challenge"],
  ["kasada_challenge", "challenge"],
  ["akamai_sensor_shell", "challenge"],
  ["turnstile_or_challenge_dom", "cloudflare_challenge"],
  ["hcaptcha_widget", "hcaptcha"],
  ["recaptcha_widget", "recaptcha"],
]);

/** Akamai answers 200 with an empty page that only runs its script. The cookies are the only other sign. */
async function isAkamaiShell(
  control: QuietBrowserControl,
  { url, visibleTextLength }: Signals,
  status = 200,
): Promise<boolean> {
  if (visibleTextLength > 0 || status < 200 || status >= 300 || !url.startsWith("http")) return false;
  const reply = await control
    .send<{ cookies: { name: string }[] }>("Network.getCookies", { urls: [url] })
    .catch(ignored("handoff: cookies"));
  return reply?.cookies.some(({ name }) => AKAMAI_COOKIES.has(name.toLowerCase())) === true;
}

export async function detectHandoff(control: QuietBrowserControl): Promise<HandoffDetection> {
  const { status, headers = {} } = control.targets.active;
  const signals = await control.call<Signals>(PAGE_FACTS, "handoffSignals", status ?? null);
  const { url, challengeSignal, blockSignal, authSignal } = signals;
  const isLimited = status === 429;
  const isKasada =
    (isLimited || status === 403) && Object.keys(headers).some((name) => /^x-kpsdk-c[td]$/i.test(name));
  const challenge =
    challengeSignal ||
    (isKasada && "kasada_challenge") ||
    ((await isAkamaiShell(control, signals, status)) && "akamai_sensor_shell");
  if (challenge) {
    const kind = CHALLENGES.get(challenge) ?? "challenge_interstitial";
    const reason = "interactive_challenge";
    return { needed: true, kind, reason, outcome: reason, signal: challenge, url };
  }
  const found = { needed: true, outcome: "source_blocked", url } as const;
  if (blockSignal || (!authSignal && (isLimited || status === 403))) {
    const kind =
      isLimited || blockSignal === "http_rate_limit_block" ? "rate_limited" : "http_security_block";
    return { ...found, kind, reason: "security_block", signal: blockSignal ?? `http_${status}` };
  }
  if (authSignal || status === 401)
    return {
      ...found,
      kind: "auth_required",
      reason: "auth_required",
      signal: authSignal ?? `http_${status}`,
    };
  return { needed: false, url };
}
