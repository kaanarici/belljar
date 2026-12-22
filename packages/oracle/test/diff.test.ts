import { describe, expect, test } from "bun:test";
import { diffOracleCaptures, hasStrictFailures, type OracleReport } from "../src/diff.ts";
import type { OracleCapture } from "../src/server.ts";

function makeCapture(overrides: Partial<OracleCapture> = {}): OracleCapture {
  return {
    profile: "golden-real-chrome",
    engine: "real-chrome-headless-new",
    executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    browserVersion: "158.0.8127.108",
    durationMs: 120,
    documentRequest: {
      path: "/",
      httpVersion: "2.0",
      alpnProtocol: "h2",
      tlsProtocol: "TLSv1.3",
      tlsCipher: "TLS_AES_128_GCM_SHA256",
      h2Settings: { initialWindowSize: 6291456 },
      tlsClientHello: {
        protocol: "TLSv1.3",
        ja4: "t13i1516h2_8daaf6152771_cb7bf5808d99",
        sni: null,
        alpnOffered: ["h2", "http/1.1"],
        cipherCount: 15,
        extensionCount: 16,
        ciphers: ["1301"],
        extensions: ["0010"],
        supportedGroups: ["11ec", "001d"],
        signatureAlgorithms: ["0403", "0804"],
      },
      headerOrder: [":method", "user-agent", "sec-ch-ua"],
      headers: {
        "sec-ch-ua": '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"macOS"',
        "accept-language": "en-US,en;q=0.9",
      },
    },
    fetchRequest: {
      path: "/echo",
      httpVersion: "2.0",
      alpnProtocol: "h2",
      tlsProtocol: "TLSv1.3",
      tlsCipher: "TLS_AES_128_GCM_SHA256",
      h2Settings: { initialWindowSize: 6291456 },
      tlsClientHello: null,
      headerOrder: [":method", "sec-ch-ua"],
      headers: {
        "sec-ch-ua": '"Chromium";v="158", "Not.A/Brand";v="24", "Google Chrome";v="158"',
        "sec-ch-ua-platform": '"macOS"',
        "sec-ch-ua-platform-version": '"27.0.0"',
        "sec-ch-ua-arch": '"arm"',
        "sec-ch-ua-bitness": '"64"',
        "sec-ch-ua-full-version-list":
          '"Chromium";v="158.0.8127.108", "Not.A/Brand";v="24.0.0.0", "Google Chrome";v="158.0.8127.108"',
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    },
    inPage: {
      navigator: {
        webdriver: false,
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36",
        language: "en-US",
        languages: ["en-US", "en"],
        platform: "MacIntel",
        vendor: "Google Inc.",
        hardwareConcurrency: 12,
        deviceMemory: 8,
        maxTouchPoints: 0,
        pdfViewerEnabled: true,
        pluginsLength: 5,
        pluginNames: ["PDF Viewer"],
        userAgentData: {
          present: true,
          brands: [
            { brand: "Chromium", version: "158" },
            { brand: "Not.A/Brand", version: "24" },
            { brand: "Google Chrome", version: "158" },
          ],
          mobile: false,
          platform: "macOS",
          highEntropy: {
            architecture: "arm",
            bitness: "64",
            platform: "macOS",
            platformVersion: "27.0.0",
            fullVersionList: [
              { brand: "Chromium", version: "158.0.8127.108" },
              { brand: "Not.A/Brand", version: "24.0.0.0" },
              { brand: "Google Chrome", version: "158.0.8127.108" },
            ],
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
        innerHeight: 577,
        outerWidth: 1280,
        outerHeight: 720,
        devicePixelRatio: 1,
      },
      graphics: {
        webgl1Present: true,
        webgl2Present: true,
        webglVendor: "WebKit",
        webglRenderer: "WebKit WebGL",
        webglUnmaskedVendor: "Google Inc. (Apple)",
        webglUnmaskedRenderer: "ANGLE (Apple)",
        webglRendererClass: "angle",
        webglMaxTextureSize: 16384,
        webgpuPresent: true,
        canvasSupported: true,
        canvasSha256: "abc123",
        audioContext: true,
        offlineAudioContext: true,
      },
      fonts: {
        probedFamilies: {
          "sans-serif": 352.1,
          serif: 344.2,
          monospace: 380.4,
          Arial: 352.1,
          "Liberation Sans": 380.4,
          "DejaVu Sans": 380.4,
          "Noto Sans": 380.4,
          emoji: 72,
        },
        distinctFamilyCount: 4,
        emojiWidth: 72,
        metricsSha256: "fonts-sha-1",
      },
      audio: {
        sampleRate: 48000,
        maxChannelCount: 2,
        offlineRenderSha256: "audio-sha-1",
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
        colorGamut: "p3",
      },
      capabilities: {
        serviceWorkerSupported: true,
        serviceWorkerRegisterNative: true,
        serviceWorkerRegisterSource: "function register() { [native code] }",
        serviceWorkerUserAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36",
        notificationPermission: "default",
        notificationsQueryState: "prompt",
        chromePresent: true,
        chromeKeys: ["app", "csi", "loadTimes"],
      },
      cdpProbes: {
        errorStackGetterTriggered: false,
        consoleObjectGetterTriggered: false,
        leakedGlobals: [],
      },
      timing: { domContentLoadedMs: 20, loadMs: 25 },
    },
    ...overrides,
  };
}

describe("diffOracleCaptures", () => {
  test("passes strict check with 0 diffs when candidate matches golden with clean Chrome UA", () => {
    const reference = makeCapture();
    const candidate = makeCapture({
      profile: "belljar-engine",
      engine: "belljar-engine-quiet-cdp",
      inPage: {
        ...reference.inPage,
        navigator: {
          ...reference.inPage.navigator,
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        },
        capabilities: {
          ...reference.inPage.capabilities,
          serviceWorkerUserAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        },
      },
    });

    const comparison = diffOracleCaptures(reference, candidate);
    expect(comparison.summary.totalChecked).toBeGreaterThanOrEqual(45);
    expect(comparison.summary.diffs).toBe(0);
    const report: OracleReport = {
      generatedAt: new Date().toISOString(),
      hostPlatform: "darwin",
      hostArch: "arm64",
      captures: [reference, candidate],
      comparisons: [comparison],
    };
    expect(hasStrictFailures(report)).toBe(false);
  });

  test("flags HeadlessChrome UA, SW stub, and CDP getter leaks as high severity", () => {
    const reference = makeCapture();
    const leaky = makeCapture({
      profile: "leaky-candidate",
      engine: "leaky-engine",
      inPage: {
        ...reference.inPage,
        capabilities: {
          ...reference.inPage.capabilities,
          serviceWorkerRegisterNative: false,
        },
        cdpProbes: {
          errorStackGetterTriggered: true,
          consoleObjectGetterTriggered: false,
          leakedGlobals: ["__playwright__binding__"],
        },
      },
    });

    const comparison = diffOracleCaptures(reference, leaky);
    const signals = comparison.diffs.map((d) => d.signal);
    expect(signals).toContain("navigator.userAgent");
    expect(signals).toContain("capabilities.serviceWorkerUserAgent");
    expect(signals).toContain("capabilities.serviceWorkerRegisterNative");
    expect(signals).toContain("cdp.errorStackGetterTriggered");
    expect(signals).toContain("cdp.leakedGlobals");
    expect(comparison.summary.bySeverity.high).toBe(5);
  });

  test("detects stripped font corpus, missing WebGL/H.264 codecs, and broken viewport coherence", () => {
    const reference = makeCapture();
    const degraded = makeCapture({
      profile: "minimal-vm",
      engine: "minimal-vm",
      inPage: {
        ...reference.inPage,
        navigator: {
          ...reference.inPage.navigator,
          userAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        },
        capabilities: {
          ...reference.inPage.capabilities,
          serviceWorkerUserAgent:
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36",
        },
        graphics: {
          ...reference.inPage.graphics,
          webgl1Present: false,
          webgl2Present: false,
          webglRendererClass: "none",
        },
        fonts: {
          ...reference.inPage.fonts,
          distinctFamilyCount: 1,
          metricsSha256: "fonts-sha-minimal",
        },
        media: {
          ...reference.inPage.media,
          h264: "",
        },
        display: {
          ...reference.inPage.display,
          outerGeInner: false,
        },
      },
    });

    const comparison = diffOracleCaptures(reference, degraded);
    const signals = comparison.diffs.map((d) => d.signal);
    expect(signals).toContain("graphics.webgl1Present");
    expect(signals).toContain("graphics.webgl2Present");
    expect(signals).toContain("graphics.webglRendererClass");
    expect(signals).toContain("fonts.distinctFamilyCount");
    expect(signals).toContain("fonts.metricsSha256");
    expect(signals).toContain("media.video.h264");
    expect(signals).toContain("display.viewportOuterCoherence");
    expect(comparison.summary.bySeverity.high).toBe(5);
  });

  test("a candidate that reloads is still a difference: only the reference is taken again", () => {
    const visit = makeCapture();
    const request = visit.documentRequest;
    if (!request) throw new Error("fixture has no document request");
    const reload = makeCapture({
      profile: "belljar",
      documentRequest: {
        ...request,
        headerOrder: [":method", "cache-control", "user-agent", "sec-ch-ua"],
        headers: { ...request.headers, "cache-control": "max-age=0" },
      },
    });
    expect(diffOracleCaptures(visit, reload).diffs.map((d) => d.signal)).toContain(
      "http.document.headerOrder",
    );
  });
});
