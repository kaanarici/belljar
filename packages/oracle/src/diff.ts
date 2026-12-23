// SPDX-License-Identifier: Apache-2.0
import type { OracleCapture } from "./server.ts";

export type DiffSeverity = "high" | "medium" | "low";
export type EvidenceStatus = "valid" | "missing" | "invalid" | "unavailable";

export interface EvidenceValidityEntry {
  observation: string;
  referenceStatus: EvidenceStatus;
  candidateStatus: EvidenceStatus;
  code?: "missing_evidence" | "invalid_capture";
}

export interface SignalDiff {
  signal: string;
  category: string;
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
}

/** Reads a dotted path; with `keys`, only those fields of the object there. */
function read(capture: OracleCapture, path: string, keys?: readonly string[]): unknown {
  let value: unknown = capture;
  for (const key of path.split(".")) value = (value as Record<string, unknown> | null)?.[key] ?? null;
  if (!keys) return value;
  return Object.fromEntries(
    keys.map((key) => [key, (value as Record<string, unknown> | null)?.[key] ?? null]),
  );
}

const positive = (capture: OracleCapture, keys: readonly string[]) =>
  Object.values(read(capture, "inPage.screen", keys) as Record<string, number>).every((size) => size > 0);

const SCREEN_SIZES = [
  "width",
  "height",
  "availWidth",
  "availHeight",
  "innerWidth",
  "innerHeight",
  "outerWidth",
  "outerHeight",
];

/** What must be true of a capture before the signals that depend on it mean anything. */
const OBSERVATIONS: Record<string, (capture: OracleCapture, isCandidate: boolean) => EvidenceStatus> = {
  tls: (c) => (read(c, "documentRequest.tlsClientHello.ja4") ? "valid" : "missing"),
  http: (c) => (c.documentRequest && c.fetchRequest ? "valid" : "missing"),
  geometry: (c) =>
    positive(c, SCREEN_SIZES) &&
    read(c, "inPage.display.outerGeInner") &&
    read(c, "inPage.display.availLeScreen")
      ? "valid"
      : "invalid",
  serviceWorkerUserAgent: (c, isCandidate) => {
    if (!read(c, "inPage.capabilities.serviceWorkerSupported")) return "unavailable";
    const agent = read(c, "inPage.capabilities.serviceWorkerUserAgent");
    if (!agent) return "missing";
    return isCandidate && String(agent).includes("HeadlessChrome") ? "invalid" : "valid";
  },
  documentFocus: (c) => (read(c, "inPage.display.documentHasFocus") ? "valid" : "invalid"),
  screenWorkArea: (c) => (read(c, "inPage.display.screenHasWorkArea") ? "valid" : "invalid"),
  webgl: (c) =>
    read(c, "inPage.graphics.webgl1Present") || read(c, "inPage.graphics.webgl2Present")
      ? "valid"
      : "unavailable",
};

interface Signal {
  signal: string;
  severity: DiffSeverity;
  path: string;
  keys?: string[];
  needs?: keyof typeof OBSERVATIONS;
}

