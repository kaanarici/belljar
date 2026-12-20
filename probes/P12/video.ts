// SPDX-License-Identifier: Apache-2.0
// P12 core video capture, binary CBOR pipe Chrome session, binary live-view fan-out
// with bounded coalescing + slow-viewer shedding, LAN RTT proxy, and process CPU/memory sampling.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Server, ServerWebSocket } from "bun";
import { dlopen, FFIType, ptr } from "bun:ffi";
import { decodeCdpCbor, encodeCdpCbor, extractCborFrames } from "../../bench/ceilings/src/cbor.ts";
import { BARCODE_BITS, BARCODE_HEIGHT, BARCODE_WIDTH } from "./align.ts";
import {
  encodeWireEvent,
  encodeWireFlush,
  encodeWireFrame,
  encodeWireGap,
  MSG_FLUSH_ACK,
} from "./writer-proc.ts";

export const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
export const LIVE_FRAME_MAGIC = Buffer.from("BJLV", "ascii");
export const LIVE_HEADER_BYTES = 25; // 4B magic + 1B tabIdx + 4B seq + 8B hostWallMs + 8B hostMonoMs

// macOS proc_pid_rusage via libSystem (Mach timebase 125/3 on arm64 verified via mach_timebase_info)
const libSystem = dlopen("libSystem.B.dylib", {
  proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
});

const tbBuf = new Uint32Array(2);
libSystem.symbols.mach_timebase_info(ptr(tbBuf));
export const MACH_TB_NUM = BigInt(tbBuf[0] || 125);
export const MACH_TB_DEN = BigInt(tbBuf[1] || 3);

export interface TreeRusage {
  readonly totalCpuMs: number;
  readonly byRoleCpuMs: Record<string, number>;
  readonly totalPhysFootprintMiB: number;
  readonly processCount: number;
}

export function listProcessTreeWithRoles(rootPid: number): { pid: number; role: string }[] {
  let out = "";
  try {
    out = execFileSync("ps", ["-axo", "pid=,ppid=,args="], { encoding: "utf8", timeout: 5_000 });
  } catch {
    return [{ pid: rootPid, role: "root" }];
  }
  const children = new Map<number, { pid: number; args: string }[]>();
  const argsMap = new Map<number, string>();
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const args = m[3]!;
    argsMap.set(pid, args);
    let arr = children.get(ppid);
    if (!arr) {
      arr = [];
      children.set(ppid, arr);
    }
    arr.push({ pid, args });
  }
  const res: { pid: number; role: string }[] = [];
  const queue = [rootPid];
  const seen = new Set<number>([rootPid]);
  while (queue.length > 0) {
    const p = queue.shift()!;
    const a = argsMap.get(p) ?? "";
    let role = "browser";
    const tm = a.match(/--type=([^\s]+)/);
    if (tm) role = tm[1]!;
    else if (a.includes("ffmpeg")) role = "ffmpeg";
    else if (a.includes("writer-proc")) role = "writer";
    res.push({ pid: p, role });
    for (const c of children.get(p) ?? []) {
      if (!seen.has(c.pid)) {
        seen.add(c.pid);
        queue.push(c.pid);
      }
    }
  }
  return res;
}

export function samplePidRusage(pid: number): { cpuMs: number; physFootprintMiB: number } | null {
  const buf = new BigUint64Array(64);
  if (libSystem.symbols.proc_pid_rusage(pid, 4, ptr(buf)) !== 0) return null;
  const ticks = buf[2]! + buf[3]!;
  const ns = Number((ticks * MACH_TB_NUM) / MACH_TB_DEN);
  const physMiB = Number(buf[9]!) / (1024 * 1024);
  return { cpuMs: ns / 1e6, physFootprintMiB: physMiB };
}

export function sampleTreeRusage(rootPid: number): TreeRusage {
  const nodes = listProcessTreeWithRoles(rootPid);
  let totalCpuMs = 0;
  let totalPhysMiB = 0;
  let count = 0;
  const byRoleCpuMs: Record<string, number> = {};
  for (const n of nodes) {
    const r = samplePidRusage(n.pid);
    if (!r) continue;
    totalCpuMs += r.cpuMs;
    totalPhysMiB += r.physFootprintMiB;
    byRoleCpuMs[n.role] = (byRoleCpuMs[n.role] ?? 0) + r.cpuMs;
    count++;
  }
  return {
    totalCpuMs,
    byRoleCpuMs,
    totalPhysFootprintMiB: totalPhysMiB,
    processCount: count,
  };
}

export function killTreeHard(rootPid: number): void {
  const nodes = listProcessTreeWithRoles(rootPid);
  for (const n of nodes) {
    try {
      process.kill(n.pid, "SIGKILL");
    } catch {}
  }
  try {
    process.kill(rootPid, "SIGKILL");
  } catch {}
}

