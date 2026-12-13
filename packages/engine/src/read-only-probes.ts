import type { ExtractFieldSpec, SnapshotOptions } from "@belljar/contracts";
import { buildSnapshotExpression, ISOLATED_PRISTINE_DOM_HELPERS, type RefScope } from "./dom-snapshot.ts";

/**
 * Fixed DOM probes a read-only control may run. `selector_exists` and `extract` resolve selectors
 * through the pinned ref table of `scope` and answer `RefProbeResult`; `snapshot` always writes the
 * separate read-only ref table so it can never clobber the owner's refs.
 */
export type ReadOnlyDomProbe =
  | { kind: "page_location" }
  | { kind: "handoff_signals"; httpStatus?: number }
  | { kind: "portable_storage" }
  | { kind: "portable_indexeddb" }
  | { kind: "selector_exists"; selector: string; scope: RefScope }
  | { kind: "text_includes"; text: string }
  | {
      kind: "extract";
      scope: RefScope;
      schema?: Record<string, ExtractFieldSpec>;
      selector?: string;
      all?: boolean;
    }
  | { kind: "snapshot"; options?: SnapshotOptions };

const CHALLENGE_MARKERS = `  let challengeSignal = null;
  const isDataDomeScriptSrc = (src) =>
    /captcha-delivery\\.com|\\bdatadome\\b|(?:^|\\/)dd\\.js(?:$|\\?)/i.test(src || "");
  const dataDomeFrameEl = document.querySelector(
    'iframe[src*="captcha-delivery.com"], iframe[src*="datadome"]',
  );
  const dataDomeMarkerEl = document.querySelector('[id*="datadome"], [class*="datadome"]');
  let hasDataDomeScriptInterstitial = false;
  if (!dataDomeFrameEl && trimmedBodyText.length < 500) {
    const scripts = document.scripts || [];
    for (let i = 0; i < scripts.length; i++) {
      const s = scripts[i];
      const src = (s && (s.getAttribute("src") || s.src)) || "";
      const txt = (s && s.textContent) || "";
      if (
        isDataDomeScriptSrc(src) ||
        /captcha-delivery\\.com|window\\.dd\\s*=|\\bdatadome\\b|geo\\.captcha-delivery\\.com/i.test(txt)
      ) {
        hasDataDomeScriptInterstitial = true;
        break;
      }
    }
    if (!hasDataDomeScriptInterstitial && trimmedBodyText.length === 0) {
      const htmlSnippet = ((document.documentElement && document.documentElement.innerHTML) || "").slice(0, 8000);
      if (/captcha-delivery\\.com|\\bdatadome\\b|(?:^|["'\\/])dd\\.js(?:$|[?"'])/i.test(htmlSnippet)) {
        hasDataDomeScriptInterstitial = true;
      }
    }
  }

  const hasChallengeTitleOrHeading = (() => {
    const pat = /just a moment|attention required|checking your browser|security check|verify you are human|are you a robot|human verification|bot verification|captcha/i;
    if (pat.test(title)) return true;
    const headings = document.querySelectorAll("h1, h2");
    for (let i = 0; i < headings.length; i++) {
      if (pat.test((headings[i].textContent || "").trim())) return true;
    }
    return false;
  })();

  const isChallengeGateWidget = (el) => {
    if (!el) return false;
    if (trimmedBodyText.length < 1200 || hasChallengeTitleOrHeading) return true;
    if (el.closest && el.closest("footer")) return false;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle ? window.getComputedStyle(cur) : null;
      if (style) {
        if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity || "1") <= 0) {
          return false;
        }
        const isOverlayContainer =
          style.position === "fixed" ||
          cur.getAttribute("role") === "dialog" ||
          cur.getAttribute("aria-modal") === "true";
        if (isOverlayContainer) {
          const r = cur.getBoundingClientRect();
          if (r.width >= vw * 0.5 && r.height >= vh * 0.5) return true;
        }
      }
      cur = cur.parentElement;
    }
    return false;
  };`;

