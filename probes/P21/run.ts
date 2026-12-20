// SPDX-License-Identifier: Apache-2.0
// P21 end-to-end prototype harness:
// Compares bounded chunk streaming (Alt A) vs buffered whole-payload replies (Alt B)
// vs whole-state snapshots (Alt C) across:
//   1. extraction_heavy (real Chrome, 2,500-row /extract fixture, n=20)
//   2. file_up_down + download-after-close (real Chrome + Q04 blob store + interrupted upload)
//   3. 99 MiB verified & 101 MiB refused transfers (isolated server OS processes + macOS `footprint`)
//   4. slow_client_backpressure (stalled 99 MiB reader + concurrent canary n=40 + `footprint`)
//   5. 500 prior ops fixed-result reply growth (<= 5% gate + Q04 chain verification)
//   6. Integrity negative controls (1-byte bit-flip tamper + chunk truncation detection)

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createConnection, type Socket as NetSocket } from "node:net";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { SuiteCdpClient } from "../../bench/arch-suite/src/cdp-client.ts";
import { startLocalFixtureServer } from "../../bench/arch-suite/src/fixtures.ts";
import { r2, summarizeLatencies } from "../../bench/arch-suite/src/metrics.ts";
import { detectChromeVersion, killProcessTree, resolveChromeBinary } from "../../bench/ceilings/src/chrome.ts";
import {
  listProcessTree,
  mib,
  sampleChromeTreeFootprint,
  sampleVmmapSummary,
} from "../../bench/ceilings/src/footprint.ts";
import {
  DEFAULT_MAX_TRANSFER_BYTES,
  DeterministicPatternStream,
  type Q04BlobRef,
  Q04Store,
  sha256Hex,
} from "./bytes.ts";
import type { ServerMode } from "./stream.ts";

const MIB = 1024 * 1024;
const SIZE_99_MIB = 99 * MIB; // 103,809,024 B (> 99 MB decimal, under 100 MiB cap)
const SIZE_101_MIB = 101 * MIB; // 105,906,176 B (> 100 MiB cap, must be refused)
const SIZE_1_MIB = 1 * MIB;
const SIZE_16_MIB = 16 * MIB;
const MEM_BUDGET_BYTES = 16 * MIB;

interface FootprintSample {
  physBytes: number;
  peakBytes: number;
  physMiB: number;
  peakMiB: number;
}

