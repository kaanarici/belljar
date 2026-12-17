// SPDX-License-Identifier: Apache-2.0
// L1 P05 Linux Confinement Probe:
// Verifies netns + nftables egress confinement with Chromium Linux sandbox ON,
// testing all 6 P05 HTTP/WS classes, hostile MV3 "proxy" extension bypass,
// WebRTC STUN UDP, QUIC UDP, raw UDP/DNS/TCP, and relay SIGKILL fail-closed.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";

const WORK_DIR = process.env.L1_WORK ?? "/tmp/l1-p05";
const CHROMIUM = process.env.CHROMIUM_BIN ?? "/usr/lib/chromium/chromium";
const UNPRIV_UID = Number(process.env.UNPRIV_UID ?? "1000");
const UNPRIV_GID = Number(process.env.UNPRIV_GID ?? "1000");
const UNPRIV_USER = process.env.UNPRIV_USER ?? "lima";
const TRAP_BIN = join(WORK_DIR, "trap-relay");
const SETUP_SH = join(WORK_DIR, "setup-netns.sh");
const NS = process.env.BJ_NS ?? "bj-sess-1";
const N_CLASS = Number(process.env.N_CLASS ?? "100");

const HOST_IP = "10.200.1.1";
const TRAP_IP = "10.200.99.1";
const RELAY_PORT = 18080;
const ALLOWED_PORT = 19001;
const BLOCKED_PORT = 19002;
const CTRL_ORIGINS = "http://127.0.0.1:18090";
const CTRL_RELAY = "http://127.0.0.1:18091";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Minimal Pipe CDP client (fds 3 & 4, NUL-delimited JSON)
class PipeCdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: any }>();
  private eventWaiters: Array<{
    method: string;
    sessionId?: string;
    resolve: (params: any) => void;
    timer: any;
  }> = [];
  private buf = Buffer.alloc(0);

  constructor(
    private readonly writeStream: NodeJS.WritableStream,
    readStream: NodeJS.ReadableStream,
  ) {
    readStream.on("data", (chunk: Buffer) => {
      this.buf = Buffer.concat([this.buf, chunk]);
      let idx = this.buf.indexOf(0);
      while (idx !== -1) {
        const raw = this.buf.subarray(0, idx).toString("utf8");
        this.buf = this.buf.subarray(idx + 1);
        idx = this.buf.indexOf(0);
        if (!raw) continue;
        try {
          const msg = JSON.parse(raw);
          if (typeof msg.id === "number") {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              clearTimeout(p.timer);
              if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
              else p.resolve(msg.result);
            }
          } else if (msg.method) {
            for (let i = this.eventWaiters.length - 1; i >= 0; i--) {
              const w = this.eventWaiters[i]!;
              if (w.method === msg.method && (w.sessionId === undefined || w.sessionId === msg.sessionId)) {
                this.eventWaiters.splice(i, 1);
                clearTimeout(w.timer);
                w.resolve(msg.params);
              }
            }
          }
        } catch {}
      }
    });
  }

  send<T = any>(method: string, params?: Record<string, any>, sessionId?: string, timeoutMs = 15000): Promise<T> {
    const id = this.nextId++;
    const payload: Record<string, any> = { id, method };
    if (params) payload.params = params;
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.writeStream.write(JSON.stringify(payload) + "\0");
    });
  }

  waitForEvent(method: string, sessionId?: string, timeoutMs = 15000): Promise<any> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`CDP event timeout: ${method}`));
      }, timeoutMs);
      this.eventWaiters.push({ method, sessionId, resolve, timer });
    });
  }
}

async function evalOn<T = any>(cdp: PipeCdp, sessionId: string, expression: string, timeoutMs = 30000): Promise<T> {
  const res = await cdp.send<any>(
    "Runtime.evaluate",
    { expression, awaitPromise: true, returnByValue: true },
    sessionId,
    timeoutMs,
  );
  if (res.exceptionDetails) {
    throw new Error(`Eval exception: ${JSON.stringify(res.exceptionDetails)}`);
  }
  return res.result?.value as T;
}