const CHALLENGE_SCRIPTS = `  const explicitChallengeEl = document.querySelector('[data-belljar-challenge], #challenge-running, #challenge-form');
  const turnstileEl = document.querySelector('.cf-turnstile');
  const hcaptchaEl = document.querySelector('.h-captcha, iframe[src*="hcaptcha.com"]');
  const recaptchaEl = document.querySelector('.g-recaptcha, iframe[src*="recaptcha"]');

  let hasKasadaScriptMarker = false;
  if (httpStatus === 429 || httpStatus === 403) {
    const scripts = document.scripts || [];
    for (let i = 0; i < scripts.length; i++) {
      const s = scripts[i];
      const src = (s && (s.getAttribute("src") || s.src)) || "";
      const txt = (s && s.textContent) || "";
      if (
        /(?:\\/149e9513-01fa-4fb0-aad4-566afd725d1b\\/|\\bips\\.js\\b|kpsdk)/i.test(src) ||
        /(?:window\\.KPSDK|x-kpsdk-ct|x-kpsdk-cd|149e9513-01fa-4fb0-aad4-566afd725d1b)/i.test(txt)
      ) {
        hasKasadaScriptMarker = true;
        break;
      }
    }
    if (!hasKasadaScriptMarker && trimmedBodyText.length < 1500) {
      const htmlSnippet = ((document.documentElement && document.documentElement.innerHTML) || "").slice(0, 8000);
      if (/(?:149e9513-01fa-4fb0-aad4-566afd725d1b|\\bips\\.js\\b|window\\.KPSDK|x-kpsdk-ct|x-kpsdk-cd)/i.test(htmlSnippet)) {
        hasKasadaScriptMarker = true;
      }
    }
  }

  let hasAkamaiSilentSensorShell = false;
  if (trimmedBodyText.length === 0 && (httpStatus === null || (httpStatus >= 200 && httpStatus < 300))) {
    const cookieStr = (document.cookie || "");
    if (/\\b(?:bm_sc|bm_so|_abck|ak_bmsc)=/i.test(cookieStr)) {
      hasAkamaiSilentSensorShell = true;
    }
    if (!hasAkamaiSilentSensorShell) {
      const scripts = document.scripts || [];
      for (let i = 0; i < scripts.length; i++) {
        const s = scripts[i];
        const src = (s && (s.getAttribute("src") || s.src)) || "";
        const txt = (s && s.textContent) || "";
        if (
          /(?:\\/_sec\\/|\\/akam\\/|bazadebezolkohpepadr)/i.test(src) ||
          /(?:\\/_sec\\/|\\/akam\\/|bazadebezolkohpepadr|\\bbmak\\.)/i.test(txt)
        ) {
          hasAkamaiSilentSensorShell = true;
          break;
        }
      }
    }
    if (!hasAkamaiSilentSensorShell) {
      const htmlSnippet = ((document.documentElement && document.documentElement.innerHTML) || "").slice(0, 12000);
      if (/(?:\\/_sec\\/|\\/akam\\/|bazadebezolkohpepadr|\\bbmak\\.)/i.test(htmlSnippet)) {
        hasAkamaiSilentSensorShell = true;
      }
    }
  }`;
