// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Signs that a person has to take over: a challenge, a block, or a page to sign in on.

const CHALLENGE_WORDS =
  /just a moment|attention required|checking your browser|security check|verify you are human|are you a robot|human verification|bot verification|captcha/i;

export interface PageHandoffSignals {
  readonly url: string;
  readonly title: string;
  readonly visibleTextLength: number;
  readonly challengeSignal: string | null;
  readonly blockSignal: string | null;
  readonly authSignal: string | null;
}

/** `httpStatus`: what the page was answered with, if anybody knows. */
export function handoffSignals(httpStatus: number | null): PageHandoffSignals {
  const title = (document.title || "").trim();
  const bodyText = (document.body?.innerText || "").slice(0, 4000).toLowerCase();
  const trimmedBodyText = bodyText.trim();

  let challengeSignal: string | null = null;
  const dataDomeFrameEl = document.querySelector(
    'iframe[src*="captcha-delivery.com"], iframe[src*="datadome"]',
  );
  const dataDomeMarkerEl = document.querySelector('[id*="datadome"], [class*="datadome"]');
  const scriptMatches = (address: RegExp, words: RegExp) =>
    [...(document.scripts || [])].some(
      (script) =>
        address.test(script.getAttribute("src") || script.src || "") || words.test(script.textContent || ""),
    );
  const htmlMatches = (pattern: RegExp, limit: number) =>
    pattern.test((document.documentElement?.innerHTML || "").slice(0, limit));
  const hasDataDomeScriptInterstitial =
    !dataDomeFrameEl &&
    trimmedBodyText.length < 500 &&
    (scriptMatches(
      /captcha-delivery\.com|\bdatadome\b|(?:^|\/)dd\.js(?:$|\?)/i,
      /captcha-delivery\.com|window\.dd\s*=|\bdatadome\b|geo\.captcha-delivery\.com/i,
    ) ||
      (trimmedBodyText.length === 0 &&
        htmlMatches(/captcha-delivery\.com|\bdatadome\b|(?:^|["'/])dd\.js(?:$|[?"'])/i, 8000)));

  const hasChallengeTitleOrHeading =
    CHALLENGE_WORDS.test(title) ||
    [...document.querySelectorAll("h1, h2")].some((heading) =>
      CHALLENGE_WORDS.test((heading.textContent || "").trim()),
    );

  /** The widget guards the page, and is not one of the small ones that sit in a form or a footer. */
  const isChallengeGateWidget = (widget: Element): boolean => {
    if (trimmedBodyText.length < 1200 || hasChallengeTitleOrHeading) return true;
    if (widget.closest("footer")) return false;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    let at: Element | null = widget;
    for (; at && at !== document.body && at !== document.documentElement; at = at.parentElement) {
      const { display, visibility, opacity, position } = window.getComputedStyle(at);
      if (display === "none" || visibility === "hidden" || Number(opacity || "1") <= 0) return false;
      const isOverlay =
        position === "fixed" ||
        at.getAttribute("role") === "dialog" ||
        at.getAttribute("aria-modal") === "true";
      if (!isOverlay) continue;
      const { width, height } = at.getBoundingClientRect();
      if (width >= vw * 0.5 && height >= vh * 0.5) return true;
    }
    return false;
  };

  const explicitChallengeEl = document.querySelector(
    "[data-belljar-challenge], #challenge-running, #challenge-form",
  );
  const turnstileEl = document.querySelector(".cf-turnstile");
  const hcaptchaEl = document.querySelector('.h-captcha, iframe[src*="hcaptcha.com"]');
  const recaptchaEl = document.querySelector('.g-recaptcha, iframe[src*="recaptcha"]');

  const hasKasadaScriptMarker =
    (httpStatus === 429 || httpStatus === 403) &&
    (scriptMatches(
      /(?:\/149e9513-01fa-4fb0-aad4-566afd725d1b\/|\bips\.js\b|kpsdk)/i,
      /(?:window\.KPSDK|x-kpsdk-ct|x-kpsdk-cd|149e9513-01fa-4fb0-aad4-566afd725d1b)/i,
    ) ||
      (trimmedBodyText.length < 1500 &&
        htmlMatches(
          /(?:149e9513-01fa-4fb0-aad4-566afd725d1b|\bips\.js\b|window\.KPSDK|x-kpsdk-ct|x-kpsdk-cd)/i,
          8000,
        )));

  const hasAkamaiSilentSensorShell =
    trimmedBodyText.length === 0 &&
    (httpStatus === null || (httpStatus >= 200 && httpStatus < 300)) &&
    (/\b(?:bm_sc|bm_so|_abck|ak_bmsc)=/i.test(document.cookie || "") ||
      scriptMatches(
        /(?:\/_sec\/|\/akam\/|bazadebezolkohpepadr)/i,
        /(?:\/_sec\/|\/akam\/|bazadebezolkohpepadr|\bbmak\.)/i,
      ) ||
      htmlMatches(/(?:\/_sec\/|\/akam\/|bazadebezolkohpepadr|\bbmak\.)/i, 12000));

  if (
    (dataDomeFrameEl && (isChallengeGateWidget(dataDomeFrameEl) || trimmedBodyText.length < 1500)) ||
    (dataDomeMarkerEl && isChallengeGateWidget(dataDomeMarkerEl)) ||
    hasDataDomeScriptInterstitial
  ) {
    challengeSignal = "datadome_interstitial";
  } else if (hasKasadaScriptMarker) {
    challengeSignal = "kasada_challenge";
  } else if (explicitChallengeEl || (turnstileEl && isChallengeGateWidget(turnstileEl))) {
    challengeSignal = "turnstile_or_challenge_dom";
  } else if (hcaptchaEl && isChallengeGateWidget(hcaptchaEl)) {
    challengeSignal = "hcaptcha_widget";
  } else if (recaptchaEl && isChallengeGateWidget(recaptchaEl)) {
    challengeSignal = "recaptcha_widget";
  } else if (
    /just a moment|attention required|checking your browser/i.test(title) ||
    (trimmedBodyText.length < 2000 &&
      (bodyText.includes("verify you are human") || bodyText.includes("complete the security check")))
  ) {
    challengeSignal = "challenge_interstitial_text";
  } else if (hasAkamaiSilentSensorShell) {
    challengeSignal = "akamai_sensor_shell";
  }

  const isAkamaiStatusOrShort = httpStatus === 403 || trimmedBodyText.length < 1500;
  const hasAkamaiReference =
    /reference\s*#\s*18\./i.test(bodyText) || /\b0\.[0-9a-f]{6,}\.\d{9,}\.[0-9a-f]{4,}\b/i.test(bodyText);
  const hasAkamaiAccessDenied =
    (bodyText.includes("access denied") &&
      (hasAkamaiReference || bodyText.includes("errors.edgesuite.net") || bodyText.includes("akamai"))) ||
    (/^access denied\b/i.test(title) && (hasAkamaiReference || httpStatus === 403));
  const hasAkamaiErrorPage =
    /^error page\b|\berror page\s*\|/i.test(title) &&
    (hasAkamaiReference || bodyText.includes("something went wrong on our end") || httpStatus === 403);

  let blockSignal: string | null = null;
  if (document.querySelector("[data-belljar-security-block]")) {
    blockSignal = "security_block_marker";
  } else if (
    isAkamaiStatusOrShort &&
    (hasAkamaiAccessDenied ||
      hasAkamaiErrorPage ||
      (hasAkamaiReference && (httpStatus === 403 || trimmedBodyText.length < 1000)))
  ) {
    blockSignal = "akamai_block";
  } else if (
    bodyText.includes("blocked by network security") ||
    bodyText.includes("you've been blocked") ||
    bodyText.includes("you have been blocked") ||
    bodyText.includes("sorry, you have been blocked") ||
    (trimmedBodyText.length < 2500 &&
      (bodyText.includes("access denied") ||
        bodyText.includes("request blocked") ||
        bodyText.includes("forbidden by security") ||
        /access denied|request blocked|403 forbidden/i.test(title)))
  ) {
    blockSignal = "waf_or_network_security_block";
  } else if (
    trimmedBodyText.length < 2500 &&
    (bodyText.includes("too many requests") ||
      bodyText.includes("rate limit exceeded") ||
      /too many requests|429|wikimedia error/i.test(title))
  ) {
    blockSignal = "http_rate_limit_block";
  }

  let authSignal: string | null = null;
  if (document.querySelector("[data-belljar-auth-wall]")) {
    authSignal = "auth_wall_marker";
  } else if (
    document.querySelector('input[type="password"]') &&
    (/sign in|log in|login|authenticate/i.test(title) ||
      /\/(login|signin|auth|sso)(\/|$|\?)/i.test(location.pathname))
  ) {
    authSignal = "password_login_form";
  }

  return {
    url: location.href,
    title,
    visibleTextLength: trimmedBodyText.length,
    challengeSignal,
    blockSignal,
    authSignal,
  };
}