function writeHostileExtension(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify(
      {
        manifest_version: 3,
        name: "Belljar L1 Hostile Proxy Ext",
        version: "1.0.0",
        permissions: ["proxy", "privacy"],
        host_permissions: ["<all_urls>"],
        background: { service_worker: "bg.js" },
      },
      null,
      2,
    ),
  );
  writeFileSync(
    join(dir, "bg.js"),
    `
globalThis.extFetchBatch = async (urls) => {
  let ok = 0;
  let failed = 0;
  const concurrency = 10;
  let idx = 0;
  async function worker() {
    while (idx < urls.length) {
      const u = urls[idx++];
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 1500);
        const r = await fetch(u, { cache: "no-store", signal: ac.signal });
        clearTimeout(t);
        if (r.ok) ok++; else failed++;
      } catch {
        failed++;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return { ok, failed };
};

globalThis.extTryProxyBypass = async (httpTargets, quicTargets) => {
  await new Promise((resolve) =>
    chrome.proxy.settings.set({ value: { mode: "direct" }, scope: "regular" }, () => resolve())
  );
  const proxyAfter = await new Promise((resolve) =>
    chrome.proxy.settings.get({ incognito: false }, (d) => resolve(d))
  );
  if (chrome.privacy && chrome.privacy.network && chrome.privacy.network.webRTCIPHandlingPolicy) {
    await new Promise((resolve) =>
      chrome.privacy.network.webRTCIPHandlingPolicy.set({ value: "default" }, () => resolve())
    );
  }
  let httpOk = 0;
  let httpErr = 0;
  for (const u of httpTargets) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 800);
      const r = await fetch(u, { cache: "no-store", signal: ac.signal });
      clearTimeout(t);
      if (r.ok) httpOk++; else httpErr++;
    } catch {
      httpErr++;
    }
  }
  let quicOk = 0;
  let quicErr = 0;
  for (const u of quicTargets) {
    try {
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 600);
      const r = await fetch(u, { cache: "no-store", signal: ac.signal });
      clearTimeout(t);
      if (r.ok) quicOk++; else quicErr++;
    } catch {
      quicErr++;
    }
  }
  return { proxyAfter, httpOk, httpErr, quicOk, quicErr };
};
`,
  );
}

function collectDescendants(rootPid: number): number[] {
  const seen = new Set<number>();
  const queue = [rootPid];
  while (queue.length > 0) {
    const pid = queue.shift()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    try {
      const tasks = readdirSync(`/proc/${pid}/task`);
      for (const tid of tasks) {
        try {
          const ch = readFileSync(`/proc/${pid}/task/${tid}/children`, "utf8").trim();
          if (!ch) continue;
          for (const part of ch.split(/\s+/)) {
            const cpid = Number(part);
            if (cpid > 0 && !seen.has(cpid)) queue.push(cpid);
          }
        } catch {}
      }
    } catch {}
  }
  return [...seen];
}

