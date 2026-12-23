import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import { isProcessAlive } from "@belljar/contracts";
import { type CdpTransport, QuietCdpClient, QuietCdpViolationError } from "../src/cdp.ts";
import { buildChromeArgs } from "../src/chrome.ts";
import { generateChromeBrandList } from "../src/identity.ts";
import { LocalLeaseProvider } from "../src/local-provider.ts";
import { buildPersonaUserAgent } from "../src/persona.ts";
import { PAGE_FACTS } from "../src/worlds.ts";

import { FakeChrome, until } from "./fake-chrome.ts";

describe("Quiet CDP & Identity invariants", () => {
  test("QuietCdpClient structurally refuses Runtime.enable", async () => {
    const noopTransport = {
      send() {},
      onMessage() {},
      onClose() {},
      close() {},
    };
    const client = new QuietCdpClient(noopTransport);
    await expect(client.send("Runtime.enable", undefined, "session-1")).rejects.toThrow(
      QuietCdpViolationError,
    );
    client.close();
  });

  test("generateChromeBrandList matches Chromium GREASE destination-index permutation for Chrome 158, 159, 147, and 160", () => {
    expect(generateChromeBrandList(158)).toEqual([
      { brand: "Chromium", version: "158" },
      { brand: "Not.A/Brand", version: "24" },
      { brand: "Google Chrome", version: "158" },
    ]);
    expect(generateChromeBrandList(158, "158.0.8127.108")).toEqual([
      { brand: "Chromium", version: "158.0.8127.108" },
      { brand: "Not.A/Brand", version: "24.0.0.0" },
      { brand: "Google Chrome", version: "158.0.8127.108" },
    ]);
    expect(generateChromeBrandList(159)).toEqual([
      { brand: "Google Chrome", version: "159" },
      { brand: "Not/A)Brand", version: "8" },
      { brand: "Chromium", version: "159" },
    ]);
    expect(generateChromeBrandList(159, "159.0.8154.58")).toEqual([
      { brand: "Google Chrome", version: "159.0.8154.58" },
      { brand: "Not/A)Brand", version: "8.0.0.0" },
      { brand: "Chromium", version: "159.0.8154.58" },
    ]);
    expect(generateChromeBrandList(147)).toEqual([
      { brand: "Google Chrome", version: "147" },
      { brand: "Not.A/Brand", version: "8" },
      { brand: "Chromium", version: "147" },
    ]);
    expect(generateChromeBrandList(160)).toEqual([
      { brand: "Chromium", version: "160" },
      { brand: "Google Chrome", version: "160" },
      { brand: "Not)A;Brand", version: "99" },
    ]);
  });
});

