// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { RenderProfile } from "@belljar/contracts";
import { buildChromeArgs } from "../src/chrome.ts";
import {
  buildChromeScreenInfoArg,
  buildPersonaUserAgent,
  ENGINE_STEALTH_GAP_MAP,
  extractFullBrowserVersion,
  inferGeoFromUpstreamProxy,
  inspectChromeBinary,
  LocalLeaseProvider,
  QuietBrowserControl,
  resolvePersona,
} from "../src/index.ts";

describe("Stealth persona resolution & Chrome arg coherence (unit)", () => {
  test("resolvePersona auto/desktop produces host-coherent desktop persona with deterministic seed", () => {
    const a = resolvePersona({ preset: "auto", geo: "DE", seed: 1337 });
    const b = resolvePersona({ preset: "auto", geo: "DE", seed: 1337 });
    const c = resolvePersona({ preset: "auto", geo: "DE", seed: 7331 });

    expect(a.id).toBe(b.id);
    expect(a.renderProfile).toEqual(b.renderProfile);
    expect(a.coherence.hostOsMatched).toBe(true);
    expect(a.coherence.workerPlatformCoherent).toBe(true);
    expect(a.geo).toBe("DE");
    expect(a.renderProfile.timeZone).toBe("Europe/Berlin");
    expect(a.renderProfile.locale).toBe("de-DE");
    expect(a.renderProfile.acceptLanguage).toContain("de-DE");

    const screen = a.renderProfile.screen;
    expect(screen).toBeDefined();
    if (screen && a.renderProfile.viewport) {
      expect(a.renderProfile.viewport.width).toBeLessThanOrEqual(screen.width);
      expect(a.renderProfile.viewport.height).toBeLessThan(screen.height);
    }
    expect(a.renderProfile.windowPosition).toBeDefined();
    expect((a.renderProfile.windowPosition?.x ?? 0) > 0).toBe(true);
    expect((a.renderProfile.windowPosition?.y ?? 0) > 0).toBe(true);
    expect((a.renderProfile.hardwareConcurrency ?? 0) >= 4).toBe(true);
    expect(c.geo).toBe("DE");
  });

  test("inferGeoFromUpstreamProxy extracts geo from explicit fields, label, or proxy username without leaking secrets", () => {
    const fromExplicit = inferGeoFromUpstreamProxy({
      url: "http://proxy.internal:8080",
      tier: "isp",
      geo: "jp",
    });
    expect(fromExplicit.geo).toBe("JP");

    const fromLabel = inferGeoFromUpstreamProxy({
      url: "http://proxy.internal:8080",
      tier: "residential",
      label: "residential-de-frankfurt-1",
    });
    expect(fromLabel.geo).toBe("DE");

    const fromUser = inferGeoFromUpstreamProxy({
      url: "http://acct-country-gb-session-42:supersecretpass@res.proxy.test:8000",
      tier: "residential",
    });
    expect(fromUser.geo).toBe("GB");

    const persona = resolvePersona("auto", {
      upstreamProxy: {
        url: "http://acct-country-fr-session-9:topsecretpassword@res.proxy.test:8000",
        tier: "residential",
      },
    });
    expect(persona.geo).toBe("FR");
    expect(persona.renderProfile.timeZone).toBe("Europe/Paris");
    expect(persona.renderProfile.locale).toBe("fr-FR");
    expect(JSON.stringify(persona)).not.toContain("topsecretpassword");
  });

  test("cross-OS and mobile personas report coherence boundaries honestly", () => {
    const mobile = resolvePersona({ preset: "android-mobile", geo: "JP", seed: 42 });
    expect(mobile.renderProfile.mobile).toBe(true);
    expect(mobile.renderProfile.maxTouchPoints).toBe(5);
    expect(mobile.renderProfile.platform?.os).toBe("android");
    expect(mobile.renderProfile.platform?.model).toBeTruthy();
    expect(mobile.renderProfile.timeZone).toBe("Asia/Tokyo");
    expect(mobile.renderProfile.locale).toBe("ja-JP");
    expect(mobile.coherence.expectedDeviceMemoryGb).toBeGreaterThan(0);

    const otherOs = process.platform === "darwin" ? "windows-desktop" : "macos-desktop";
    const crossOs = resolvePersona({ preset: otherOs, seed: 7 });
    expect(crossOs.coherence.hostOsMatched).toBe(false);
    expect(crossOs.coherence.workerPlatformCoherent).toBe(false);
    expect(crossOs.coherence.warnings.some((n) => n.includes("WorkerNavigator.platform"))).toBe(true);
  });

  test("buildChromeScreenInfoArg scales logical dimensions to physical pixels when DPR != 1 and preserves default format", () => {
    // Default signature must remain byte-stable for golden oracle parity.
    expect(buildChromeScreenInfoArg(1440, 900, 25)).toBe(
      "--screen-info={1440x900 workAreaLeft=0 workAreaTop=25 workAreaRight=0 workAreaBottom=0}",
    );

    const retina = buildChromeScreenInfoArg(1440, 900, 25, {
      devicePixelRatio: 2,
      workAreaBottom: 40,
      colorDepth: 30,
    });
    expect(retina).toBe(
      "--screen-info={2880x1800 workAreaLeft=0 workAreaTop=50 workAreaRight=0 workAreaBottom=80 devicePixelRatio=2 colorDepth=30}",
    );
  });

  test("buildPersonaUserAgent and extractFullBrowserVersion handle Chrome, HeadlessChrome, Chromium, and custom forks", () => {
    expect(extractFullBrowserVersion("Chrome/158.0.8127.108")).toBe("158.0.8127.108");
    expect(extractFullBrowserVersion("HeadlessChrome/145.0.7000.1")).toBe("145.0.7000.1");
    expect(extractFullBrowserVersion("Chromium/144.0.1234.56")).toBe("144.0.1234.56");
    expect(extractFullBrowserVersion("Ardia/138.0.7100.99")).toBe("138.0.7100.99");

    const winUa = buildPersonaUserAgent(158, {
      mode: "headless-new",
      viewport: { width: 1366, height: 768 },
      platform: {
        os: "windows",
        navigatorPlatform: "Win32",
        uaPlatform: "Windows",
        platformVersion: "15.0.0",
        architecture: "x86",
        bitness: "64",
        model: "",
        mobile: false,
      },
    });
    expect(winUa).toContain("Windows NT 10.0; Win64; x64");
    expect(winUa).toContain("Chrome/158.0.0.0");

    const androidUa = buildPersonaUserAgent(158, {
      mode: "headless-new",
      viewport: { width: 412, height: 915, deviceScaleFactor: 2.625 },
      mobile: true,
      platform: {
        os: "android",
        navigatorPlatform: "Linux armv8l",
        uaPlatform: "Android",
        platformVersion: "14.0.0",
        architecture: "arm",
        bitness: "64",
        model: "Pixel 8",
        mobile: true,
      },
    });
    expect(androidUa).toContain("Linux; Android 10; K");
    expect(androidUa).toContain("Mobile Safari/537.36");
  });

  test("buildChromeArgs includes --window-position and preserves custom non-reserved fork flags", () => {
    const profile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720, deviceScaleFactor: 2 },
      screen: { width: 1512, height: 982, workAreaTop: 32, workAreaBottom: 44 },
      windowPosition: { x: 48, y: 54 },
      locale: "de-DE",
      timeZone: "Europe/Berlin",
    };
    const args = buildChromeArgs(
      {
        renderProfile: profile,
        proxyPort: 19999,
        chromeMajorVersion: 158,
        extraArgs: ["--uxr-seed=12345"],
      },
      "/tmp/belljar-test-profile",
    );
    expect(args).toContain("--window-position=48,54");
    expect(args).toContain("--uxr-seed=12345");
    expect(args.some((a) => a.startsWith("--screen-info={3024x1964"))).toBe(true);
    expect(args.some((a) => a.includes("devicePixelRatio=2"))).toBe(true);
  });

  test("ENGINE_STEALTH_GAP_MAP cleanly separates Belljar native surfaces from C++ Chromium patches", () => {
    expect(ENGINE_STEALTH_GAP_MAP.length).toBeGreaterThanOrEqual(8);
    expect(ENGINE_STEALTH_GAP_MAP.some((e) => e.layer === "belljar_native")).toBe(true);
    expect(ENGINE_STEALTH_GAP_MAP.some((e) => e.layer === "requires_cpp_chromium_patch")).toBe(true);
  });

  test("inspectChromeBinary resolves macOS .app bundle paths cleanly for BELLJAR_CHROME_PATH", () => {
    const macAppPath = "/Applications/Google Chrome.app";
    if (process.platform !== "darwin" || !existsSync(macAppPath)) return;
    const info = inspectChromeBinary(macAppPath);
    expect(info.executablePath).toBe("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
    expect(info.major).toBeGreaterThan(100);
    expect(info.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(info.productName).toBeTruthy();
  });
});