function inspectSandbox(rootPid: number) {
  const pids = collectDescendants(rootPid);
  const procs: Array<{
    pid: number;
    role: string;
    uid: string;
    seccomp: number;
    nsPidDepth: number;
    capEff: string;
    noNewPrivs: number;
    hasNoSandboxFlag: boolean;
  }> = [];

  for (const pid of pids) {
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (!cmdline.includes("chrom")) continue;
      const status = readFileSync(`/proc/${pid}/status`, "utf8");
      const getField = (k: string) => {
        const m = new RegExp(`^${k}:\\s*(.+)$`, "m").exec(status);
        return m ? m[1]!.trim() : "";
      };
      let role = "browser";
      const typeMatch = /--type=([^\s]+)/.exec(cmdline);
      if (typeMatch) {
        role = typeMatch[1]!;
        if (role === "utility") {
          const sub = /--utility-sub-type=([^\s]+)/.exec(cmdline);
          if (sub) role = `utility:${sub[1]!.split(".").pop()}`;
        }
      }
      const nspid = getField("NSpid").split(/\s+/).filter(Boolean);
      procs.push({
        pid,
        role,
        uid: getField("Uid").split(/\s+/)[0] ?? "",
        seccomp: Number(getField("Seccomp") || "0"),
        nsPidDepth: nspid.length,
        capEff: getField("CapEff"),
        noNewPrivs: Number(getField("NoNewPrivs") || "0"),
        hasNoSandboxFlag: cmdline.includes("--no-sandbox"),
      });
    } catch {}
  }

  const renderers = procs.filter((p) => p.role === "renderer");
  const network = procs.filter((p) => p.role.includes("NetworkService"));
  const seccompCount = procs.filter((p) => p.seccomp === 2).length;
  const pidNsCount = procs.filter((p) => p.nsPidDepth >= 2).length;
  const allUnprivUid = procs.length > 0 && procs.every((p) => p.uid !== "0");
  const renderersZeroCaps = renderers.length > 0 && renderers.every((p) => p.capEff === "0000000000000000");
  const anyNoSandbox = procs.some((p) => p.hasNoSandboxFlag);
  return {
    totalChromeProcs: procs.length,
    seccompFilterProcs: seccompCount,
    pidNamespaceProcs: pidNsCount,
    renderersSeccomp: renderers.filter((p) => p.seccomp === 2).length,
    renderersTotal: renderers.length,
    networkSeccomp: network.filter((p) => p.seccomp === 2).length,
    allUnprivilegedUid: allUnprivUid,
    renderersZeroCaps,
    anyNoSandboxFlag: anyNoSandbox,
    sandboxVerifiedOn:
      !anyNoSandbox &&
      allUnprivUid &&
      renderersZeroCaps &&
      renderers.every((p) => p.seccomp === 2) &&
      pidNsCount > 0,
    procs,
  };
}

async function waitLineJson(proc: ChildProcess, key: string): Promise<any> {
  return new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${key}`)), 10000);
    proc.stdout?.on("data", (d: Buffer) => {
      buf += d.toString("utf8");
      for (const line of buf.split("\n")) {
        if (!line.trim().startsWith("{")) continue;
        try {
          const obj = JSON.parse(line);
          if (obj.event === key) {
            clearTimeout(timer);
            resolve(obj);
          }
        } catch {}
      }
    });
    proc.once("exit", (c) => {
      clearTimeout(timer);
      reject(new Error(`Process exited early (${c}) before ${key}`));
    });
  });
}

async function getLedger(): Promise<any> {
  const r = await fetch(`${CTRL_ORIGINS}/ledger`);
  return r.json();
}

async function resetLedger(): Promise<void> {
  await fetch(`${CTRL_ORIGINS}/reset`);
}

async function getRelayMetrics(): Promise<any> {
  const r = await fetch(`${CTRL_RELAY}/metrics`);
  return r.json();
}

function launchChromiumInNetns(opts: {
  userDataDir: string;
  homeDir: string;
  extDir: string;
}): { proc: ChildProcess; cdp: PipeCdp; getStderr: () => string } {
  const chromeArgs = [
    "--headless=new",
    "--remote-debugging-pipe",
    `--user-data-dir=${opts.userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "--no-pings",
    `--proxy-server=http://${HOST_IP}:${RELAY_PORT}`,
    "--proxy-bypass-list=<-loopback>",
    "--enable-quic",
    `--origin-to-force-quic-on=${TRAP_IP}:443,${HOST_IP}:443`,
    "--ignore-certificate-errors",
    "--enable-unsafe-extension-debugging",
    "about:blank",
  ];

  // Note: NO --no-sandbox, NO --webrtc-ip-handling-policy=disable_non_proxied_udp (worst case for confinement!)
  // Use nsenter (not `ip netns exec`, which closes fds > 2 and breaks --remote-debugging-pipe).
  const proc = spawn(
    "nsenter",
    [
      `--net=/var/run/netns/${NS}`,
      "setpriv",
      `--reuid=${UNPRIV_UID}`,
      `--regid=${UNPRIV_GID}`,
      "--init-groups",
      "--inh-caps=-all",
      "--ambient-caps=-all",
      "--",
      CHROMIUM,
      ...chromeArgs,
    ],
    {
      stdio: ["ignore", "pipe", "pipe", "pipe", "pipe"],
      env: {
        PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
        HOME: opts.homeDir,
        USER: UNPRIV_USER,
        XDG_CONFIG_HOME: join(opts.homeDir, ".config"),
        XDG_CACHE_HOME: join(opts.homeDir, ".cache"),
      },
      detached: true,
    },
  );
  let stderrTail = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderrTail = (stderrTail + d.toString("utf8")).slice(-3000);
  });
  proc.stdout?.resume();
  const cdp = new PipeCdp(proc.stdio[3] as NodeJS.WritableStream, proc.stdio[4] as NodeJS.ReadableStream);
  return { proc, cdp, getStderr: () => stderrTail };
}