export function buildDetectHandoffExpression(httpStatus?: number): string {
  const statusLiteral = typeof httpStatus === "number" ? JSON.stringify(httpStatus) : "null";
  return `(() => {
  const httpStatus = ${statusLiteral};
  const title = (document.title || "").trim();
  const bodyText = ((document.body && document.body.innerText) || "").slice(0, 4000).toLowerCase();
  const trimmedBodyText = bodyText.trim();

${CHALLENGE_MARKERS}

${CHALLENGE_SCRIPTS}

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
    /reference\\s*#\\s*18\\./i.test(bodyText) ||
    /\\b0\\.[0-9a-f]{6,}\\.\\d{9,}\\.[0-9a-f]{4,}\\b/i.test(bodyText);
  const hasAkamaiAccessDenied =
    (bodyText.includes("access denied") &&
      (hasAkamaiReference || bodyText.includes("errors.edgesuite.net") || bodyText.includes("akamai"))) ||
    (/^access denied\\b/i.test(title) && (hasAkamaiReference || httpStatus === 403));
  const hasAkamaiErrorPage =
    /^error page\\b|\\berror page\\s*\\|/i.test(title) &&
    (hasAkamaiReference || bodyText.includes("something went wrong on our end") || httpStatus === 403);

  let blockSignal = null;
  if (document.querySelector('[data-belljar-security-block]')) {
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

  let authSignal = null;
  if (document.querySelector('[data-belljar-auth-wall]')) {
    authSignal = "auth_wall_marker";
  } else if (
    document.querySelector('input[type="password"]') &&
    (/sign in|log in|login|authenticate/i.test(title) ||
      /\\/(login|signin|auth|sso)(\\/|$|\\?)/i.test(location.pathname))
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
})()`;
}

export const READ_PORTABLE_STORAGE_EXPR = `(() => {
  const readStore = (store) => {
    const out = {};
    try {
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k !== null) out[k] = store.getItem(k) ?? "";
      }
    } catch {}
    return out;
  };
  return {
    url: location.href,
    origin: location.origin,
    localStorage: readStore(window.localStorage),
    sessionStorage: readStore(window.sessionStorage),
    documentCookie: document.cookie || "",
  };
})()`;

export const READ_PORTABLE_INDEXEDDB_EXPR = `(async () => {
  if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return [];
  const MAX_DBS = 10;
  const MAX_STORES = 20;
  const MAX_ENTRIES = 500;
  const MAX_BYTES = 1024 * 1024;
  let usedBytes = 0;
  const isPlainKey = (val, depth = 0) => {
    if (depth > 4) return false;
    if (typeof val === "string") return true;
    if (typeof val === "number") return Number.isFinite(val);
    if (Array.isArray(val)) return val.every((item) => isPlainKey(item, depth + 1));
    return false;
  };
  const isPlainJson = (val, depth = 0) => {
    if (depth > 16) return false;
    if (val === null) return true;
    const t = typeof val;
    if (t === "string" || t === "boolean") return true;
    if (t === "number") return Number.isFinite(val);
    if (t !== "object") return false;
    if (Array.isArray(val)) return val.every((item) => isPlainJson(item, depth + 1));
    const proto = Object.getPrototypeOf(val);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const k of Object.keys(val)) {
      if (!isPlainJson(val[k], depth + 1)) return false;
    }
    return true;
  };
  const safeClone = (val) => {
    if (!isPlainJson(val)) return { ok: false, bytes: 0, value: undefined };
    try {
      const s = JSON.stringify(val);
      if (s === undefined) return { ok: false, bytes: 0, value: undefined };
      return { ok: true, bytes: s.length, value: JSON.parse(s) };
    } catch {
      return { ok: false, bytes: 0, value: undefined };
    }
  };
  let infos = [];
  try {
    infos = await indexedDB.databases();
  } catch {
    return [];
  }
  const out = [];
  for (const info of infos.slice(0, MAX_DBS)) {
    if (!info || typeof info.name !== "string" || !info.name) continue;
    if (usedBytes >= MAX_BYTES) break;
    const db = await new Promise((resolve) => {
      try {
        const req = indexedDB.open(info.name);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (!db) continue;
    try {
      const storeNames = Array.from(db.objectStoreNames).slice(0, MAX_STORES);
      const stores = [];
      for (const storeName of storeNames) {
        if (usedBytes >= MAX_BYTES) break;
        const storeData = await new Promise((resolve) => {
          try {
            const tx = db.transaction(storeName, "readonly");
            const store = tx.objectStore(storeName);
            const entries = [];
            const keyPath = store.keyPath ?? null;
            const autoIncrement = Boolean(store.autoIncrement);
            const indexes = Array.from(store.indexNames || []).map((idxName) => {
              const idx = store.index(idxName);
              return {
                name: idx.name,
                keyPath: idx.keyPath,
                unique: Boolean(idx.unique),
                multiEntry: Boolean(idx.multiEntry),
              };
            });
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (!cursor || entries.length >= MAX_ENTRIES || usedBytes >= MAX_BYTES) {
                resolve({ name: storeName, keyPath, autoIncrement, ...(indexes.length > 0 ? { indexes } : {}), entries });
                return;
              }
              if (!isPlainKey(cursor.primaryKey)) {
                cursor.continue();
                return;
              }
              const valRes = safeClone(cursor.value);
              const keyRes = safeClone(cursor.primaryKey);
              if (valRes.ok && keyRes.ok && usedBytes + valRes.bytes + keyRes.bytes <= MAX_BYTES) {
                usedBytes += valRes.bytes + keyRes.bytes;
                entries.push({ key: keyRes.value, value: valRes.value });
              }
              cursor.continue();
            };
            cursorReq.onerror = () =>
              resolve({ name: storeName, keyPath, autoIncrement, ...(indexes.length > 0 ? { indexes } : {}), entries });
          } catch {
            resolve(null);
          }
        });
        if (storeData) stores.push(storeData);
      }
      out.push({ name: db.name, version: db.version, stores });
    } finally {
      try {
        db.close();
      } catch {}
    }
  }
  return out;
})()`;

