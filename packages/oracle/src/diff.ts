import type { OracleCapture } from "./server.ts";

export type DiffSeverity = "high" | "medium" | "low" | "info";
export type DiffCategory =
  | "tls"
  | "http"
  | "identity"
  | "runtime"
  | "graphics"
  | "fonts"
  | "audio"
  | "media"
  | "display"
  | "cdp";

import type { EvidenceValidityEntry } from "./capture-validity.ts";

export type { EvidenceStatus, EvidenceValidityEntry } from "./capture-validity.ts";
export interface SignalDiff {
  signal: string;
  category: DiffCategory;
  severity: DiffSeverity;
  reference: unknown;
  candidate: unknown;
}

export interface OracleComparison {
  referenceProfile: string;
  candidateProfile: string;
  summary: {
    totalChecked: number;
    matches: number;
    diffs: number;
    unavailable: number;
    validityFailures: number;
    bySeverity: Record<DiffSeverity, number>;
  };
  validity: EvidenceValidityEntry[];
  validityFailures: EvidenceValidityEntry[];
  skippedSignals: string[];
  diffs: SignalDiff[];
}

export interface OracleReport {
  generatedAt: string;
  hostPlatform: string;
  hostArch: string;
  captures: OracleCapture[];
  comparisons: OracleComparison[];
  warmPoolBench?: Record<string, unknown>;
}

const equalValue = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const normalizeBrands = (brands: Array<{ brand: string; version: string }>) =>
  brands.map((entry) => `${entry.brand}:${entry.version}`);

function headerSubset(headers: Record<string, string> | undefined, keys: readonly string[]) {
  const out: Record<string, string | null> = {};
  for (const key of keys) out[key] = headers?.[key] ?? null;
  return out;
}

interface CheckSpec {
  signal: string;
  category: DiffCategory;
  severity: DiffSeverity;
  observation?:
    | "tls"
    | "http"
    | "geometry"
    | "serviceWorkerUserAgent"
    | "documentFocus"
    | "screenWorkArea"
    | "webgl";
  extract: (capture: OracleCapture, isReference: boolean) => unknown;
}

function check(
  signal: string,
  category: DiffCategory,
  severity: DiffSeverity,
  extract: CheckSpec["extract"],
  observation?: CheckSpec["observation"],
): CheckSpec {
  return { signal, category, severity, extract, observation };
}