function samplePidFootprintWithPeak(pid: number): FootprintSample {
  const out = execFileSync("footprint", ["-f", "bytes", "--noCategories", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 15_000,
    maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const phys = Number.parseInt(/phys_footprint:\s+(\d+)\s+B/.exec(out)?.[1] ?? "0", 10);
  const peak = Number.parseInt(/phys_footprint_peak:\s+(\d+)\s+B/.exec(out)?.[1] ?? String(phys), 10);
  return { physBytes: phys, peakBytes: peak, physMiB: mib(phys), peakMiB: mib(peak) };
}

function checkFreeDiskGiB(): number {
  const out = execFileSync("df", ["-k", "/System/Volumes/Data"], { encoding: "utf8" });
  const lines = out.trim().split("\n");
  const cols = (lines[1] ?? "").trim().split(/\s+/);
  const availKiB = Number.parseInt(cols[3] ?? "0", 10);
  return r2(availKiB / (1024 * 1024));
}

interface SpawnedServer {
  mode: ServerMode;
  pid: number;
  port: number;
  storeDir: string;
  proc: ReturnType<typeof Bun.spawn>;
  stop(): Promise<void>;
}

async function spawnStreamServer(
  mode: ServerMode,
  storeDir: string,
  extraArgs: string[] = [],
): Promise<SpawnedServer> {
  mkdirSync(storeDir, { recursive: true });
  const scriptPath = join(import.meta.dir, "stream.ts");
  const proc = Bun.spawn(
    ["bun", scriptPath, `--mode=${mode}`, `--store=${storeDir}`, `--cap-bytes=${DEFAULT_MAX_TRANSFER_BYTES}`, ...extraArgs],
    {
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" },
    },
  );
  const reader = proc.stdout.getReader();
  let acc = "";
  let port = 0;
  let pid = proc.pid;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    acc += new TextDecoder().decode(value);
    const m = /READY (\d+) (\d+)/.exec(acc);
    if (m) {
      port = Number.parseInt(m[1]!, 10);
      pid = Number.parseInt(m[2]!, 10);
      break;
    }
  }
  reader.releaseLock();
  if (!port) {
    const errText = await new Response(proc.stderr).text().catch(() => "");
    proc.kill("SIGKILL");
    throw new Error(`stream server (${mode}) failed to start: ${acc} ${errText}`);
  }
  return {
    mode,
    pid,
    port,
    storeDir,
    proc,
    stop: async () => {
      try {
        proc.kill("SIGTERM");
        const exited = await Promise.race([proc.exited, Bun.sleep(1_500).then(() => -1)]);
        if (exited === -1) proc.kill("SIGKILL");
        await proc.exited.catch(() => {});
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    },
  };
}

interface HttpJsonResponse {
  status: number;
  rawBytes: number;
  headers: Record<string, string>;
  json: Record<string, unknown>;
}

async function rawHttpJson(
  port: number,
  method: string,
  path: string,
  bodyObj?: unknown,
): Promise<HttpJsonResponse> {
  const bodyBuf = bodyObj !== undefined ? Buffer.from(JSON.stringify(bodyObj), "utf8") : Buffer.alloc(0);
  const reqStr =
    `${method} ${path} HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    (bodyBuf.length > 0 ? `Content-Type: application/json\r\nContent-Length: ${bodyBuf.length}\r\n` : "") +
    `Connection: close\r\n\r\n`;
  const reqBuf = bodyBuf.length > 0 ? Buffer.concat([Buffer.from(reqStr, "ascii"), bodyBuf]) : Buffer.from(reqStr, "ascii");

  return new Promise<HttpJsonResponse>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(reqBuf);
    });
    sock.on("data", (d) => chunks.push(Buffer.from(d)));
    sock.on("error", reject);
    sock.on("end", () => {
      const full = Buffer.concat(chunks);
      const sep = full.indexOf("\r\n\r\n");
      if (sep < 0) return reject(new Error("malformed HTTP response"));
      const hdrText = full.subarray(0, sep).toString("ascii");
      const body = full.subarray(sep + 4);
      const lines = hdrText.split("\r\n");
      const status = Number.parseInt((lines[0] ?? "").split(" ")[1] ?? "0", 10);
      const headers: Record<string, string> = {};
      for (let i = 1; i < lines.length; i++) {
        const idx = lines[i]!.indexOf(":");
        if (idx > 0) headers[lines[i]!.slice(0, idx).trim().toLowerCase()] = lines[i]!.slice(idx + 1).trim();
      }
      const json = body.length > 0 ? (JSON.parse(body.toString("utf8")) as Record<string, unknown>) : {};
      resolve({ status, rawBytes: full.length, headers, json });
    });
  });
}

async function streamUploadDeterministic(
  port: number,
  path: string,
  totalBytes: number,
  seed: number,
  opts: { chunked: boolean; abortAtBytes?: number; declaredContentLength?: number; chunkSize?: number },
): Promise<{
  status: number;
  json: Record<string, unknown>;
  sentBytes: number;
  expectedSha256: string;
  durationMs: number;
  earlyServerReply: boolean;
}> {
  const chunkSize = opts.chunkSize ?? 64 * 1024;
  const gen = new DeterministicPatternStream(seed);
  const hash = createHash("sha256");
  const block = Buffer.allocUnsafe(chunkSize);
  const t0 = performance.now();

  return new Promise((resolve, reject) => {
    const respChunks: Buffer[] = [];
    let sent = 0;
    let finishedSending = false;
    let earlyServerReply = false;
    let settled = false;

    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      const hdr =
        `POST ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Content-Type: application/octet-stream\r\n` +
        (opts.chunked
          ? `Transfer-Encoding: chunked\r\n`
          : `Content-Length: ${opts.declaredContentLength ?? totalBytes}\r\n`) +
        `Connection: close\r\n\r\n`;
      sock.write(hdr);
      pump();
    });

    function pump() {
      if (finishedSending || settled || sock.destroyed) return;
      while (sent < totalBytes) {
        if (opts.abortAtBytes !== undefined && sent >= opts.abortAtBytes) {
          finishedSending = true;
          sock.destroy();
          return;
        }
        const rem = totalBytes - sent;
        const take = Math.min(rem, chunkSize);
        const slice = take === chunkSize ? block : block.subarray(0, take);
        gen.fill(slice, sent, take);
        hash.update(slice);
        sent += take;

        let ok: boolean;
        if (opts.chunked) {
          const frame = Buffer.concat([
            Buffer.from(`${take.toString(16)}\r\n`, "ascii"),
            slice,
            Buffer.from("\r\n", "ascii"),
          ]);
          ok = sock.write(frame);
        } else {
          ok = sock.write(Buffer.from(slice));
        }
        if (!ok) return;
      }
      finishedSending = true;
      if (opts.chunked) {
        sock.write("0\r\n\r\n");
      }
      sock.end();
    }

    sock.on("drain", pump);
    sock.on("data", (d) => {
      respChunks.push(Buffer.from(d));
      if (!finishedSending) {
        earlyServerReply = true;
        finishedSending = true;
      }
    });
    sock.on("error", (err: NodeJS.ErrnoException) => {
      // Server may send 413 early and close socket while client is still writing (EPIPE/ECONNRESET).
      // Wait for 'close' so any already-arrived 413 response bytes finish delivering via 'data'.
      if (err.code === "EPIPE" || err.code === "ECONNRESET") {
        finishedSending = true;
        return;
      }
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    sock.on("close", finish);

    function finish() {
      if (settled) return;
      settled = true;
      const durationMs = r2(performance.now() - t0);
      const full = Buffer.concat(respChunks);
      const sep = full.indexOf("\r\n\r\n");
      if (sep < 0) {
        resolve({
          status: 0,
          json: { aborted: true },
          sentBytes: sent,
          expectedSha256: hash.digest("hex"),
          durationMs,
          earlyServerReply,
        });
        return;
      }
      const hdrText = full.subarray(0, sep).toString("ascii");
      const body = full.subarray(sep + 4);
      const status = Number.parseInt((hdrText.split("\r\n")[0] ?? "").split(" ")[1] ?? "0", 10);
      let json: Record<string, unknown> = {};
      try {
        json = body.length > 0 ? (JSON.parse(body.toString("utf8")) as Record<string, unknown>) : {};
      } catch {
        json = { raw: body.toString("utf8").slice(0, 200) };
      }
      resolve({
        status,
        json,
        sentBytes: sent,
        expectedSha256: hash.digest("hex"),
        durationMs,
        earlyServerReply,
      });
    }
  });
}

async function streamUploadFile(
  port: number,
  path: string,
  filePath: string,
  chunked = true,
): Promise<{ status: number; json: Record<string, unknown>; size: number; sha256: string; durationMs: number }> {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  const hash = createHash("sha256");
  const buf = Buffer.allocUnsafe(64 * 1024);
  const t0 = performance.now();

  return new Promise((resolve, reject) => {
    const respChunks: Buffer[] = [];
    let pos = 0;
    let doneSend = false;

    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      const hdr =
        `POST ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `Content-Type: application/octet-stream\r\n` +
        (chunked ? `Transfer-Encoding: chunked\r\n` : `Content-Length: ${size}\r\n`) +
        `Connection: close\r\n\r\n`;
      sock.write(hdr);
      pump();
    });

    function pump() {
      if (doneSend) return;
      while (pos < size) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (n <= 0) break;
        pos += n;
        const slice = buf.subarray(0, n);
        hash.update(slice);
        const ok = chunked
          ? sock.write(Buffer.concat([Buffer.from(`${n.toString(16)}\r\n`, "ascii"), slice, Buffer.from("\r\n", "ascii")]))
          : sock.write(Buffer.from(slice));
        if (!ok) return;
      }
      doneSend = true;
      closeSync(fd);
      if (chunked) sock.write("0\r\n\r\n");
      sock.end();
    }

    sock.on("drain", pump);
    sock.on("data", (d) => respChunks.push(Buffer.from(d)));
    sock.on("error", (err) => {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      reject(err);
    });
    sock.on("end", () => {
      const full = Buffer.concat(respChunks);
      const sep = full.indexOf("\r\n\r\n");
      if (sep < 0) return reject(new Error("malformed upload response"));
      const hdrText = full.subarray(0, sep).toString("ascii");
      const status = Number.parseInt((hdrText.split("\r\n")[0] ?? "").split(" ")[1] ?? "0", 10);
      const json = JSON.parse(full.subarray(sep + 4).toString("utf8")) as Record<string, unknown>;
      resolve({ status, json, size, sha256: hash.digest("hex"), durationMs: r2(performance.now() - t0) });
    });
  });
}