const extractValueJs = (probe: Extract<ReadOnlyDomProbe, { kind: "extract" }>): string => {
  if (probe.schema) {
    return `Object.fromEntries(Object.entries(${JSON.stringify(probe.schema)}).map(([key, spec]) => [
      key,
      spec.all ? pickAll(spec.selector).map((el) => read(el, spec.attr)) : read(pick(spec.selector), spec.attr),
    ]))`;
  }
  if (probe.selector) {
    const selector = JSON.stringify(probe.selector);
    return probe.all ? `pickAll(${selector}).map((el) => read(el))` : `read(pick(${selector}))`;
  }
  return `(() => {
    const body = __belljarP.docBody.call(document);
    return body ? __belljarP.innerText.call(body) || "" : "";
  })()`;
};

/** Wraps a value expression so every selector goes through the pinned resolver of `scope`. */
function refProbeExpression(scope: RefScope, valueJs: string): string {
  const pin = scope.refs === "owner" ? JSON.stringify(scope.snapshotId ?? null) : "null";
  return `(() => {
    ${ISOLATED_PRISTINE_DOM_HELPERS}
    let refusal = null;
    const pick = (selector) => {
      const hit = __belljarProbeTarget(selector, ${JSON.stringify(scope.refs)}, ${pin});
      if (hit.ok) return hit.el;
      refusal = refusal || hit;
      return null;
    };
    const pickAll = (selector) =>
      selector.startsWith("@e") ? [pick(selector)].filter(Boolean) : __belljarResolveAll(selector);
    const read = (el, attr) => (!el ? null : attr ? __pAttr(el, attr) : __pText(el).trim());
    const value = ${valueJs};
    return refusal || { ok: true, value };
  })()`;
}

export function buildReadOnlyProbeExpression(probe: ReadOnlyDomProbe): string {
  switch (probe.kind) {
    case "page_location":
      return "({ url: location.href, title: document.title || '' })";
    case "handoff_signals":
      return buildDetectHandoffExpression(probe.httpStatus);
    case "portable_storage":
      return READ_PORTABLE_STORAGE_EXPR;
    case "portable_indexeddb":
      return READ_PORTABLE_INDEXEDDB_EXPR;
    case "selector_exists":
      return refProbeExpression(probe.scope, `Boolean(pick(${JSON.stringify(probe.selector)}))`);
    case "text_includes":
      return `(() => {
        ${ISOLATED_PRISTINE_DOM_HELPERS}
        return __belljarTextIncludes(${JSON.stringify(probe.text)});
      })()`;
    case "extract":
      return refProbeExpression(probe.scope, extractValueJs(probe));
    case "snapshot":
      return buildSnapshotExpression(probe.options ?? {}, { refs: "read_only" });
  }
}