/**
 * Local 3-tab interactive handoff fixture server with deterministic 16-bit optical barcode
 * at top-left (0, 0, 256x64) and rich 40-row dashboard UI.
 */
export function startHandoffFixtureServer(): { server: Server<unknown>; origin: string } {
  const renderPage = (tab: number, step: number, animateMs: number): string => {
    const accent = ["#38bdf8", "#34d399", "#f472b6"][tab] ?? "#facc15";
    const rows = Array.from(
      { length: 36 },
      (_, i) =>
        `<tr><td>tab-${tab}-row-${i}</td><td>step-${step}</td><td>${((i + 1) * 197 + step * 31) % 997} ms</td><td>ok</td></tr>`,
    ).join("");
    return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>P12 Tab ${tab}</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, sans-serif; }
  body { width: 1280px; height: 720px; overflow: hidden; background: #0f172a; color: #e2e8f0; }
  #barcode { position: fixed; top: 0; left: 0; width: ${BARCODE_WIDTH}px; height: ${BARCODE_HEIGHT}px; display: block; z-index: 100; }
  header { margin-left: ${BARCODE_WIDTH}px; height: ${BARCODE_HEIGHT}px; background: #1e293b; display: flex; align-items: center; gap: 14px; padding: 0 18px 0 190px; border-bottom: 2px solid ${accent}; }
  #live-click { position: fixed; top: 12px; left: 280px; width: 140px; height: 40px; padding: 0; font-size: 15px; font-weight: 600; background: ${accent}; color: #0f172a; border: none; border-radius: 6px; cursor: pointer; z-index: 100; }
  button { padding: 8px 18px; font-size: 15px; font-weight: 600; background: ${accent}; color: #0f172a; border: none; border-radius: 6px; cursor: pointer; }
  input { padding: 7px 10px; font-size: 14px; background: #0f172a; color: #f8fafc; border: 1px solid #475569; border-radius: 6px; width: 180px; }
  main { padding: 12px 16px; display: grid; grid-template-columns: 440px 1fr; gap: 14px; height: ${720 - BARCODE_HEIGHT}px; }
  #chart { width: 440px; height: 620px; background: #1e293b; border-radius: 8px; display: block; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; background: #1e293b; border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 3px 8px; border-bottom: 1px solid #334155; }
  th { color: #94a3b8; }
</style>
</head>
<body>
  <canvas id="barcode" width="${BARCODE_WIDTH}" height="${BARCODE_HEIGHT}"></canvas>
  <header>
    <strong>Tab ${tab}</strong>
    <button id="live-click">Click Step</button>
    <form id="nav-form" method="GET" action="/tab" style="display:flex;gap:8px;align-items:center">
      <input type="hidden" name="tab" value="${tab}"/>
      <input type="hidden" name="step" id="next-step" value="${step + 1}"/>
      <input type="hidden" name="animateMs" value="${animateMs}"/>
      <input id="note" name="note" value="t${tab}-s${step}"/>
      <button id="nav-submit" type="submit">Submit Nav</button>
    </form>
    <span id="seq-label">tab=${tab} seq=${step}</span>
  </header>
  <main>
    <canvas id="chart" width="440" height="620"></canvas>
    <table>
      <thead><tr><th>Entity</th><th>Step</th><th>Latency</th><th>Status</th></tr></thead>
      <tbody id="tbody">${rows}</tbody>
    </table>
  </main>
  <script>
    const TAB = ${tab};
    let seq = ${step};
    let animTick = 0;
    const bctx = document.getElementById("barcode").getContext("2d");
    const cctx = document.getElementById("chart").getContext("2d");

    function paintBarcode(t, s) {
      const csum = (t * 7 + s * 3 + (s >> 4) + 5) & 0xf;
      const bits = ((t & 3) << 14) | ((s & 1023) << 4) | csum;
      const bw = ${BARCODE_WIDTH / BARCODE_BITS};
      for (let i = 0; i < ${BARCODE_BITS}; i++) {
        const bit = (bits >> (${BARCODE_BITS - 1} - i)) & 1;
        bctx.fillStyle = bit ? "#ffffff" : "#000000";
        bctx.fillRect(i * bw, 0, bw, ${BARCODE_HEIGHT});
      }
    }

    function paintChart() {
      cctx.fillStyle = "#1e293b";
      cctx.fillRect(0, 0, 440, 620);
      cctx.strokeStyle = "${accent}";
      cctx.lineWidth = 2;
      cctx.beginPath();
      for (let y = 0; y < 620; y += 6) {
        const x = 220 + Math.sin((y + seq * 23 + animTick * 9) * 0.03) * 160 + Math.cos((y - animTick * 5) * 0.08) * 35;
        if (y === 0) cctx.moveTo(x, y); else cctx.lineTo(x, y);
      }
      cctx.stroke();
      cctx.fillStyle = "#f8fafc";
      cctx.font = "bold 20px monospace";
      cctx.fillText("TAB " + TAB + " SEQ " + seq + " TICK " + animTick, 20, 40);
    }

    paintBarcode(TAB, seq);
    paintChart();

    document.getElementById("live-click").addEventListener("click", () => {
      seq++;
      document.getElementById("next-step").value = String(seq + 1);
      document.getElementById("seq-label").textContent = "tab=" + TAB + " seq=" + seq;
      const firstCell = document.querySelector("#tbody tr td:nth-child(2)");
      if (firstCell) firstCell.textContent = "step-" + seq;
      paintBarcode(TAB, seq);
      paintChart();
    });

    if (${animateMs} > 0) {
      setInterval(() => {
        animTick++;
        paintChart();
      }, ${animateMs});
    }
    window.__setSeq = (s) => {
      seq = s;
      document.getElementById("next-step").value = String(seq + 1);
      document.getElementById("seq-label").textContent = "tab=" + TAB + " seq=" + seq;
      paintBarcode(TAB, seq);
      paintChart();
      return seq;
    };
  </script>
</body>
</html>`;
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname === "/tab") {
        const tab = Number(u.searchParams.get("tab") ?? "0");
        const step = Number(u.searchParams.get("step") ?? "0");
        const animateMs = Number(u.searchParams.get("animateMs") ?? "0");
        return new Response(renderPage(tab, step, animateMs), {
          headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
        });
      }
      return new Response("ok");
    },
  });
  return { server, origin: `http://127.0.0.1:${server.port}` };
}

export interface ScreencastBinaryFrame {
  readonly sessionId: string;
  readonly tabIdx: number;
  readonly frameSeq: number;
  readonly chromeTsMs: number;
  readonly hostWallMs: number;
  readonly hostMonoMs: number;
  readonly jpeg: Uint8Array;
  readonly ackId: number;
}

export interface ChromeWireMetrics {
  binaryFrames: number;
  base64Frames: number;
  totalJpegBytes: number;
  cborPipeRxBytes: number;
  cborPipeTxBytes: number;
}

/**
 * Multi-tab Chrome session over `--remote-debugging-pipe=cbor` (raw binary JPEG frames, zero base64).
 */
export class CborChromeSession {
  readonly proc: ChildProcess;
  readonly pid: number;
  readonly homeDir: string;
  readonly tabSessions: string[] = [];
  private readonly sessionToTab = new Map<string, number>();
  private readonly pending = new Map<number, { res: (v: Record<string, unknown>) => void; rej: (e: Error) => void }>();
  private readonly eventSubs = new Set<(method: string, params: Record<string, unknown>, sessionId?: string) => void>();
  private readonly frameSubs = new Set<(frame: ScreencastBinaryFrame) => void>();
  private rxAccum: Buffer = Buffer.alloc(0);
  private nextId = 1;
  private nextFrameSeq = 1;
  private closed = false;
  private ackPacingMs = 0;
  private readonly pendingAcks = new Map<string, { ackId: number; timer: ReturnType<typeof setTimeout> }>();
  readonly wire: ChromeWireMetrics = {
    binaryFrames: 0,
    base64Frames: 0,
    totalJpegBytes: 0,
    cborPipeRxBytes: 0,
    cborPipeTxBytes: 0,
  };

  constructor(scratchRoot: string, label: string) {
    this.homeDir = join(scratchRoot, `chrome-${label}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    const profileDir = join(this.homeDir, "profile");
    mkdirSync(profileDir, { recursive: true });

    this.proc = spawn(
      CHROME_BIN,
      [
        "--headless=new",
        "--remote-debugging-pipe=cbor",
        "--use-mock-keychain",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--metrics-recording-only",
        "--disable-default-apps",
        "--mute-audio",
        "--window-size=1280,720",
        `--user-data-dir=${profileDir}`,
        "about:blank",
      ],
      {
        env: {
          PATH: "/usr/bin:/bin",
          HOME: this.homeDir,
          TMPDIR: this.homeDir,
          XDG_CONFIG_HOME: join(this.homeDir, ".config"),
          XDG_CACHE_HOME: join(this.homeDir, ".cache"),
        },
        stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"],
      },
    );
    if (!this.proc.pid) throw new Error("Failed to spawn Chrome");
    this.pid = this.proc.pid;

    const reader = this.proc.stdio[4] as Readable;
    reader.on("data", (chunk: Buffer) => this.onData(chunk));
    this.proc.on("exit", () => {
      for (const p of this.pending.values()) p.rej(new Error("Chrome exited"));
      this.pending.clear();
    });
  }

  private onData(chunk: Buffer): void {
    this.rxAccum = this.rxAccum.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.rxAccum, chunk]);
    const { frames, remainder } = extractCborFrames(this.rxAccum);
    this.rxAccum = remainder;
    for (const raw of frames) {
      this.wire.cborPipeRxBytes += raw.length;
      const msg = decodeCdpCbor(raw);
      if (typeof msg.id === "number") {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error && typeof msg.error === "object") {
            const e = msg.error as { message?: string };
            p.rej(new Error(`CDP error: ${e.message ?? "unknown"}`));
          } else {
            p.res((msg.result as Record<string, unknown>) ?? {});
          }
        }
        continue;
      }
      if (typeof msg.method !== "string") continue;
      const params = (msg.params as Record<string, unknown>) ?? {};
      const sid = typeof msg.sessionId === "string" ? msg.sessionId : undefined;

      if (msg.method === "Page.screencastFrame" && sid) {
        const hostWallMs = Date.now();
        const hostMonoMs = performance.now();
        const rawData = params.data;
        let jpeg: Uint8Array;
        if (rawData instanceof Uint8Array && rawData.length >= 2 && rawData[0] === 0xff && rawData[1] === 0xd8) {
          this.wire.binaryFrames++;
          jpeg = rawData;
        } else {
          this.wire.base64Frames++;
          jpeg = Buffer.from(String(rawData ?? ""), "base64");
        }
        this.wire.totalJpegBytes += jpeg.byteLength;
        const meta = (params.metadata as Record<string, unknown>) ?? {};
        const chromeTsMs = typeof meta.timestamp === "number" ? meta.timestamp * 1000 : hostWallMs;
        const ackId = Number(params.sessionId ?? 0);
        const tabIdx = this.sessionToTab.get(sid) ?? 0;
        const frame: ScreencastBinaryFrame = {
          sessionId: sid,
          tabIdx,
          frameSeq: this.nextFrameSeq++,
          chromeTsMs,
          hostWallMs,
          hostMonoMs,
          jpeg,
          ackId,
        };
        for (const sub of this.frameSubs) sub(frame);
        if (this.ackPacingMs <= 0) {
          this.send("Page.screencastFrameAck", { sessionId: ackId }, sid).catch(() => {});
        } else {
          const prev = this.pendingAcks.get(sid);
          if (prev) clearTimeout(prev.timer);
          const timer = setTimeout(() => {
            this.pendingAcks.delete(sid);
            this.send("Page.screencastFrameAck", { sessionId: ackId }, sid).catch(() => {});
          }, this.ackPacingMs);
          this.pendingAcks.set(sid, { ackId, timer });
        }
      }

      for (const sub of this.eventSubs) sub(msg.method, params, sid);
    }
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("Chrome session closed"));
    const id = this.nextId++;
    const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
    const encoded = encodeCdpCbor(payload);
    this.wire.cborPipeTxBytes += encoded.byteLength;
    const writer = this.proc.stdio[3] as Writable;
    writer.write(encoded);
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }

  onFrame(fn: (frame: ScreencastBinaryFrame) => void): () => void {
    this.frameSubs.add(fn);
    return () => this.frameSubs.delete(fn);
  }

  onEvent(fn: (method: string, params: Record<string, unknown>, sessionId?: string) => void): () => void {
    this.eventSubs.add(fn);
    return () => this.eventSubs.delete(fn);
  }

  waitForLoad(sessionId: string, timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error("Page.loadEventFired timeout"));
      }, timeoutMs);
      const off = this.onEvent((method, _params, sid) => {
        if (method === "Page.loadEventFired" && sid === sessionId) {
          clearTimeout(timer);
          off();
          resolve();
        }
      });
    });
  }

  async openThreeTabs(origin: string, animateMs = 0): Promise<string[]> {
    await this.send("Browser.getVersion");
    for (let t = 0; t < 3; t++) {
      const { targetId } = await this.send("Target.createTarget", {
        url: `${origin}/tab?tab=${t}&step=0&animateMs=${animateMs}`,
      });
      const { sessionId } = await this.send("Target.attachToTarget", {
        targetId: String(targetId),
        flatten: true,
      });
      const sid = String(sessionId);
      await this.send("Page.enable", {}, sid);
      await this.send(
        "Emulation.setDeviceMetricsOverride",
        { width: 1280, height: 720, deviceScaleFactor: 1, mobile: false },
        sid,
      );
      this.tabSessions.push(sid);
      this.sessionToTab.set(sid, t);
    }
    await Bun.sleep(250);
    return this.tabSessions;
  }

  flushPendingAcks(tabIdx?: number): void {
    const targetSid = tabIdx !== undefined ? this.tabSessions[tabIdx] : undefined;
    for (const [sid, entry] of [...this.pendingAcks.entries()]) {
      if (targetSid && sid !== targetSid) continue;
      clearTimeout(entry.timer);
      this.pendingAcks.delete(sid);
      this.send("Page.screencastFrameAck", { sessionId: entry.ackId }, sid).catch(() => {});
    }
  }

  async startRecording(
    opts: { quality?: number; maxWidth?: number; maxHeight?: number; everyNthFrame?: number; ackPacingMs?: number } = {},
  ): Promise<void> {
    this.ackPacingMs = opts.ackPacingMs ?? 0;
    for (const sid of this.tabSessions) {
      await this.send(
        "Page.startScreencast",
        {
          format: "jpeg",
          quality: opts.quality ?? 55,
          maxWidth: opts.maxWidth ?? 1280,
          maxHeight: opts.maxHeight ?? 720,
          everyNthFrame: opts.everyNthFrame ?? 1,
        },
        sid,
      );
    }
  }

  async bringTabToFront(tabIdx: number): Promise<void> {
    const sid = this.tabSessions[tabIdx]!;
    this.flushPendingAcks(tabIdx);
    await this.send("Page.bringToFront", {}, sid);
  }

  async clickLiveButton(tabIdx: number): Promise<void> {
    const sid = this.tabSessions[tabIdx]!;
    this.flushPendingAcks(tabIdx);
    // #live-click is fixed at left=280..420, top=12..52 -> dead center (350, 32)
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x: 350, y: 32, button: "left", clickCount: 1 }, sid);
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: 350, y: 32, button: "left", clickCount: 1 }, sid);
  }

  async submitNavForm(tabIdx: number): Promise<void> {
    const sid = this.tabSessions[tabIdx]!;
    const loaded = this.waitForLoad(sid);
    await this.send(
      "Runtime.evaluate",
      { expression: `document.getElementById("nav-submit").click()`, returnByValue: true },
      sid,
    );
    await loaded;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.pendingAcks.values()) clearTimeout(entry.timer);
    this.pendingAcks.clear();
    killTreeHard(this.pid);
    await new Promise<void>((res) => {
      if (this.proc.exitCode !== null || this.proc.signalCode !== null) return res();
      const t = setTimeout(res, 1_500);
      this.proc.once("exit", () => {
        clearTimeout(t);
        res();
      });
    });
    rmSync(this.homeDir, { recursive: true, force: true });
  }
}

export interface SpawnedWriterProcess {
  readonly proc: ChildProcess;
  readonly pid: number;
  readonly sockPath: string;
  readonly outDir: string;
  killHard(): void;
  stopGracefully(): Promise<void>;
}

export async function spawnWriterProcess(opts: {
  sockPath: string;
  outDir: string;
  flushMs?: number;
  maxSessionBytes?: number;
  maxSessionFrames?: number;
  liveH264Codec?: "none" | "libx264" | "h264_videotoolbox";
}): Promise<SpawnedWriterProcess> {
  const scriptPath = join(import.meta.dir, "writer-proc.ts");
  const args = [
    scriptPath,
    "--socket",
    opts.sockPath,
    "--out-dir",
    opts.outDir,
    "--flush-ms",
    String(opts.flushMs ?? 2_000),
    "--max-session-bytes",
    String(opts.maxSessionBytes ?? 4 * 1024 * 1024),
    "--max-session-frames",
    String(opts.maxSessionFrames ?? 48),
    "--live-h264",
    opts.liveH264Codec ?? "none",
  ];
  const proc = spawn("bun", args, { stdio: ["ignore", "pipe", "pipe"] });
  if (!proc.pid) throw new Error("Failed to spawn writer-proc");
  const pid = proc.pid;

  await new Promise<void>((resolve, reject) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => reject(new Error(`writer-proc start timeout: ${err}`)), 8_000);
    proc.stdout?.on("data", (c: Buffer) => {
      out += c.toString("utf8");
      if (out.includes("READY")) {
        clearTimeout(timer);
        resolve();
      }
    });
    proc.stderr?.on("data", (c: Buffer) => {
      err += c.toString("utf8");
    });
    proc.once("exit", (code, sig) => {
      clearTimeout(timer);
      reject(new Error(`writer-proc exited early (code=${code}, sig=${sig}): ${err}`));
    });
  });

  return {
    proc,
    pid,
    sockPath: opts.sockPath,
    outDir: opts.outDir,
    killHard() {
      killTreeHard(pid);
    },
    async stopGracefully() {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      try {
        proc.kill("SIGTERM");
      } catch {}
      await new Promise<void>((res) => {
        if (proc.exitCode !== null || proc.signalCode !== null) return res();
        const t = setTimeout(() => {
          killTreeHard(pid);
          res();
        }, 3_000);
        proc.once("exit", () => {
          clearTimeout(t);
          res();
        });
      });
    },
  };
}

/**
 * Non-blocking binary UDS client to either a per-session writer (Alt A) or shared writer (Alt B).
 * Bounded sender queue: never stalls Chrome or control; emits explicit GAP on drops or reconnect.
 */
export class MediaWriterClient {
  private socket: net.Socket | null = null;
  private connected = false;
  private accum = Buffer.alloc(0);
  private flushWaiters: ((res: { segSeq: number; framesCommitted: number }) => void)[] = [];
  private readonly maxWritableBufferBytes: number;
  droppedDueToSocketBackpressure = 0;
  disconnectedCount = 0;
  private gapOpenStartWallMs = 0;
  private gapOpenDropped = 0;
  private gapOpenReason = "";
  private gapOpenTab = 0;

  constructor(
    readonly sessionId: string,
    readonly sockPath: string,
    maxWritableBufferBytes = 2 * 1024 * 1024,
  ) {
    this.maxWritableBufferBytes = maxWritableBufferBytes;
  }

  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sock = net.createConnection(this.sockPath);
      sock.once("connect", () => {
        this.socket = sock;
        this.connected = true;
        resolve();
      });
      sock.once("error", reject);
      sock.on("data", (chunk: Buffer) => this.onData(chunk));
      sock.on("close", () => {
        if (this.connected) {
          this.connected = false;
          this.disconnectedCount++;
          if (this.gapOpenStartWallMs === 0) {
            this.gapOpenStartWallMs = Date.now();
            this.gapOpenReason = "writer_restart";
          }
        }
        this.socket = null;
      });
    });
    // Flush any pending reconnect gap marker right after reconnect
    if (this.gapOpenStartWallMs > 0) {
      this.sendGap(this.gapOpenTab, this.gapOpenStartWallMs, Date.now(), this.gapOpenDropped, this.gapOpenReason);
      this.gapOpenStartWallMs = 0;
      this.gapOpenDropped = 0;
      this.gapOpenReason = "";
    }
  }

  private onData(chunk: Buffer): void {
    this.accum = this.accum.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.accum, chunk]);
    let o = 0;
    while (o + 4 <= this.accum.length) {
      const len = this.accum.readUInt32BE(o);
      if (o + 4 + len > this.accum.length) break;
      const msg = this.accum.subarray(o + 4, o + 4 + len);
      o += 4 + len;
      if (msg.readUInt8(0) === MSG_FLUSH_ACK) {
        const segSeq = msg.readUInt32BE(1);
        const framesCommitted = msg.readUInt32BE(5);
        const w = this.flushWaiters.shift();
        w?.({ segSeq, framesCommitted });
      }
    }
    if (o > 0) this.accum = o === this.accum.length ? Buffer.alloc(0) : Buffer.from(this.accum.subarray(o));
  }

  sendFrame(f: ScreencastBinaryFrame): boolean {
    if (!this.connected || !this.socket || this.socket.destroyed) {
      this.droppedDueToSocketBackpressure++;
      if (this.gapOpenStartWallMs === 0) {
        this.gapOpenStartWallMs = f.hostWallMs;
        this.gapOpenReason = "writer_disconnected";
        this.gapOpenTab = f.tabIdx;
      }
      this.gapOpenDropped++;
      return false;
    }
    if (this.socket.writableLength > this.maxWritableBufferBytes) {
      this.droppedDueToSocketBackpressure++;
      if (this.gapOpenStartWallMs === 0) {
        this.gapOpenStartWallMs = f.hostWallMs;
        this.gapOpenReason = "uds_backpressure_drop";
        this.gapOpenTab = f.tabIdx;
      }
      this.gapOpenDropped++;
      return false;
    }
    if (this.gapOpenStartWallMs > 0) {
      this.sendGap(this.gapOpenTab, this.gapOpenStartWallMs, f.hostWallMs, this.gapOpenDropped, this.gapOpenReason);
      this.gapOpenStartWallMs = 0;
      this.gapOpenDropped = 0;
      this.gapOpenReason = "";
    }
    this.socket.write(
      encodeWireFrame(this.sessionId, f.tabIdx, f.frameSeq, f.chromeTsMs, f.hostWallMs, f.hostMonoMs, f.jpeg),
    );
    return true;
  }

  sendEvent(tabIdx: number, eventSeq: number, hostWallMs: number, hostMonoMs: number, kind: string): void {
    if (!this.connected || !this.socket || this.socket.destroyed) return;
    this.socket.write(encodeWireEvent(this.sessionId, tabIdx, eventSeq, hostWallMs, hostMonoMs, kind));
  }

  sendGap(tabIdx: number, startWallMs: number, endWallMs: number, droppedFrames: number, reason: string): void {
    if (!this.connected || !this.socket || this.socket.destroyed) return;
    this.socket.write(encodeWireGap(this.sessionId, tabIdx, startWallMs, endWallMs, droppedFrames, reason));
  }

  async flush(closeFlag: boolean): Promise<{ segSeq: number; framesCommitted: number }> {
    if (!this.connected || !this.socket || this.socket.destroyed) return { segSeq: 0, framesCommitted: 0 };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("writer flush timeout")), 5_000);
      this.flushWaiters.push((r) => {
        clearTimeout(timer);
        resolve(r);
      });
      this.socket!.write(encodeWireFlush(this.sessionId, closeFlag));
    });
  }

  close(): void {
    this.connected = false;
    try {
      this.socket?.destroy();
    } catch {}
    this.socket = null;
  }
}

interface ViewerState {
  readonly id: number;
  stallSinceMs: number | null;
  framesSent: number;
  framesCoalesced: number;
  shed: boolean;
}

/**
 * Binary WebSocket live-view fan-out server with per-viewer coalescing, bounded buffering,
 * automatic slow-viewer shedding, and live input dispatch.
 */
export class LiveViewBinaryServer {
  readonly server: Server<ViewerState>;
  readonly port: number;
  private readonly viewers = new Set<ServerWebSocket<ViewerState>>();
  private latestPacket: Buffer | null = null;
  private nextViewerId = 1;
  private readonly backpressureBytesThreshold: number;
  private readonly shedAfterStallMs: number;
  shedCount = 0;
  lastShedAtMonoMs: number | null = null;
  totalBroadcastPackets = 0;
  totalCoalescedDrops = 0;

  constructor(opts: {
    onLiveInput?: (msg: { type: string; tabIdx: number; seq: number }) => Promise<void>;
    backpressureBytesThreshold?: number;
    shedAfterStallMs?: number;
  } = {}) {
    this.backpressureBytesThreshold = opts.backpressureBytesThreshold ?? 64 * 1024;
    this.shedAfterStallMs = opts.shedAfterStallMs ?? 800;

    this.server = Bun.serve<ViewerState>({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        if (
          server.upgrade(req, {
            data: { id: 0, stallSinceMs: null, framesSent: 0, framesCoalesced: 0, shed: false },
          })
        ) {
          return undefined;
        }
        return new Response("live-view");
      },
      websocket: {
        backpressureLimit: 512 * 1024,
        closeOnBackpressureLimit: true,
        open: (ws) => {
          ws.data.id = this.nextViewerId++;
          this.viewers.add(ws);
          if (this.latestPacket) {
            ws.sendBinary(this.latestPacket);
            ws.data.framesSent++;
          }
        },
        message: async (ws, message) => {
          if (typeof message === "string" && opts.onLiveInput) {
            try {
              const parsed = JSON.parse(message) as { type: string; tabIdx: number; seq: number };
              await opts.onLiveInput(parsed);
            } catch {}
          }
        },
        close: (ws) => {
          if (ws.data.stallSinceMs !== null && !ws.data.shed) {
            ws.data.shed = true;
            this.shedCount++;
            this.lastShedAtMonoMs = performance.now();
          }
          this.viewers.delete(ws);
        },
      },
    });
    this.port = this.server.port!;
  }

  broadcastFrame(f: ScreencastBinaryFrame): void {
    const packet = Buffer.allocUnsafe(LIVE_HEADER_BYTES + f.jpeg.byteLength);
    LIVE_FRAME_MAGIC.copy(packet, 0);
    packet.writeUInt8(f.tabIdx, 4);
    packet.writeUInt32BE(f.frameSeq, 5);
    packet.writeDoubleBE(f.hostWallMs, 9);
    packet.writeDoubleBE(f.hostMonoMs, 17);
    packet.set(f.jpeg, LIVE_HEADER_BYTES);
    this.latestPacket = packet;
    this.totalBroadcastPackets++;

    const now = performance.now();
    for (const ws of [...this.viewers]) {
      const buffered = ws.getBufferedAmount();
      if (buffered >= this.backpressureBytesThreshold) {
        ws.data.framesCoalesced++;
        this.totalCoalescedDrops++;
        if (ws.data.stallSinceMs === null) {
          ws.data.stallSinceMs = now;
        } else if (now - ws.data.stallSinceMs >= this.shedAfterStallMs) {
          ws.data.shed = true;
          this.shedCount++;
          this.lastShedAtMonoMs = now;
          this.viewers.delete(ws);
          ws.close(1008, "slow_viewer_backpressure");
        }
        continue;
      }
      ws.data.stallSinceMs = null;
      const rc = ws.sendBinary(packet);
      if (rc === -1) {
        // Backpressured immediately
        ws.data.stallSinceMs = now;
      } else {
        ws.data.framesSent++;
      }
    }
  }

  close(): void {
    for (const ws of [...this.viewers]) {
      try {
        ws.close(1000, "shutdown");
      } catch {}
    }
    this.viewers.clear();
    this.server.stop(true);
  }
}

export function decodeLiveBinaryPacket(buf: Uint8Array): {
  tabIdx: number;
  frameSeq: number;
  hostWallMs: number;
  hostMonoMs: number;
  jpeg: Uint8Array;
} {
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  if (b.length < LIVE_HEADER_BYTES || !b.subarray(0, 4).equals(LIVE_FRAME_MAGIC)) {
    throw new Error("Invalid live binary packet");
  }
  return {
    tabIdx: b.readUInt8(4),
    frameSeq: b.readUInt32BE(5),
    hostWallMs: b.readDoubleBE(9),
    hostMonoMs: b.readDoubleBE(17),
    jpeg: new Uint8Array(b.subarray(LIVE_HEADER_BYTES)),
  };
}

/**
 * Local TCP proxy that injects deterministic one-way delay (2 * oneWayMs = RTT)
 * to simulate a LAN link for live input-to-pixel measurement.
 */
export async function startLanRttProxy(
  targetPort: number,
  oneWayDelayMs: number,
): Promise<{ port: number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((clientSock) => {
    sockets.add(clientSock);
    const upSock = net.createConnection({ host: "127.0.0.1", port: targetPort });
    sockets.add(upSock);

    const pipeDelayed = (src: net.Socket, dst: net.Socket) => {
      src.on("data", (chunk: Buffer) => {
        const copy = Buffer.from(chunk);
        if (oneWayDelayMs <= 0) {
          if (!dst.destroyed) dst.write(copy);
        } else {
          setTimeout(() => {
            if (!dst.destroyed) dst.write(copy);
          }, oneWayDelayMs);
        }
      });
    };
    pipeDelayed(clientSock, upSock);
    pipeDelayed(upSock, clientSock);

    const cleanup = () => {
      clientSock.destroy();
      upSock.destroy();
      sockets.delete(clientSock);
      sockets.delete(upSock);
    };
    clientSock.on("close", cleanup);
    clientSock.on("error", cleanup);
    upSock.on("close", cleanup);
    upSock.on("error", cleanup);
  });

  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  const addr = server.address() as net.AddressInfo;
  return {
    port: addr.port,
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise<void>((res) => server.close(() => res()));
    },
  };
}

/**
 * Genuine stalled TCP WebSocket client that completes the RFC 6455 handshake, reads initial data,
 * then calls socket.pause() so kernel TCP receive buffers fill and create real backpressure.
 */
export async function openStalledTcpWsViewer(port: number): Promise<{
  readonly pausedAtMonoMs: number;
  readonly closedPromise: Promise<{ closedByServer: boolean; elapsedMs: number }>;
  resumeToObserveServerClose(): void;
  close(): void;
}> {
  const key = randomBytes(16).toString("base64");
  const sock = net.createConnection({ host: "127.0.0.1", port });
  let handshakeDone = false;
  let pausedAtMs = 0;
  let closedByClient = false;

  const handshakeReady = new Promise<void>((resolve, reject) => {
    let headerBuf = "";
    const onData = (chunk: Buffer) => {
      if (!handshakeDone) {
        headerBuf += chunk.toString("latin1");
        if (headerBuf.includes("\r\n\r\n")) {
          handshakeDone = true;
          sock.off("data", onData);
          // Stall TCP reads indefinitely so kernel receive buffer fills
          sock.pause();
          pausedAtMs = performance.now();
          resolve();
        }
      }
    };
    sock.on("data", onData);
    sock.once("error", reject);
    sock.once("connect", () => {
      sock.write(
        `GET / HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
  });

  const closedPromise = new Promise<{ closedByServer: boolean; elapsedMs: number }>((resolve) => {
    sock.once("close", () => {
      resolve({
        closedByServer: !closedByClient,
        elapsedMs: pausedAtMs > 0 ? performance.now() - pausedAtMs : 0,
      });
    });
  });

  await handshakeReady;
  return {
    pausedAtMonoMs: pausedAtMs,
    closedPromise,
    resumeToObserveServerClose() {
      // Drain buffered bytes only AFTER server has already shed the connection, to confirm kernel EOF
      sock.on("data", () => {});
      sock.resume();
    },
    close() {
      closedByClient = true;
      sock.destroy();
    },
  };
}