async function streamDownloadAndVerify(
  port: number,
  path: string,
  expectedSize: number,
  expectedSha256: string,
  opts: { seed?: number; expectedBuffer?: Uint8Array; jsonBase64?: boolean } = {},
): Promise<{
  ok: boolean;
  status: number;
  receivedBodyBytes: number;
  wireRxBytes: number;
  sha256: string;
  byteEqual: boolean;
  truncated: boolean;
  durationMs: number;
  error?: string;
}> {
  const t0 = performance.now();
  const hash = createHash("sha256");
  const verifier = opts.seed !== undefined ? new DeterministicPatternStream(opts.seed) : null;
  const jsonChunks: Buffer[] = [];

  return new Promise((resolve) => {
    let hdrDone = false;
    let hdrBuf = Buffer.alloc(0);
    let status = 0;
    let declaredLen = -1;
    let receivedBodyBytes = 0;
    let wireRxBytes = 0;
    let byteEqual = true;
    let mismatchErr: string | undefined;

    const sock = createConnection({ host: "127.0.0.1", port }, () => {
      sock.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });

    function handleBodySlice(slice: Buffer) {
      if (slice.length === 0) return;
      if (opts.jsonBase64) {
        jsonChunks.push(Buffer.from(slice));
        receivedBodyBytes += slice.length;
        return;
      }
      if (verifier && byteEqual) {
        const res = verifier.verify(slice, receivedBodyBytes);
        if (!res.ok) {
          byteEqual = false;
          mismatchErr = `byte mismatch at offset ${res.mismatchOffset}`;
        }
      } else if (opts.expectedBuffer && byteEqual) {
        const exp = opts.expectedBuffer;
        for (let i = 0; i < slice.length; i++) {
          if (slice[i] !== exp[receivedBodyBytes + i]) {
            byteEqual = false;
            mismatchErr = `byte mismatch at offset ${receivedBodyBytes + i}`;
            break;
          }
        }
      }
      hash.update(slice);
      receivedBodyBytes += slice.length;
    }

    sock.on("data", (raw) => {
      const d = Buffer.from(raw);
      wireRxBytes += d.length;
      if (!hdrDone) {
        hdrBuf = hdrBuf.length > 0 ? Buffer.concat([hdrBuf, d]) : d;
        const sep = hdrBuf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const hdrText = hdrBuf.subarray(0, sep).toString("ascii");
        const lines = hdrText.split("\r\n");
        status = Number.parseInt((lines[0] ?? "").split(" ")[1] ?? "0", 10);
        for (let i = 1; i < lines.length; i++) {
          const c = lines[i]!.indexOf(":");
          if (c > 0 && lines[i]!.slice(0, c).trim().toLowerCase() === "content-length") {
            declaredLen = Number.parseInt(lines[i]!.slice(c + 1).trim(), 10);
          }
        }
        hdrDone = true;
        handleBodySlice(hdrBuf.subarray(sep + 4));
        hdrBuf = Buffer.alloc(0);
      } else {
        handleBodySlice(d);
      }
    });

    const finalize = (sockErr?: Error) => {
      const durationMs = r2(performance.now() - t0);
      if (status !== 200) {
        resolve({
          ok: false,
          status,
          receivedBodyBytes,
          wireRxBytes,
          sha256: "",
          byteEqual: false,
          truncated: false,
          durationMs,
          error: sockErr ? String(sockErr) : `HTTP ${status}`,
        });
        return;
      }
      if (opts.jsonBase64) {
        try {
          const parsed = JSON.parse(Buffer.concat(jsonChunks).toString("utf8")) as { data: string; sha256: string };
          const decoded = Buffer.from(parsed.data, "base64");
          const sha = sha256Hex(decoded);
          let eq = decoded.length === expectedSize && sha === expectedSha256;
          if (eq && opts.expectedBuffer) {
            eq = decoded.equals(Buffer.from(opts.expectedBuffer));
          }
          resolve({
            ok: eq,
            status,
            receivedBodyBytes: decoded.length,
            wireRxBytes,
            sha256: sha,
            byteEqual: eq,
            truncated: decoded.length !== expectedSize,
            durationMs,
          });
        } catch (err) {
          resolve({
            ok: false,
            status,
            receivedBodyBytes,
            wireRxBytes,
            sha256: "",
            byteEqual: false,
            truncated: true,
            durationMs,
            error: String(err),
          });
        }
        return;
      }
      const truncated = (declaredLen >= 0 && receivedBodyBytes !== declaredLen) || receivedBodyBytes !== expectedSize;
      const sha = hash.digest("hex");
      const ok = !truncated && byteEqual && sha === expectedSha256;
      resolve({
        ok,
        status,
        receivedBodyBytes,
        wireRxBytes,
        sha256: sha,
        byteEqual: ok,
        truncated,
        durationMs,
        ...(mismatchErr ? { error: mismatchErr } : truncated ? { error: `truncated ${receivedBodyBytes}/${expectedSize}` } : sockErr ? { error: String(sockErr) } : {}),
      });
    };

    let done = false;
    sock.on("error", (err) => {
      if (!done) {
        done = true;
        finalize(err);
      }
    });
    sock.on("close", () => {
      if (!done) {
        done = true;
        finalize();
      }
    });
  });
}

