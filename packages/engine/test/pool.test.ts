import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import { once } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ControlAuthError,
  IncompleteCloseError,
  type RenderProfile,
  StaleGenerationError,
  UnconfirmedProcessExitError,
} from "@belljar/contracts";
import {
  CdpConnectionClosedError,
  type CdpTransport,
  QuietCdpClient,
  QuietCdpViolationError,
} from "../src/cdp.ts";
import {
  buildChromeArgs,
  buildCleanChromeUserAgent,
  createRetryableProcessReaper,
  inspectChromeBinary,
  isProcessAlive,
} from "../src/chrome.ts";
import { QuietBrowserControl } from "../src/control.ts";
import { HostEgressBroker } from "../src/egress.ts";
import { generateChromeBrandList } from "../src/identity.ts";
import { LocalLeaseProvider } from "../src/pool.ts";
import { buildDetectHandoffExpression } from "../src/read-only-probes.ts";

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

  test("QuietCdpClient: initialMessageId floor and rejectPending keep a swapped stream's lost replies apart", async () => {
    const sent: Array<{ id: number }> = [];
    let deliver: (payload: string) => void = () => {};
    const transport: CdpTransport = {
      send: (payload) => void sent.push(JSON.parse(payload) as { id: number }),
      onMessage: (handler) => {
        deliver = handler;
      },
      onClose() {},
      close() {},
    };
    const client = new QuietCdpClient(transport, { initialMessageId: 5_000 });
    const lost = client.send("Page.navigate", { url: "https://a.test/" });
    expect(sent[0]?.id).toBe(5_000);
    expect(client.nextMessageId).toBe(5_001);
    // A late reply to a source id below the floor resolves nothing.
    deliver(JSON.stringify({ id: 1, result: { frameId: "source" } }));
    client.rejectPending(new CdpConnectionClosedError("stream_swapped"));
    const error = await lost.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(CdpConnectionClosedError);
    expect((error as CdpConnectionClosedError).reason).toBe("stream_swapped");
    expect(client.isClosed).toBe(false);
    const next = client.send("Page.reload");
    deliver(JSON.stringify({ id: 5_001, result: { ok: true } }));
    expect(await next).toEqual({ ok: true });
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

  test("4-verb lease lifecycle, warm pool <200ms ready, stale generation rejection, capacity refusal, and zero leaked PIDs", async () => {
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    const provider = new LocalLeaseProvider({
      warmPoolSize: 2,
      maxConcurrent: 1,
      defaultRenderProfile: renderProfile,
    });

    const reapedPids: number[] = [];

    try {
      await provider.warmup(renderProfile, 2);
      expect(provider.warmCount).toBe(2);

      const deadline = Date.now() + 15_000;
      const pending = await provider.acquire(
        {
          principalId: "principal-alpha",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: {
            allowLoopbackOrigins: [origin],
            stripResourceTypes: ["image"],
          },
          deadlineMs: deadline,
        },
        "req-alpha-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      // Capacity refusal when maxConcurrent=1 is occupied.
      const refused = await provider.acquire(
        {
          principalId: "principal-beta",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-beta-1",
        deadline,
      );
      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.outcome).toBe("capacity_refused");
      }

      const { lease, receipt } = await provider.ready(pending);
      expect(receipt.bootMode).toBe("warm_pool");
      expect(receipt.isolationClass).toBe("process_single_use");
      expect(receipt.phases.totalReadyMs).toBeLessThan(200);
      expect(lease.generation).toBe(2);

      // Stale generation (1 instead of 2) must fail closed on openControl and end!
      await expect(provider.openControl({ ...lease, generation: 1 }, "read")).rejects.toThrow(
        StaleGenerationError,
      );
      await expect(provider.end(lease.leaseId, 1, "client_ended")).rejects.toThrow(StaleGenerationError);

      const control = await provider.openControl(lease, "interact");
      const nav = await control.navigate(`${origin}/`, { waitUntil: "load" });
      expect(nav.receipt.outcome).toBe("ok");
      expect(await control.queryText("#title")).toBe("belljar-pool-ok");

      // Disallowed navigation must return egress_refused.
      const blockedNav = await control.navigate("http://169.254.169.254/latest/meta-data/");
      expect(blockedNav.receipt.outcome).toBe("egress_refused");

      // Image asset stripping should have blocked /img.png.
      const receipts = control.networkReceipts();
      expect(receipts.some((r) => r.url.endsWith("/img.png") && !r.allowed)).toBe(true);

      // Flight trace byte accounting must not double-count broker + CDP bytes.
      const trace = control.flightTrace();
      const brokerTotal = receipts
        .filter((r) => r.allowed && r.bytesReceived > 0 && r.requestHeaders.accept !== undefined)
        .reduce((acc, r) => acc + r.bytesReceived, 0);
      const traceTotal = Object.values(trace.bytesByResourceType).reduce((a, b) => a + b, 0);
      expect(traceTotal).toBeGreaterThan(0);
      if (brokerTotal > 0) {
        expect(traceTotal).toBeLessThan(brokerTotal * 2);
      }

      const retired = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(retired.idempotentReplay).toBe(false);
      expect(retired.reapedPid).toBeDefined();
      if (retired.reapedPid) reapedPids.push(retired.reapedPid);

      // Idempotent replay on matching generation returns same receipt; stale generation throws.
      const replayed = await provider.end(lease.leaseId, lease.generation, "client_ended");
      expect(replayed.idempotentReplay).toBe(true);
      expect(replayed.reason).toBe("completed");
      await expect(provider.end(lease.leaseId, 1, "completed")).rejects.toThrow(StaleGenerationError);
    } finally {
      await provider.close();
    }

    await new Promise((resolve) => setTimeout(resolve, 100));
    for (const pid of reapedPids) {
      expect(isProcessAlive(pid)).toBe(false);
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("enforces read-only capability fencing, concurrent owner exclusion, pending deadline expiry, and single-flight end()", async () => {
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
      locale: "en-US",
    };
    const provider = new LocalLeaseProvider({
      warmPoolSize: 1,
      maxConcurrent: 1,
      defaultRenderProfile: renderProfile,
    });

    try {
      await provider.warmup(renderProfile, 1);

      // 1. Pending lease never readied must auto-expire via acquire() deadline timer and free capacity.
      const shortDeadline = Date.now() + 80;
      const pendingOnly = await provider.acquire(
        {
          principalId: "principal-expire",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: shortDeadline,
        },
        "req-expire-1",
        shortDeadline,
      );
      expect(pendingOnly.ok).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 350));

      // Capacity must now be free for the next lease!
      const deadline = Date.now() + 15_000;
      const acquired = await provider.acquire(
        {
          principalId: "principal-hardened",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-hardened-1",
        deadline,
      );
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;

      const { lease, controlToken } = await provider.ready(acquired);

      // 2. Concurrent owner openControl race allows strictly ONE owner.
      const [a, b] = await Promise.allSettled([
        provider.openControl(lease, "read", { token: controlToken.token }),
        provider.openControl(lease, "full", { token: controlToken.token }),
      ]);
      const fulfilled = [a, b].filter((r) => r.status === "fulfilled");
      const rejected = [a, b].filter((r) => r.status === "rejected");
      expect(fulfilled.length).toBe(1);
      expect(rejected.length).toBe(1);
      if (rejected[0]?.status === "rejected") {
        expect(rejected[0].reason).toBeInstanceOf(ControlAuthError);
      }

      // 3. Read-only control (and observer) cannot navigate or run arbitrary evaluateIsolated.
      const firstCtrl = fulfilled[0]?.status === "fulfilled" ? fulfilled[0].value : null;
      expect(firstCtrl).not.toBeNull();
      if (firstCtrl?.capability === "read") {
        await expect(firstCtrl.navigate(`${origin}/`)).rejects.toThrow(ControlAuthError);
        await expect(firstCtrl.evaluateIsolated("document.title = 'hacked'")).rejects.toThrow(
          ControlAuthError,
        );
      }
      const obsTok = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      const obsCtrl = await provider.openControl(lease, "read", { token: obsTok.token });
      await expect(obsCtrl.navigate(`${origin}/`)).rejects.toThrow(ControlAuthError);
      await expect(obsCtrl.evaluateIsolated("document.title = 'hacked'")).rejects.toThrow(ControlAuthError);

      // 4. Concurrent end() calls deduplicate single-flight, decrement capacity once, and await real reap.
      const [end1, end2] = await Promise.all([
        provider.end(lease.leaseId, lease.generation, "completed"),
        provider.end(lease.leaseId, lease.generation, "client_ended"),
      ]);
      expect(end1.reapedPid).toBeDefined();
      expect(end2.reapedPid).toBe(end1.reapedPid);
      expect(end1.idempotentReplay).toBe(false);
      expect(end2.idempotentReplay).toBe(true);
      if (end1.reapedPid) {
        expect(isProcessAlive(end1.reapedPid)).toBe(false);
      }

      // Verify capacity was decremented cleanly (1 lease can be acquired, 2nd is refused).
      const afterDeadline = Date.now() + 5_000;
      const next1 = await provider.acquire(
        {
          principalId: "principal-cap-1",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: afterDeadline,
        },
        "req-cap-1",
        afterDeadline,
      );
      const next2 = await provider.acquire(
        {
          principalId: "principal-cap-2",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: afterDeadline,
        },
        "req-cap-2",
        afterDeadline,
      );
      expect(next1.ok).toBe(true);
      expect(next2.ok).toBe(false);
      if (next1.ok) {
        await provider.end(next1.leaseId, next1.generation, "client_ended");
      }
    } finally {
      await provider.close();
    }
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

    try {
      // 2a. Lease deadline expires while createSlot is stalled on Browser.getVersion.
      const deadline1 = Date.now() + 200;
      const pending1 = await provider.acquire(
        {
          principalId: "p1b-deadline",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline1,
        },
        "req-p1b-1",
        deadline1,
      );
      expect(pending1.ok).toBe(true);
      if (!pending1.ok) return;

      const t0 = Date.now();
      await expect(provider.ready(pending1)).rejects.toThrow();
      expect(Date.now() - t0).toBeLessThan(2_000);
      expect(provider.liveTrackedPids).toEqual([]);

      // 2b. Explicit provider.end() aborts stalled createSlot immediately and reaps the spawned PID.
      const deadline2 = Date.now() + 10_000;
      const pending2 = await provider.acquire(
        {
          principalId: "p1b-end",
          engineDigest: provider.engineInfo.digest,
          renderProfile,
          egressPolicy: {},
          deadlineMs: deadline2,
        },
        "req-p1b-2",
        deadline2,
      );
      expect(pending2.ok).toBe(true);
      if (!pending2.ok) return;

      let observedPid: number | undefined;
      const readyPromise = provider.ready(pending2).catch((err) => err);
      const waitStart = Date.now();
      while (Date.now() - waitStart < 1_000) {
        if (provider.liveTrackedPids.length > 0) {
          observedPid = provider.liveTrackedPids[0];
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      expect(observedPid).toBeDefined();

      const retirement = await provider.end(pending2.leaseId, pending2.generation, "client_ended");
      expect(retirement.reason).toBe("client_ended");
      expect(retirement.reapedAtMs).toBeGreaterThan(0);
      const readyErr = await readyPromise;
      expect(readyErr).toBeInstanceOf(Error);
      expect(provider.liveTrackedPids).toEqual([]);
      if (observedPid !== undefined) {
        expect(isProcessAlive(observedPid)).toBe(false);
      }
    } finally {
      await provider.close();
      rmSync(fakeDir, { recursive: true, force: true });
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("LocalLeaseProvider does NOT register SIGINT/SIGTERM listeners by default, and cleans up opt-in handleSignals", async () => {
    const beforeSigint = process.listenerCount("SIGINT");
    const beforeSigterm = process.listenerCount("SIGTERM");

    const defaultProvider = new LocalLeaseProvider({ warmPoolSize: 0 });
    try {
      expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
      expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
    } finally {
      await defaultProvider.close();
    }

    const optInProvider = new LocalLeaseProvider({ warmPoolSize: 0, handleSignals: true });
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint + 1);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm + 1);
    await optInProvider.close();
    expect(process.listenerCount("SIGINT")).toBe(beforeSigint);
    expect(process.listenerCount("SIGTERM")).toBe(beforeSigterm);
  });

  test("inspectChromeBinary computes a real 64-hex SHA-256 content digest and detects same-size preserved-mtime replacements", () => {
    const info = inspectChromeBinary();
    expect(info.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    const expected = `sha256:${createHash("sha256").update(readFileSync(info.executablePath)).digest("hex")}`;
    expect(info.digest).toBe(expected);

    // Same-size replacement with identical mtime MUST invalidate cache via inode/ctime!
    const dir = mkdtempSync(join(tmpdir(), "belljar-chrome-digest-"));
    try {
      const binPath = join(dir, "fake-chrome.sh");
      const v1 = "#!/bin/sh\necho 'Google Chrome 130.0.0.1'\n# pad-AAAA\n";
      const v2 = "#!/bin/sh\necho 'Google Chrome 130.0.0.1'\n# pad-BBBB\n";
      expect(v1.length).toBe(v2.length);

      writeFileSync(binPath, v1, { mode: 0o755 });
      const st1 = statSync(binPath);
      const info1 = inspectChromeBinary(binPath);

      const staged = join(dir, "fake-chrome-v2.sh");
      writeFileSync(staged, v2, { mode: 0o755 });
      utimesSync(staged, st1.atime, st1.mtime);
      renameSync(staged, binPath);

      const info2 = inspectChromeBinary(binPath);
      expect(info2.digest).not.toBe(info1.digest);
      expect(info2.digest).toBe(`sha256:${createHash("sha256").update(v2).digest("hex")}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("LocalLeaseProvider.close() is single-flight so concurrent callers await actual Chrome reaping", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 1, maxConcurrent: 2 });
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
    };
    await provider.warmup(renderProfile, 1);
    const trackedBefore = [...provider.liveTrackedPids];
    expect(trackedBefore.length).toBeGreaterThanOrEqual(1);

    let firstDone = false;
    let secondDoneBeforeFirst = false;

    const p1 = provider.close().then(() => {
      firstDone = true;
    });
    const p2 = provider.close().then(() => {
      if (!firstDone) secondDoneBeforeFirst = true;
      // When second close() resolves, all Chrome processes MUST already be reaped!
      expect(provider.liveTrackedPids).toEqual([]);
    });
    expect(p1).not.toBeUndefined();
    await Promise.all([p1, p2]);
    expect(secondDoneBeforeFirst).toBe(false);
    expect(provider.liveTrackedPids).toEqual([]);
    for (const pid of trackedBefore) {
      expect(isProcessAlive(pid)).toBe(false);
    }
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
      const pending = await provider.acquire(
        {
          principalId: "proxy-407-check",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: ["https://127.0.0.1:44443"] },
          deadlineMs: deadline,
        },
        "req-proxy-407",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
      const nav = await ctrl.navigate("https://127.0.0.1:44443/", { waitUntil: "domcontentloaded" });
      expect(nav.receipt.outcome).toBe("action_failed");
      expect(nav.receipt.detail).toContain("upstream_proxy_failed");
      expect(nav.receipt.detail).toContain("upstream_proxy_connect_407");
      expect(nav.receipt.detail).not.toContain("refused by egress policy");
      await provider.end(lease.leaseId, lease.generation, "completed");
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
        renderProfile: profile,
        proxyPort: 18080,
        chromeMajorVersion: 158,
      },
      "/tmp/test-profile",
    );
    expect(defaultArgs).toContain("--webrtc-ip-handling-policy=disable_non_proxied_udp");
    expect(defaultArgs).toContain("--headless=new");
    expect(defaultArgs).toContain("--disable-background-timer-throttling");
    expect(defaultArgs).toContain("--disable-renderer-backgrounding");
    expect(defaultArgs).toContain("--disable-backgrounding-occluded-windows");
    expect(defaultArgs).toContain("--disable-breakpad");
    const defaultDisableFeatures = defaultArgs.filter((arg) => arg.startsWith("--disable-features="));
    expect(defaultDisableFeatures).toEqual([
      "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider",
    ]);
    expect(defaultArgs).toContain(
      "--screen-info={1440x900 workAreaLeft=0 workAreaTop=25 workAreaRight=0 workAreaBottom=0}",
    );
    const uaFlag = defaultArgs.find((arg) => arg.startsWith("--user-agent="));
    expect(uaFlag).toBe(`--user-agent=${buildCleanChromeUserAgent(158)}`);
    expect(uaFlag).not.toContain("HeadlessChrome");

    const mergedExtraArgs = buildChromeArgs(
      {
        renderProfile: profile,
        proxyPort: 18080,
        chromeMajorVersion: 158,
        extraArgs: ["--disable-features=CustomFeature,Translate", "--foo-flag"],
      },
      "/tmp/test-profile",
    );
    const mergedDisableFeatures = mergedExtraArgs.filter((arg) => arg.startsWith("--disable-features="));
    expect(mergedDisableFeatures).toEqual([
      "--disable-features=Translate,OptimizationHints,MediaRouter,DialMediaRouteProvider,CustomFeature",
    ]);
    expect(mergedExtraArgs).toContain("--foo-flag");

    const lavapipeXvfbArgs = buildChromeArgs(
      {
        renderProfile: profile,
        proxyPort: 18080,
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36",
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
    expect(lavapipeXvfbArgs).toContain(
      "--user-agent=Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
    );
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

    const waitPromise = client.waitForEvent("Page.loadEventFired", () => true, 10_000, controller.signal);
    expect(activeAbortListeners).toBe(1);

    const started = performance.now();
    client.close();
    await expect(waitPromise).rejects.toThrow(/closed/i);
    const elapsedMs = performance.now() - started;

    expect(elapsedMs).toBeLessThan(50);
    expect(activeAbortListeners).toBe(0);
  });

  test("QuietBrowserControl filters lastMainDocumentStatus strictly to main frame across post-click navigations", async () => {
    let messageHandler: ((payload: string) => void) | null = null;
    const closeHandlers = new Set<() => void>();
    const transport: CdpTransport = {
      send(raw) {
        const msg = JSON.parse(raw) as { id: number; method: string };
        if (msg.method === "Page.getFrameTree") {
          messageHandler?.(
            JSON.stringify({ id: msg.id, result: { frameTree: { frame: { id: "frame-main" } } } }),
          );
          return;
        }
        messageHandler?.(JSON.stringify({ id: msg.id, result: {} }));
      },
      onMessage(handler) {
        messageHandler = handler;
      },
      onClose(handler) {
        closeHandlers.add(handler);
      },
      close() {
        for (const h of closeHandlers) h();
      },
    };
    const cdp = new QuietCdpClient(transport);
    const broker = await HostEgressBroker.start();
    broker.bind("lease-main-doc", 1, { allowPublicInternet: true });

    try {
      const control = await QuietBrowserControl.attach({
        leaseId: "lease-main-doc",
        principalId: "test-main-doc",
        generation: 1,
        capability: "full",
        deadlineMs: Date.now() + 10_000,
        cdp,
        sessionId: "sess-1",
        broker,
        egressPolicy: { allowPublicInternet: true },
        readiness: {
          leaseId: "lease-main-doc",
          generation: 1,
          bootMode: "cold_spawn",
          isolationClass: "process_single_use",
          engineVersion: "158.0.0.0",
          engineDigest: "sha256:test",
          reboundAtMs: Date.now(),
          phases: { queueMs: 0, allocateMs: 0, rebindMs: 0, contextMs: 0, totalReadyMs: 0 },
        },
        assertActive: () => {},
      });

      const emit = (method: string, params: Record<string, unknown>) => {
        messageHandler?.(JSON.stringify({ method, params, sessionId: "sess-1" }));
      };

      // Initial main-frame document 200
      emit("Network.requestWillBeSent", {
        requestId: "r1",
        frameId: "frame-main",
        type: "Document",
        request: { url: "https://example.test/", method: "GET", headers: {} },
      });
      emit("Network.responseReceived", {
        requestId: "r1",
        frameId: "frame-main",
        type: "Document",
        response: { status: 200, headers: {}, mimeType: "text/html" },
      });
      expect(control.getLastMainDocumentStatus()).toBe(200);

      // Subframe iframe document 404 MUST NOT overwrite main-frame status!
      emit("Network.requestWillBeSent", {
        requestId: "r2",
        frameId: "frame-child-ad",
        type: "Document",
        request: { url: "https://ads.example.test/frame", method: "GET", headers: {} },
      });
      emit("Network.responseReceived", {
        requestId: "r2",
        frameId: "frame-child-ad",
        type: "Document",
        response: { status: 404, headers: {}, mimeType: "text/html" },
      });
      expect(control.getLastMainDocumentStatus()).toBe(200);

      // Post-click top-level navigation to HTTP 403 MUST update main-frame status!
      emit("Network.requestWillBeSent", {
        requestId: "r3",
        frameId: "frame-main",
        type: "Document",
        request: { url: "https://example.test/sch/i.html", method: "GET", headers: {} },
      });
      emit("Network.responseReceived", {
        requestId: "r3",
        frameId: "frame-main",
        type: "Document",
        response: { status: 403, headers: {}, mimeType: "text/html" },
      });
      expect(control.getLastMainDocumentStatus()).toBe(403);

      // Another iframe 200 after the 403 MUST NOT mask the main-frame 403!
      emit("Network.requestWillBeSent", {
        requestId: "r4",
        frameId: "frame-child-2",
        type: "Document",
        request: { url: "https://tracker.example.test/pixel", method: "GET", headers: {} },
      });
      emit("Network.responseReceived", {
        requestId: "r4",
        frameId: "frame-child-2",
        type: "Document",
        response: { status: 200, headers: {}, mimeType: "text/html" },
      });
      expect(control.getLastMainDocumentStatus()).toBe(403);

      await control.close();
    } finally {
      cdp.close();
      await broker.close();
    }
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
      const pending = await provider.acquire(
        {
          principalId: "akamai-probe-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [akamaiOrigin] },
          deadlineMs: deadline,
        },
        "req-akamai-probe",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });

      const ebayNav = await ctrl.navigate(`${akamaiOrigin}/akamai-ebay-403`);
      expect(ebayNav.status).toBe(403);
      expect(ctrl.getLastMainDocumentStatus?.()).toBe(403);
      const ebaySig = await ctrl.evaluateIsolated<{ blockSignal: string | null }>(
        buildDetectHandoffExpression(ctrl.getLastMainDocumentStatus?.()),
      );
      expect(ebaySig.blockSignal).toBe("akamai_block");

      const deniedNav = await ctrl.navigate(`${akamaiOrigin}/akamai-access-denied`);
      expect(deniedNav.status).toBe(403);
      const deniedSig = await ctrl.evaluateIsolated<{ blockSignal: string | null }>(
        buildDetectHandoffExpression(),
      );
      expect(deniedSig.blockSignal).toBe("akamai_block");

      const editorialNav = await ctrl.navigate(`${akamaiOrigin}/editorial-akamai-200`);
      expect(editorialNav.status).toBe(200);
      const editorialSig = await ctrl.evaluateIsolated<{ blockSignal: string | null }>(
        buildDetectHandoffExpression(ctrl.getLastMainDocumentStatus?.()),
      );
      expect(editorialSig.blockSignal).toBeNull();

      await provider.end(lease.leaseId, lease.generation, "completed");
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
      const pending = await provider.acquire(
        {
          principalId: "webrtc-stun-guard",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: deadline,
        },
        "req-webrtc-stun-guard",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;
      const { lease, controlToken } = await provider.ready(pending);
      const ctrl = await provider.openControl(lease, "full", { token: controlToken.token });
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
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => stunSocket.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 25_000);

  test("LocalLeaseProvider end() retries teardown after unconfirmed Chrome exit without caching rejected promise or releasing admission early", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "local-teardown-retry",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-local-retry-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);
      expect(provider.liveTrackedPids.length).toBe(1);

      // Inject one unconfirmed exit into the slot's Chrome killAndReap() to verify retryable custody.
      const internalLeases = (
        provider as unknown as {
          custody: {
            leases: Map<string, { slot?: { chrome: { killAndReap: () => Promise<{ exited: boolean }> } } }>;
          };
        }
      ).custody.leases;
      const rec = internalLeases.get(lease.leaseId)!;
      const originalKill = rec.slot!.chrome.killAndReap;
      let calls = 0;
      rec.slot!.chrome.killAndReap = async () => {
        calls += 1;
        if (calls === 1) {
          return { exited: false };
        }
        return originalKill();
      };

      await expect(provider.end(lease.leaseId, lease.generation, "completed")).rejects.toThrow(
        UnconfirmedProcessExitError,
      );
      expect(calls).toBe(1);
      expect(provider.liveTrackedPids.length).toBe(1);

      // Admission stays held until teardown actually succeeds!
      const blocked = await provider.acquire(
        {
          principalId: "local-teardown-other",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-local-blocked",
        deadline,
      );
      expect(blocked.ok).toBe(false);

      // Retrying end() genuinely re-invokes killAndReap() on the preserved slot and succeeds!
      const receipt = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(calls).toBe(2);
      expect(receipt.idempotentReplay).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);
    } finally {
      await provider.close();
    }
  }, 20_000);

  test("createRetryableProcessReaper clears single-flight promise on { exited: false } and rejection, caches confirmed exit", async () => {
    let attempts = 0;
    const reap = createRetryableProcessReaper(async () => {
      attempts += 1;
      if (attempts === 1) {
        await new Promise((r) => setTimeout(r, 10));
        return { exited: false };
      }
      if (attempts === 2) {
        throw new Error("transient_kill_failure");
      }
      return { exited: true };
    });

    // Concurrent calls during attempt 1 share a single flight, observe { exited: false }, and clear cache
    const [r1a, r1b] = await Promise.all([reap(), reap()]);
    expect(r1a).toEqual({ exited: false });
    expect(r1b).toEqual({ exited: false });
    expect(attempts).toBe(1);

    // Attempt 2 runs fresh (not cached!) and rejects, clearing cache again
    await expect(reap()).rejects.toThrow("transient_kill_failure");
    expect(attempts).toBe(2);

    // Attempt 3 runs fresh and confirms exit -> cached idempotently on attempt 4
    expect(await reap()).toEqual({ exited: true });
    expect(attempts).toBe(3);
    expect(await reap()).toEqual({ exited: true });
    expect(attempts).toBe(3);
  });

  test("LocalLeaseProvider readiness failure preserves slot custody and propagates UnconfirmedProcessExitError until retry succeeds", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 1, maxConcurrent: 1 });
    try {
      await provider.warmup(undefined, 1);
      expect(provider.warmCount).toBe(1);

      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "local-ready-custody",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "req-ready-custody-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      // Make preclaimed slot fail during readiness CDP setup AND refuse first killAndReap()
      const internalLeases = (
        provider as unknown as {
          custody: {
            leases: Map<
              string,
              {
                preclaimedSlot?: {
                  cdp: { send: (...args: unknown[]) => Promise<unknown> };
                  chrome: { killAndReap: () => Promise<{ exited: boolean }> };
                };
                slot?: unknown;
              }
            >;
          };
        }
      ).custody.leases;
      const rec = internalLeases.get(pending.leaseId)!;
      const preSlot = rec.preclaimedSlot!;
      const originalKill = preSlot.chrome.killAndReap;
      let killCalls = 0;
      preSlot.cdp.send = async () => {
        throw new Error("simulated_readiness_cdp_failure");
      };
      preSlot.chrome.killAndReap = async () => {
        killCalls += 1;
        if (killCalls === 1) return { exited: false };
        return originalKill();
      };

      // ready() MUST propagate UnconfirmedProcessExitError and NOT fabricate a reaped receipt
      await expect(provider.ready(pending)).rejects.toThrow(UnconfirmedProcessExitError);
      expect(killCalls).toBe(1);
      expect(rec.slot).toBeDefined();
      expect(provider.getLeaseStatus(pending.leaseId)?.state).not.toBe("reaped");
      expect(provider.liveTrackedPids.length).toBe(1);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(1);

      // Retrying end() destroys the preserved slot and releases admission cleanly
      const gen = provider.getLeaseStatus(pending.leaseId)!.generation;
      const receipt = await provider.end(pending.leaseId, gen, "engine_crash");
      expect(killCalls).toBe(2);
      expect(receipt.idempotentReplay).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
    } finally {
      await provider.close();
    }
  }, 20_000);

  test("LocalLeaseProvider failed close() retains warm slot & admission and succeeds on retry", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 1, maxConcurrent: 1 });
    try {
      await provider.warmup(undefined, 1);
      expect(provider.warmCount).toBe(1);
      expect(provider.getAdmissionSnapshot().slots.warm).toBe(1);

      const warmSlots = (
        provider as unknown as {
          warmSlots: Array<{ chrome: { killAndReap: () => Promise<{ exited: boolean }> } }>;
        }
      ).warmSlots;
      const warmSlot = warmSlots[0]!;
      const originalKill = warmSlot.chrome.killAndReap;
      let killCalls = 0;
      warmSlot.chrome.killAndReap = async () => {
        killCalls += 1;
        if (killCalls === 1) return { exited: false };
        return originalKill();
      };

      // First close() MUST reject with IncompleteCloseError and retain warm slot + admission
      await expect(provider.close()).rejects.toThrow(IncompleteCloseError);
      expect(killCalls).toBe(1);
      expect(provider.warmCount).toBe(1);
      expect(provider.liveTrackedPids.length).toBe(1);
      expect(provider.getAdmissionSnapshot().slots.warm).toBe(1);

      // Second close() retries destruction, clears warm slot, and releases admission
      await provider.close();
      expect(killCalls).toBe(2);
      expect(provider.warmCount).toBe(0);
      expect(provider.liveTrackedPids).toEqual([]);
      expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
    } finally {
      await provider.close().catch(() => {});
    }
  }, 20_000);

  test("LocalLeaseProvider retry after failed reused-slot demotion releases the demoted warm admission ID (zero capacity leak)", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "reuse-demotion-tenant",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          reusePrincipalSlot: true,
          deadlineMs: deadline,
        },
        "req-demotion-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease } = await provider.ready(pending);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(1);

      const internalLeases = (
        provider as unknown as {
          custody: {
            leases: Map<
              string,
              {
                slot?: {
                  cdp: { send: (method: string, params?: unknown) => Promise<unknown> };
                  chrome: { killAndReap: () => Promise<{ exited: boolean }> };
                };
              }
            >;
          };
        }
      ).custody.leases;
      const slot = internalLeases.get(lease.leaseId)!.slot!;
      const originalSend = slot.cdp.send.bind(slot.cdp);
      const originalKill = slot.chrome.killAndReap;
      let killCalls = 0;
      slot.cdp.send = async (method: string, params?: unknown) => {
        if (method === "Target.disposeBrowserContext") {
          throw new Error("simulated_dispose_context_failure");
        }
        return originalSend(method, params);
      };
      slot.chrome.killAndReap = async () => {
        killCalls += 1;
        if (killCalls === 1) return { exited: false };
        return originalKill();
      };

      // First end(): demotes active -> warm, disposeBrowserContext fails, destroySlot returns unconfirmed
      await expect(provider.end(lease.leaseId, lease.generation, "completed")).rejects.toThrow(
        UnconfirmedProcessExitError,
      );
      expect(killCalls).toBe(1);
      // Warm admission ID is STILL held while unconfirmed!
      expect(provider.getAdmissionSnapshot().slots.warm).toBe(1);
      expect(provider.getAdmissionSnapshot().slots.active).toBe(0);

      // Retry end(): destroys slot AND MUST release the demoted warm admission ID (total === 0)!
      const receipt = await provider.end(lease.leaseId, lease.generation, "completed");
      expect(killCalls).toBe(2);
      expect(receipt.idempotentReplay).toBe(false);
      expect(provider.liveTrackedPids).toEqual([]);
      expect(provider.getAdmissionSnapshot().slots).toMatchObject({
        active: 0,
        warm: 0,
        inFlight: 0,
        total: 0,
      });
    } finally {
      await provider.close();
    }
  }, 20_000);

  test("explicit warmup() registers in inFlightWarmups so concurrent close() joins it before completing", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 1, maxConcurrent: 2 });
    const renderProfile: RenderProfile = {
      mode: "headless-new",
      viewport: { width: 1280, height: 720 },
    };
    const inFlight = (provider as unknown as { inFlightWarmups: Set<Promise<void>> }).inFlightWarmups;
    const warmupPromise = provider.warmup(renderProfile, 1);
    expect(inFlight.size).toBe(1);
    await provider.close();
    await warmupPromise.catch(() => {});
    expect(inFlight.size).toBe(0);
    expect(provider.liveTrackedPids).toEqual([]);
    expect(provider.getAdmissionSnapshot().slots.total).toBe(0);
  }, 20_000);
});
