import { describe, expect, test } from "bun:test";
import { generateChromeBrandList } from "@belljar/engine";
import { diffOracleCaptures, hasStrictFailures, type OracleReport } from "../src/diff.ts";
import type { OracleCapture } from "../src/server.ts";
import type { TlsClientHelloInfo } from "../src/tls.ts";

const CHROME_159_FULL = "159.0.7501.42";
const CHROME_159_BRANDS = generateChromeBrandList(159);
const CHROME_159_FULL_LIST = generateChromeBrandList(159, CHROME_159_FULL);

function formatBrandsHeader(brands: ReadonlyArray<{ brand: string; version: string }>): string {
  return brands.map((b) => `"${b.brand}";v="${b.version}"`).join(", ");
}

function makeChrome159Capture() {
  const secChUa = formatBrandsHeader(CHROME_159_BRANDS);
  const secChUaFull = formatBrandsHeader(CHROME_159_FULL_LIST);

  return {
    profile: "golden-real-chrome",
    engine: "real-chrome-headless-new",
    executablePath: "/usr/bin/google-chrome-stable",
    browserVersion: CHROME_159_FULL,
    durationMs: 115,
    documentRequest: {
      alpnProtocol: "h2",
      h2Settings: { initialWindowSize: 6291456 },
      tlsClientHello: {
        ja4: "t13i1516h2_8daaf6152771_cb7bf5808d99",
        sni: null,
        alpnOffered: ["h2", "http/1.1"],
        extensions: ["0010", "002b"],
        supportedGroups: ["11ec", "001d", "0017"],
        signatureAlgorithms: ["0403", "0804"],
      } as TlsClientHelloInfo | null,
      headerOrder: [":method", "user-agent", "sec-ch-ua"],
      headers: <Record<string, string>>{
        "sec-ch-ua": secChUa,
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Linux"',
        "accept-language": "en-US,en;q=0.9",
      },
    },
    fetchRequest: {
      alpnProtocol: "h2",
      h2Settings: { initialWindowSize: 6291456 },
      tlsClientHello: null,
      headerOrder: [":method", "sec-ch-ua"],
      headers: <Record<string, string>>{
        "sec-ch-ua": secChUa,
        "sec-ch-ua-platform": '"Linux"',
        "sec-ch-ua-platform-version": '""',
        "sec-ch-ua-arch": '"x86"',
        "sec-ch-ua-bitness": '"64"',
        "sec-ch-ua-full-version-list": secChUaFull,
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    },
    inPage: {
      navigator: {
        webdriver: false,
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36",
        language: "en-US",
        languages: ["en-US", "en"],
        platform: "Linux x86_64",
        vendor: "Google Inc.",
        hardwareConcurrency: 8,
        deviceMemory: 8,
        maxTouchPoints: 0,
        pdfViewerEnabled: true,
        pluginsLength: 5,
        pluginNames: ["PDF Viewer", "Chrome PDF Viewer"],
        userAgentData: {
          present: true,
          brands: CHROME_159_BRANDS.map((b) => ({ ...b })),
          mobile: false,
          platform: "Linux",
          highEntropy: {
            architecture: "x86",
            bitness: "64",
            platform: "Linux",
            platformVersion: "",
            fullVersionList: CHROME_159_FULL_LIST.map((b) => ({ ...b })),
          },
        },
      },
      intl: { timeZone: "America/New_York", locale: "en-US" },
      screen: {
        width: 1440,
        height: 900,
        availWidth: 1440,
        availHeight: 875,
        colorDepth: 24,
        pixelDepth: 24,
        innerWidth: 1280,
        innerHeight: 633,
        outerWidth: 1280,
        outerHeight: 720,
        devicePixelRatio: 1,
      },
      graphics: {
        webgl1Present: true,
        webgl2Present: true,
        webglVendor: "WebKit",
        webglRenderer: "WebKit WebGL",
        webglUnmaskedVendor: "Google Inc. (Google)" as string | null,
        webglUnmaskedRenderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))" as string | null,
        webglRendererClass: "angle-swiftshader",
        webglMaxTextureSize: 8192 as number | null,
        webgpuPresent: true,
        canvasSupported: true,
        canvasSha256: "canvas-sha-159",
        audioContext: true,
        offlineAudioContext: true,
      },
      fonts: {
        probedFamilies: {
          "sans-serif": 352.1,
          serif: 344.2,
          monospace: 380.4,
          Arial: 352.1,
          "Liberation Sans": 352.1,
          "DejaVu Sans": 374.5,
          "Noto Sans": 360.2,
          emoji: 72,
        },
        distinctFamilyCount: 5,
        emojiWidth: 72,
        metricsSha256: "fonts-sha-159",
      },
      audio: {
        sampleRate: 48000,
        maxChannelCount: 2,
        offlineRenderSha256: "audio-sha-159",
      },
      media: {
        h264: "probably",
        vp9: "probably",
        av1: "probably",
        opusWebm: "probably",
        aacMp4: "probably",
      },
      display: {
        outerGeInner: true,
        availLeScreen: true,
        screenHasWorkArea: true,
        documentHasFocus: true,
        pointerFine: true,
        hoverHover: true,
        colorGamut: "srgb",
      },
      capabilities: {
        serviceWorkerSupported: true,
        serviceWorkerRegisterNative: true,
        serviceWorkerRegisterSource: "function register() { [native code] }",
        serviceWorkerUserAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36",
        notificationPermission: "default",
        notificationsQueryState: "prompt",
        chromePresent: true,
        chromeKeys: ["app", "csi", "loadTimes"],
      },
      cdpProbes: {
        errorStackGetterTriggered: false,
        consoleObjectGetterTriggered: false,
        leakedGlobals: [] as string[],
      },
      timing: { domContentLoadedMs: 18, loadMs: 24 },
    },
  };
}