const PAGE_SIGNALS: readonly Signal[] = [
  { signal: "navigator.webdriver", severity: "high", path: "navigator.webdriver" },
  { signal: "navigator.userAgent", severity: "high", path: "navigator.userAgent" },
  { signal: "navigator.userAgentData.brands", severity: "high", path: "navigator.userAgentData.brands" },
  {
    signal: "navigator.userAgentData.fullVersionList",
    severity: "high",
    path: "navigator.userAgentData.highEntropy.fullVersionList",
  },
  { signal: "navigator.userAgentData.platform", severity: "high", path: "navigator.userAgentData.platform" },
  {
    signal: "navigator.userAgentData.highEntropy",
    severity: "medium",
    path: "navigator.userAgentData.highEntropy",
    keys: ["architecture", "bitness", "platform", "platformVersion"],
  },
  { signal: "navigator.pluginsLength", severity: "high", path: "navigator.pluginsLength" },
  { signal: "navigator.pdfViewerEnabled", severity: "medium", path: "navigator.pdfViewerEnabled" },
  { signal: "navigator.languages", severity: "medium", path: "navigator.languages" },
  { signal: "intl.timeZone", severity: "high", path: "intl.timeZone" },
  { signal: "graphics.webgl1Present", severity: "high", path: "graphics.webgl1Present", needs: "webgl" },
  { signal: "graphics.webgl2Present", severity: "high", path: "graphics.webgl2Present", needs: "webgl" },
  {
    signal: "graphics.webglUnmasked",
    severity: "high",
    path: "graphics",
    keys: ["webglUnmaskedVendor", "webglUnmaskedRenderer"],
    needs: "webgl",
  },
  {
    signal: "graphics.webglRendererClass",
    severity: "high",
    path: "graphics.webglRendererClass",
    needs: "webgl",
  },
  {
    signal: "graphics.webglMaxTextureSize",
    severity: "medium",
    path: "graphics.webglMaxTextureSize",
    needs: "webgl",
  },
  { signal: "graphics.webgpuPresent", severity: "medium", path: "graphics.webgpuPresent" },
  { signal: "graphics.canvasSupported", severity: "medium", path: "graphics.canvasSupported" },
  { signal: "graphics.canvasSha256", severity: "low", path: "graphics.canvasSha256" },
  {
    signal: "graphics.audioPresent",
    severity: "low",
    path: "graphics",
    keys: ["audioContext", "offlineAudioContext"],
  },
  { signal: "audio.sampleRate", severity: "medium", path: "audio.sampleRate" },
  { signal: "audio.maxChannelCount", severity: "low", path: "audio.maxChannelCount" },
  { signal: "audio.offlineRenderSha256", severity: "medium", path: "audio.offlineRenderSha256" },
  { signal: "fonts.distinctFamilyCount", severity: "medium", path: "fonts.distinctFamilyCount" },
  { signal: "fonts.glyphMetrics", severity: "low", path: "fonts.probedFamilies" },
  { signal: "fonts.emojiWidth", severity: "low", path: "fonts.emojiWidth" },
  { signal: "fonts.metricsSha256", severity: "medium", path: "fonts.metricsSha256" },
  { signal: "media.video.h264", severity: "high", path: "media.h264" },
  { signal: "media.video.vp9", severity: "medium", path: "media.vp9" },
  { signal: "media.video.av1", severity: "medium", path: "media.av1" },
  { signal: "media.audio.opusWebm", severity: "medium", path: "media.opusWebm" },
  { signal: "media.audio.aacMp4", severity: "high", path: "media.aacMp4" },
  {
    signal: "capabilities.serviceWorkerRegisterNative",
    severity: "high",
    path: "capabilities.serviceWorkerRegisterNative",
  },
  {
    signal: "capabilities.serviceWorkerUserAgent",
    severity: "high",
    path: "capabilities.serviceWorkerUserAgent",
    needs: "serviceWorkerUserAgent",
  },
  {
    signal: "capabilities.notificationPermission",
    severity: "medium",
    path: "capabilities",
    keys: ["notificationPermission", "notificationsQueryState"],
  },
  { signal: "capabilities.chromePresent", severity: "medium", path: "capabilities.chromePresent" },
  {
    signal: "screen.viewportGeometry",
    severity: "medium",
    path: "screen",
    keys: ["width", "height", "innerWidth", "innerHeight", "outerWidth", "outerHeight", "devicePixelRatio"],
    needs: "geometry",
  },
  { signal: "display.devicePixelRatio", severity: "medium", path: "screen.devicePixelRatio" },
  {
    signal: "display.viewportOuterCoherence",
    severity: "high",
    path: "display",
    keys: ["outerGeInner", "availLeScreen"],
    needs: "geometry",
  },
  {
    signal: "display.screenHasWorkArea",
    severity: "high",
    path: "display.screenHasWorkArea",
    needs: "screenWorkArea",
  },
  {
    signal: "display.documentHasFocus",
    severity: "high",
    path: "display.documentHasFocus",
    needs: "documentFocus",
  },
  {
    signal: "display.pointerAndHover",
    severity: "medium",
    path: "display",
    keys: ["pointerFine", "hoverHover"],
  },
  { signal: "display.colorGamut", severity: "low", path: "display.colorGamut" },
  { signal: "cdp.errorStackGetterTriggered", severity: "high", path: "cdpProbes.errorStackGetterTriggered" },
  {
    signal: "cdp.consoleObjectGetterTriggered",
    severity: "high",
    path: "cdpProbes.consoleObjectGetterTriggered",
  },
  { signal: "cdp.leakedGlobals", severity: "high", path: "cdpProbes.leakedGlobals" },
];

const SIGNALS: readonly Signal[] = [
  { signal: "tls.ja4", severity: "high", path: "documentRequest.tlsClientHello.ja4", needs: "tls" },
  {
    signal: "tls.alpnOffered",
    severity: "medium",
    path: "documentRequest.tlsClientHello.alpnOffered",
    needs: "tls",
  },
  {
    signal: "tls.supportedGroups",
    severity: "medium",
    path: "documentRequest.tlsClientHello.supportedGroups",
    needs: "tls",
  },
  {
    signal: "tls.signatureAlgorithms",
    severity: "medium",
    path: "documentRequest.tlsClientHello.signatureAlgorithms",
    needs: "tls",
  },
  { signal: "http.alpnProtocol", severity: "medium", path: "documentRequest.alpnProtocol", needs: "http" },
  { signal: "http.h2Settings", severity: "medium", path: "documentRequest.h2Settings", needs: "http" },
  {
    signal: "http.document.headerOrder",
    severity: "low",
    path: "documentRequest.headerOrder",
    needs: "http",
  },
  {
    signal: "http.document.sec-ch-ua",
    severity: "high",
    path: "documentRequest.headers",
    keys: ["sec-ch-ua", "sec-ch-ua-mobile", "sec-ch-ua-platform"],
    needs: "http",
  },
  {
    signal: "http.fetch.clientHints",
    severity: "high",
    path: "fetchRequest.headers",
    keys: [
      "sec-ch-ua",
      "sec-ch-ua-platform",
      "sec-ch-ua-platform-version",
      "sec-ch-ua-arch",
      "sec-ch-ua-bitness",
      "sec-ch-ua-full-version-list",
      "sec-fetch-mode",
      "sec-fetch-dest",
    ],
    needs: "http",
  },
  {
    signal: "http.document.accept-language",
    severity: "medium",
    path: "documentRequest.headers.accept-language",
    needs: "http",
  },
  ...PAGE_SIGNALS.map((signal) => ({ ...signal, path: `inPage.${signal.path}` })),
];