describe("LocalLeaseProvider", () => {
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/img.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(Buffer.alloc(256, 7));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(
        '<!doctype html><html><body><h1 id="title">belljar-pool-ok</h1><img src="/img.png" alt="test"></body></html>',
      );
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as net.AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("a browser that waited is ready in no time, keeps to its rules, and leaves no process behind", async () => {
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    const provider = new LocalLeaseProvider({ warmPoolSize: 2, maxConcurrent: 1 });
    let pids: number[] = [];
    try {
      await provider.warmup(renderProfile);
      expect(provider.capacity().warmSlots).toBe(2);
      const lease = provider.acquire({
        principalId: "principal-alpha",
        renderProfile,
        egressPolicy: { allowLoopbackOrigins: [origin], stripResourceTypes: ["image"] },
        deadlineMs: Date.now() + 15_000,
        capability: "interact",
      });
      const { receipt, control } = await lease.ready;
      expect(receipt).toMatchObject({ bootMode: "warm_pool", isolationClass: "process_single_use" });
      expect(receipt.phases.totalReadyMs).toBeLessThan(200);

      const nav = await control.navigate(`${origin}/`, { waitUntil: "load" });
      expect(nav.receipt.outcome).toBe("ok");
      expect(await control.queryText("#title")).toBe("belljar-pool-ok");
      const blockedNav = await control.navigate("http://169.254.169.254/latest/meta-data/");
      expect(blockedNav.receipt.outcome).toBe("egress_refused");
      const receipts = control.networkReceipts();
      expect(receipts.some((r) => r.url.endsWith("/img.png") && !r.allowed)).toBe(true);

      // What Chrome and the proxy both saw is counted once.
      const brokerTotal = receipts
        .filter((r) => r.allowed && r.bytesReceived > 0 && r.requestHeaders.accept !== undefined)
        .reduce((total, r) => total + r.bytesSent + r.bytesReceived, 0);
      const traced = Object.values(control.flightTrace().bytesByResourceType);
      const traceTotal = traced.reduce((total, bytes) => total + bytes, 0);
      expect(traceTotal).toBeGreaterThan(0);
      if (brokerTotal > 0) expect(traceTotal).toBeLessThan(brokerTotal * 2);

      pids = provider.liveTrackedPids;
      expect(pids.length).toBeGreaterThan(0);
      const { reapedPid } = await lease.end("completed");
      expect(pids).toContain(reapedPid as number);
      expect(isProcessAlive(reapedPid as number)).toBe(false);
    } finally {
      await provider.close();
    }
    expect(pids.filter(isProcessAlive)).toEqual([]);
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("QuietCdpClient.send honors timeoutMs/AbortSignal and stalled Chrome startup is SIGKILLed and reaped on deadline or end()", async () => {
    // 1. Unit check: QuietCdpClient.send rejects on timeoutMs and AbortSignal cleanly.
    const stalledTransport = {
      send() {},
      onMessage() {},
      onClose() {},
      close() {},
    };
    const cdp = new QuietCdpClient(stalledTransport);
    await expect(cdp.send("Browser.getVersion", undefined, { timeoutMs: 25 })).rejects.toThrow(/timed out/i);

    const ac = new AbortController();
    const abortedCall = cdp.send("Browser.getVersion", undefined, { signal: ac.signal });
    setTimeout(() => ac.abort(new Error("lease_aborted")), 15);
    await expect(abortedCall).rejects.toThrow("lease_aborted");
    cdp.close();

    // 2. Real process check: fake Chrome binary that answers --version then stalls on CDP pipe.
    const fakeDir = mkdtempSync(join(tmpdir(), "belljar-stalled-chrome-"));
    const fakeChrome = join(fakeDir, "stalled-chrome.sh");
    writeFileSync(
      fakeChrome,
      `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "--version" ]; then
    echo "Google Chrome 130.0.0.0"
    exit 0
  fi
done
exec sleep 60
`,
      "utf8",
    );
    chmodSync(fakeChrome, 0o755);

    const provider = new LocalLeaseProvider({
      executablePath: fakeChrome,
      warmPoolSize: 0,
      maxConcurrent: 2,
      slotStartupTimeoutMs: 5_000,
    });
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
    };

    const starting = (deadlineMs: number) => {
      const lease = provider.acquire({ principalId: "p", renderProfile, egressPolicy: {}, deadlineMs });
      lease.ready.catch(() => {});
      return lease;
    };
    try {
      // Its time runs out before Chrome has said a word.
      const startedAt = Date.now();
      const late = starting(startedAt + 200);
      await expect(late.ready).rejects.toThrow();
      expect((await late.gone).reason).toBe("deadline_expired");
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(provider.liveTrackedPids).toEqual([]);

      // Somebody ends it.
      const ended = starting(startedAt + 10_000);
      await until(() => provider.liveTrackedPids.length > 0, "a process");
      const [pid] = provider.liveTrackedPids;
      expect((await ended.end("client_ended")).reapedPid).toBe(pid as number);
      await expect(ended.ready).rejects.toThrow();
      expect(isProcessAlive(pid as number)).toBe(false);
    } finally {
      await provider.close();
      rmSync(fakeDir, { recursive: true, force: true });
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("control.navigate distinguishes upstream proxy CONNECT 407 failure from host egress policy refusal", async () => {
    const denyingProxy = http.createServer((_req, res) => {
      res.writeHead(407, { "content-type": "text/plain" });
      res.end("Proxy Auth Required");
    });
    denyingProxy.on("connect", (_req, sock) => {
      sock.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
    });
    denyingProxy.listen(0, "127.0.0.1");
    await once(denyingProxy, "listening");
    const proxyPort = (denyingProxy.address() as net.AddressInfo).port;

    const provider = new LocalLeaseProvider({
      warmPoolSize: 0,
      maxConcurrent: 1,
      upstreamProxy: {
        url: `http://127.0.0.1:${proxyPort}`,
        tier: "isp",
      },
    });
    try {
      const deadline = Date.now() + 15_000;
      const pending = provider.acquire({
        principalId: "proxy-407-check",
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: ["https://127.0.0.1:44443"] },
        deadlineMs: deadline,
      });
      const { control: ctrl } = await pending.ready;
      const nav = await ctrl.navigate("https://127.0.0.1:44443/", { waitUntil: "domcontentloaded" });
      expect(nav.receipt.outcome).toBe("action_failed");
      expect(nav.receipt.detail).toContain("upstream_proxy_failed");
      expect(nav.receipt.detail).toContain("upstream_proxy_connect_407");
      expect(nav.receipt.detail).not.toContain("refused by egress policy");
      await pending.end("completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => denyingProxy.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("buildChromeArgs enforces WebRTC non-proxied UDP block, clean UA, workArea inset, and opt-in lavapipe/xvfb", () => {
    const profile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    const defaultArgs = buildChromeArgs(
      {
        executablePath: "chrome",
        profile,
        proxyPort: 18080,
        major: 158,
      },
      "/tmp/test-profile",
    );
    expect(defaultArgs).toContain("--webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(defaultArgs).toContain("--headless=new");
    expect(defaultArgs).not.toContain("--disable-background-timer-throttling");
    expect(defaultArgs).not.toContain("--disable-renderer-backgrounding");
    expect(defaultArgs).not.toContain("--disable-backgrounding-occluded-windows");
    expect(defaultArgs).toContain("--disable-breakpad");
    const defaultDisableFeatures = defaultArgs.filter((arg) => arg.startsWith("--disable-features="));
    expect(defaultDisableFeatures).toEqual([
      "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,HttpsUpgrades,HttpsFirstBalancedMode,WebUIOmniboxPopup,SpareRendererForSitePerProcess,WebPaymentsJustInTimePaymentApp",
    ]);
    expect(defaultArgs).toContain(
      "--screen-info={1440x900 workAreaLeft=0 workAreaTop=25 workAreaRight=0 workAreaBottom=0}",
    );
    const uaFlag = defaultArgs.find((arg) => arg.startsWith("--user-agent="));
    expect(uaFlag).toBe(`--user-agent=${buildPersonaUserAgent(158)}`);
    expect(uaFlag).not.toContain("HeadlessChrome");

    const mergedExtraArgs = buildChromeArgs(
      {
        executablePath: "chrome",
        profile,
        proxyPort: 18080,
        major: 158,
        extraArgs: ["--disable-features=CustomFeature,Translate", "--foo-flag"],
      },
      "/tmp/test-profile",
    );
    const mergedDisableFeatures = mergedExtraArgs.filter((arg) => arg.startsWith("--disable-features="));
    expect(mergedDisableFeatures).toEqual([
      "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,HttpsUpgrades,HttpsFirstBalancedMode,WebUIOmniboxPopup,SpareRendererForSitePerProcess,WebPaymentsJustInTimePaymentApp,CustomFeature",
    ]);
    expect(mergedExtraArgs).toContain("--foo-flag");

    const lavapipeXvfbArgs = buildChromeArgs(
      {
        executablePath: "chrome",
        profile,
        proxyPort: 18080,
        major: 159,
        graphicsMode: "lavapipe",
        displayMode: "xvfb",
      },
      "/tmp/test-profile",
    );
    expect(lavapipeXvfbArgs).not.toContain("--headless=new");
    expect(lavapipeXvfbArgs).toContain("--webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(lavapipeXvfbArgs).toContain("--use-gl=angle");
    expect(lavapipeXvfbArgs).toContain("--use-angle=vulkan");
    expect(lavapipeXvfbArgs).toContain("--enable-features=Vulkan");
    expect(lavapipeXvfbArgs).toContain("--ignore-gpu-blocklist");
  });

  test("QuietCdpClient.waitForEvent rejects within <50ms on close() and detaches AbortSignal listeners", async () => {
    const closeHandlers = new Set<() => void>();
    const transport: CdpTransport = {
      send() {},
      onMessage() {},
      onClose(handler) {
        closeHandlers.add(handler);
      },
      close() {
        for (const h of closeHandlers) h();
        closeHandlers.clear();
      },
    };
    const client = new QuietCdpClient(transport);
    const controller = new AbortController();
    let activeAbortListeners = 0;
    const origAdd = controller.signal.addEventListener.bind(controller.signal);
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.addEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      if (type === "abort") activeAbortListeners += 1;
      return origAdd(type, listener, options);
    }) as typeof controller.signal.addEventListener;
    controller.signal.removeEventListener = ((
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | EventListenerOptions,
    ) => {
      if (type === "abort") activeAbortListeners -= 1;
      return origRemove(type, listener, options);
    }) as typeof controller.signal.removeEventListener;

    const waitPromise = client.waitForEvent("Page.loadEventFired", "sess-A", {
      timeoutMs: 10_000,
      signal: controller.signal,
    });
    expect(activeAbortListeners).toBe(1);

    const started = performance.now();
    client.close();
    await expect(waitPromise).rejects.toThrow(/closed/i);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(50);
    expect(activeAbortListeners).toBe(0);
  });

  test("the status of the page is that of its main frame, whatever its frames load", async () => {
    const chrome = new FakeChrome();
    const control = await chrome.control();
    let id = 0;
    const load = (url: string, frameId: string, status: number) =>
      chrome.request(`r${++id}`, url, { type: "Document", frameId, status }).all();
    load("https://example.test/", "frame-sess-A", 200);
    expect(control.documentStatus).toBe(200);
    load("https://ads.example.test/frame", "frame-child-ad", 404);
    expect(control.documentStatus).toBe(200);
    // A click that leads to a block page, and an advert on it that loads well.
    load("https://example.test/sch/i.html", "frame-sess-A", 403);
    load("https://tracker.example.test/pixel", "frame-child-2", 200);
    expect(control.documentStatus).toBe(403);
    await control.close();
  });

  test("Akamai block detector catches 403 / short-body interstitials without false-positiving on editorial articles", async () => {
    const akamaiServer = http.createServer((req, res) => {
      if (req.url === "/akamai-ebay-403") {
        res.writeHead(403, { "content-type": "text/html" });
        res.end(
          "<html><head><title>Error Page | eBay</title></head><body><h1>SORRY</h1><p>Something went wrong on our end.</p><p>0.92d7c617.1796847392.7fe1cf1e</p></body></html>",
        );
        return;
      }
      if (req.url === "/akamai-access-denied") {
        res.writeHead(403, { "content-type": "text/html" });
        res.end(
          "<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1><p>You don't have permission to access this server. Reference #18.8f1a2b3c.1796847392.1a2b3c4d</p></body></html>",
        );
        return;
      }
      if (req.url === "/editorial-akamai-200") {
        const padding =
          "Engineering blog post explaining how CDN edge security and WAF logs report errors during incident triage. ".repeat(
            30,
          );
        res.writeHead(200, { "content-type": "text/html" });
        res.end(
          `<html><head><title>Understanding Akamai Edge Diagnostics</title></head><body><h1>Debugging Akamai</h1><p>Operators sometimes see an Access Denied page or an Error Page with Reference #18.12345678 in CDN logs.</p><p>${padding}</p></body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    akamaiServer.listen(0, "127.0.0.1");
    await once(akamaiServer, "listening");
    const akamaiOrigin = `http://127.0.0.1:${(akamaiServer.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = provider.acquire({
        principalId: "akamai-probe-test",
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: [akamaiOrigin] },
        deadlineMs: deadline,
      });
      const { control: ctrl } = await pending.ready;
      const blockOn = (status: number | null = null) => ctrl.call(PAGE_FACTS, "handoffSignals", status);

      const ebayNav = await ctrl.navigate(`${akamaiOrigin}/akamai-ebay-403`);
      expect(ebayNav.status).toBe(403);
      expect(ctrl.documentStatus).toBe(403);
      const ebaySig = await blockOn(ctrl.documentStatus);
      expect(ebaySig.blockSignal).toBe("akamai_block");

      const deniedNav = await ctrl.navigate(`${akamaiOrigin}/akamai-access-denied`);
      expect(deniedNav.status).toBe(403);
      const deniedSig = await blockOn(null);
      expect(deniedSig.blockSignal).toBe("akamai_block");

      const editorialNav = await ctrl.navigate(`${akamaiOrigin}/editorial-akamai-200`);
      expect(editorialNav.status).toBe(200);
      const editorialSig = await blockOn(ctrl.documentStatus);
      expect(editorialSig.blockSignal).toBeNull();

      await pending.end("completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => akamaiServer.close(() => resolve()));
    }
  });

  test("child process running createBrowser() -> open() -> goto() -> close() exits within <2s without process.exit()", async () => {
    const sdkEntry = resolve(import.meta.dir, "../../sdk/src/index.ts");
    const script = `
      import http from "node:http";
      import { once } from "node:events";
      import { createBrowser } from ${JSON.stringify(sdkEntry)};

      const srv = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><head><title>Exit Check</title></head><body>ok</body></html>");
      });
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
      const origin = "http://127.0.0.1:" + srv.address().port;

      const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
      const session = await browser.open({ allow: [origin] });
      await session.goto(origin + "/");
      await session.close();
      await browser.close();
      await new Promise((r) => srv.close(() => r()));
      console.log("CLOSED_AT:" + Date.now());
    `;

    const child = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      new Promise<number | null>((resolveExit) => {
        child.once("exit", (code) => resolveExit(code));
      }),
      new Promise<number | null>((resolveExit) => {
        killTimer = setTimeout(() => {
          child.kill("SIGKILL");
          resolveExit(-1);
        }, 25_000);
      }),
    ]);
    if (killTimer !== undefined) clearTimeout(killTimer);
    const exitedAt = Date.now();

    expect(exitCode, `child stderr: ${stderr}`).toBe(0);
    const match = stdout.match(/CLOSED_AT:(\d+)/);
    expect(match).not.toBeNull();
    const closedAt = Number.parseInt(match![1]!, 10);
    expect(exitedAt - closedAt).toBeLessThan(2_000);
  }, 30_000);

  test("headless Chrome gathers 0 WebRTC srflx candidates and sends 0 non-proxied UDP STUN packets", async () => {
    // Spin up a real local UDP STUN responder that answers any STUN Binding Request with XOR-MAPPED-ADDRESS.
    // If Chrome ignores disable_non_proxied_udp, it will send a UDP STUN packet here and/or gather srflx!
    const stunSocket = dgram.createSocket("udp4");
    let udpPacketsReceived = 0;
    stunSocket.on("message", (msg, rinfo) => {
      udpPacketsReceived += 1;
      if (msg.length >= 20 && msg.readUInt16BE(0) === 0x0001) {
        const resp = Buffer.alloc(32);
        resp.writeUInt16BE(0x0101, 0); // Binding Success Response
        resp.writeUInt16BE(12, 2); // Message Length
        msg.copy(resp, 4, 4, 20); // Magic cookie + transaction ID
        resp.writeUInt16BE(0x0020, 20); // XOR-MAPPED-ADDRESS
        resp.writeUInt16BE(8, 22);
        resp.writeUInt8(0, 24);
        resp.writeUInt8(1, 25); // IPv4
        resp.writeUInt16BE(rinfo.port ^ 0x2112, 26);
        // XOR 203.0.113.42 with magic cookie 0x2112a442
        resp.writeUInt32BE(0xcb00712a ^ 0x2112a442, 28);
        stunSocket.send(resp, rinfo.port, rinfo.address);
      }
    });
    stunSocket.bind(0, "127.0.0.1");
    await once(stunSocket, "listening");
    const stunPort = stunSocket.address().port;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = provider.acquire({
        principalId: "webrtc-stun-guard",
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: [origin] },
        deadlineMs: deadline,
      });
      const { control: ctrl } = await pending.ready;
      await ctrl.navigate(`${origin}/`, { waitUntil: "load" });

      const gathered = await ctrl.evaluateIsolated<{
        candidates: string[];
        srflxCount: number;
      }>(`(async () => {
        const candidates = [];
        const pc = new RTCPeerConnection({
          iceServers: [
            { urls: "stun:127.0.0.1:${stunPort}" },
            { urls: "stun:stun.l.google.com:19302" },
          ],
        });
        pc.createDataChannel("probe");
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, 1500);
          pc.onicecandidate = (e) => {
            if (e.candidate && e.candidate.candidate) {
              candidates.push(e.candidate.candidate);
            } else if (!e.candidate) {
              clearTimeout(timer);
              resolve();
            }
          };
          pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(() => {
            clearTimeout(timer);
            resolve();
          });
        });
        pc.close();
        const srflxCount = candidates.filter((c) => /\\btyp\\s+srflx\\b/i.test(c)).length;
        return { candidates, srflxCount };
      })()`);

      expect(gathered.srflxCount).toBe(0);
      expect(udpPacketsReceived).toBe(0);
      await pending.end("completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => stunSocket.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 25_000);
});