type TestCapture = ReturnType<typeof makeChrome159Capture>;

function makeMatchingCandidate(reference: TestCapture): TestCapture {
  const cloned = structuredClone(reference);
  cloned.profile = "belljar-engine";
  cloned.engine = "belljar-engine-quiet-cdp";
  cloned.inPage.navigator.userAgent = cloned.inPage.navigator.userAgent.replace(
    /HeadlessChrome\//g,
    "Chrome/",
  );
  if (cloned.inPage.capabilities.serviceWorkerUserAgent) {
    cloned.inPage.capabilities.serviceWorkerUserAgent =
      cloned.inPage.capabilities.serviceWorkerUserAgent.replace(/HeadlessChrome\//g, "Chrome/");
  }
  return cloned;
}

function wrapReport(reference: OracleCapture, candidate: OracleCapture): OracleReport {
  return {
    generatedAt: new Date().toISOString(),
    hostPlatform: "linux",
    hostArch: "x64",
    captures: [reference, candidate],
    comparisons: [diffOracleCaptures(reference, candidate)],
  };
}

describe("oracle self-check (seeded negative controls across all 55 signals & evidence validity)", () => {
  test("baseline clean Chrome 159 capture checks all 55 signals with 0 diffs and passes strict gate", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;

    expect(CHROME_159_BRANDS.map((b) => b.brand)).toEqual(["Google Chrome", "Not/A)Brand", "Chromium"]);
    expect(cmp.summary.totalChecked).toBe(55);
    expect(cmp.summary.matches).toBe(55);
    expect(cmp.summary.diffs).toBe(0);
    expect(cmp.summary.validityFailures).toBe(0);
    expect(hasStrictFailures(report)).toBe(false);
  });

  test("(a) non-native serviceWorker.register fails strict oracle", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.inPage.capabilities.serviceWorkerRegisterNative = false;
    candidate.inPage.capabilities.serviceWorkerRegisterSource = "() => Promise.reject(new Error('blocked'))";

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(true);
    expect(cmp.diffs).toHaveLength(1);
    expect(cmp.diffs[0]).toMatchObject({
      signal: "capabilities.serviceWorkerRegisterNative",
      severity: "high",
      reference: true,
      candidate: false,
    });
  });

  test('(b) missing "Google Chrome" brand fails strict oracle across JS and Client Hint headers', () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    const strippedBrands = [
      { brand: "Not/A)Brand", version: "8" },
      { brand: "Chromium", version: "159" },
    ];
    const strippedFull = [
      { brand: "Not/A)Brand", version: "8.0.0.0" },
      { brand: "Chromium", version: CHROME_159_FULL },
    ];
    candidate.inPage.navigator.userAgentData.brands = strippedBrands;
    candidate.inPage.navigator.userAgentData.highEntropy!.fullVersionList = strippedFull;
    candidate.documentRequest!.headers["sec-ch-ua"] = formatBrandsHeader(strippedBrands);
    candidate.fetchRequest!.headers["sec-ch-ua"] = formatBrandsHeader(strippedBrands);
    candidate.fetchRequest!.headers["sec-ch-ua-full-version-list"] = formatBrandsHeader(strippedFull);

    const report = wrapReport(reference, candidate);
    const signals = report.comparisons[0]!.diffs.map((d) => d.signal);
    expect(hasStrictFailures(report)).toBe(true);
    expect(signals).toEqual(
      expect.arrayContaining([
        "http.document.sec-ch-ua",
        "http.fetch.clientHints",
        "navigator.userAgentData.brands",
        "navigator.userAgentData.fullVersionList",
      ]),
    );
    expect(report.comparisons[0]!.summary.bySeverity.high).toBe(4);
  });

  test("(c) Chrome 159 GREASE order inversion fails strict oracle even with identical brand set", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    const invertedBrands = [CHROME_159_BRANDS[2]!, CHROME_159_BRANDS[1]!, CHROME_159_BRANDS[0]!];
    const invertedFull = [CHROME_159_FULL_LIST[2]!, CHROME_159_FULL_LIST[1]!, CHROME_159_FULL_LIST[0]!];

    candidate.inPage.navigator.userAgentData.brands = invertedBrands;
    candidate.inPage.navigator.userAgentData.highEntropy!.fullVersionList = invertedFull;
    candidate.documentRequest!.headers["sec-ch-ua"] = formatBrandsHeader(invertedBrands);
    candidate.fetchRequest!.headers["sec-ch-ua"] = formatBrandsHeader(invertedBrands);
    candidate.fetchRequest!.headers["sec-ch-ua-full-version-list"] = formatBrandsHeader(invertedFull);

    const report = wrapReport(reference, candidate);
    const signals = report.comparisons[0]!.diffs.map((d) => d.signal);
    expect(hasStrictFailures(report)).toBe(true);
    expect(signals).toEqual(
      expect.arrayContaining([
        "http.document.sec-ch-ua",
        "http.fetch.clientHints",
        "navigator.userAgentData.brands",
        "navigator.userAgentData.fullVersionList",
      ]),
    );
    expect(report.comparisons[0]!.summary.bySeverity.high).toBe(4);
  });

  test("(d) TZ=UTC drift fails strict oracle as high severity", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.inPage.intl.timeZone = "UTC";

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(true);
    expect(cmp.diffs).toHaveLength(1);
    expect(cmp.diffs[0]).toMatchObject({
      signal: "intl.timeZone",
      severity: "high",
      reference: "America/New_York",
      candidate: "UTC",
    });
  });

  test("(e) Error.stack and console.log CDP side-channel leaks fail strict oracle", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.inPage.cdpProbes.errorStackGetterTriggered = true;
    candidate.inPage.cdpProbes.consoleObjectGetterTriggered = true;
    candidate.inPage.cdpProbes.leakedGlobals = ["__cdp_binding__"];

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    const signals = cmp.diffs.map((d) => d.signal);
    expect(hasStrictFailures(report)).toBe(true);
    expect(signals).toEqual([
      "cdp.errorStackGetterTriggered",
      "cdp.consoleObjectGetterTriggered",
      "cdp.leakedGlobals",
    ]);
    expect(cmp.summary.bySeverity.high).toBe(3);
  });

  test("(f) TLS JA4 mismatch fails strict oracle as high severity", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.documentRequest!.tlsClientHello!.ja4 = "t13d1516h2_000000000000_ffffffffffff";

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(true);
    expect(cmp.diffs).toHaveLength(1);
    expect(cmp.diffs[0]).toMatchObject({
      signal: "tls.ja4",
      category: "tls",
      severity: "high",
    });
  });

  test("(g) WebGL, font corpus, and H.264/AAC codec drift fail strict oracle", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.inPage.graphics.webglUnmaskedRenderer = "Disabled";
    candidate.inPage.graphics.webglRendererClass = "none";
    candidate.inPage.fonts.distinctFamilyCount = 1;
    candidate.inPage.fonts.metricsSha256 = "fonts-sha-stripped";
    candidate.inPage.media.h264 = "";
    candidate.inPage.media.aacMp4 = "";

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    const signals = cmp.diffs.map((d) => d.signal);
    expect(hasStrictFailures(report)).toBe(true);
    expect(signals).toEqual(
      expect.arrayContaining([
        "graphics.webglUnmasked",
        "graphics.webglRendererClass",
        "fonts.distinctFamilyCount",
        "fonts.metricsSha256",
        "media.video.h264",
        "media.audio.aacMp4",
      ]),
    );
    expect(cmp.summary.bySeverity.high).toBe(4);
    expect(cmp.summary.bySeverity.medium).toBe(2);
  });

  test("(h) missing TLS on BOTH sides FAILS strict with missing_evidence instead of false-passing", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    reference.documentRequest!.tlsClientHello = null;
    candidate.documentRequest!.tlsClientHello = null;

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(true);
    expect(cmp.summary.validityFailures).toBeGreaterThanOrEqual(1);
    expect(cmp.validityFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          observation: "tls",
          code: "missing_evidence",
          referenceStatus: "missing",
          candidateStatus: "missing",
        }),
      ]),
    );
    expect(cmp.summary.matches).toBeLessThan(55);
  });

  test("(i) invalid geometry on BOTH sides FAILS strict with invalid_capture instead of false-passing", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    reference.inPage.display.outerGeInner = false;
    candidate.inPage.display.outerGeInner = false;

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(true);
    expect(cmp.summary.validityFailures).toBeGreaterThanOrEqual(1);
    expect(cmp.validityFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          observation: "geometry",
          code: "invalid_capture",
          referenceStatus: "invalid",
          candidateStatus: "invalid",
        }),
      ]),
    );
  });

  test("(j) empty comparisons[] array FAILS strict", () => {
    const emptyReport: OracleReport = {
      generatedAt: new Date().toISOString(),
      hostPlatform: "linux",
      hostArch: "x64",
      captures: [],
      comparisons: [],
    };
    expect(hasStrictFailures(emptyReport)).toBe(true);
  });

  test("(k) HeadlessChrome inside ServiceWorkerGlobalScope FAILS strict", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.inPage.capabilities.serviceWorkerUserAgent =
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36";

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(true);
    expect(cmp.diffs.map((d) => d.signal)).toContain("capabilities.serviceWorkerUserAgent");
    expect(cmp.validityFailures).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          observation: "serviceWorkerUserAgent",
          code: "invalid_capture",
          candidateStatus: "invalid",
        }),
      ]),
    );
  });

  test("(l) GPU-less Linux WebGL unavailable on BOTH sides is marked unavailable and excluded from match count", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    for (const cap of [reference, candidate]) {
      cap.inPage.graphics.webgl1Present = false;
      cap.inPage.graphics.webgl2Present = false;
      cap.inPage.graphics.webglUnmaskedVendor = null;
      cap.inPage.graphics.webglUnmaskedRenderer = null;
      cap.inPage.graphics.webglRendererClass = "none";
      cap.inPage.graphics.webglMaxTextureSize = null;
    }

    const report = wrapReport(reference, candidate);
    const cmp = report.comparisons[0]!;
    expect(hasStrictFailures(report)).toBe(false);
    expect(cmp.summary.unavailable).toBe(5);
    expect(cmp.summary.totalChecked).toBe(50);
    expect(cmp.summary.matches).toBe(50);
    expect(cmp.validityFailures).toEqual([]);
    expect(cmp.skippedSignals).toEqual(
      expect.arrayContaining([
        "graphics.webgl1Present",
        "graphics.webgl2Present",
        "graphics.webglUnmasked",
        "graphics.webglRendererClass",
        "graphics.webglMaxTextureSize",
      ]),
    );
  });

  test("(m) a candidate that reloads is a difference: only the reference is taken again", () => {
    const reference = makeChrome159Capture();
    const candidate = makeMatchingCandidate(reference);
    candidate.documentRequest.headerOrder.unshift("cache-control");
    candidate.documentRequest.headers["cache-control"] = "max-age=0";
    const { diffs } = diffOracleCaptures(reference, candidate);
    expect(diffs.map((diff) => diff.signal)).toEqual(["http.document.headerOrder"]);
  });
});