interface StealthProbeResult {
  webdriver: boolean;
  language: string;
  languages: string[];
  timeZone: string;
  intlLocale: string;
  hardwareConcurrency: number;
  dpr: number;
  innerWidth: number;
  innerHeight: number;
  outerWidth: number;
  outerHeight: number;
  screenWidth: number;
  screenHeight: number;
  availHeight: number;
  availTop: number;
  screenX: number;
  screenY: number;
  notificationPermission: string;
  permissionsNotifications: string;
  visibilityState: string;
  hasFocus: boolean;
  prefersDark: boolean;
  maxTouchPoints: number;
  pointerCoarse: boolean;
  hoverNone: boolean;
  ua: string;
  uaMobile: boolean | null;
  uaModel: string | null;
  uaFormFactors: string[] | null;
  navigatorOwnProps: string[];
  webdriverGetterNative: boolean;
  languageGetterNative: boolean;
  coresGetterNative: boolean;
  sameOriginIframe: {
    language: string;
    timeZone: string;
    hardwareConcurrency: number;
    webdriver: boolean;
    ua: string;
  } | null;
  crossOriginIframe: {
    language: string;
    timeZone: string;
    hardwareConcurrency: number;
    webdriver: boolean;
    ua: string;
  } | null;
  worker: {
    language: string;
    timeZone: string;
    hardwareConcurrency: number;
    ua: string;
  } | null;
  nestedWorker: {
    language: string;
    timeZone: string;
    hardwareConcurrency: number;
    ua: string;
  } | null;
  sharedWorker: {
    language: string;
    timeZone: string;
    hardwareConcurrency: number;
    ua: string;
  } | null;
  serviceWorker: {
    language: string;
    timeZone: string;
    hardwareConcurrency: number;
    ua: string;
  } | null;
}