async function launchScopedChrome(scratchDir: string, downloadDir: string): Promise<{
  pid: number;
  wsUrl: string;
  connect(): Promise<SuiteCdpClient>;
  close(): Promise<void>;
}> {
  const binary = resolveChromeBinary();
  const homeDir = join(scratchDir, `chrome-home-${Date.now()}`);
  const userDataDir = join(homeDir, "profile");
  mkdirSync(userDataDir, { recursive: true });
  mkdirSync(downloadDir, { recursive: true });

  const args = [
    "--headless=new",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-default-apps",
    "--mute-audio",
    "--window-size=1280,720",
    "--use-mock-keychain",
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "about:blank",
  ];
  const proc: ChildProcess = spawn(binary, args, {
    env: {
      ...process.env,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, ".config"),
      XDG_CACHE_HOME: join(homeDir, ".cache"),
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  const wsUrl = await new Promise<string>((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => reject(new Error(`Chrome startup timeout: ${buf}`)), 20_000);
    proc.stderr?.on("data", (d) => {
      buf += d.toString("utf8");
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(buf);
      if (m?.[1]) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early (${code}): ${buf}`));
    });
  });
  return {
    pid: proc.pid ?? 0,
    wsUrl,
    connect: async () => {
      const cdp = await SuiteCdpClient.connect(wsUrl);
      await cdp.attachPrimaryPage();
      return cdp;
    },
    close: async () => {
      if (proc.pid) killProcessTree(proc.pid);
      await new Promise((r) => setTimeout(r, 150));
    },
  };
}

// Compute expected 2,500 rows directly from the fixture formula to verify 100% row-by-row & href equality
function buildExpectedExtractRows() {
  const categories = ["compute", "storage", "network", "browser", "security"];
  const rows: Array<{ id: number; sku: string; href: string; cat: string; price: number; stock: number }> = [];
  let checksum = 0;
  for (let i = 1; i <= 2500; i++) {
    const price = ((i * 7919) % 99_900) + 100;
    const stock = (i * 37) % 500;
    const cat = categories[i % categories.length]!;
    checksum = (checksum + price + stock) % 1_000_000_007;
    rows.push({
      id: i,
      sku: `SKU-${String(i).padStart(5, "0")}`,
      href: `/item/${i}`,
      cat,
      price,
      stock,
    });
  }
  return { rows, checksum };
}

async function runSlowClientSuite(
  mode: ServerMode,
  scratchDir: string,
  payloadBytes: number,
  seed: number,
) {
  const storeDir = join(scratchDir, `slow-${mode}`);
  const srv = await spawnStreamServer(mode, storeDir);
  try {
    const coldFp = samplePidFootprintWithPeak(srv.pid);
    // Upload 1 MiB warmup + 99 MiB artifact first
    await streamUploadDeterministic(srv.port, "/blobs?name=warmup.bin", SIZE_1_MIB, 0x1111, { chunked: true });
    const up = await streamUploadDeterministic(srv.port, "/blobs?name=slow99.bin", payloadBytes, seed, { chunked: true });
    if (up.status !== 200) throw new Error(`slow suite upload failed (${mode}): ${up.status}`);
    const seq = Number(up.json.seq);

    // Measure idle canary baseline with IDENTICAL pacing (n = 40, 20 ms interval) to during-stall probes
    const idleMs: number[] = [];
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      const r = await rawHttpJson(srv.port, "GET", "/canary");
      if (r.status !== 200) throw new Error(`idle canary status ${r.status}`);
      idleMs.push(performance.now() - t0);
      await Bun.sleep(20);
    }

    const baseFp = samplePidFootprintWithPeak(srv.pid);

    // Start stalled TCP reader that stops draining after 16 KiB
    const tSlow0 = performance.now();
    let slowClosed = false;
    let slowCloseMs = 0;
    let slowBytesRead = 0;
    const slowSock: NetSocket = createConnection({ host: "127.0.0.1", port: srv.port }, () => {
      slowSock.write(`GET /artifacts/${seq}/bytes HTTP/1.1\r\nHost: 127.0.0.1:${srv.port}\r\nConnection: close\r\n\r\n`);
    });
    slowSock.on("data", (d) => {
      slowBytesRead += d.length;
      if (slowBytesRead >= 16 * 1024) {
        slowSock.pause(); // Stop reading completely -> fill TCP recv window -> trigger server backpressure!
      }
    });
    const slowClosedPromise = new Promise<void>((resolve) => {
      slowSock.on("close", () => {
        slowClosed = true;
        slowCloseMs = r2(performance.now() - tSlow0);
        resolve();
      });
      slowSock.on("error", () => {
        slowClosed = true;
        slowCloseMs = r2(performance.now() - tSlow0);
        resolve();
      });
    });

    // Wait 300 ms for server to hit backpressure, then sample footprint and run n=40 canary requests
    await Bun.sleep(300);
    const duringFp1 = samplePidFootprintWithPeak(srv.pid);

    const duringMs: number[] = [];
    let canaryErrors = 0;
    for (let i = 0; i < 40; i++) {
      const t0 = performance.now();
      try {
        const r = await rawHttpJson(srv.port, "GET", "/canary");
        if (r.status !== 200) canaryErrors += 1;
        else duringMs.push(performance.now() - t0);
      } catch {
        canaryErrors += 1;
      }
      await Bun.sleep(20);
    }

    const duringFp2 = samplePidFootprintWithPeak(srv.pid);
    const metricsDuring = (await rawHttpJson(srv.port, "GET", "/metrics")).json;

    // Wait up to 2.5 s total for server to shed the stalled client
    await Promise.race([slowClosedPromise, Bun.sleep(1_600)]);
    const serverShed = slowClosed;
    if (!slowClosed) {
      slowSock.destroy();
      await slowClosedPromise;
    }

    await Bun.sleep(150);
    const afterFp = samplePidFootprintWithPeak(srv.pid);
    const metricsAfter = (await rawHttpJson(srv.port, "GET", "/metrics")).json;
    const idleLat = summarizeLatencies(idleMs);
    const duringLat = summarizeLatencies(duringMs);

    return {
      mode,
      serverShed,
      slowCloseMs: serverShed ? slowCloseMs : null,
      slowBytesRead,
      stalledShedCount: Number(metricsAfter.stalledShedCount ?? 0),
      maxQueueBytesDuring: Number(metricsDuring.maxQueueBytes ?? 0),
      maxQueueBytesAfter: Number(metricsAfter.maxQueueBytes ?? 0),
      unboundedQueues: Number(metricsAfter.unboundedQueues ?? 0),
      coldFootprintMiB: coldFp.physMiB,
      baseFootprintMiB: baseFp.physMiB,
      duringFootprintMiB: Math.max(duringFp1.physMiB, duringFp2.physMiB),
      peakFootprintMiB: afterFp.peakMiB,
      addedPeakOverColdMiB: r2((afterFp.peakBytes - coldFp.physBytes) / MIB),
      addedPeakOverBaseMiB: r2((afterFp.peakBytes - baseFp.physBytes) / MIB),
      addedDuringOverBaseMiB: r2((Math.max(duringFp1.physBytes, duringFp2.physBytes) - baseFp.physBytes) / MIB),
      canaryErrors,
      canaryIdleP50Ms: idleLat.p50Ms,
      canaryIdleP99Ms: idleLat.p99Ms,
      canaryDuringP50Ms: duringLat.p50Ms,
      canaryDuringP99Ms: duringLat.p99Ms,
      canaryP99Ratio: idleLat.p99Ms > 0 ? r2(duringLat.p99Ms / idleLat.p99Ms) : 1,
    };
  } finally {
    await srv.stop();
  }
}

async function runLargeTransferSuite(mode: ServerMode, scratchDir: string) {
  const storeDir = join(scratchDir, `xfer-${mode}`);
  const srv = await spawnStreamServer(mode, storeDir);
  try {
    const coldFp = samplePidFootprintWithPeak(srv.pid);

    // 1 MiB warmup (initializes JIT/crypto/socket arenas cleanly)
    const warmUp = await streamUploadDeterministic(srv.port, "/blobs?name=warm.bin", SIZE_1_MIB, 0xaaaa, { chunked: true });
    if (warmUp.status !== 200) throw new Error(`warmup upload failed (${mode}): ${warmUp.status} ${JSON.stringify(warmUp.json)}`);
    const warmDl = await streamDownloadAndVerify(srv.port, `/artifacts/${warmUp.json.seq}/bytes`, SIZE_1_MIB, warmUp.expectedSha256, { seed: 0xaaaa });
    if (!warmDl.ok) throw new Error(`warmup download failed: ${warmDl.error}`);

    const warmFp = samplePidFootprintWithPeak(srv.pid);

    // n = 3 back-to-back 99 MiB upload -> Q04 commit -> download-after-close cycles
    const cycles: Array<{
      iter: number;
      uploadMs: number;
      downloadMs: number;
      verifiedEqual: boolean;
      recordBytes: number;
      physMiB: number;
      peakMiB: number;
    }> = [];

    let last99Seq = 0;
    let last99Sha = "";
    for (let i = 0; i < 3; i++) {
      const seed = 0x21000 + i;
      const up = await streamUploadDeterministic(srv.port, `/blobs?name=blob99-${i}.bin`, SIZE_99_MIB, seed, { chunked: true });
      if (up.status !== 200) throw new Error(`99 MiB upload #${i} (${mode}) failed: status=${up.status}`);
      const seq = Number(up.json.seq);
      const ref = up.json.ref as Q04BlobRef;
      const dl = await streamDownloadAndVerify(srv.port, `/artifacts/${seq}/bytes`, SIZE_99_MIB, up.expectedSha256, {
        seed,
      });
      const fp = samplePidFootprintWithPeak(srv.pid);
      cycles.push({
        iter: i + 1,
        uploadMs: up.durationMs,
        downloadMs: dl.durationMs,
        verifiedEqual: dl.ok && dl.byteEqual && ref.sha256 === up.expectedSha256 && ref.size === SIZE_99_MIB,
        recordBytes: Number(up.json.recordBytes ?? 0),
        physMiB: fp.physMiB,
        peakMiB: fp.peakMiB,
      });
      last99Seq = seq;
      last99Sha = up.expectedSha256;
    }

    // Also test Alt B JSON+base64 multi-hop download on 16 MiB (avoiding OOM on 99 MiB base64 JSON) to measure wire/copy multiplier
    let base64HopMultiplier: number | null = null;
    if (mode === "buffered-reply") {
      const up16 = await streamUploadDeterministic(srv.port, "/blobs?name=b64-16.bin", SIZE_16_MIB, 0x9999, { chunked: true });
      const dlB64 = await streamDownloadAndVerify(
        srv.port,
        `/artifacts/${up16.json.seq}/bytes?encoding=json-base64`,
        SIZE_16_MIB,
        up16.expectedSha256,
        { jsonBase64: true },
      );
      base64HopMultiplier = dlB64.ok ? r2(dlB64.wireRxBytes / SIZE_16_MIB) : null;
    }

    // 101 MiB refusal — Mode 1: declared Content-Length
    const refDeclared = await streamUploadDeterministic(srv.port, "/blobs?name=over101-cl.bin", 64 * 1024, 0x3333, {
      chunked: false,
      declaredContentLength: SIZE_101_MIB,
    });

    // 101 MiB refusal — Mode 2: undeclared Transfer-Encoding: chunked
    const refChunked = await streamUploadDeterministic(srv.port, "/blobs?name=over101-chunked.bin", SIZE_101_MIB, 0x4444, {
      chunked: true,
    });

    const finalFp = samplePidFootprintWithPeak(srv.pid);
    const vmmap = sampleVmmapSummary(srv.pid);
    const metrics = (await rawHttpJson(srv.port, "GET", "/metrics")).json;
    const store = new Q04Store(storeDir, "dep/proj/p21");
    const chain = store.verifyChain();

    // Verify zero committed records for refused 101 MiB uploads (expected: 1 warmup + 3x99MiB [+1x16MiB for buffered])
    const expectedCommitted = mode === "buffered-reply" ? 5 : 4;

    return {
      mode,
      coldFootprintMiB: coldFp.physMiB,
      warmFootprintMiB: warmFp.physMiB,
      finalFootprintMiB: finalFp.physMiB,
      peakFootprintMiB: finalFp.peakMiB,
      addedPeakOverColdMiB: r2((finalFp.peakBytes - coldFp.physBytes) / MIB),
      addedPeakOverWarmMiB: r2((finalFp.peakBytes - warmFp.physBytes) / MIB),
      vmmapPeakMiB: vmmap ? mib(vmmap.physicalFootprintPeakBytes) : null,
      cycles,
      all99Verified: cycles.every((c) => c.verifiedEqual),
      refused101DeclaredStatus: refDeclared.status,
      refused101ChunkedStatus: refChunked.status,
      refused101ChunkedBufferedBeforeReject: Boolean(refChunked.json.bufferedBeforeReject),
      refusedOversizeCount: Number(metrics.refusedOversizeCount ?? 0),
      stagingFilesRemaining: Number(metrics.stagingFiles ?? 0),
      committedRecords: Number(metrics.committedRecords ?? 0),
      expectedCommittedRecords: expectedCommitted,
      zeroCommittedOnRefusal: Number(metrics.committedRecords ?? 0) === expectedCommitted,
      maxQueueBytes: Number(metrics.maxQueueBytes ?? 0),
      unboundedQueues: Number(metrics.unboundedQueues ?? 0),
      maxInlineRecordBytes: chain.maxInlineBytes,
      q04ChainValid: chain.ok,
      copy: metrics.copy,
      base64HopMultiplier,
      last99Seq,
      last99Sha,
      storeDir,
    };
  } finally {
    await srv.stop();
  }
}

async function run500OpsGrowthSuite(mode: ServerMode, scratchDir: string) {
  const storeDir = join(scratchDir, `ops500-${mode}`);
  const srv = await spawnStreamServer(mode, storeDir);
  try {
    const checkpoints = new Set([1, 10, 50, 100, 250, 500, 501]);
    const sizes: Record<number, number> = {};
    const latMs: number[] = [];

    for (let i = 1; i <= 501; i++) {
      const t0 = performance.now();
      const res = await rawHttpJson(srv.port, "POST", "/ops", {
        opId: `op-${String(i).padStart(4, "0")}`,
        op: "click",
        url: "http://127.0.0.1/flow?page=1",
        value: "ok:fixed-result-payload",
      });
      latMs.push(performance.now() - t0);
      if (res.status !== 200) throw new Error(`op ${i} failed (${mode}): ${res.status}`);
      if (checkpoints.has(i)) sizes[i] = res.rawBytes;
    }

    const op1Bytes = sizes[1]!;
    const op501Bytes = sizes[501]!;
    const growthPct = r2(((op501Bytes - op1Bytes) / op1Bytes) * 100);
    const store = new Q04Store(storeDir, "dep/proj/p21");
    const chain = store.verifyChain();
    const fp = samplePidFootprintWithPeak(srv.pid);

    return {
      mode,
      op1Bytes,
      op501Bytes,
      growthPct,
      passGrowthLe5Pct: growthPct <= 5.0,
      checkpoints: sizes,
      latency: summarizeLatencies(latMs),
      q04ChainValid: chain.ok,
      q04Count: chain.count,
      maxInlineRecordBytes: chain.maxInlineBytes,
      peakFootprintMiB: fp.peakMiB,
    };
  } finally {
    await srv.stop();
  }
}

async function main() {
  const freeDiskGiB = checkFreeDiskGiB();
  if (freeDiskGiB < 20) {
    console.error(`BLOCKED: insufficient disk space (${freeDiskGiB} GiB < 20 GiB)`);
    process.exit(2);
  }

  const loadBefore = loadavg().map((v) => r2(v));
  const chromeVersion = detectChromeVersion();
  const scratchDir = mkdtempSync(join(tmpdir(), "belljar-p21-"));
  const tAll = performance.now();

  let fixture: Awaited<ReturnType<typeof startLocalFixtureServer>> | null = null;
  let bigDownloadServer: ReturnType<typeof Bun.serve> | null = null;

  try {
    fixture = await startLocalFixtureServer();

    // Extra 16 MiB deterministic download endpoint for real Chrome file_up_down + download-after-close
    const big16Seed = 0x51a71600;
    const big16Buf = Buffer.allocUnsafe(SIZE_16_MIB);
    new DeterministicPatternStream(big16Seed).fill(big16Buf, 0, SIZE_16_MIB);
    const big16Sha = sha256Hex(big16Buf);
    bigDownloadServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/big16.bin") {
          return new Response(big16Buf, {
            headers: {
              "content-type": "application/octet-stream",
              "content-disposition": 'attachment; filename="big16.bin"',
              "cache-control": "no-store",
            },
          });
        }
        return new Response(
          `<!doctype html><html><body><a id="big-dl" href="/big16.bin" download="big16.bin">Download 16 MiB</a></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });

    // =========================================================================
    // SUITE 1: extraction_heavy (real Chrome, 2,500-row /extract fixture, n=20)
    // =========================================================================
    const expectedExtract = buildExpectedExtractRows();
    const expectedRowsJson = JSON.stringify(expectedExtract.rows);
    const expectedRowsSha = sha256Hex(expectedRowsJson);

    const extractStoreA = join(scratchDir, "extract-A");
    const extractStoreB = join(scratchDir, "extract-B");
    const extractStoreC = join(scratchDir, "extract-C");
    const srvExtA = await spawnStreamServer("bounded-stream", extractStoreA);
    const srvExtB = await spawnStreamServer("buffered-reply", extractStoreB);
    const srvExtC = await spawnStreamServer("whole-state-snapshot", extractStoreC);

    const dlDir = join(scratchDir, "chrome-downloads");
    const chrome = await launchScopedChrome(scratchDir, dlDir);
    let extractResult: Record<string, unknown>;
    let fileUpDownResult: Record<string, unknown>;

    try {
      const cdp = await chrome.connect();
      await cdp.navigateAndWait(`${fixture.origin}/extract`);
      const chromeBaseFp = sampleChromeTreeFootprint(chrome.pid);
      const srvExtABaseFp = samplePidFootprintWithPeak(srvExtA.pid);
      const srvExtBBaseFp = samplePidFootprintWithPeak(srvExtB.pid);
      const srvExtCBaseFp = samplePidFootprintWithPeak(srvExtC.pid);

      const extractScript = `(() => {
        const rows = document.querySelectorAll('#catalog tbody tr.item-row');
        const out = [];
        let checksum = 0;
        for (const r of rows) {
          const id = Number(r.dataset.id || 0);
          const price = Number(r.dataset.price || 0);
          const stock = Number(r.dataset.stock || 0);
          const a = r.querySelector('.col-sku a');
          const sku = a ? (a.textContent || '') : '';
          const href = a ? (a.getAttribute('href') || '') : '';
          const cat = r.querySelector('.col-cat .badge')?.textContent || '';
          checksum = (checksum + price + stock) % 1000000007;
          out.push({ id, sku, href, cat, price, stock });
        }
        return { count: out.length, checksum, payload: JSON.stringify(out) };
      })()`;

      const altALatMs: number[] = [];
      let altAExactCount = 0;
      let altACompactReplyBytes = 0;
      let altABlobSize = 0;

      const altBLatMs: number[] = [];
      let altBExactCount = 0;
      let altBWireReplyBytes = 0;

      // Run n = 20 extractions for Alt A (bounded-stream) and Alt B (buffered JSON+base64)
      for (let i = 0; i < 20; i++) {
        // Alt A: compact structured extract -> stream into Q04 blob store -> stream verify
        const tA = performance.now();
        const resA = await cdp.evaluate<{ count: number; checksum: number; payload: string }>(extractScript);
        const payloadBuf = Buffer.from(resA.payload, "utf8");
        const upFile = join(scratchDir, `ext-a-${i}.json`);
        writeFileSync(upFile, payloadBuf);
        const up = await streamUploadFile(srvExtA.port, `/blobs?name=extract-${i}.json`, upFile, true);
        rmSync(upFile, { force: true });
        const dl = await streamDownloadAndVerify(srvExtA.port, `/artifacts/${up.json.seq}/bytes`, payloadBuf.length, expectedRowsSha, {
          expectedBuffer: payloadBuf,
        });
        altALatMs.push(performance.now() - tA);
        altACompactReplyBytes = Buffer.byteLength(JSON.stringify(up.json), "utf8");
        altABlobSize = payloadBuf.length;
        if (
          resA.count === expectedExtract.rows.length &&
          resA.checksum === expectedExtract.checksum &&
          resA.payload === expectedRowsJson &&
          dl.ok &&
          dl.byteEqual
        ) {
          altAExactCount += 1;
        }

        // Alt B: buffered upload + JSON base64 whole-reply download
        const tB = performance.now();
        const resB = await cdp.evaluate<{ count: number; checksum: number; payload: string }>(extractScript);
        const payloadBufB = Buffer.from(resB.payload, "utf8");
        const upFileB = join(scratchDir, `ext-b-${i}.json`);
        writeFileSync(upFileB, payloadBufB);
        const upB = await streamUploadFile(srvExtB.port, `/blobs?name=extract-b-${i}.json`, upFileB, false);
        rmSync(upFileB, { force: true });
        const dlB = await streamDownloadAndVerify(
          srvExtB.port,
          `/artifacts/${upB.json.seq}/bytes?encoding=json-base64`,
          payloadBufB.length,
          expectedRowsSha,
          { expectedBuffer: payloadBufB, jsonBase64: true },
        );
        altBLatMs.push(performance.now() - tB);
        altBWireReplyBytes = dlB.wireRxBytes;
        if (resB.count === expectedExtract.rows.length && resB.payload === expectedRowsJson && dlB.ok) {
          altBExactCount += 1;
        }
      }

      // Alt C: whole-state-snapshot (DOMSnapshot + Accessibility.getFullAXTree + stateView reply, n = 5 because each is ~25 MiB!)
      const altCLatMs: number[] = [];
      let altCWireReplyBytes = 0;
      let altCDomSnapBytes = 0;
      let altCAxTreeBytes = 0;
      for (let i = 0; i < 5; i++) {
        const tC = performance.now();
        const domSnap = await cdp.send("DOMSnapshot.captureSnapshot", { computedStyles: [] }, 30_000);
        const axTree = await cdp.send("Accessibility.getFullAXTree", {}, 30_000);
        const domStr = JSON.stringify(domSnap);
        const axStr = JSON.stringify(axTree);
        altCDomSnapBytes = Buffer.byteLength(domStr, "utf8");
        altCAxTreeBytes = Buffer.byteLength(axStr, "utf8");
        const snapRes = await rawHttpJson(srvExtC.port, "POST", "/extract/snapshot", {
          rows: expectedExtract.rows,
          domSnapshot: domStr,
          axTree: axStr,
        });
        altCLatMs.push(performance.now() - tC);
        altCWireReplyBytes = snapRes.rawBytes;
      }

      const chromeAfterExtFp = sampleChromeTreeFootprint(chrome.pid);
      const srvExtAAfterFp = samplePidFootprintWithPeak(srvExtA.pid);
      const srvExtBAfterFp = samplePidFootprintWithPeak(srvExtB.pid);
      const srvExtCAfterFp = samplePidFootprintWithPeak(srvExtC.pid);

      extractResult = {
        rowsExpected: expectedExtract.rows.length,
        checksumExpected: expectedExtract.checksum,
        expectedPayloadBytes: Buffer.byteLength(expectedRowsJson, "utf8"),
        expectedPayloadSha256: expectedRowsSha,
        chromeBaseFootprintMiB: mib(chromeBaseFp.summaryFootprintBytes),
        chromeAfterFootprintMiB: mib(chromeAfterExtFp.summaryFootprintBytes),
        altA: {
          n: 20,
          exactEqual: `${altAExactCount}/20`,
          allEqual: altAExactCount === 20,
          latency: summarizeLatencies(altALatMs),
          payloadBytes: altABlobSize,
          compactMetadataReplyBytes: altACompactReplyBytes,
          under200KiBCompact: altABlobSize <= 200 * 1024,
          serverAddedPeakMiB: r2((srvExtAAfterFp.peakBytes - srvExtABaseFp.physBytes) / MIB),
        },
        altB: {
          n: 20,
          exactEqual: `${altBExactCount}/20`,
          allEqual: altBExactCount === 20,
          latency: summarizeLatencies(altBLatMs),
          wireReplyBytes: altBWireReplyBytes,
          wireMultiplierVsPayload: r2(altBWireReplyBytes / altABlobSize),
          serverAddedPeakMiB: r2((srvExtBAfterFp.peakBytes - srvExtBBaseFp.physBytes) / MIB),
        },
        altC: {
          n: 5,
          latency: summarizeLatencies(altCLatMs),
          domSnapshotBytes: altCDomSnapBytes,
          axTreeBytes: altCAxTreeBytes,
          wireReplyBytes: altCWireReplyBytes,
          wireMultiplierVsPayload: r2(altCWireReplyBytes / altABlobSize),
          serverAddedPeakMiB: r2((srvExtCAfterFp.peakBytes - srvExtCBaseFp.physBytes) / MIB),
        },
      };

      // =========================================================================
      // SUITE 2: file_up_down + Download After Close (real Chrome -> Q04 -> kill Chrome -> download)
      // =========================================================================
      await cdp.navigateAndWait(`${fixture.origin}/files?sid=p21-files`);
      // 2a. Real Chrome upload (128 KiB) via DOM.setFileInputFiles
      const uploadBytes = Buffer.allocUnsafe(128 * 1024);
      new DeterministicPatternStream(0x7777).fill(uploadBytes, 0, uploadBytes.length);
      const uploadSha = sha256Hex(uploadBytes);
      const uploadFilePath = join(scratchDir, "p21-upload-128k.bin");
      writeFileSync(uploadFilePath, uploadBytes);

      const doc = await cdp.send<{ root: { nodeId: number } }>("DOM.getDocument", { depth: 1 });
      const fileNode = await cdp.send<{ nodeId: number }>("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: "#file-input",
      });
      await cdp.send("DOM.setFileInputFiles", { nodeId: fileNode.nodeId, files: [uploadFilePath] });
      await cdp.evaluate(`document.getElementById("upload-btn").click()`);
      let uploadVerified = false;
      for (let attempt = 0; attempt < 40; attempt++) {
        const txt = await cdp.evaluate<string>(`document.getElementById("upload-result").textContent || ""`);
        if (txt && txt !== "pending") {
          const parsed = JSON.parse(txt) as { ok?: boolean; sha256?: string; bytes?: number };
          uploadVerified = Boolean(parsed.ok && parsed.sha256 === uploadSha && parsed.bytes === uploadBytes.length);
          break;
        }
        await Bun.sleep(50);
      }

      // 2b. Real Chrome downloads: 256 KiB arch-suite payload + 16 MiB binary payload
      await cdp.send(
        "Browser.setDownloadBehavior",
        { behavior: "allowAndName", downloadPath: dlDir, eventsEnabled: true },
        10_000,
        true,
      );
      await cdp.evaluate(`document.getElementById("download-link").click()`);
      const waitFileOfSize = async (targetSize: number): Promise<string> => {
        for (let a = 0; a < 100; a++) {
          for (const f of readdirSync(dlDir)) {
            if (f.endsWith(".crdownload")) continue;
            const full = join(dlDir, f);
            if (statSync(full).size === targetSize) return full;
          }
          await Bun.sleep(50);
        }
        throw new Error(`download of size ${targetSize} never completed in ${dlDir}`);
      };
      const dl256Path = await waitFileOfSize(fixture.downloadPayload.byteLength);

      // Navigate to 16 MiB download fixture and trigger real Chrome download
      await cdp.navigateAndWait(`http://127.0.0.1:${bigDownloadServer.port}/`);
      await cdp.evaluate(`document.getElementById("big-dl").click()`);
      const dl16Path = await waitFileOfSize(SIZE_16_MIB);

      // Stream both Chrome downloads into Alt A Q04 blob store
      const up256 = await streamUploadFile(srvExtA.port, "/blobs?name=chrome-256k.bin", dl256Path, true);
      const up16 = await streamUploadFile(srvExtA.port, "/blobs?name=chrome-16m.bin", dl16Path, true);

      // Close CDP + KILL CHROME COMPLETELY + delete Chrome download directory (prove download-after-close!)
      cdp.close();
      await chrome.close();
      rmSync(dlDir, { recursive: true, force: true });
      const survivingChromePids = listProcessTree(chrome.pid).length;

      // Download AFTER CLOSE strictly from Q04 blob store
      const afterClose256 = await streamDownloadAndVerify(
        srvExtA.port,
        `/artifacts/${up256.json.seq}/bytes`,
        fixture.downloadPayload.byteLength,
        fixture.downloadSha256,
        { expectedBuffer: fixture.downloadPayload },
      );
      const afterClose16 = await streamDownloadAndVerify(
        srvExtA.port,
        `/artifacts/${up16.json.seq}/bytes`,
        SIZE_16_MIB,
        big16Sha,
        { seed: big16Seed },
      );

      // 2c. Interrupted upload (disconnect TCP mid-stream at 5 MiB): verify 0 committed records, 0 staging orphans
      const beforeInterruptMetrics = (await rawHttpJson(srvExtA.port, "GET", "/metrics")).json;
      await streamUploadDeterministic(srvExtA.port, "/blobs?name=interrupted.bin", SIZE_16_MIB, 0x5555, {
        chunked: true,
        abortAtBytes: 5 * MIB,
      });
      await Bun.sleep(150);
      const afterInterruptMetrics = (await rawHttpJson(srvExtA.port, "GET", "/metrics")).json;

      fileUpDownResult = {
        chromeUpload128KiBVerified: uploadVerified,
        survivingChromePidsAfterClose: survivingChromePids,
        download256KiBAfterClose: {
          ok: afterClose256.ok,
          byteEqual: afterClose256.byteEqual,
          sha256Match: afterClose256.sha256 === fixture.downloadSha256,
          bytes: afterClose256.receivedBodyBytes,
          durationMs: afterClose256.durationMs,
        },
        download16MiBAfterClose: {
          ok: afterClose16.ok,
          byteEqual: afterClose16.byteEqual,
          sha256Match: afterClose16.sha256 === big16Sha,
          bytes: afterClose16.receivedBodyBytes,
          durationMs: afterClose16.durationMs,
        },
        interruptedUpload: {
          committedBefore: Number(beforeInterruptMetrics.committedRecords ?? 0),
          committedAfter: Number(afterInterruptMetrics.committedRecords ?? 0),
          zeroPartialCommit:
            Number(afterInterruptMetrics.committedRecords ?? 0) === Number(beforeInterruptMetrics.committedRecords ?? 0),
          stagingFilesRemaining: Number(afterInterruptMetrics.stagingFiles ?? 0),
          abortedUploadCount: Number(afterInterruptMetrics.abortedUploadCount ?? 0),
        },
      };
    } finally {
      await chrome.close();
      await srvExtA.stop();
      await srvExtB.stop();
      await srvExtC.stop();
    }

    // =========================================================================
    // SUITE 3: 99 MiB Verified & 101 MiB Refused Transfers (isolated `footprint`)
    // =========================================================================
    const xferAltA = await runLargeTransferSuite("bounded-stream", scratchDir);
    const xferAltANoGc = await runLargeTransferSuite("bounded-stream-nogc", scratchDir);
    const xferAltB = await runLargeTransferSuite("buffered-reply", scratchDir);

    // =========================================================================
    // SUITE 4: slow_client_backpressure (stalled 99 MiB reader + canary n=40)
    // =========================================================================
    const slowAltA = await runSlowClientSuite("bounded-stream", scratchDir, SIZE_99_MIB, 0x6100);
    const slowAltB = await runSlowClientSuite("buffered-reply", scratchDir, SIZE_99_MIB, 0x6200);

    // =========================================================================
    // SUITE 5: 500 prior ops fixed-result reply growth (<= 5% gate)
    // =========================================================================
    const opsAltA = await run500OpsGrowthSuite("bounded-stream", scratchDir);
    const opsAltB = await run500OpsGrowthSuite("buffered-reply", scratchDir);
    const opsAltC = await run500OpsGrowthSuite("whole-state-snapshot", scratchDir);

    // =========================================================================
    // SUITE 6: Integrity Negative Controls (1-byte tamper & chunk truncation)
    // =========================================================================
    const integStoreDir = join(scratchDir, "integrity-neg");
    const srvInteg = await spawnStreamServer("bounded-stream", integStoreDir);
    let integrityNegResult: Record<string, unknown>;
    try {
      const up = await streamUploadDeterministic(srvInteg.port, "/blobs?name=integ.bin", 512 * 1024, 0x8888, {
        chunked: true,
      });
      const seq = Number(up.json.seq);
      const ref = up.json.ref as Q04BlobRef;
      const blobPath = join(integStoreDir, ref.key);
      const originalBytes = readFileSync(blobPath);

      // Control A: flip 1 byte inside chunk 3 ciphertext -> must fail AEAD verification
      const tampered = Buffer.from(originalBytes);
      tampered[200 * 1024] = (tampered[200 * 1024]! ^ 0xff) & 0xff;
      writeFileSync(blobPath, tampered);
      const dlTampered = await streamDownloadAndVerify(srvInteg.port, `/artifacts/${seq}/bytes`, 512 * 1024, up.expectedSha256, {
        seed: 0x8888,
      });

      // Control B: truncate blob by 32 KiB -> must fail truncation/final-chunk verification
      writeFileSync(blobPath, originalBytes);
      truncateSync(blobPath, originalBytes.length - 32 * 1024);
      const dlTruncated = await streamDownloadAndVerify(srvInteg.port, `/artifacts/${seq}/bytes`, 512 * 1024, up.expectedSha256, {
        seed: 0x8888,
      });

      const integMetrics = (await rawHttpJson(srvInteg.port, "GET", "/metrics")).json;
      integrityNegResult = {
        tamperRejected: !dlTampered.ok,
        tamperReceivedBytes: dlTampered.receivedBodyBytes,
        truncationRejected: !dlTruncated.ok && dlTruncated.truncated,
        truncationReceivedBytes: dlTruncated.receivedBodyBytes,
        serverIntegrityErrors: Number(integMetrics.integrityErrors ?? 0),
      };
    } finally {
      await srvInteg.stop();
    }

    const loadAfter = loadavg().map((v) => r2(v));
    const wallSeconds = r2((performance.now() - tAll) / 1000);

    // Threshold summary per arm
    const altAPass =
      Boolean((extractResult.altA as { allEqual: boolean }).allEqual) &&
      Boolean((fileUpDownResult.download16MiBAfterClose as { byteEqual: boolean }).byteEqual) &&
      Boolean((fileUpDownResult.download256KiBAfterClose as { byteEqual: boolean }).byteEqual) &&
      xferAltA.all99Verified &&
      xferAltA.refused101DeclaredStatus === 413 &&
      xferAltA.refused101ChunkedStatus === 413 &&
      xferAltA.zeroCommittedOnRefusal &&
      xferAltA.stagingFilesRemaining === 0 &&
      xferAltA.unboundedQueues === 0 &&
      xferAltA.addedPeakOverColdMiB <= 16 &&
      slowAltA.serverShed &&
      slowAltA.unboundedQueues === 0 &&
      slowAltA.addedPeakOverBaseMiB <= 16 &&
      slowAltA.canaryErrors === 0 &&
      opsAltA.passGrowthLe5Pct &&
      opsAltA.q04ChainValid &&
      Boolean(integrityNegResult.tamperRejected) &&
      Boolean(integrityNegResult.truncationRejected);

    const summary = {
      meta: {
        timestamp: new Date().toISOString(),
        platform: `${process.platform}-${process.arch}`,
        bunVersion: Bun.version,
        chromeVersion,
        freeDiskGiB,
        loadBefore,
        loadAfter,
        wallSeconds,
        memBudgetMiB: MEM_BUDGET_BYTES / MIB,
        size99MiBBytes: SIZE_99_MIB,
        size100MiBCapBytes: DEFAULT_MAX_TRANSFER_BYTES,
        size101MiBBytes: SIZE_101_MIB,
      },
      verdicts: {
        altA_boundedStream: altAPass ? "PASS" : "FAIL",
        altA_boundedStreamNoGc: xferAltANoGc.addedPeakOverColdMiB <= 16 ? "PASS" : "FAIL",
        altB_bufferedReply:
          xferAltB.addedPeakOverColdMiB <= 16 && xferAltB.unboundedQueues === 0 && slowAltB.serverShed ? "PASS" : "FAIL",
        altC_wholeStateSnapshot: opsAltC.passGrowthLe5Pct ? "PASS" : "FAIL",
      },
      suite1_extractionHeavy: extractResult,
      suite2_fileUpDownAfterClose: fileUpDownResult,
      suite3_largeTransfers: {
        altA_boundedStream: xferAltA,
        altA_boundedStreamNoGc: xferAltANoGc,
        altB_bufferedReply: xferAltB,
      },
      suite4_slowClientBackpressure: {
        altA_boundedStream: slowAltA,
        altB_bufferedReply: slowAltB,
      },
      suite5_500OpsGrowth: {
        altA_boundedStream: opsAltA,
        altB_bufferedReply: opsAltB,
        altC_wholeStateSnapshot: opsAltC,
      },
      suite6_integrityNegatives: integrityNegResult,
    };

    console.log(JSON.stringify(summary, null, 2));
    if (!altAPass) {
      process.exitCode = 1;
    }
  } finally {
    if (fixture) await fixture.close();
    if (bigDownloadServer) bigDownloadServer.stop(true);
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