const CHECK_SPECS: CheckSpec[] = [
  check("tls.ja4", "tls", "high", (c) => c.documentRequest?.tlsClientHello?.ja4 ?? null, "tls"),
  check(
    "tls.alpnOffered",
    "tls",
    "medium",
    (c) => c.documentRequest?.tlsClientHello?.alpnOffered ?? null,
    "tls",
  ),
  check(
    "tls.supportedGroups",
    "tls",
    "medium",
    (c) => c.documentRequest?.tlsClientHello?.supportedGroups ?? null,
    "tls",
  ),
  check(
    "tls.signatureAlgorithms",
    "tls",
    "medium",
    (c) => c.documentRequest?.tlsClientHello?.signatureAlgorithms ?? null,
    "tls",
  ),
  check("http.alpnProtocol", "http", "medium", (c) => c.documentRequest?.alpnProtocol ?? null, "http"),
  check("http.h2Settings", "http", "medium", (c) => c.documentRequest?.h2Settings ?? null, "http"),
  check("http.document.headerOrder", "http", "low", (c) => c.documentRequest?.headerOrder ?? null, "http"),
  check(
    "http.document.sec-ch-ua",
    "http",
    "high",
    (c) => headerSubset(c.documentRequest?.headers, ["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]),
    "http",
  ),
  check(
    "http.fetch.clientHints",
    "http",
    "high",
    (c) =>
      headerSubset(c.fetchRequest?.headers, [
        "sec-ch-ua",
        "sec-ch-ua-platform",
        "sec-ch-ua-platform-version",
        "sec-ch-ua-arch",
        "sec-ch-ua-bitness",
        "sec-ch-ua-full-version-list",
        "sec-fetch-mode",
        "sec-fetch-dest",
      ]),
    "http",
  ),
  check(
    "http.document.accept-language",
    "http",
    "medium",
    (c) => c.documentRequest?.headers["accept-language"] ?? null,
    "http",
  ),
  check("navigator.webdriver", "cdp", "high", (c) => c.inPage.navigator.webdriver),
  check("navigator.userAgent", "identity", "high", (c, isReference) =>
    isReference && c.engine === "real-chrome-headless-new"
      ? c.inPage.navigator.userAgent.replace(/HeadlessChrome\//g, "Chrome/")
      : c.inPage.navigator.userAgent,
  ),
  check("navigator.userAgentData.brands", "identity", "high", (c) =>
    normalizeBrands(c.inPage.navigator.userAgentData.brands),
  ),
  check("navigator.userAgentData.fullVersionList", "identity", "high", (c) => {
    const fvl = c.inPage.navigator.userAgentData.highEntropy?.fullVersionList;
    return Array.isArray(fvl) ? normalizeBrands(fvl as Array<{ brand: string; version: string }>) : null;
  }),
  check(
    "navigator.userAgentData.platform",
    "identity",
    "high",
    (c) => c.inPage.navigator.userAgentData.platform,
  ),
  check("navigator.userAgentData.highEntropy", "identity", "medium", (c) => {
    const he = c.inPage.navigator.userAgentData.highEntropy;
    if (!he) return null;
    return {
      architecture: he.architecture ?? null,
      bitness: he.bitness ?? null,
      platform: he.platform ?? null,
      platformVersion: he.platformVersion ?? null,
    };
  }),
  check("navigator.pluginsLength", "runtime", "high", (c) => c.inPage.navigator.pluginsLength),
  check("navigator.pdfViewerEnabled", "runtime", "medium", (c) => c.inPage.navigator.pdfViewerEnabled),
  check("navigator.languages", "identity", "medium", (c) => c.inPage.navigator.languages),
  check("intl.timeZone", "identity", "high", (c) => c.inPage.intl.timeZone),
  check("graphics.webgl1Present", "graphics", "high", (c) => c.inPage.graphics.webgl1Present, "webgl"),
  check("graphics.webgl2Present", "graphics", "high", (c) => c.inPage.graphics.webgl2Present, "webgl"),
  check(
    "graphics.webglUnmasked",
    "graphics",
    "high",
    (c) => ({
      vendor: c.inPage.graphics.webglUnmaskedVendor,
      renderer: c.inPage.graphics.webglUnmaskedRenderer,
    }),
    "webgl",
  ),
  check(
    "graphics.webglRendererClass",
    "graphics",
    "high",
    (c) => c.inPage.graphics.webglRendererClass,
    "webgl",
  ),
  check(
    "graphics.webglMaxTextureSize",
    "graphics",
    "medium",
    (c) => c.inPage.graphics.webglMaxTextureSize,
    "webgl",
  ),
  check("graphics.webgpuPresent", "graphics", "medium", (c) => c.inPage.graphics.webgpuPresent),
  check("graphics.canvasSupported", "graphics", "medium", (c) => c.inPage.graphics.canvasSupported),
  check("graphics.canvasSha256", "graphics", "low", (c) => c.inPage.graphics.canvasSha256),
  check("graphics.audioPresent", "audio", "low", (c) => ({
    audioContext: c.inPage.graphics.audioContext,
    offlineAudioContext: c.inPage.graphics.offlineAudioContext,
  })),
  check("audio.sampleRate", "audio", "medium", (c) => c.inPage.audio.sampleRate),
  check("audio.maxChannelCount", "audio", "low", (c) => c.inPage.audio.maxChannelCount),
  check("audio.offlineRenderSha256", "audio", "medium", (c) => c.inPage.audio.offlineRenderSha256),
  check("fonts.distinctFamilyCount", "fonts", "medium", (c) => c.inPage.fonts.distinctFamilyCount),
  check("fonts.glyphMetrics", "fonts", "low", (c) => c.inPage.fonts.probedFamilies),
  check("fonts.emojiWidth", "fonts", "low", (c) => c.inPage.fonts.emojiWidth),
  check("fonts.metricsSha256", "fonts", "medium", (c) => c.inPage.fonts.metricsSha256),
  check("media.video.h264", "media", "high", (c) => c.inPage.media.h264),
  check("media.video.vp9", "media", "medium", (c) => c.inPage.media.vp9),
  check("media.video.av1", "media", "medium", (c) => c.inPage.media.av1),
  check("media.audio.opusWebm", "media", "medium", (c) => c.inPage.media.opusWebm),
  check("media.audio.aacMp4", "media", "high", (c) => c.inPage.media.aacMp4),
  check(
    "capabilities.serviceWorkerRegisterNative",
    "runtime",
    "high",
    (c) => c.inPage.capabilities.serviceWorkerRegisterNative,
  ),
  check(
    "capabilities.serviceWorkerUserAgent",
    "identity",
    "high",
    (c, isReference) => {
      const ua = c.inPage.capabilities.serviceWorkerUserAgent ?? null;
      if (isReference && c.engine === "real-chrome-headless-new" && typeof ua === "string") {
        return ua.replace(/HeadlessChrome\//g, "Chrome/");
      }
      return ua;
    },
    "serviceWorkerUserAgent",
  ),
  check("capabilities.notificationPermission", "runtime", "medium", (c) => ({
    permission: c.inPage.capabilities.notificationPermission,
    query: c.inPage.capabilities.notificationsQueryState,
  })),
  check("capabilities.chromePresent", "runtime", "medium", (c) => c.inPage.capabilities.chromePresent),
  check(
    "screen.viewportGeometry",
    "display",
    "medium",
    (c) => ({
      screen: `${c.inPage.screen.width}x${c.inPage.screen.height}`,
      inner: `${c.inPage.screen.innerWidth}x${c.inPage.screen.innerHeight}`,
      outer: `${c.inPage.screen.outerWidth}x${c.inPage.screen.outerHeight}`,
      dpr: c.inPage.screen.devicePixelRatio,
    }),
    "geometry",
  ),
  check("display.devicePixelRatio", "display", "medium", (c) => c.inPage.screen.devicePixelRatio),
  check(
    "display.viewportOuterCoherence",
    "display",
    "high",
    (c) => ({
      outerGeInner: c.inPage.display.outerGeInner,
      availLeScreen: c.inPage.display.availLeScreen,
    }),
    "geometry",
  ),
  check(
    "display.screenHasWorkArea",
    "display",
    "high",
    (c) => c.inPage.display.screenHasWorkArea,
    "screenWorkArea",
  ),
  check(
    "display.documentHasFocus",
    "display",
    "high",
    (c) => c.inPage.display.documentHasFocus,
    "documentFocus",
  ),
  check("display.pointerAndHover", "display", "medium", (c) => ({
    pointerFine: c.inPage.display.pointerFine,
    hoverHover: c.inPage.display.hoverHover,
  })),
  check("display.colorGamut", "display", "low", (c) => c.inPage.display.colorGamut),
  check("cdp.errorStackGetterTriggered", "cdp", "high", (c) => c.inPage.cdpProbes.errorStackGetterTriggered),
  check(
    "cdp.consoleObjectGetterTriggered",
    "cdp",
    "high",
    (c) => c.inPage.cdpProbes.consoleObjectGetterTriggered,
  ),
  check("cdp.leakedGlobals", "cdp", "high", (c) => c.inPage.cdpProbes.leakedGlobals),
];

import { evaluateCaptureValidity } from "./capture-validity.ts";
export function diffOracleCaptures(reference: OracleCapture, candidate: OracleCapture): OracleComparison {
  const diffs: SignalDiff[] = [];
  const skippedSignals: string[] = [];
  const bySeverity: Record<DiffSeverity, number> = { high: 0, medium: 0, low: 0, info: 0 };
  const { validity, validityFailures, excludedObservations, unavailableObservations } =
    evaluateCaptureValidity(reference, candidate);

  let totalChecked = 0;
  let unavailable = 0;

  for (const spec of CHECK_SPECS) {
    if (spec.observation && unavailableObservations.has(spec.observation)) {
      unavailable += 1;
      skippedSignals.push(spec.signal);
      continue;
    }
    if (spec.observation && excludedObservations.has(spec.observation)) {
      skippedSignals.push(spec.signal);
      continue;
    }
    totalChecked += 1;
    const refVal = spec.extract(reference, true);
    const candVal = spec.extract(candidate, false);
    if (!equalValue(refVal, candVal)) {
      bySeverity[spec.severity]++;
      diffs.push({
        signal: spec.signal,
        category: spec.category,
        severity: spec.severity,
        reference: refVal,
        candidate: candVal,
      });
    }
  }

  return {
    referenceProfile: reference.profile,
    candidateProfile: candidate.profile,
    summary: {
      totalChecked,
      matches: totalChecked - diffs.length,
      diffs: diffs.length,
      unavailable,
      validityFailures: validityFailures.length,
      bySeverity,
    },
    validity,
    validityFailures,
    skippedSignals,
    diffs,
  };
}

export function hasStrictFailures(report: OracleReport): boolean {
  if (report.comparisons.length === 0) return true;
  return report.comparisons.some(
    (c) =>
      c.summary.totalChecked === 0 ||
      c.summary.validityFailures > 0 ||
      c.summary.bySeverity.high > 0 ||
      c.summary.bySeverity.medium > 0,
  );
}

const fmt = (value: unknown) => {
  const text = JSON.stringify(value);
  return text.length > 96 ? `${text.slice(0, 93)}...` : text;
};

export function formatOracleMarkdown(report: OracleReport): string {
  const lines: string[] = [
    `# Golden Real-Chrome Diff Oracle (${report.generatedAt})`,
    `Host: ${report.hostPlatform}/${report.hostArch}`,
    "",
    "## Profiles",
    "| Profile | Engine | Version | Duration (ms) | JA4 | ALPN | Plugins | SW Native | WebDriver | CDP Leaks |",
    "|---|---|---|---:|---|---|---:|---|---|---|",
  ];

  for (const capture of report.captures) {
    const ja4 = capture.documentRequest?.tlsClientHello?.ja4 ?? "n/a";
    const alpn = capture.documentRequest?.alpnProtocol ?? "n/a";
    const cdpLeak =
      capture.inPage.cdpProbes.errorStackGetterTriggered ||
      capture.inPage.cdpProbes.consoleObjectGetterTriggered ||
      capture.inPage.cdpProbes.leakedGlobals.length > 0;
    lines.push(
      `| ${capture.profile} | ${capture.engine} | ${capture.browserVersion} | ${capture.durationMs} | \`${ja4}\` | ${alpn} | ${capture.inPage.navigator.pluginsLength} | ${String(capture.inPage.capabilities.serviceWorkerRegisterNative)} | ${String(capture.inPage.navigator.webdriver)} | ${cdpLeak ? "YES" : "no"} |`,
    );
  }

  for (const comparison of report.comparisons) {
    const { summary } = comparison;
    const unavailableNote = summary.unavailable > 0 ? `, unavailable: ${summary.unavailable}` : "";
    const validityNote =
      summary.validityFailures > 0 ? `, validityFailures: ${summary.validityFailures}` : "";
    lines.push(
      "",
      `## Diff: ${comparison.candidateProfile} vs ${comparison.referenceProfile}`,
      `Matched ${summary.matches}/${summary.totalChecked} signals, ${summary.diffs} diffs (high: ${summary.bySeverity.high}, medium: ${summary.bySeverity.medium}, low: ${summary.bySeverity.low}${unavailableNote}${validityNote})`,
    );
    if (comparison.validityFailures.length > 0) {
      lines.push("", "| Observation | Code | Reference | Candidate | Detail |", "|---|---|---|---|---|");
      for (const failure of comparison.validityFailures) {
        lines.push(
          `| \`${failure.observation}\` | \`${failure.code ?? "invalid_capture"}\` | ${failure.referenceStatus} | ${failure.candidateStatus} | ${failure.detail ?? ""} |`,
        );
      }
    }
    if (comparison.diffs.length > 0) {
      lines.push("", "| Severity | Signal | Reference | Candidate |", "|---|---|---|---|");
      for (const diff of comparison.diffs) {
        lines.push(
          `| ${diff.severity} | \`${diff.signal}\` | \`${fmt(diff.reference)}\` | \`${fmt(diff.candidate)}\` |`,
        );
      }
    }
  }

  return `${lines.join("\n")}\n`;
}