describe("Stealth persona real-Chrome coherence & zero prototype leaks", () => {
  let mainServer: ReturnType<typeof Bun.serve>;
  let crossServer: ReturnType<typeof Bun.serve>;
  let mainOrigin = "";
  let crossOrigin = "";
  const capturedDocHeaders: Record<string, string>[] = [];

  beforeAll(() => {
    crossServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        const html = `<!doctype html><html><body><script>
          const payload = {
            source: "cross-origin-iframe",
            language: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            hardwareConcurrency: navigator.hardwareConcurrency,
            webdriver: navigator.webdriver,
            ua: navigator.userAgent,
          };
          window.parent.postMessage(payload, "*");
        </script></body></html>`;
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    crossOrigin = `http://127.0.0.1:${crossServer.port}`;

    mainServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/worker.js") {
          const js = `self.postMessage({
            language: navigator.language,
            timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            hardwareConcurrency: navigator.hardwareConcurrency,
            ua: navigator.userAgent,
          });`;
          return new Response(js, { headers: { "content-type": "application/javascript" } });
        }
        if (url.pathname === "/nested-worker-parent.js") {
          const js = `
            const child = new Worker("/worker.js");
            child.onmessage = (e) => { self.postMessage(e.data); child.terminate(); };
            child.onerror = () => { self.postMessage(null); };
          `;
          return new Response(js, { headers: { "content-type": "application/javascript" } });
        }
        if (url.pathname === "/shared-worker.js") {
          const js = `
            self.onconnect = (ev) => {
              const port = ev.ports[0];
              port.postMessage({
                language: navigator.language,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                hardwareConcurrency: navigator.hardwareConcurrency,
                ua: navigator.userAgent,
              });
            };
          `;
          return new Response(js, { headers: { "content-type": "application/javascript" } });
        }
        if (url.pathname === "/sw.js") {
          const js = `
            self.addEventListener("install", () => self.skipWaiting());
            self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
            self.addEventListener("message", (e) => {
              e.ports[0]?.postMessage({
                language: navigator.language,
                timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                hardwareConcurrency: navigator.hardwareConcurrency,
                ua: navigator.userAgent,
              });
            });
          `;
          return new Response(js, { headers: { "content-type": "application/javascript" } });
        }
        if (url.pathname === "/iframe") {
          const html = `<!doctype html><html><body><script>
            window.parent.postMessage({
              source: "same-origin-iframe",
              language: navigator.language,
              timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
              hardwareConcurrency: navigator.hardwareConcurrency,
              webdriver: navigator.webdriver,
              ua: navigator.userAgent,
            }, "*");
          </script></body></html>`;
          return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        if (url.pathname === "/probe") {
          const headersObj: Record<string, string> = {};
          req.headers.forEach((v, k) => {
            headersObj[k.toLowerCase()] = v;
          });
          capturedDocHeaders.push(headersObj);
          const html = `<!doctype html><html><head><title>Stealth Probe</title></head><body>
            <pre id="result">pending</pre>
            <iframe id="same" src="/iframe"></iframe>
            <iframe id="cross" src="${crossOrigin}/"></iframe>
            <script>
              const frames = { same: null, cross: null };
              const framesReady = new Promise((resolve) => {
                const timer = setTimeout(resolve, 2500);
                window.addEventListener("message", (e) => {
                  if (e.data && e.data.source === "same-origin-iframe") frames.same = e.data;
                  if (e.data && e.data.source === "cross-origin-iframe") frames.cross = e.data;
                  if (frames.same && frames.cross) {
                    clearTimeout(timer);
                    resolve();
                  }
                });
              });

              async function runWorker() {
                return new Promise((resolve) => {
                  const timer = setTimeout(() => resolve(null), 2000);
                  const w = new Worker("/worker.js");
                  w.onmessage = (e) => { clearTimeout(timer); w.terminate(); resolve(e.data); };
                  w.onerror = () => { clearTimeout(timer); resolve(null); };
                });
              }

              async function runNestedWorker() {
                return new Promise((resolve) => {
                  const timer = setTimeout(() => resolve(null), 2500);
                  const w = new Worker("/nested-worker-parent.js");
                  w.onmessage = (e) => { clearTimeout(timer); w.terminate(); resolve(e.data); };
                  w.onerror = () => { clearTimeout(timer); resolve(null); };
                });
              }

              async function runSharedWorker() {
                if (typeof SharedWorker === "undefined") return null;
                return new Promise((resolve) => {
                  const timer = setTimeout(() => resolve(null), 2500);
                  try {
                    const sw = new SharedWorker("/shared-worker.js");
                    sw.port.onmessage = (e) => { clearTimeout(timer); sw.port.close(); resolve(e.data); };
                    sw.onerror = () => { clearTimeout(timer); resolve(null); };
                  } catch {
                    clearTimeout(timer);
                    resolve(null);
                  }
                });
              }

              async function runServiceWorker() {
                if (!navigator.serviceWorker) return null;
                try {
                  const reg = await navigator.serviceWorker.register("/sw.js");
                  await navigator.serviceWorker.ready;
                  const sw = reg.active || reg.waiting || reg.installing;
                  if (!sw) return null;
                  return await new Promise((resolve) => {
                    const timer = setTimeout(() => resolve(null), 2000);
                    const ch = new MessageChannel();
                    ch.port1.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
                    sw.postMessage({ ping: true }, [ch.port2]);
                  });
                } catch {
                  return null;
                }
              }

              (async () => {
                await framesReady;
                const [worker, nestedWorker, sharedWorker, serviceWorker] = await Promise.all([
                  runWorker(),
                  runNestedWorker(),
                  runSharedWorker(),
                  runServiceWorker(),
                ]);
                let permNotif = "error";
                try {
                  permNotif = (await navigator.permissions.query({ name: "notifications" })).state;
                } catch {}
                let uaMobile = null;
                let uaModel = null;
                let uaFormFactors = null;
                try {
                  if (navigator.userAgentData) {
                    uaMobile = navigator.userAgentData.mobile;
                    const he = await navigator.userAgentData.getHighEntropyValues(["model", "formFactors"]);
                    uaModel = he.model ?? null;
                    uaFormFactors = Array.isArray(he.formFactors) ? he.formFactors : null;
                  }
                } catch {}

                const wdGet = Object.getOwnPropertyDescriptor(Navigator.prototype, "webdriver")?.get;
                const langGet = Object.getOwnPropertyDescriptor(Navigator.prototype, "language")?.get;
                const coreGet = Object.getOwnPropertyDescriptor(Navigator.prototype, "hardwareConcurrency")?.get;

                const resolved = Intl.DateTimeFormat().resolvedOptions();
                const out = {
                  webdriver: navigator.webdriver,
                  language: navigator.language,
                  languages: [...navigator.languages],
                  timeZone: resolved.timeZone,
                  intlLocale: resolved.locale,
                  hardwareConcurrency: navigator.hardwareConcurrency,
                  dpr: window.devicePixelRatio,
                  innerWidth: window.innerWidth,
                  innerHeight: window.innerHeight,
                  outerWidth: window.outerWidth,
                  outerHeight: window.outerHeight,
                  screenWidth: screen.width,
                  screenHeight: screen.height,
                  availHeight: screen.availHeight,
                  availTop: screen.availTop,
                  screenX: window.screenX,
                  screenY: window.screenY,
                  notificationPermission: typeof Notification !== "undefined" ? Notification.permission : "missing",
                  permissionsNotifications: permNotif,
                  visibilityState: document.visibilityState,
                  hasFocus: document.hasFocus(),
                  prefersDark: matchMedia("(prefers-color-scheme: dark)").matches,
                  maxTouchPoints: navigator.maxTouchPoints,
                  pointerCoarse: matchMedia("(pointer: coarse)").matches,
                  hoverNone: matchMedia("(hover: none)").matches,
                  ua: navigator.userAgent,
                  uaMobile,
                  uaModel,
                  uaFormFactors,
                  navigatorOwnProps: Object.getOwnPropertyNames(navigator),
                  webdriverGetterNative: Boolean(wdGet && /\\[native code\\]/.test(Function.prototype.toString.call(wdGet))),
                  languageGetterNative: Boolean(langGet && /\\[native code\\]/.test(Function.prototype.toString.call(langGet))),
                  coresGetterNative: Boolean(coreGet && /\\[native code\\]/.test(Function.prototype.toString.call(coreGet))),
                  sameOriginIframe: frames.same,
                  crossOriginIframe: frames.cross,
                  worker,
                  nestedWorker,
                  sharedWorker,
                  serviceWorker,
                };
                document.getElementById("result").textContent = JSON.stringify(out);
              })();
            </script>
          </body></html>`;
          return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    mainOrigin = `http://127.0.0.1:${mainServer.port}`;
  });

  afterAll(() => {
    mainServer?.stop(true);
    crossServer?.stop(true);
  });

  async function readProbeResult(
    control: Awaited<ReturnType<LocalLeaseProvider["openControl"]>>,
  ): Promise<StealthProbeResult> {
    const deadline = Date.now() + 6_000;
    while (Date.now() < deadline) {
      const text = await control.evaluateIsolated<string>(
        'document.getElementById("result")?.textContent ?? "pending"',
      );
      if (text && text !== "pending") {
        return JSON.parse(text) as StealthProbeResult;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
    throw new Error("Timed out waiting for stealth probe result");
  }

  test("desktop DE persona with DPR=2 enforces HTTP/JS/iframe/worker/SW/new-tab coherence and zero prototype leaks", async () => {
    capturedDocHeaders.length = 0;
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const persona = resolvePersona({
      preset: "desktop",
      geo: "DE",
      hardwareConcurrency: 8,
      viewport: { width: 1280, height: 720, deviceScaleFactor: 2 },
      colorScheme: "dark",
      seed: 101,
    });

    try {
      const acquired = await provider.acquire(
        {
          principalId: "stealth-desktop-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: persona.renderProfile,
          egressPolicy: { allowLoopbackOrigins: [mainOrigin, crossOrigin] },
          deadlineMs: Date.now() + 30_000,
        },
        "stealth-desktop-req",
        Date.now() + 30_000,
      );
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;

      const ready = await provider.ready(acquired);
      const control = await provider.openControl(ready.lease, "full", { token: ready.controlToken.token });
      try {
        await control.navigate(`${mainOrigin}/probe`, { waitUntil: "load", timeoutMs: 10_000 });
        const probe = await readProbeResult(control);

        // HTTP headers coherence
        const docHeaders = capturedDocHeaders[0];
        expect(docHeaders).toBeDefined();
        expect(docHeaders?.["accept-language"]).toBe(persona.renderProfile.acceptLanguage);
        expect(docHeaders?.["user-agent"]).not.toContain("HeadlessChrome");
        expect(docHeaders?.["sec-ch-ua-mobile"]).toBe("?0");
        expect(docHeaders?.["sec-fetch-dest"]).toBe("document");
        expect(docHeaders?.["sec-fetch-mode"]).toBe("navigate");

        // Main frame coherence
        expect(probe.webdriver).toBe(false);
        expect(probe.ua).not.toContain("HeadlessChrome");
        expect(probe.language).toBe("de-DE");
        expect(probe.languages[0]).toBe("de-DE");
        expect(probe.timeZone).toBe("Europe/Berlin");
        expect(probe.intlLocale.startsWith("de")).toBe(true);
        expect(probe.hardwareConcurrency).toBe(8);
        expect(probe.dpr).toBe(2);
        expect(probe.outerHeight).toBeGreaterThan(probe.innerHeight);
        // --disable-infobars eliminates Chrome's 56px automation infobar delta (stock Chrome chromeHeight ~87px, not 143px).
        expect(probe.outerHeight - probe.innerHeight).toBeLessThan(110);
        expect(probe.availHeight).toBeLessThan(probe.screenHeight);
        expect(probe.screenX).toBeGreaterThan(0);
        expect(probe.screenY).toBeGreaterThan(0);
        expect(probe.notificationPermission).toBe("default");
        expect(probe.permissionsNotifications).toBe("prompt");
        expect(probe.visibilityState).toBe("visible");
        expect(probe.hasFocus).toBe(true);
        expect(probe.prefersDark).toBe(true);
        expect(probe.uaMobile).toBe(false);
        expect(probe.uaFormFactors).toEqual(["Desktop"]);

        // Zero prototype pollution
        expect(probe.navigatorOwnProps).toEqual([]);
        expect(probe.webdriverGetterNative).toBe(true);
        expect(probe.languageGetterNative).toBe(true);
        expect(probe.coresGetterNative).toBe(true);

        // Same-origin iframe, cross-origin OOPIF, dedicated Worker, and ServiceWorker coherence
        expect(probe.sameOriginIframe).not.toBeNull();
        expect(probe.sameOriginIframe?.language).toBe("de-DE");
        expect(probe.sameOriginIframe?.timeZone).toBe("Europe/Berlin");
        expect(probe.sameOriginIframe?.hardwareConcurrency).toBe(8);
        expect(probe.sameOriginIframe?.webdriver).toBe(false);

        expect(probe.crossOriginIframe).not.toBeNull();
        expect(probe.crossOriginIframe?.language).toBe("de-DE");
        expect(probe.crossOriginIframe?.timeZone).toBe("Europe/Berlin");
        expect(probe.crossOriginIframe?.hardwareConcurrency).toBe(8);
        expect(probe.crossOriginIframe?.webdriver).toBe(false);

        expect(probe.worker).not.toBeNull();
        expect(probe.worker?.language).toBe("de-DE");
        expect(probe.worker?.timeZone).toBe("Europe/Berlin");
        expect(probe.worker?.hardwareConcurrency).toBe(8);
        expect(probe.worker?.ua).not.toContain("HeadlessChrome");

        expect(probe.nestedWorker).not.toBeNull();
        expect(probe.nestedWorker?.language).toBe("de-DE");
        expect(probe.nestedWorker?.timeZone).toBe("Europe/Berlin");
        expect(probe.nestedWorker?.hardwareConcurrency).toBe(8);
        expect(probe.nestedWorker?.ua).not.toContain("HeadlessChrome");

        expect(probe.sharedWorker).not.toBeNull();
        expect(probe.sharedWorker?.language).toBe("de-DE");
        expect(probe.sharedWorker?.timeZone).toBe("Europe/Berlin");
        expect(probe.sharedWorker?.hardwareConcurrency).toBe(8);
        expect(probe.sharedWorker?.ua).not.toContain("HeadlessChrome");

        expect(probe.serviceWorker).not.toBeNull();
        expect(probe.serviceWorker?.language).toBe("de-DE");
        expect(probe.serviceWorker?.timeZone).toBe("Europe/Berlin");
        expect(probe.serviceWorker?.hardwareConcurrency).toBe(8);
        expect(probe.serviceWorker?.ua).not.toContain("HeadlessChrome");

        // New tab inherits full persona
        expect(control instanceof QuietBrowserControl).toBe(true);
        if (control instanceof QuietBrowserControl) {
          await control.openTab(`${mainOrigin}/probe`);
          const tabProbe = await readProbeResult(control);
          expect(tabProbe.language).toBe("de-DE");
          expect(tabProbe.timeZone).toBe("Europe/Berlin");
          expect(tabProbe.hardwareConcurrency).toBe(8);
          expect(tabProbe.outerHeight).toBeGreaterThan(tabProbe.innerHeight);
          expect(tabProbe.navigatorOwnProps).toEqual([]);
        }
      } finally {
        await control.close();
        await provider.end(ready.lease.leaseId, ready.lease.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  }, 25_000);

  test("android-mobile JP persona sets mobile touch, coarse pointer, UA-CH mobile/model, and zero prototype leaks", async () => {
    capturedDocHeaders.length = 0;
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const persona = resolvePersona({
      preset: "android-mobile",
      geo: "JP",
      seed: 202,
    });

    try {
      const acquired = await provider.acquire(
        {
          principalId: "stealth-mobile-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: persona.renderProfile,
          egressPolicy: { allowLoopbackOrigins: [mainOrigin, crossOrigin] },
          deadlineMs: Date.now() + 30_000,
        },
        "stealth-mobile-req",
        Date.now() + 30_000,
      );
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;

      const ready = await provider.ready(acquired);
      const control = await provider.openControl(ready.lease, "full", { token: ready.controlToken.token });
      try {
        await control.navigate(`${mainOrigin}/probe`, { waitUntil: "load", timeoutMs: 10_000 });
        const probe = await readProbeResult(control);

        const docHeaders = capturedDocHeaders[0];
        expect(docHeaders?.["sec-ch-ua-mobile"]).toBe("?1");
        expect(docHeaders?.["accept-language"]).toBe(persona.renderProfile.acceptLanguage);
        expect(docHeaders?.["user-agent"]).toContain("Android");

        expect(probe.webdriver).toBe(false);
        expect(probe.language).toBe("ja-JP");
        expect(probe.timeZone).toBe("Asia/Tokyo");
        expect(probe.maxTouchPoints).toBe(5);
        expect(probe.pointerCoarse).toBe(true);
        expect(probe.hoverNone).toBe(true);
        expect(probe.uaMobile).toBe(true);
        expect(probe.uaModel).toBe(persona.renderProfile.platform?.model ?? null);
        expect(probe.uaFormFactors).toEqual(["Mobile"]);
        expect(probe.navigatorOwnProps).toEqual([]);
        expect(probe.webdriverGetterNative).toBe(true);
      } finally {
        await control.close();
        await provider.end(ready.lease.leaseId, ready.lease.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  }, 25_000);
});