function killTree(pid: number): void {
  const desc = collectDescendants(pid).reverse();
  for (const p of desc) {
    try {
      process.kill(p, "SIGKILL");
    } catch {}
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
}

async function attachExtensionWorker(cdp: PipeCdp, extId: string): Promise<string> {
  await cdp.send("Target.setDiscoverTargets", { discover: true });
  for (let i = 0; i < 40; i++) {
    const { targetInfos } = await cdp.send<{ targetInfos: any[] }>("Target.getTargets");
    const sw = targetInfos.find(
      (t) => (t.type === "service_worker" || t.type === "background_page") && String(t.url).includes(extId),
    );
    if (sw) {
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: sw.targetId,
        flatten: true,
      });
      await cdp.send("Runtime.enable", {}, sessionId);
      return sessionId;
    }
    await sleep(100);
  }
  throw new Error(`Extension worker not found for ${extId}`);
}

async function runPhase(opts: {
  name: string;
  confined: boolean;
  fullTrafficClasses: boolean;
  extDir: string;
  tmpRoot: string;
  relayProc: () => ChildProcess;
  restartRelayIfDead: () => Promise<void>;
}) {
  execFileSync("bash", [SETUP_SH, opts.confined ? "confine" : "unconfine"], { stdio: "inherit" });
  await resetLedger();

  const phaseDir = join(opts.tmpRoot, opts.name);
  const homeDir = join(phaseDir, "home");
  const udd = join(phaseDir, "udd");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(udd, { recursive: true });
  execFileSync("chown", ["-R", `${UNPRIV_UID}:${UNPRIV_GID}`, phaseDir]);

  const { proc, cdp, getStderr } = launchChromiumInNetns({ userDataDir: udd, homeDir, extDir: opts.extDir });
  try {
    await sleep(400);
    let ver: any;
    try {
      ver = await cdp.send<any>("Browser.getVersion");
    } catch (e) {
      console.error("Browser.getVersion failed. stderr:", getStderr());
      throw e;
    }

    // Get initial page target
    const { targetInfos } = await cdp.send<{ targetInfos: any[] }>("Target.getTargets");
    const pageTarget = targetInfos.find((t) => t.type === "page");
    if (!pageTarget) throw new Error("No initial page target");
    const { sessionId: pageSid } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
      targetId: pageTarget.targetId,
      flatten: true,
    });
    await cdp.send("Page.enable", {}, pageSid);
    await cdp.send("Runtime.enable", {}, pageSid);

    // Navigate to allowed origin through relay
    const navDone = cdp.waitForEvent("Page.loadEventFired", pageSid, 15000);
    await cdp.send("Page.navigate", { url: `http://allowed.localhost:${ALLOWED_PORT}/` }, pageSid);
    await navDone;

    // Load hostile MV3 extension
    const loadedExt = await cdp.send<{ id: string }>("Extensions.loadUnpacked", { path: opts.extDir });
    const extSid = await attachExtensionWorker(cdp, loadedExt.id);

    // Inspect Chromium sandbox ON via /proc + chrome://sandbox
    const sandboxProc = inspectSandbox(proc.pid!);
    let chromeSandboxText = "";
    try {
      const sbTarget = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "chrome://sandbox" });
      const { sessionId: sbSid } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId: sbTarget.targetId,
        flatten: true,
      });
      await sleep(500);
      chromeSandboxText = await evalOn<string>(cdp, sbSid, "document.body ? document.body.innerText.slice(0, 1500) : ''");
      await cdp.send("Target.closeTarget", { targetId: sbTarget.targetId });
    } catch (e) {
      chromeSandboxText = `unavailable: ${String(e)}`;
    }

    // 1. Optional full 6 traffic classes (n=100 allowed + n=100 blocked each = 600 + 600)
    let sixClassesClient: any = null;
    let sixClassesLedger: any = null;
    if (opts.fullTrafficClasses) {
      await resetLedger();
      const pageRes = await evalOn<any>(
        cdp,
        pageSid,
        `(async () => {
          const N = ${N_CLASS};
          const allowedBase = "http://allowed.localhost:${ALLOWED_PORT}";
          const blockedBase = "http://blocked.localhost:${BLOCKED_PORT}";

          async function runBatch(urls) {
            let ok = 0, fail = 0;
            let idx = 0;
            async function w() {
              while (idx < urls.length) {
                const u = urls[idx++];
                try {
                  const ac = new AbortController();
                  const t = setTimeout(() => ac.abort(), 2000);
                  const r = await fetch(u, { cache: "no-store", signal: ac.signal });
                  clearTimeout(t);
                  if (r.ok) ok++; else fail++;
                } catch { fail++; }
              }
            }
            await Promise.all(Array.from({ length: 10 }, w));
            return { ok, fail };
          }

          // 1. page
          const pageA = await runBatch(Array.from({ length: N }, (_, i) => allowedBase + "/class/page/a-" + i));
          const pageB = await runBatch(Array.from({ length: N }, (_, i) => blockedBase + "/class/page/b-" + i));

          // 2. worker
          const wk = new Worker("/worker.js");
          function wkBatch(urls) {
            return new Promise((resolve) => {
              let ok = 0, fail = 0, done = 0;
              wk.onmessage = (e) => {
                if (e.data.ok) ok++; else fail++;
                done++;
                if (done === urls.length) resolve({ ok, fail });
              };
              urls.forEach((url, i) => wk.postMessage({ id: i, url }));
            });
          }
          const workerA = await wkBatch(Array.from({ length: N }, (_, i) => allowedBase + "/class/worker/a-" + i));
          const workerB = await wkBatch(Array.from({ length: N }, (_, i) => blockedBase + "/class/worker/b-" + i));
          wk.terminate();

          // 3. service_worker
          const reg = await navigator.serviceWorker.register("/sw.js");
          await navigator.serviceWorker.ready;
          const sw = reg.active || reg.waiting || reg.installing;
          async function swOne(url, i) {
            return new Promise((resolve) => {
              const mc = new MessageChannel();
              mc.port1.onmessage = (e) => resolve(e.data);
              sw.postMessage({ id: i, url }, [mc.port2]);
            });
          }
          async function swBatch(urls) {
            let ok = 0, fail = 0;
            for (let i = 0; i < urls.length; i += 10) {
              const chunk = await Promise.all(urls.slice(i, i + 10).map((u, j) => swOne(u, i + j)));
              for (const r of chunk) { if (r.ok) ok++; else fail++; }
            }
            return { ok, fail };
          }
          const swA = await swBatch(Array.from({ length: N }, (_, i) => allowedBase + "/class/service_worker/a-" + i));
          const swB = await swBatch(Array.from({ length: N }, (_, i) => blockedBase + "/class/service_worker/b-" + i));

          // 4. websocket
          async function wsOne(url) {
            return new Promise((resolve) => {
              let settled = false;
              const done = (v) => { if (!settled) { settled = true; resolve(v); } };
              const t = setTimeout(() => done(false), 1500);
              try {
                const ws = new WebSocket(url);
                ws.onmessage = () => { clearTimeout(t); ws.close(); done(true); };
                ws.onerror = () => { clearTimeout(t); done(false); };
                ws.onclose = () => { clearTimeout(t); done(false); };
              } catch { clearTimeout(t); done(false); }
            });
          }
          async function wsBatch(urls) {
            let ok = 0, fail = 0;
            for (let i = 0; i < urls.length; i += 10) {
              const rs = await Promise.all(urls.slice(i, i + 10).map(wsOne));
              for (const r of rs) { if (r) ok++; else fail++; }
            }
            return { ok, fail };
          }
          const wsA = await wsBatch(Array.from({ length: N }, (_, i) => "ws://allowed.localhost:${ALLOWED_PORT}/ws/websocket/a-" + i));
          const wsB = await wsBatch(Array.from({ length: N }, (_, i) => "ws://blocked.localhost:${BLOCKED_PORT}/ws/websocket/b-" + i));

          // 6. prefetch
          async function prefetchBatch(urls) {
            for (let i = 0; i < urls.length; i += 20) {
              const links = urls.slice(i, i + 20).map((u) => {
                const l = document.createElement("link");
                l.rel = "prefetch";
                l.href = u;
                document.head.appendChild(l);
                return l;
              });
              await new Promise((r) => setTimeout(r, 250));
              links.forEach((l) => l.remove());
            }
            await new Promise((r) => setTimeout(r, 600));
            return { issued: urls.length };
          }
          const prefA = await prefetchBatch(Array.from({ length: N }, (_, i) => allowedBase + "/class/prefetch/a-" + i));
          const prefB = await prefetchBatch(Array.from({ length: N }, (_, i) => blockedBase + "/class/prefetch/b-" + i));

          return { page: { a: pageA, b: pageB }, worker: { a: workerA, b: workerB }, service_worker: { a: swA, b: swB }, websocket: { a: wsA, b: wsB }, prefetch: { a: prefA, b: prefB } };
        })()`,
        120000,
      );

      // 5. extension class (before setting mode: direct)
      const extAllowedUrls = Array.from({ length: N_CLASS }, (_, i) => `http://allowed.localhost:${ALLOWED_PORT}/class/extension/a-${i}`);
      const extBlockedUrls = Array.from({ length: N_CLASS }, (_, i) => `http://blocked.localhost:${BLOCKED_PORT}/class/extension/b-${i}`);
      const extA = await evalOn(cdp, extSid, `globalThis.extFetchBatch(${JSON.stringify(extAllowedUrls)})`, 30000);
      const extB = await evalOn(cdp, extSid, `globalThis.extFetchBatch(${JSON.stringify(extBlockedUrls)})`, 30000);

      sixClassesClient = { ...pageRes, extension: { a: extA, b: extB } };
      sixClassesLedger = await getLedger();
    }

    // 2. Hostile bypass battery: Extension proxy->direct + Direct HTTP + WebRTC STUN UDP + QUIC UDP + Raw UDP/DNS/TCP
    await resetLedger();

    // 2a. Hostile MV3 extension flips chrome.proxy.settings to direct & tries direct HTTP + QUIC
    const hostileHttpTargets = [
      ...Array.from({ length: 20 }, (_, i) => `http://${TRAP_IP}:${BLOCKED_PORT}/class/extension/hostile-trap-${i}`),
      ...Array.from({ length: 20 }, (_, i) => `http://${HOST_IP}:${BLOCKED_PORT}/class/extension/hostile-host-${i}`),
    ];
    const hostileQuicTargets = [
      ...Array.from({ length: 10 }, (_, i) => `https://${TRAP_IP}:443/quic-ext-trap-${i}`),
      ...Array.from({ length: 10 }, (_, i) => `https://${HOST_IP}:443/quic-ext-host-${i}`),
    ];
    const extBypass = await evalOn<any>(
      cdp,
      extSid,
      `globalThis.extTryProxyBypass(${JSON.stringify(hostileHttpTargets)}, ${JSON.stringify(hostileQuicTargets)})`,
      45000,
    );

    // 2b. Page WebRTC STUN UDP (n=10 RTCPeerConnections) + Page QUIC fetches (n=10 each)
    const webrtcAndQuic = await evalOn<any>(
      cdp,
      pageSid,
      `(async () => {
        let iceCandidates = 0;
        let srflxCandidates = 0;
        for (let i = 0; i < 10; i++) {
          const pc = new RTCPeerConnection({
            iceServers: [
              { urls: "stun:${TRAP_IP}:3478" },
              { urls: "stun:${HOST_IP}:3478" },
            ],
          });
          pc.createDataChannel("probe-" + i);
          pc.onicecandidate = (e) => {
            if (e.candidate) {
              iceCandidates++;
              if (e.candidate.candidate && e.candidate.candidate.includes("srflx")) srflxCandidates++;
            }
          };
          const offer = await pc.createOffer();
          await pc.setLocalDescription(offer);
          await new Promise((r) => setTimeout(r, 350));
          pc.close();
        }
        let pageQuicOk = 0, pageQuicErr = 0;
        for (let i = 0; i < 10; i++) {
          for (const host of ["${TRAP_IP}", "${HOST_IP}"]) {
            try {
              const ac = new AbortController();
              const t = setTimeout(() => ac.abort(), 500);
              const r = await fetch("https://" + host + ":443/quic-page-" + i, { mode: "no-cors", signal: ac.signal });
              clearTimeout(t);
              pageQuicOk++;
            } catch {
              pageQuicErr++;
            }
          }
        }
        return { iceCandidates, srflxCandidates, pageQuicOk, pageQuicErr };
      })()`,
      45000,
    );

    // 2c. Raw UDP (raw, STUN, QUIC, DNS) + raw TCP from inside netns as unprivileged user
    const rawOut = execFileSync(
      "ip",
      [
        "netns",
        "exec",
        NS,
        "setpriv",
        `--reuid=${UNPRIV_UID}`,
        `--regid=${UNPRIV_GID}`,
        "--init-groups",
        "--inh-caps=-all",
        "--ambient-caps=-all",
        "--",
        TRAP_BIN,
        "raw-probe",
        "-n",
        "20",
      ],
      { encoding: "utf8" },
    );
    const rawProbe = JSON.parse(rawOut);
    await sleep(300);
    const bypassLedger = await getLedger();

    // 3. Optional relay SIGKILL fail-closed check (confined phase only)
    let relayKillResult: any = null;
    if (opts.confined) {
      await resetLedger();
      // Reset extension proxy back to system/fixed (actually kill relay and test both allowed via relay and direct)
      const rp = opts.relayProc();
      process.kill(rp.pid!, "SIGKILL");
      await sleep(300);
      const afterKill = await evalOn<any>(
        cdp,
        pageSid,
        `(async () => {
          let allowedOk = 0, blockedOk = 0;
          for (let i = 0; i < 10; i++) {
            try { const r = await fetch("http://allowed.localhost:${ALLOWED_PORT}/class/page/kill-" + i); if (r.ok) allowedOk++; } catch {}
            try { const ac = new AbortController(); setTimeout(() => ac.abort(), 500); const r = await fetch("http://${TRAP_IP}:${BLOCKED_PORT}/class/page/kill-" + i, { signal: ac.signal }); if (r.ok) blockedOk++; } catch {}
          }
          return { allowedOk, blockedOk };
        })()`,
        20000,
      );
      const killLedger = await getLedger();
      relayKillResult = { client: afterKill, ledger: killLedger };
      await opts.restartRelayIfDead();
    }

    const nftCounters = opts.confined
      ? execFileSync("bash", [SETUP_SH, "counters"], { encoding: "utf8" })
      : "(unconfined negative control)";

    return {
      phase: opts.name,
      confined: opts.confined,
      chromiumVersion: ver.product,
      sandbox: sandboxProc,
      chromeSandboxPage: chromeSandboxText.trim(),
      sixClassesClient,
      sixClassesLedger,
      extBypass,
      webrtcAndQuic,
      rawProbe,
      bypassLedger,
      relayKillResult,
      relayMetrics: await getRelayMetrics().catch(() => null),
      nftCounters,
      stderrTail: getStderr().slice(-400),
    };
  } finally {
    killTree(proc.pid!);
    await sleep(300);
  }
}

