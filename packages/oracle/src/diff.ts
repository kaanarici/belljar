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

export type EvidenceStatus = "valid" | "missing" | "invalid" | "unavailable";

export interface EvidenceValidityEntry {
  observation: string;
  referenceStatus: EvidenceStatus;
  candidateStatus: EvidenceStatus;
  code?: "missing_evidence" | "invalid_capture";
  detail?: string;
}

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

const CHECK_SPECS: CheckSpec[] = [
  {
    signal: "tls.ja4",
    category: "tls",
    severity: "high",
    observation: "tls",
    extract: (c) => c.documentRequest?.tlsClientHello?.ja4 ?? null,
  },
  {
    signal: "tls.alpnOffered",
    category: "tls",
    severity: "medium",
    observation: "tls",
    extract: (c) => c.documentRequest?.tlsClientHello?.alpnOffered ?? null,
  },
  {
    signal: "tls.supportedGroups",
    category: "tls",
    severity: "medium",
    observation: "tls",
    extract: (c) => c.documentRequest?.tlsClientHello?.supportedGroups ?? null,
  },
  {
    signal: "tls.signatureAlgorithms",
    category: "tls",
    severity: "medium",
    observation: "tls",
    extract: (c) => c.documentRequest?.tlsClientHello?.signatureAlgorithms ?? null,
  },
  {
    signal: "http.alpnProtocol",
    category: "http",
    severity: "medium",
    observation: "http",
    extract: (c) => c.documentRequest?.alpnProtocol ?? null,
  },
  {
    signal: "http.h2Settings",
    category: "http",
    severity: "medium",
    observation: "http",
    extract: (c) => c.documentRequest?.h2Settings ?? null,
  },
  {
    signal: "http.document.headerOrder",
    category: "http",
    severity: "low",
    observation: "http",
    extract: (c) => c.documentRequest?.headerOrder ?? null,
  },
  {
    signal: "http.document.sec-ch-ua",
    category: "http",
    severity: "high",
    observation: "http",
    extract: (c) =>
      headerSubset(c.documentRequest?.headers, ["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"]),
  },
  {
    signal: "http.fetch.clientHints",
    category: "http",
    severity: "high",
    observation: "http",
    extract: (c) =>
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
  },
  {
    signal: "http.document.accept-language",
    category: "http",
    severity: "medium",
    observation: "http",
    extract: (c) => c.documentRequest?.headers["accept-language"] ?? null,
  },
  {
    signal: "navigator.webdriver",
    category: "cdp",
    severity: "high",
    extract: (c) => c.inPage.navigator.webdriver,
  },
  {
    signal: "navigator.userAgent",
    category: "identity",
    severity: "high",
    extract: (c, isReference) =>
      isReference && c.engine === "real-chrome-headless-new"
        ? c.inPage.navigator.userAgent.replace(/HeadlessChrome\//g, "Chrome/")
        : c.inPage.navigator.userAgent,
  },
  {
    signal: "navigator.userAgentData.brands",
    category: "identity",
    severity: "high",
    extract: (c) => normalizeBrands(c.inPage.navigator.userAgentData.brands),
  },
  {
    signal: "navigator.userAgentData.fullVersionList",
    category: "identity",
    severity: "high",
    extract: (c) => {
      const fvl = c.inPage.navigator.userAgentData.highEntropy?.fullVersionList;
      return Array.isArray(fvl) ? normalizeBrands(fvl as Array<{ brand: string; version: string }>) : null;
    },
  },
  {
    signal: "navigator.userAgentData.platform",
    category: "identity",
    severity: "high",
    extract: (c) => c.inPage.navigator.userAgentData.platform,
  },
  {
    signal: "navigator.userAgentData.highEntropy",
    category: "identity",
    severity: "medium",
    extract: (c) => {
      const he = c.inPage.navigator.userAgentData.highEntropy;
      if (!he) return null;
      return {
        architecture: he.architecture ?? null,
        bitness: he.bitness ?? null,
        platform: he.platform ?? null,
        platformVersion: he.platformVersion ?? null,
      };
    },
  },
  {
    signal: "navigator.pluginsLength",
    category: "runtime",
    severity: "high",
    extract: (c) => c.inPage.navigator.pluginsLength,
  },
  {
    signal: "navigator.pdfViewerEnabled",
    category: "runtime",
    severity: "medium",
    extract: (c) => c.inPage.navigator.pdfViewerEnabled,
  },
  {
    signal: "navigator.languages",
    category: "identity",
    severity: "medium",
    extract: (c) => c.inPage.navigator.languages,
  },
  {
    signal: "intl.timeZone",
    category: "identity",
    severity: "high",
    extract: (c) => c.inPage.intl.timeZone,
  },
  {
    signal: "graphics.webgl1Present",
    category: "graphics",
    severity: "high",
    observation: "webgl",
    extract: (c) => c.inPage.graphics.webgl1Present,
  },
  {
    signal: "graphics.webgl2Present",
    category: "graphics",
    severity: "high",
    observation: "webgl",
    extract: (c) => c.inPage.graphics.webgl2Present,
  },
  {
    signal: "graphics.webglUnmasked",
    category: "graphics",
    severity: "high",
    observation: "webgl",
    extract: (c) => ({
      vendor: c.inPage.graphics.webglUnmaskedVendor,
      renderer: c.inPage.graphics.webglUnmaskedRenderer,
    }),
  },
  {
    signal: "graphics.webglRendererClass",
    category: "graphics",
    severity: "high",
    observation: "webgl",
    extract: (c) => c.inPage.graphics.webglRendererClass,
  },
  {
    signal: "graphics.webglMaxTextureSize",
    category: "graphics",
    severity: "medium",
    observation: "webgl",
    extract: (c) => c.inPage.graphics.webglMaxTextureSize,
  },
  {
    signal: "graphics.webgpuPresent",
    category: "graphics",
    severity: "medium",
    extract: (c) => c.inPage.graphics.webgpuPresent,
  },
  {
    signal: "graphics.canvasSupported",
    category: "graphics",
    severity: "medium",
    extract: (c) => c.inPage.graphics.canvasSupported,
  },
  {
    signal: "graphics.canvasSha256",
    category: "graphics",
    severity: "low",
    extract: (c) => c.inPage.graphics.canvasSha256,
  },
  {
    signal: "graphics.audioPresent",
    category: "audio",
    severity: "low",
    extract: (c) => ({
      audioContext: c.inPage.graphics.audioContext,
      offlineAudioContext: c.inPage.graphics.offlineAudioContext,
    }),
  },
  {
    signal: "audio.sampleRate",
    category: "audio",
    severity: "medium",
    extract: (c) => c.inPage.audio.sampleRate,
  },
  {
    signal: "audio.maxChannelCount",
    category: "audio",
    severity: "low",
    extract: (c) => c.inPage.audio.maxChannelCount,
  },
  {
    signal: "audio.offlineRenderSha256",
    category: "audio",
    severity: "medium",
    extract: (c) => c.inPage.audio.offlineRenderSha256,
  },
  {
    signal: "fonts.distinctFamilyCount",
    category: "fonts",
    severity: "medium",
    extract: (c) => c.inPage.fonts.distinctFamilyCount,
  },
  {
    signal: "fonts.glyphMetrics",
    category: "fonts",
    severity: "low",
    extract: (c) => c.inPage.fonts.probedFamilies,
  },
  {
    signal: "fonts.emojiWidth",
    category: "fonts",
    severity: "low",
    extract: (c) => c.inPage.fonts.emojiWidth,
  },
  {
    signal: "fonts.metricsSha256",
    category: "fonts",
    severity: "medium",
    extract: (c) => c.inPage.fonts.metricsSha256,
  },
  {
    signal: "media.video.h264",
    category: "media",
    severity: "high",
    extract: (c) => c.inPage.media.h264,
  },
  {
    signal: "media.video.vp9",
    category: "media",
    severity: "medium",
    extract: (c) => c.inPage.media.vp9,
  },
  {
    signal: "media.video.av1",
    category: "media",
    severity: "medium",
    extract: (c) => c.inPage.media.av1,
  },
  {
    signal: "media.audio.opusWebm",
    category: "media",
    severity: "medium",
    extract: (c) => c.inPage.media.opusWebm,
  },
  {
    signal: "media.audio.aacMp4",
    category: "media",
    severity: "high",
    extract: (c) => c.inPage.media.aacMp4,
  },
  {
    signal: "capabilities.serviceWorkerRegisterNative",
    category: "runtime",
    severity: "high",
    extract: (c) => c.inPage.capabilities.serviceWorkerRegisterNative,
  },
  {
    signal: "capabilities.serviceWorkerUserAgent",
    category: "identity",
    severity: "high",
    observation: "serviceWorkerUserAgent",
    extract: (c, isReference) => {
      const ua = c.inPage.capabilities.serviceWorkerUserAgent ?? null;
      if (isReference && c.engine === "real-chrome-headless-new" && typeof ua === "string") {
        return ua.replace(/HeadlessChrome\//g, "Chrome/");
      }
      return ua;
    },
  },
  {
    signal: "capabilities.notificationPermission",
    category: "runtime",
    severity: "medium",
    extract: (c) => ({
      permission: c.inPage.capabilities.notificationPermission,
      query: c.inPage.capabilities.notificationsQueryState,
    }),
  },
  {
    signal: "capabilities.chromePresent",
    category: "runtime",
    severity: "medium",
    extract: (c) => c.inPage.capabilities.chromePresent,
  },
  {
    signal: "screen.viewportGeometry",
    category: "display",
    severity: "medium",
    observation: "geometry",
    extract: (c) => ({
      screen: `${c.inPage.screen.width}x${c.inPage.screen.height}`,
      inner: `${c.inPage.screen.innerWidth}x${c.inPage.screen.innerHeight}`,
      outer: `${c.inPage.screen.outerWidth}x${c.inPage.screen.outerHeight}`,
      dpr: c.inPage.screen.devicePixelRatio,
    }),
  },
  {
    signal: "display.devicePixelRatio",
    category: "display",
    severity: "medium",
    extract: (c) => c.inPage.screen.devicePixelRatio,
  },
  {
    signal: "display.viewportOuterCoherence",
    category: "display",
    severity: "high",
    observation: "geometry",
    extract: (c) => ({
      outerGeInner: c.inPage.display.outerGeInner,
      availLeScreen: c.inPage.display.availLeScreen,
    }),
  },
  {
    signal: "display.screenHasWorkArea",
    category: "display",
    severity: "high",
    observation: "screenWorkArea",
    extract: (c) => c.inPage.display.screenHasWorkArea,
  },
  {
    signal: "display.documentHasFocus",
    category: "display",
    severity: "high",
    observation: "documentFocus",
    extract: (c) => c.inPage.display.documentHasFocus,
  },
  {
    signal: "display.pointerAndHover",
    category: "display",
    severity: "medium",
    extract: (c) => ({
      pointerFine: c.inPage.display.pointerFine,
      hoverHover: c.inPage.display.hoverHover,
    }),
  },
  {
    signal: "display.colorGamut",
    category: "display",
    severity: "low",
    extract: (c) => c.inPage.display.colorGamut,
  },
  {
    signal: "cdp.errorStackGetterTriggered",
    category: "cdp",
    severity: "high",
    extract: (c) => c.inPage.cdpProbes.errorStackGetterTriggered,
  },
  {
    signal: "cdp.consoleObjectGetterTriggered",
    category: "cdp",
    severity: "high",
    extract: (c) => c.inPage.cdpProbes.consoleObjectGetterTriggered,
  },
  {
    signal: "cdp.leakedGlobals",
    category: "cdp",
    severity: "high",
    extract: (c) => c.inPage.cdpProbes.leakedGlobals,
  },
];

function isTlsValid(capture: OracleCapture): boolean {
  const hello = capture.documentRequest?.tlsClientHello;
  return Boolean(hello && typeof hello.ja4 === "string" && hello.ja4.length > 0);
}

function isHttpValid(capture: OracleCapture): boolean {
  return Boolean(capture.documentRequest && capture.fetchRequest);
}

function isGeometryValid(capture: OracleCapture): boolean {
  const s = capture.inPage.screen;
  const d = capture.inPage.display;
  return (
    s.width > 0 &&
    s.height > 0 &&
    s.availWidth > 0 &&
    s.availHeight > 0 &&
    s.innerWidth > 0 &&
    s.innerHeight > 0 &&
    s.outerWidth > 0 &&
    s.outerHeight > 0 &&
    d.outerGeInner === true &&
    d.availLeScreen === true
  );
}

function hasWorkAreaInset(capture: OracleCapture): boolean {
  const s = capture.inPage.screen;
  return (
    capture.inPage.display.screenHasWorkArea === true && (s.availHeight < s.height || s.availWidth < s.width)
  );
}

function evaluateCaptureValidity(
  reference: OracleCapture,
  candidate: OracleCapture,
): {
  validity: EvidenceValidityEntry[];
  validityFailures: EvidenceValidityEntry[];
  excludedObservations: Set<string>;
  unavailableObservations: Set<string>;
} {
  const validity: EvidenceValidityEntry[] = [];
  const excludedObservations = new Set<string>();
  const unavailableObservations = new Set<string>();

  const refTls = isTlsValid(reference);
  const candTls = isTlsValid(candidate);
  validity.push({
    observation: "tls",
    referenceStatus: refTls ? "valid" : "missing",
    candidateStatus: candTls ? "valid" : "missing",
    ...(!refTls || !candTls
      ? {
          code: "missing_evidence" as const,
          detail:
            !refTls && !candTls
              ? "TLS ClientHello missing on both reference and candidate"
              : !refTls
                ? "TLS ClientHello missing on reference"
                : "TLS ClientHello missing on candidate",
        }
      : {}),
  });
  if (!refTls && !candTls) {
    excludedObservations.add("tls");
  }

  const refHttp = isHttpValid(reference);
  const candHttp = isHttpValid(candidate);
  validity.push({
    observation: "http",
    referenceStatus: refHttp ? "valid" : "missing",
    candidateStatus: candHttp ? "valid" : "missing",
    ...(!refHttp || !candHttp
      ? {
          code: "missing_evidence" as const,
          detail: "HTTP documentRequest or fetchRequest missing",
        }
      : {}),
  });
  if (!refHttp && !candHttp) {
    excludedObservations.add("http");
  }

  const refGeom = isGeometryValid(reference);
  const candGeom = isGeometryValid(candidate);
  validity.push({
    observation: "geometry",
    referenceStatus: refGeom ? "valid" : "invalid",
    candidateStatus: candGeom ? "valid" : "invalid",
    ...(!refGeom || !candGeom
      ? {
          code: "invalid_capture" as const,
          detail:
            !refGeom && !candGeom
              ? "viewport/screen geometry invalid on both reference and candidate"
              : !refGeom
                ? "viewport/screen geometry invalid on reference"
                : "viewport/screen geometry invalid on candidate",
        }
      : {}),
  });
  if (!refGeom && !candGeom) {
    excludedObservations.add("geometry");
  }

  const refSwSupported = reference.inPage.capabilities.serviceWorkerSupported;
  const candSwSupported = candidate.inPage.capabilities.serviceWorkerSupported;
  const refSwUa = reference.inPage.capabilities.serviceWorkerUserAgent;
  const candSwUa = candidate.inPage.capabilities.serviceWorkerUserAgent;
  const refSwStatus: EvidenceStatus = !refSwSupported
    ? "unavailable"
    : typeof refSwUa === "string" && refSwUa.length > 0
      ? "valid"
      : "missing";
  const candSwStatus: EvidenceStatus = !candSwSupported
    ? "unavailable"
    : typeof candSwUa !== "string" || candSwUa.length === 0
      ? "missing"
      : candSwUa.includes("HeadlessChrome")
        ? "invalid"
        : "valid";
  let swCode: "missing_evidence" | "invalid_capture" | undefined;
  let swDetail: string | undefined;
  if (candSwStatus === "invalid") {
    swCode = "invalid_capture";
    swDetail = "candidate ServiceWorkerGlobalScope reported HeadlessChrome";
  } else if (refSwStatus === "missing" || candSwStatus === "missing") {
    swCode = "missing_evidence";
    swDetail = "ServiceWorkerGlobalScope userAgent missing";
  }
  validity.push({
    observation: "serviceWorkerUserAgent",
    referenceStatus: refSwStatus,
    candidateStatus: candSwStatus,
    ...(swCode ? { code: swCode, detail: swDetail } : {}),
  });
  if (refSwStatus === "missing" && candSwStatus === "missing") {
    excludedObservations.add("serviceWorkerUserAgent");
  } else if (refSwStatus === "unavailable" && candSwStatus === "unavailable") {
    unavailableObservations.add("serviceWorkerUserAgent");
  }

  const refFocus = reference.inPage.display.documentHasFocus === true;
  const candFocus = candidate.inPage.display.documentHasFocus === true;
  validity.push({
    observation: "documentFocus",
    referenceStatus: refFocus ? "valid" : "invalid",
    candidateStatus: candFocus ? "valid" : "invalid",
    ...(!refFocus || !candFocus
      ? {
          code: "invalid_capture" as const,
          detail: !candFocus
            ? "candidate document.hasFocus() returned false"
            : "reference document.hasFocus() returned false",
        }
      : {}),
  });
  if (!refFocus && !candFocus) {
    excludedObservations.add("documentFocus");
  }

  const refWorkArea = hasWorkAreaInset(reference);
  const candWorkArea = hasWorkAreaInset(candidate);
  validity.push({
    observation: "screenWorkArea",
    referenceStatus: refWorkArea ? "valid" : "invalid",
    candidateStatus: candWorkArea ? "valid" : "invalid",
    ...(!refWorkArea || !candWorkArea
      ? {
          code: "invalid_capture" as const,
          detail: !candWorkArea
            ? "candidate screen.availHeight is not less than screen.height (noTaskbar)"
            : "reference screen.availHeight is not less than screen.height (noTaskbar)",
        }
      : {}),
  });
  if (!refWorkArea && !candWorkArea) {
    excludedObservations.add("screenWorkArea");
  }

  const refWebgl = reference.inPage.graphics.webgl1Present || reference.inPage.graphics.webgl2Present;
  const candWebgl = candidate.inPage.graphics.webgl1Present || candidate.inPage.graphics.webgl2Present;
  validity.push({
    observation: "webgl",
    referenceStatus: refWebgl ? "valid" : "unavailable",
    candidateStatus: candWebgl ? "valid" : "unavailable",
    ...(!refWebgl && !candWebgl
      ? { detail: "WebGL unavailable on both reference and candidate (excluded from matched count)" }
      : {}),
  });
  if (!refWebgl && !candWebgl) {
    unavailableObservations.add("webgl");
  }

  const validityFailures = validity.filter((v) => v.code !== undefined);
  return { validity, validityFailures, excludedObservations, unavailableObservations };
}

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
      `Matched ${summary.matches}/${summary.totalChecked} signals — ${summary.diffs} diffs (high: ${summary.bySeverity.high}, medium: ${summary.bySeverity.medium}, low: ${summary.bySeverity.low}${unavailableNote}${validityNote})`,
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