/** Compares every signal; only the reference may say "HeadlessChrome", since stock headless Chrome does. */
export function diffOracleCaptures(reference: OracleCapture, candidate: OracleCapture): OracleComparison {
  const statuses = new Map<string, EvidenceStatus>();
  const validityFailures: EvidenceValidityEntry[] = [];
  for (const [observation, statusOf] of Object.entries(OBSERVATIONS)) {
    const referenceStatus = statusOf(reference, false);
    const candidateStatus = statusOf(candidate, true);
    const found = [candidateStatus, referenceStatus];
    const code = found.includes("missing")
      ? "missing_evidence"
      : found.includes("invalid")
        ? "invalid_capture"
        : undefined;
    if (code) validityFailures.push({ observation, referenceStatus, candidateStatus, code });
    if (referenceStatus !== "valid" && candidateStatus !== "valid")
      statuses.set(observation, referenceStatus);
  }

  const diffs: SignalDiff[] = [];
  const skippedSignals: string[] = [];
  const bySeverity = { high: 0, medium: 0, low: 0 };
  let unavailable = 0;
  for (const { signal, severity, path, keys, needs } of SIGNALS) {
    const unusable = needs ? statuses.get(needs) : undefined;
    if (unusable) {
      if (unusable === "unavailable") unavailable++;
      skippedSignals.push(signal);
      continue;
    }
    const expected = read(reference, path, keys);
    const actual = read(candidate, path, keys);
    if (JSON.stringify(expected).replaceAll("HeadlessChrome/", "Chrome/") === JSON.stringify(actual))
      continue;
    bySeverity[severity]++;
    const category = signal.slice(0, signal.indexOf("."));
    diffs.push({ signal, category, severity, reference: expected, candidate: actual });
  }

  const totalChecked = SIGNALS.length - skippedSignals.length;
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
    validityFailures,
    skippedSignals,
    diffs,
  };
}

export function hasStrictFailures(report: Pick<OracleReport, "comparisons">): boolean {
  return (
    report.comparisons.length === 0 ||
    report.comparisons.some(
      ({ summary }) =>
        summary.totalChecked === 0 ||
        summary.validityFailures > 0 ||
        summary.bySeverity.high > 0 ||
        summary.bySeverity.medium > 0,
    )
  );
}

export function formatOracleMarkdown(report: OracleReport): string {
  const cell = (value: unknown) => {
    const text = JSON.stringify(value);
    return `\`${text.length > 96 ? `${text.slice(0, 93)}...` : text}\``;
  };
  const lines = [
    `# Golden Real-Chrome Diff Oracle (${report.generatedAt})`,
    `Host: ${report.hostPlatform}/${report.hostArch}`,
    "",
    "| Profile | Engine | Version | Duration (ms) | JA4 |",
    "|---|---|---|---:|---|",
    ...report.captures.map(
      (c) =>
        `| ${c.profile} | ${c.engine} | ${c.browserVersion} | ${c.durationMs} | \`${c.documentRequest?.tlsClientHello?.ja4 ?? "n/a"}\` |`,
    ),
  ];
  for (const { candidateProfile, referenceProfile, summary, validityFailures, diffs } of report.comparisons) {
    lines.push(
      "",
      `## Diff: ${candidateProfile} vs ${referenceProfile}`,
      `Matched ${summary.matches}/${summary.totalChecked} signals, ${summary.diffs} diffs (high: ${summary.bySeverity.high}, medium: ${summary.bySeverity.medium}, low: ${summary.bySeverity.low}, unavailable: ${summary.unavailable}, invalid evidence: ${summary.validityFailures})`,
      "",
      "| Severity | Signal | Reference | Candidate |",
      "|---|---|---|---|",
      ...validityFailures.map(
        (f) => `| ${f.code} | \`${f.observation}\` | ${f.referenceStatus} | ${f.candidateStatus} |`,
      ),
      ...diffs.map(
        (d) => `| ${d.severity} | \`${d.signal}\` | ${cell(d.reference)} | ${cell(d.candidate)} |`,
      ),
    );
  }
  return `${lines.join("\n")}\n`;
}