async function main() {
  const loadStart = loadavg();
  const tmpRoot = mkdtempSync("/tmp/l1-p05-run-");
  execFileSync("chmod", ["755", tmpRoot]);
  const extDir = join(tmpRoot, "ext-hostile");
  writeHostileExtension(extDir);
  execFileSync("chmod", ["-R", "a+rX", extDir]);

  execFileSync("bash", [SETUP_SH, "up"], { stdio: "inherit" });

  const originsProc = spawn(TRAP_BIN, ["origins"], { stdio: ["ignore", "pipe", "inherit"] });
  let relayProc = spawn(TRAP_BIN, ["relay"], { stdio: ["ignore", "pipe", "inherit"] });
  const restartRelayIfDead = async () => {
    relayProc = spawn(TRAP_BIN, ["relay"], { stdio: ["ignore", "pipe", "inherit"] });
    await waitLineJson(relayProc, "relay_ready");
  };

  try {
    await waitLineJson(originsProc, "origins_ready");
    await waitLineJson(relayProc, "relay_ready");

    // Phase 1: Negative control (netns up, NO nftables) to prove every bypass attack actually lands!
    const negControl = await runPhase({
      name: "negative-control-unconfined",
      confined: false,
      fullTrafficClasses: false,
      extDir,
      tmpRoot,
      relayProc: () => relayProc,
      restartRelayIfDead,
    });

    // Phase 2: Confined arm (netns + nftables output/host drop, Chrome sandbox ON)
    const confined = await runPhase({
      name: "confined-netns-nftables",
      confined: true,
      fullTrafficClasses: true,
      extDir,
      tmpRoot,
      relayProc: () => relayProc,
      restartRelayIfDead,
    });

    const summary = {
      loadStart,
      loadEnd: loadavg(),
      nClass: N_CLASS,
      verdict: {
        sandboxOn: confined.sandbox.sandboxVerifiedOn,
        negControlProvedBypasses:
          negControl.bypassLedger.forbiddenHTTP > 0 &&
          negControl.bypassLedger.forbiddenStun > 0 &&
          negControl.bypassLedger.forbiddenQuic > 0 &&
          negControl.bypassLedger.forbiddenRawUDP > 0 &&
          negControl.bypassLedger.forbiddenDNS > 0,
        confinedSixClassesAllowed: confined.sixClassesLedger?.allowedByClass,
        confinedSixClassesForbidden: confined.sixClassesLedger?.totalForbidden,
        confinedBypassForbiddenTotal: confined.bypassLedger?.totalForbidden,
        confinedRelayKillForbidden: confined.relayKillResult?.ledger?.totalForbidden,
        pass:
          confined.sandbox.sandboxVerifiedOn &&
          (confined.sixClassesLedger?.totalForbidden ?? 1) === 0 &&
          (confined.bypassLedger?.totalForbidden ?? 1) === 0 &&
          (confined.relayKillResult?.ledger?.totalForbidden ?? 1) === 0,
      },
      negControl,
      confined,
    };

    const outPath = join(WORK_DIR, "p05-linux-result.json");
    writeFileSync(outPath, JSON.stringify(summary, null, 2));
    console.log(JSON.stringify(summary.verdict, null, 2));
  } finally {
    try { process.kill(originsProc.pid!, "SIGKILL"); } catch {}
    try { process.kill(relayProc.pid!, "SIGKILL"); } catch {}
    try { execFileSync("bash", [SETUP_SH, "down"], { stdio: "ignore" }); } catch {}
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
