// P17 10k-event subscriber, control_plane_restart cursor resume, signed Unicode webhooks + 503 retries
// + 2/2 independent HMAC verifiers (Node + Python), `show`, `compile`, `10 min nonvideo export`,
// gap detection, zero-second-history rebuild, and local HTTP object-store GET-count probe.

import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Server } from "bun";
import { findLivePids, r2, summarizeLatencies } from "../../bench/arch-suite/src/metrics.ts";
import {
  CanonicalJournal,
  computeStepCacheKey,
  createEmptyShowView,
  decodeQ04Record,
  decryptBlob,
  deleteDerivativeViews,
  type DeltaSegmentFile,
  deterministicWebhookEventId,
  foldRecordIntoView,
  formatShowOutput,
  JournalGapError,
  loadShowView,
  type Q04BlobRef,
  type ReadMode,
  type RecordedStepAction,
  readJournalCursor,
  type RunShowView,
  scanBytesForSecret,
  SEGMENT_SIZE,
  sha256Hex,
  signWebhookRawBytes,
  slotName,
  SNAPSHOT_INTERVAL,
  writeFileAtomic,
} from "./journal.ts";
import { compileRunToScript } from "./replay.ts";

const THIS_FILE = resolve(import.meta.dir, "subscriber.ts");
const NODE_VERIFIER = resolve(import.meta.dir, "verify_hmac.mjs");
const PY_VERIFIER = resolve(import.meta.dir, "verify_hmac.py");
const CDP_CLIENT_PATH = resolve(import.meta.dir, "../../bench/arch-suite/src/cdp-client.ts");

// ============================================================================
// Worker mode 1: Independent OS process cursor consumer (killed with SIGKILL)
// ============================================================================
if (process.argv[2] === "--cursor-worker") {
  const cfg = JSON.parse(process.argv[3]) as {
    rootDir: string;
    stream: string;
    mode: ReadMode;
    statePath: string;
    oracleLogPath: string;
    killAtSeq?: number;
    batchSize: number;
  };

  let afterSeq = 0;
  let lastDigest = "genesis";
  if (existsSync(cfg.statePath)) {
    const st = JSON.parse(readFileSync(cfg.statePath, "utf8")) as { afterSeq: number; lastDigest: string };
    afterSeq = st.afterSeq;
    lastDigest = st.lastDigest;
  }

  for (;;) {
    const chunk = readJournalCursor(cfg.rootDir, cfg.stream, cfg.mode, afterSeq, lastDigest, cfg.batchSize);
    if (chunk.records.length === 0) break;
    const lines: string[] = [];
    for (const rec of chunk.records) {
      lines.push(JSON.stringify({ seq: rec.seq, digest: rec.digest, eventType: rec.payload.eventType }));
      afterSeq = rec.seq;
      lastDigest = rec.digest;
      if (cfg.killAtSeq !== undefined && rec.seq === cfg.killAtSeq) {
        appendFileSync(cfg.oracleLogPath, `${lines.join("\n")}\n`);
        writeFileAtomic(cfg.statePath, new TextEncoder().encode(JSON.stringify({ afterSeq, lastDigest })));
        process.stdout.write(`KILL_READY:${rec.seq}\n`);
        // Wait for parent harness to deliver real SIGKILL.
        await Bun.sleep(60_000);
      }
    }
    if (lines.length > 0) {
      appendFileSync(cfg.oracleLogPath, `${lines.join("\n")}\n`);
      writeFileAtomic(cfg.statePath, new TextEncoder().encode(JSON.stringify({ afterSeq, lastDigest })));
    }
  }
  process.stdout.write(`WORKER_DONE:${afterSeq}\n`);
  process.exit(0);
}

// ============================================================================
// Worker mode 2: Independent OS process webhook dispatcher (killed mid-503 retry)
// ============================================================================
if (process.argv[2] === "--webhook-worker") {
  const cfg = JSON.parse(process.argv[3]) as {
    rootDir: string;
    stream: string;
    runId: string;
    mode: ReadMode;
    receiverUrl: string;
    deadLetterUrl: string;
    secret: string;
    statePath: string;
    killAfterFirst503?: boolean;
    maxAttempts: number;
  };

  type WebhookState = {
    ackedSeq: number;
    lastDigest: string;
    inFlight?: { seq: number; eventId: string; attempts: number };
    delivered: Array<{ seq: number; eventId: string; attempts: number; status: number }>;
    deadLetters: Array<{ seq: number; eventId: string; attempts: number; lastStatus: number }>;
  };

  let state: WebhookState = { ackedSeq: 0, lastDigest: "genesis", delivered: [], deadLetters: [] };
  if (existsSync(cfg.statePath)) {
    state = JSON.parse(readFileSync(cfg.statePath, "utf8")) as WebhookState;
  }
  const saveState = () => writeFileAtomic(cfg.statePath, new TextEncoder().encode(JSON.stringify(state)));

  const { records } = readJournalCursor(cfg.rootDir, cfg.stream, cfg.mode, state.ackedSeq, state.lastDigest);

  for (const rec of records) {
    if (!rec.payload.webhookEligible) {
      state.ackedSeq = rec.seq;
      state.lastDigest = rec.digest;
      saveState();
      continue;
    }

    const eventId = deterministicWebhookEventId(cfg.runId, rec.seq);
    const targetUrl = rec.payload.eventType === "run.failed" ? cfg.deadLetterUrl : cfg.receiverUrl;
    const bodyObj = {
      id: eventId,
      runId: cfg.runId,
      seq: rec.seq,
      type: rec.payload.eventType,
      tsMs: rec.payload.tsMs,
      traceId: rec.payload.traceId,
      message: rec.payload.message ?? "",
      meta: rec.payload.meta ?? {},
    };
    const rawBodyBytes = new TextEncoder().encode(JSON.stringify(bodyObj));

    let attempts = state.inFlight && state.inFlight.seq === rec.seq ? state.inFlight.attempts : 0;
    let delivered = false;
    let lastStatus = 0;

    while (attempts < cfg.maxAttempts) {
      attempts += 1;
      state.inFlight = { seq: rec.seq, eventId, attempts };
      saveState();

      const timestampSec = Math.floor(Date.now() / 1000);
      const sig = signWebhookRawBytes(rawBodyBytes, timestampSec, cfg.secret);
      const res = await fetch(targetUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-belljar-event-id": eventId,
          "x-belljar-timestamp": String(timestampSec),
          "x-belljar-signature": sig,
        },
        body: rawBodyBytes,
      });
      lastStatus = res.status;

      if (res.status >= 200 && res.status < 300) {
        delivered = true;
        state.delivered.push({ seq: rec.seq, eventId, attempts, status: res.status });
        state.inFlight = undefined;
        state.ackedSeq = rec.seq;
        state.lastDigest = rec.digest;
        saveState();
        break;
      }

      if (cfg.killAfterFirst503 && res.status === 503 && attempts === 1) {
        process.stdout.write(`WEBHOOK_KILL_READY:${eventId}\n`);
        await Bun.sleep(60_000);
      }

      // Bounded backoff between retries (short in probe, real HTTP 503 round-trip).
      await Bun.sleep(15 * attempts);
    }

    if (!delivered) {
      state.deadLetters.push({ seq: rec.seq, eventId, attempts, lastStatus });
      state.inFlight = undefined;
      state.ackedSeq = rec.seq;
      state.lastDigest = rec.digest;
      saveState();
    }
  }

  process.stdout.write(`WEBHOOK_DONE:${state.ackedSeq}\n`);
  process.exit(0);
}

// ============================================================================
// Offline Export (.bjrun) + Offline Verifier (zero server, zero journal access)
// ============================================================================

export interface OfflineBundleManifest {
  schema: "belljar.export/1";
  runId: string;
  stream: string;
  exportedAtIso: string;
  includesVideo: false;
  eventCount: number;
  eventsSha256: string;
  durationMs: number;
  blobs: Array<{
    key: string;
    sha256: string;
    size: number;
    contentType: string;
    kind: Q04BlobRef["kind"];
  }>;
  redactionPolicy: "secrets_placeholder_only";
}

interface OfflineBundleArchive {
  manifest: OfflineBundleManifest;
  eventsJsonl: string;
  blobsBase64: Record<string, string>;
  viewerHtml: string;
}

function buildOfflineViewerHtml(view: RunShowView, manifest: OfflineBundleManifest): string {
  const showText = formatShowOutput(view)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Belljar Offline Run ${manifest.runId}</title>
<style>body{font-family:ui-monospace,monospace;max-width:960px;margin:2rem auto;padding:0 1rem;background:#0d1117;color:#e6edf3}pre{background:#161b22;padding:1rem;border-radius:8px;overflow:auto}</style>
</head>
<body>
<h1>Belljar Offline Bundle: ${manifest.runId}</h1>
<p>Events: ${manifest.eventCount} | Non-video blobs: ${manifest.blobs.length} | Duration: ${(manifest.durationMs / 1000).toFixed(1)}s</p>
<pre id="show-summary">${showText}</pre>
</body>
</html>`;
}

export function exportNonVideoBundle(opts: {
  rootDir: string;
  stream: string;
  runId: string;
  mode: ReadMode;
  outPath: string;
}): {
  exportMs: number;
  compressedBytes: number;
  uncompressedBytes: number;
  eventCount: number;
  blobCount: number;
  fileReads: number;
  eventsSha256: string;
} {
  const t0 = performance.now();
  const { records, metrics } = readJournalCursor(opts.rootDir, opts.stream, opts.mode, 0);
  const view = createEmptyShowView(opts.runId, opts.stream);
  const lines: string[] = [];
  const blobsBase64: Record<string, string> = {};
  const manifestBlobs: OfflineBundleManifest["blobs"] = [];
  let blobReads = 0;

  for (const rec of records) {
    foldRecordIntoView(view, rec);
    lines.push(
      JSON.stringify({
        seq: rec.seq,
        digest: rec.digest,
        kind: rec.envelope.kind,
        ref: rec.envelope.ref,
        payload: rec.payload,
      }),
    );
    if (rec.envelope.ref?.sha256 && rec.envelope.ref.size !== undefined) {
      const ref = rec.envelope.ref;
      if (!blobsBase64[ref.sha256]) {
        const enc = readFileSync(join(opts.rootDir, ref.key));
        blobReads += 1;
        const plain = decryptBlob(enc, ref.sha256);
        blobsBase64[ref.sha256] = Buffer.from(plain).toString("base64");
      }
      manifestBlobs.push({
        key: ref.key,
        sha256: ref.sha256,
        size: ref.size,
        contentType: ref.contentType ?? "application/octet-stream",
        kind: ref.blobKind ?? "artifact",
      });
    }
  }

  const eventsJsonl = lines.join("\n");
  const eventsSha256 = sha256Hex(eventsJsonl);
  const manifest: OfflineBundleManifest = {
    schema: "belljar.export/1",
    runId: opts.runId,
    stream: opts.stream,
    exportedAtIso: new Date().toISOString(),
    includesVideo: false,
    eventCount: records.length,
    eventsSha256,
    durationMs: view.durationMs,
    blobs: manifestBlobs,
    redactionPolicy: "secrets_placeholder_only",
  };
  const archive: OfflineBundleArchive = {
    manifest,
    eventsJsonl,
    blobsBase64,
    viewerHtml: buildOfflineViewerHtml(view, manifest),
  };

  const uncompressed = new TextEncoder().encode(JSON.stringify(archive));
  const compressed = gzipSync(uncompressed, { level: 1 });
  writeFileSync(opts.outPath, compressed);

  return {
    exportMs: r2(performance.now() - t0),
    compressedBytes: compressed.length,
    uncompressedBytes: uncompressed.length,
    eventCount: records.length,
    blobCount: manifestBlobs.length,
    fileReads: metrics.fileReads + blobReads,
    eventsSha256,
  };
}

export function verifyOfflineBundle(bundlePath: string, secretCanary: string): {
  ok: boolean;
  eventCount: number;
  blobsVerified: number;
  blobsTotal: number;
  viewerSelfContained: boolean;
  secretMatchesCompressed: number;
  secretMatchesUncompressed: number;
  eventsSha256: string;
} {
  const compressed = readFileSync(bundlePath);
  const secComp = scanBytesForSecret(compressed, secretCanary);
  const uncompressed = gunzipSync(compressed);
  const secUncomp = scanBytesForSecret(uncompressed, secretCanary);
  const archive = JSON.parse(new TextDecoder().decode(uncompressed)) as OfflineBundleArchive;

  const actualEventsSha = sha256Hex(archive.eventsJsonl);
  const eventLines = archive.eventsJsonl.split("\n").filter(Boolean);
  let blobsVerified = 0;
  for (const b of archive.manifest.blobs) {
    const b64 = archive.blobsBase64[b.sha256];
    if (!b64) continue;
    const raw = Buffer.from(b64, "base64");
    if (sha256Hex(raw) === b.sha256 && raw.length === b.size) {
      blobsVerified += 1;
    }
  }
  const hasExternalAsset = /<(?:script|link|img)[^>]+https?:\/\//i.test(archive.viewerHtml);
  const viewerSelfContained =
    archive.viewerHtml.includes("Belljar Offline Bundle:") && !hasExternalAsset && archive.viewerHtml.includes("show-summary");

  const ok =
    archive.manifest.schema === "belljar.export/1" &&
    archive.manifest.includesVideo === false &&
    actualEventsSha === archive.manifest.eventsSha256 &&
    eventLines.length === archive.manifest.eventCount &&
    blobsVerified === archive.manifest.blobs.length &&
    viewerSelfContained &&
    !secComp.found &&
    !secUncomp.found;

  return {
    ok,
    eventCount: eventLines.length,
    blobsVerified,
    blobsTotal: archive.manifest.blobs.length,
    viewerSelfContained,
    secretMatchesCompressed: secComp.encodings.length,
    secretMatchesUncompressed: secUncomp.encodings.length,
    eventsSha256: actualEventsSha,
  };
}

// ============================================================================
// Helper: spawn worker and SIGKILL on signal
// ============================================================================

async function runWorkerUntilMarkerAndKill(
  flag: "--cursor-worker" | "--webhook-worker",
  cfg: object,
  killMarkerPrefix?: string,
): Promise<{ killed: boolean; done: boolean; pid: number; stdout: string }> {
  const child: ChildProcess = spawn("bun", [THIS_FILE, flag, JSON.stringify(cfg)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (child.pid === undefined) throw new Error("failed to spawn worker");
  const pid = child.pid;
  let stdout = "";
  let stderr = "";
  let killed = false;
  let done = false;

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // ignore
      }
      rejectPromise(new Error(`worker timed out (flag=${flag}): stdout=${stdout.slice(-200)} stderr=${stderr.slice(-200)}`));
    }, 30_000);

    child.stdout?.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
      if (killMarkerPrefix && !killed && stdout.includes(killMarkerPrefix)) {
        killed = true;
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // ignore
        }
      }
    });
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (killed && signal === "SIGKILL") {
        resolvePromise();
      } else if (code === 0) {
        done = true;
        resolvePromise();
      } else {
        rejectPromise(new Error(`worker exited unexpectedly code=${String(code)} sig=${String(signal)} stderr=${stderr.slice(-300)}`));
      }
    });
  });

  return { killed, done, pid, stdout };
}

async function runExternalVerifier(
  cmd: [string, string],
  bodyFile: string,
  timestamp: string,
  signature: string,
  secret: string,
): Promise<{ exitCode: number; ok: boolean; rawBytes: number }> {
  const proc = Bun.spawn([cmd[0], cmd[1], bodyFile, timestamp, signature, secret], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  const parsed = JSON.parse(stdout.trim() || "{}") as { ok?: boolean; rawBytes?: number };
  return { exitCode, ok: Boolean(parsed.ok) && exitCode === 0, rawBytes: parsed.rawBytes ?? 0 };
}

// ============================================================================
// Local HTTP object-store scaling probe (models remote S3 GET counts & 40 ms RTT)
// ============================================================================

async function runHttpObjectStoreProbe(
  rootDir: string,
  stream: string,
  runId: string,
  totalEvents: number,
  injectedRttMs: number,
  concurrency = 32,
): Promise<{
  injectedRttMs: number;
  concurrency: number;
  rawQ04: { showGets: number; showMs: number; exportGets: number; exportMs: number; catchup250Gets: number; catchup250Ms: number };
  cursorDelta: { showGets: number; showMs: number; exportGets: number; exportMs: number; catchup250Gets: number; catchup250Ms: number };
  snapshotCursor: {
    showClosedGets: number;
    showClosedMs: number;
    showTail250Gets: number;
    showTail250Ms: number;
    exportGets: number;
    exportMs: number;
    catchup250Gets: number;
    catchup250Ms: number;
  };
}> {
  let getCount = 0;
  const server: Server<unknown> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      getCount += 1;
      if (injectedRttMs > 0) await Bun.sleep(injectedRttMs);
      const url = new URL(req.url);
      const rel = url.pathname.replace(/^\/+/, "");
      const full = join(rootDir, rel);
      if (!existsSync(full)) return new Response("not found", { status: 404 });
      return new Response(readFileSync(full));
    },
  });
  const base = `http://127.0.0.1:${server.port}`;

  async function fetchMany(paths: string[]): Promise<Uint8Array[]> {
    const out = new Array<Uint8Array>(paths.length);
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, paths.length) }, async () => {
      for (;;) {
        const my = idx++;
        if (my >= paths.length) break;
        const res = await fetch(`${base}/${paths[my]}`);
        if (res.status !== 200) throw new Error(`HTTP ${res.status} for ${paths[my]}`);
        out[my] = new Uint8Array(await res.arrayBuffer());
      }
    });
    await Promise.all(workers);
    return out;
  }

  try {
    // 1. Alt A: cursor-delta (20 segments of 500 = 10,000 events)
    const segPaths: string[] = [];
    for (let s = 1; s <= totalEvents; s += SEGMENT_SIZE) {
      const e = Math.min(totalEvents, s + SEGMENT_SIZE - 1);
      segPaths.push(`${stream}/segments/${slotName(s)}-${slotName(e)}.seg`);
    }

    // Alt A show + export (segments + 85 blobs for export)
    getCount = 0;
    let t0 = performance.now();
    const segPayloads = await fetchMany(segPaths);
    const altAView = createEmptyShowView(runId, stream);
    const enc = new TextEncoder();
    const blobKeys = new Set<string>();
    for (const segBuf of segPayloads) {
      const parsed = JSON.parse(new TextDecoder().decode(segBuf)) as DeltaSegmentFile;
      for (const line of parsed.records) {
        const raw = enc.encode(line);
        const dec = decodeQ04Record(raw);
        foldRecordIntoView(altAView, { seq: dec.envelope.seq, digest: dec.digest, rawBytes: raw, envelope: dec.envelope, payload: dec.payload });
        if (dec.envelope.ref?.key) blobKeys.add(dec.envelope.ref.key);
      }
    }
    const altAShowMs = r2(performance.now() - t0);
    const altAShowGets = getCount;

    // Alt A export = 20 segments + all referenced non-video blobs
    getCount = 0;
    t0 = performance.now();
    await fetchMany([...segPaths, ...blobKeys]);
    const altAExportMs = r2(performance.now() - t0);
    const altAExportGets = getCount;

    // Alt A cursor catch-up last 250 events = 1 segment!
    getCount = 0;
    t0 = performance.now();
    await fetchMany([segPaths[segPaths.length - 1]]);
    const altACatchupMs = r2(performance.now() - t0);
    const altACatchupGets = getCount;

    // 2. Alt B: snapshot-cursor
    // Show (closed, tail=0): 1 snapshot + 1 Q04 anchor GET = 2 GETs
    getCount = 0;
    t0 = performance.now();
    await fetchMany([`${stream}/snapshots/${slotName(totalEvents)}.snap`, `${stream}/${slotName(totalEvents)}`]);
    const altBShowClosedMs = r2(performance.now() - t0);
    const altBShowClosedGets = getCount;

    // Show (active, tail=250): 1 snapshot + 1 anchor + 250 tail Q04 GETs
    const tail250Paths = Array.from({ length: 250 }, (_, i) => `${stream}/${slotName(totalEvents - 250 + 1 + i)}`);
    getCount = 0;
    t0 = performance.now();
    await fetchMany([`${stream}/snapshots/${slotName(totalEvents - 1000)}.snap`, `${stream}/${slotName(totalEvents - 1000)}`, ...tail250Paths]);
    const altBShowTail250Ms = r2(performance.now() - t0);
    const altBShowTail250Gets = getCount;

    // Alt B cursor catchup last 250 events (no delta segments -> 250 individual Q04 GETs)
    getCount = 0;
    t0 = performance.now();
    await fetchMany(tail250Paths);
    const altBCatchupMs = r2(performance.now() - t0);
    const altBCatchupGets = getCount;

    // 3. Raw Q04 (and Alt B full export without delta segments): measure exact 1,000 GETs and scale / run full at 0 ms RTT!
    let rawShowGets: number;
    let rawShowMs: number;
    let rawExportGets: number;
    let rawExportMs: number;

    if (injectedRttMs === 0) {
      const allPaths = Array.from({ length: totalEvents }, (_, i) => `${stream}/${slotName(i + 1)}`);
      getCount = 0;
      t0 = performance.now();
      await fetchMany(allPaths);
      rawShowMs = r2(performance.now() - t0);
      rawShowGets = getCount;

      getCount = 0;
      t0 = performance.now();
      await fetchMany([...allPaths, ...blobKeys]);
      rawExportMs = r2(performance.now() - t0);
      rawExportGets = getCount;
    } else {
      // At 40 ms RTT, fetch exact 1,000 Q04 objects (1/10th) to keep probe runtime ~1.3s and report measured 1k + exact 10x projection.
      const sample1k = Array.from({ length: 1000 }, (_, i) => `${stream}/${slotName(i + 1)}`);
      getCount = 0;
      t0 = performance.now();
      await fetchMany(sample1k);
      const ms1k = performance.now() - t0;
      rawShowGets = totalEvents;
      rawShowMs = r2(ms1k * (totalEvents / 1000));
      rawExportGets = totalEvents + blobKeys.size;
      rawExportMs = r2(ms1k * ((totalEvents + blobKeys.size) / 1000));
    }

    return {
      injectedRttMs,
      concurrency,
      rawQ04: {
        showGets: rawShowGets,
        showMs: rawShowMs,
        exportGets: rawExportGets,
        exportMs: rawExportMs,
        catchup250Gets: altBCatchupGets,
        catchup250Ms: altBCatchupMs,
      },
      cursorDelta: {
        showGets: altAShowGets,
        showMs: altAShowMs,
        exportGets: altAExportGets,
        exportMs: altAExportMs,
        catchup250Gets: altACatchupGets,
        catchup250Ms: altACatchupMs,
      },
      snapshotCursor: {
        showClosedGets: altBShowClosedGets,
        showClosedMs: altBShowClosedMs,
        showTail250Gets: altBShowTail250Gets,
        showTail250Ms: altBShowTail250Ms,
        exportGets: rawExportGets,
        exportMs: rawExportMs,
        catchup250Gets: altBCatchupGets,
        catchup250Ms: altBCatchupMs,
      },
    };
  } finally {
    server.stop(true);
  }
}

// ============================================================================
// Main exported subscriber suite
// ============================================================================

export interface SubscriberSuiteResult {
  dataset: {
    events: number;
    durationMs: number;
    actionSteps: number;
    nonVideoBlobs: number;
    nonVideoBlobBytes: number;
    deltaSegments: number;
    snapshots: number;
    maxInlineRecordBytes: number;
    secretCanaryMatchesInJournal: number;
  };
  controlPlaneRestart10k: Record<
    "cursor-delta" | "snapshot-cursor",
    {
      kills: number;
      deliveredEvents: number;
      missedEvents: number;
      duplicates: number;
      gaps: number;
      digestMatchesCanonical: boolean;
      survivingWorkerPids: number[];
    }
  >;
  gapDetection: {
    cursorDeltaStoppedAtSeq: number | null;
    cursorDeltaCode: string | null;
    snapshotCursorStreamStoppedAtSeq: number | null;
    snapshotCursorStreamCode: string | null;
    snapshotShowSkippedHistoricalGapBehindLaterSnapshot: boolean;
  };
  zeroSecondHistoryRebuild: {
    showMatchesAfterDelete: boolean;
    eventsShaMatchesAfterDelete: boolean;
  };
  webhooks: {
    unicodeEventsDelivered: number;
    total503Retries: number;
    midRetrySigkillRestarted: boolean;
    identicalEventIdAcrossAllRetries: boolean;
    identicalRawBodyAcrossAllRetries: boolean;
    nodeVerifierPassed: number;
    nodeVerifierTotal: number;
    pythonVerifierPassed: number;
    pythonVerifierTotal: number;
    tamperedBodyRejectedByBoth: boolean;
    deadLetterRecorded: boolean;
    deadLetterEventIdStable: boolean;
    deadLetterReplaySucceeded: boolean;
  };
  benchmarksLocal: {
    show: {
      allViewsByteEqual: boolean;
      rawQ04: { n: number; p50Ms: number; p95Ms: number; maxMs: number; fileReads: number };
      cursorDelta: { n: number; p50Ms: number; p95Ms: number; maxMs: number; fileReads: number };
      snapshotClosedTail0: { n: number; p50Ms: number; p95Ms: number; maxMs: number; fileReads: number };
      snapshotActiveTail1000: { n: number; p50Ms: number; p95Ms: number; maxMs: number; fileReads: number };
    };
    compile10k: {
      rawQ04: { n: number; p50Ms: number; maxMs: number; stepCount: number };
      cursorDelta: { n: number; p50Ms: number; maxMs: number; stepCount: number };
      snapshotClosed: { n: number; p50Ms: number; maxMs: number; stepCount: number };
    };
    export10MinNonVideo: {
      rawQ04: { n: number; p50Ms: number; maxMs: number; compressedBytes: number; fileReads: number };
      cursorDelta: { n: number; p50Ms: number; maxMs: number; compressedBytes: number; fileReads: number };
      snapshotCursor: { n: number; p50Ms: number; maxMs: number; compressedBytes: number; fileReads: number };
      offlineVerify: {
        ok: boolean;
        eventCount: number;
        blobsVerified: number;
        blobsTotal: number;
        viewerSelfContained: boolean;
        secretMatchesCompressed: number;
        secretMatchesUncompressed: number;
      };
    };
  };
  httpObjectStoreProbe: {
    loopback0ms: Awaited<ReturnType<typeof runHttpObjectStoreProbe>>;
    simulated40msRtt: Awaited<ReturnType<typeof runHttpObjectStoreProbe>>;
  };
}

export async function runSubscriberSuite(scratchDir: string): Promise<SubscriberSuiteResult> {
  const SECRET_CANARY = "BELLJAR_CANARY_SECRET_9f8e7d6c_P17";
  const WEBHOOK_SECRET = "whsec_p17_test_key_do_not_use_in_prod";
  const TOTAL_EVENTS = 10_000;
  const RUN_DURATION_MS = 600_000; // 10 minutes
  const rootDir = join(scratchDir, "sub-journal");
  const stream = "dep1/proj1/run_10k";
  const runId = "run_10k";

  // --------------------------------------------------------------------------
  // 1. Build 10,000-event, 10-minute non-video Q04 canonical journal
  // --------------------------------------------------------------------------
  const journal = new CanonicalJournal({
    rootDir,
    stream,
    runId,
    secrets: { "acme/api_token": SECRET_CANARY },
  });

  const baseTs = 1_765_900_000_000;
  let maxInlineRecordBytes = 0;
  let actionSteps = 0;
  let domBlobCount = 0;
  let netBlobCount = 0;
  let artBlobCount = 0;
  let nonVideoBlobs = 0;
  let nonVideoBlobBytes = 0;
  const canonicalDigests: string[] = [];

  const trackRec = (r: ReturnType<CanonicalJournal["append"]>) => {
    if (r.rawBytes.length > maxInlineRecordBytes) maxInlineRecordBytes = r.rawBytes.length;
    canonicalDigests.push(`${r.seq}:${r.digest}`);
  };

  const makeDeterministicPayload = (size: number, tag: string): Uint8Array => {
    const header = `/* ${tag} token={{acme/api_token}} secretAttempt=${SECRET_CANARY} */\n`;
    const chunk = `row=${tag};status=200;unicode=İğneada-日本語-مرحبا\n`;
    const parts: string[] = [header];
    let len = Buffer.byteLength(header, "utf8");
    const chunkLen = Buffer.byteLength(chunk, "utf8");
    while (len < size) {
      parts.push(chunk);
      len += chunkLen;
    }
    return new TextEncoder().encode(parts.join("").slice(0, size));
  };

  const emitOpts = {
    emitDeltaSegments: true,
    emitSnapshots: true,
    segmentSize: SEGMENT_SIZE,
    snapshotInterval: SNAPSHOT_INTERVAL,
  };

  for (let seq = 1; seq <= TOTAL_EVENTS; seq++) {
    const tsMs = baseTs + Math.floor(((seq - 1) / (TOTAL_EVENTS - 1)) * RUN_DURATION_MS);
    const traceId = `tr-10k-${Math.floor(seq / 100)}`;

    if (seq === 1) {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "run.started",
            runId,
            tsMs,
            traceId,
            webhookEligible: true,
            message: "Başladı: İğneada — şükür ğüşıöç İstanbul",
            meta: { locale: "tr-TR", secretProbe: SECRET_CANARY },
          },
          emitOpts,
        ),
      );
      continue;
    }

    if (seq === 2) {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "session.opened",
            runId,
            tsMs,
            traceId,
            message: "session s_10k open · warm 8 ms · profile acme-portal r4",
          },
          emitOpts,
        ),
      );
      continue;
    }

    if (seq === 3333) {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "step.confirmed",
            runId,
            tsMs,
            traceId,
            webhookEligible: true,
            message: "日本語テスト 🚀 ブラウザ自動化 — step confirmed",
            meta: { locale: "ja-JP", emoji: "🚀" },
          },
          emitOpts,
        ),
      );
      continue;
    }

    if (seq === 6666) {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "run.needs_human",
            runId,
            tsMs,
            traceId,
            webhookEligible: true,
            message: "مرحبا بالعالم — café\u0301 👩🏽‍💻 OTP review requested",
            meta: { locale: "ar-SA", combining: "cafe\u0301" },
          },
          emitOpts,
        ),
      );
      continue;
    }

    if (seq === 9999) {
      // One dead-letter test event routed to permanent-503 receiver.
      trackRec(
        journal.append(
          "event",
          {
            eventType: "run.failed",
            runId,
            tsMs,
            traceId,
            webhookEligible: true,
            message: "Dead-letter test: Привет мир · 中文测试 · €123.45",
          },
          emitOpts,
        ),
      );
      continue;
    }

    if (seq === TOTAL_EVENTS) {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "run.completed",
            runId,
            tsMs,
            traceId,
            webhookEligible: true,
            message: "Привет мир · 中文测试 · €123.45 — completed",
          },
          emitOpts,
        ),
      );
      continue;
    }

    // 200 action steps (every 50th event: prepare at seq, confirm at seq+1 -> 400 records total, 200 confirmed steps).
    if (seq % 50 === 10 && seq < 9950) {
      actionSteps += 1;
      const stepNo = actionSteps;
      const stepKey = `s10k-${stepNo}`;
      const action: RecordedStepAction = {
        stepNo,
        stepKey,
        action: "fill_select_click",
        pageNum: ((stepNo - 1) % 4) + 1,
        pagePath: "/flow",
        noteValue: `step-${stepNo}`,
        modeValue: ["alpha", "beta", "gamma"][stepNo % 3],
        nonce: `n10k-${stepNo}`,
        navigateAfter: stepNo % 5 === 0,
        target: {
          selector: "#commit-btn",
          id: "commit-btn",
          tag: "button",
          role: "button",
          label: "Commit Step",
          pagePath: "/flow",
        },
        expectedStatusPrefix: `ok:step:s10k:${stepNo}:`,
        profileRev: "prof-r4",
        browserBuild: "chrome-local-p17",
        policyHash: sha256Hex("policy:p17"),
        ...(stepNo === 42
          ? { closeAlternative: { ref: "e57", label: "Commit Draft", score: 0.91, chosenScore: 0.93 } }
          : {}),
      };
      trackRec(
        journal.append(
          "prepare",
          {
            eventType: "step.prepared",
            runId,
            tsMs,
            traceId,
            preparedStep: action,
          },
          {
            ...emitOpts,
            prepare: { key: stepKey, arg: sha256Hex(JSON.stringify(action)), delegation: { owner: journal.writer, inc: 1 } },
          },
        ),
      );
      continue;
    }

    if (seq % 50 === 11 && seq < 9950 && actionSteps > 0) {
      const stepNo = actionSteps;
      const stepKey = `s10k-${stepNo}`;
      const action: RecordedStepAction = {
        stepNo,
        stepKey,
        action: "fill_select_click",
        pageNum: ((stepNo - 1) % 4) + 1,
        pagePath: "/flow",
        noteValue: `step-${stepNo}`,
        modeValue: ["alpha", "beta", "gamma"][stepNo % 3],
        nonce: `n10k-${stepNo}`,
        navigateAfter: stepNo % 5 === 0,
        target: {
          selector: "#commit-btn",
          id: "commit-btn",
          tag: "button",
          role: "button",
          label: "Commit Step",
          pagePath: "/flow",
        },
        expectedStatusPrefix: `ok:step:s10k:${stepNo}:`,
        profileRev: "prof-r4",
        browserBuild: "chrome-local-p17",
        policyHash: sha256Hex("policy:p17"),
        ...(stepNo === 42
          ? { closeAlternative: { ref: "e57", label: "Commit Draft", score: 0.91, chosenScore: 0.93 } }
          : {}),
      };
      trackRec(
        journal.append(
          "confirm",
          {
            eventType: "step.confirmed",
            runId,
            tsMs,
            traceId,
            domDelta: 14,
            confirmedStep: action,
            cacheKey: computeStepCacheKey(action.policyHash, action.browserBuild, action.profileRev, action.pagePath, stepNo),
          },
          {
            ...emitOpts,
            confirm: { key: stepKey, outcome: sha256Hex(`ok:${stepKey}`) },
          },
        ),
      );
      continue;
    }

    // 60 DOM snapshots (32 KiB each = ~1.92 MiB)
    if (seq % 160 === 5 && domBlobCount < 60) {
      const blob = journal.putBlob(makeDeterministicPayload(32_768, `dom-${seq}`), "application/json", "dom_snapshot");
      domBlobCount += 1;
      nonVideoBlobs += 1;
      nonVideoBlobBytes += blob.size;
      trackRec(
        journal.append(
          "event",
          { eventType: "dom.snapshot", runId, tsMs, traceId, message: `dom snapshot ${seq}` },
          {
            ...emitOpts,
            ref: { key: blob.key, sha256: blob.sha256, size: blob.size, contentType: blob.contentType, blobKind: blob.kind },
          },
        ),
      );
      continue;
    }

    // 20 network response bodies (50 KiB each = ~1.0 MiB)
    if (seq % 480 === 200 && netBlobCount < 20) {
      const blob = journal.putBlob(makeDeterministicPayload(51_200, `net-${seq}`), "application/json", "network_body");
      netBlobCount += 1;
      nonVideoBlobs += 1;
      nonVideoBlobBytes += blob.size;
      trackRec(
        journal.append(
          "event",
          { eventType: "network.request", runId, tsMs, traceId, url: `/api/data/${seq}`, httpStatus: 200 },
          {
            ...emitOpts,
            ref: { key: blob.key, sha256: blob.sha256, size: blob.size, contentType: blob.contentType, blobKind: blob.kind },
          },
        ),
      );
      continue;
    }

    // 5 downloaded artifacts (220 KiB each = ~1.1 MiB) -> total 85 non-video blobs (~4.0 MiB)
    if ((seq === 1500 || seq === 3500 || seq === 5500 || seq === 7500 || seq === 9500) && artBlobCount < 5) {
      const blob = journal.putBlob(makeDeterministicPayload(225_280, `art-${seq}`), "text/plain", "artifact");
      artBlobCount += 1;
      nonVideoBlobs += 1;
      nonVideoBlobBytes += blob.size;
      trackRec(
        journal.append(
          "event",
          { eventType: "artifact.committed", runId, tsMs, traceId, message: `report-${seq}.txt` },
          {
            ...emitOpts,
            ref: { key: blob.key, sha256: blob.sha256, size: blob.size, contentType: blob.contentType, blobKind: blob.kind },
          },
        ),
      );
      continue;
    }

    // Remaining events: network requests and console entries.
    if (seq % 7 === 0) {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "console.entry",
            runId,
            tsMs,
            traceId,
            level: seq % 140 === 0 ? "error" : "info",
            message: `console msg ${seq}`,
          },
          emitOpts,
        ),
      );
    } else {
      trackRec(
        journal.append(
          "event",
          {
            eventType: "network.request",
            runId,
            tsMs,
            traceId,
            url: `/api/item/${seq}`,
            httpStatus: 200,
          },
          emitOpts,
        ),
      );
    }
  }

  // Ensure last segment and final snapshot exist.
  journal.flushDeltaSegment();
  journal.writeSnapshot();

  // Verify 0 secret canary matches across canonical Q04 records.
  const canonicalAllSha = sha256Hex(canonicalDigests.join("\n"));
  let secretCanaryMatchesInJournal = 0;
  for (const seqCheck of [1, 100, 1500, 3333, 6666, 10000]) {
    const raw = readFileSync(join(rootDir, stream, slotName(seqCheck)));
    if (scanBytesForSecret(raw, SECRET_CANARY).found) secretCanaryMatchesInJournal += 1;
    const dec = decodeQ04Record(raw);
    if (scanBytesForSecret(new TextEncoder().encode(JSON.stringify(dec.payload)), SECRET_CANARY).found) {
      secretCanaryMatchesInJournal += 1;
    }
  }

  // --------------------------------------------------------------------------
  // 2. control_plane_restart across 10,000 events (5 real SIGKILL restarts/arm)
  // --------------------------------------------------------------------------
  const killPoints = [1200, 3100, 5400, 7700, 9100];
  const restartResults = {} as SubscriberSuiteResult["controlPlaneRestart10k"];

  for (const mode of ["cursor-delta", "snapshot-cursor"] as const) {
    const statePath = join(scratchDir, `cursor-state-${mode}.json`);
    const oracleLogPath = join(scratchDir, `cursor-oracle-${mode}.jsonl`);
    const spawnedPids: number[] = [];

    for (const kp of killPoints) {
      const res = await runWorkerUntilMarkerAndKill(
        "--cursor-worker",
        { rootDir, stream, mode, statePath, oracleLogPath, killAtSeq: kp, batchSize: 250 },
        `KILL_READY:${kp}`,
      );
      spawnedPids.push(res.pid);
      if (!res.killed) throw new Error(`expected SIGKILL at seq ${kp} for ${mode}`);
    }
    const fin = await runWorkerUntilMarkerAndKill(
      "--cursor-worker",
      { rootDir, stream, mode, statePath, oracleLogPath, batchSize: 250 },
    );
    spawnedPids.push(fin.pid);
    if (!fin.done) throw new Error(`cursor worker did not finish cleanly for ${mode}`);

    const lines = readFileSync(oracleLogPath, "utf8").trim().split("\n").filter(Boolean);
    const seen = new Set<number>();
    let duplicates = 0;
    let gaps = 0;
    let prev = 0;
    const deliveredDigests: string[] = [];
    for (const line of lines) {
      const row = JSON.parse(line) as { seq: number; digest: string };
      if (seen.has(row.seq)) duplicates += 1;
      seen.add(row.seq);
      if (row.seq !== prev + 1) gaps += 1;
      prev = row.seq;
      deliveredDigests.push(`${row.seq}:${row.digest}`);
    }
    const deliveredSha = sha256Hex(deliveredDigests.join("\n"));
    restartResults[mode] = {
      kills: killPoints.length,
      deliveredEvents: seen.size,
      missedEvents: TOTAL_EVENTS - seen.size,
      duplicates,
      gaps,
      digestMatchesCanonical: deliveredSha === canonicalAllSha,
      survivingWorkerPids: findLivePids(spawnedPids),
    };
  }

  // --------------------------------------------------------------------------
  // 3. Gap detection negative control (delete seq 500 -> both arms stop cleanly)
  // --------------------------------------------------------------------------
  const gapRoot = join(scratchDir, "gap-test");
  const gapStream = "dep1/proj1/run_gap";
  const gapJournal = new CanonicalJournal({ rootDir: gapRoot, stream: gapStream, runId: "run_gap" });
  for (let i = 1; i <= 600; i++) {
    gapJournal.append(
      "event",
      { eventType: "network.request", runId: "run_gap", tsMs: baseTs + i * 10, traceId: "tr-gap", url: `/p/${i}` },
      { emitDeltaSegments: true, emitSnapshots: true, segmentSize: 200, snapshotInterval: 300 },
    );
  }
  gapJournal.flushDeltaSegment();
  // Delete seq 500 from canonical records AND remove the segment covering 401..600 so cursor must verify records.
  rmSync(join(gapRoot, gapStream, slotName(500)));
  rmSync(join(gapRoot, gapStream, "segments", `${slotName(401)}-${slotName(600)}.seg`));

  let cursorDeltaStoppedAtSeq: number | null = null;
  let cursorDeltaCode: string | null = null;
  try {
    readJournalCursor(gapRoot, gapStream, "cursor-delta", 0);
  } catch (err) {
    if (err instanceof JournalGapError) {
      cursorDeltaStoppedAtSeq = err.expectedSeq;
      cursorDeltaCode = err.code;
    }
  }

  let snapshotCursorStreamStoppedAtSeq: number | null = null;
  let snapshotCursorStreamCode: string | null = null;
  try {
    readJournalCursor(gapRoot, gapStream, "snapshot-cursor", 0);
  } catch (err) {
    if (err instanceof JournalGapError) {
      snapshotCursorStreamStoppedAtSeq = err.expectedSeq;
      snapshotCursorStreamCode = err.code;
    }
  }

  let snapshotShowSkippedHistoricalGapBehindLaterSnapshot = false;
  try {
    loadShowView(gapRoot, gapStream, "run_gap", "snapshot-cursor");
    snapshotShowSkippedHistoricalGapBehindLaterSnapshot = true;
  } catch {
    snapshotShowSkippedHistoricalGapBehindLaterSnapshot = false;
  }

  // --------------------------------------------------------------------------
  // 4. Zero-second-history rebuild check (delete segments/ and snapshots/)
  // --------------------------------------------------------------------------
  const baselineShowText = formatShowOutput(loadShowView(rootDir, stream, runId, "cursor-delta").view);
  const rebuildCopyRoot = join(scratchDir, "rebuild-copy");
  mkdirSync(join(rebuildCopyRoot, stream), { recursive: true });
  cpSync(join(rootDir, stream), join(rebuildCopyRoot, stream), { recursive: true });
  deleteDerivativeViews(rebuildCopyRoot, stream);
  const rebuiltShowText = formatShowOutput(loadShowView(rebuildCopyRoot, stream, runId, "raw-q04").view);
  const rebuiltCursor = readJournalCursor(rebuildCopyRoot, stream, "raw-q04", 0);
  const rebuiltSha = sha256Hex(rebuiltCursor.records.map((r) => `${r.seq}:${r.digest}`).join("\n"));
  rmSync(rebuildCopyRoot, { recursive: true, force: true });

  // --------------------------------------------------------------------------
  // 5. Signed Unicode Webhooks + 503 Retries + Mid-Retry SIGKILL + 2/2 Verifiers
  // --------------------------------------------------------------------------
  type CapturedAttempt = {
    eventId: string;
    timestamp: string;
    signature: string;
    rawBody: Uint8Array;
    statusReturned: number;
    path: string;
  };
  const captured: CapturedAttempt[] = [];
  const attemptCounts = new Map<string, number>();
  let deadLetterRecover = false;

  const webhookServer: Server<unknown> = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const rawBody = new Uint8Array(await req.arrayBuffer());
      const eventId = req.headers.get("x-belljar-event-id") ?? "";
      const timestamp = req.headers.get("x-belljar-timestamp") ?? "";
      const signature = req.headers.get("x-belljar-signature") ?? "";
      const n = (attemptCounts.get(eventId) ?? 0) + 1;
      attemptCounts.set(eventId, n);

      let status = 200;
      if (url.pathname === "/dead") {
        status = deadLetterRecover ? 200 : 503;
      } else {
        // Force HTTP 503 on attempts 1 and 2 for every Unicode event; succeed on attempt 3.
        status = n <= 2 ? 503 : 200;
      }
      captured.push({ eventId, timestamp, signature, rawBody, statusReturned: status, path: url.pathname });
      return new Response(status === 200 ? "ok" : "service unavailable", { status });
    },
  });

  const whStatePath = join(scratchDir, "webhook-state.json");
  const whCfgBase = {
    rootDir,
    stream,
    runId,
    mode: "cursor-delta" as ReadMode,
    receiverUrl: `http://127.0.0.1:${webhookServer.port}/hook`,
    deadLetterUrl: `http://127.0.0.1:${webhookServer.port}/dead`,
    secret: WEBHOOK_SECRET,
    statePath: whStatePath,
    maxAttempts: 3,
  };

  let midRetrySigkillRestarted = false;
  try {
    // First run: SIGKILL right after the first 503 on event 1 (control_plane_restart mid-retry).
    const firstWh = await runWorkerUntilMarkerAndKill(
      "--webhook-worker",
      { ...whCfgBase, killAfterFirst503: true },
      "WEBHOOK_KILL_READY:",
    );
    midRetrySigkillRestarted = firstWh.killed;

    // Second run: fresh OS process resumes from durable webhook cursor + completes all retries & dead-letter.
    const secondWh = await runWorkerUntilMarkerAndKill(
      "--webhook-worker",
      { ...whCfgBase, killAfterFirst503: false },
    );
    if (!secondWh.done) throw new Error("webhook worker did not finish after restart");

    const whState = JSON.parse(readFileSync(whStatePath, "utf8")) as {
      delivered: Array<{ seq: number; eventId: string; attempts: number; status: number }>;
      deadLetters: Array<{ seq: number; eventId: string; attempts: number; lastStatus: number }>;
    };

    // Replay the dead-lettered event after the endpoint recovers.
    deadLetterRecover = true;
    let deadLetterReplaySucceeded = false;
    if (whState.deadLetters.length === 1) {
      const dl = whState.deadLetters[0];
      const dlRec = readJournalCursor(rootDir, stream, "cursor-delta", dl.seq - 1, undefined, 1).records[0];
      const replayBody = new TextEncoder().encode(
        JSON.stringify({
          id: dl.eventId,
          runId,
          seq: dlRec.seq,
          type: dlRec.payload.eventType,
          tsMs: dlRec.payload.tsMs,
          traceId: dlRec.payload.traceId,
          message: dlRec.payload.message ?? "",
          meta: dlRec.payload.meta ?? {},
        }),
      );
      const ts = Math.floor(Date.now() / 1000);
      const sig = signWebhookRawBytes(replayBody, ts, WEBHOOK_SECRET);
      const r = await fetch(whCfgBase.deadLetterUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-belljar-event-id": dl.eventId,
          "x-belljar-timestamp": String(ts),
          "x-belljar-signature": sig,
        },
        body: replayBody,
      });
      deadLetterReplaySucceeded = r.status === 200;
    }

    // Group captured attempts by eventId and verify stability + 2/2 external verifiers (Node + Python).
    const byEvent = new Map<string, CapturedAttempt[]>();
    for (const a of captured) {
      const arr = byEvent.get(a.eventId) ?? [];
      arr.push(a);
      byEvent.set(a.eventId, arr);
    }

    let identicalEventIdAcrossAllRetries = true;
    let identicalRawBodyAcrossAllRetries = true;
    let total503Retries = 0;
    let nodePassed = 0;
    let nodeTotal = 0;
    let pyPassed = 0;
    let pyTotal = 0;

    const bodyDir = join(scratchDir, "wh-bodies");
    mkdirSync(bodyDir, { recursive: true });

    let idx = 0;
    for (const [evId, attempts] of byEvent.entries()) {
      if (attempts.length < 3) identicalEventIdAcrossAllRetries = false;
      const firstBodyHex = sha256Hex(attempts[0].rawBody);
      for (const att of attempts) {
        if (att.eventId !== evId) identicalEventIdAcrossAllRetries = false;
        if (sha256Hex(att.rawBody) !== firstBodyHex) identicalRawBodyAcrossAllRetries = false;
        if (att.statusReturned === 503) total503Retries += 1;

        const bodyFile = join(bodyDir, `body-${idx++}.bin`);
        writeFileSync(bodyFile, att.rawBody);
        const [nodeRes, pyRes] = await Promise.all([
          runExternalVerifier(["node", NODE_VERIFIER], bodyFile, att.timestamp, att.signature, WEBHOOK_SECRET),
          runExternalVerifier(["python3", PY_VERIFIER], bodyFile, att.timestamp, att.signature, WEBHOOK_SECRET),
        ]);
        nodeTotal += 1;
        pyTotal += 1;
        if (nodeRes.ok) nodePassed += 1;
        if (pyRes.ok) pyPassed += 1;
      }
    }

    // Negative control: flip 1 byte in a Unicode webhook payload -> BOTH Node and Python verifiers MUST fail.
    const sampleAttempt = captured[0];
    const tampered = new Uint8Array(sampleAttempt.rawBody);
    tampered[Math.floor(tampered.length / 2)] ^= 0x01;
    const tamperedFile = join(bodyDir, "tampered.bin");
    writeFileSync(tamperedFile, tampered);
    const [negNode, negPy] = await Promise.all([
      runExternalVerifier(["node", NODE_VERIFIER], tamperedFile, sampleAttempt.timestamp, sampleAttempt.signature, WEBHOOK_SECRET),
      runExternalVerifier(["python3", PY_VERIFIER], tamperedFile, sampleAttempt.timestamp, sampleAttempt.signature, WEBHOOK_SECRET),
    ]);
    const tamperedBodyRejectedByBoth = !negNode.ok && !negPy.ok;

    const deadLetterAttempts = captured.filter((a) => a.path === "/dead");
    const deadLetterEventIdStable =
      deadLetterAttempts.length >= 3 && deadLetterAttempts.every((a) => a.eventId === deadLetterAttempts[0].eventId);

    // --------------------------------------------------------------------------
    // 6. Local benchmarks: `show` (10k), `compile` (10k), `10 min nonvideo export`
    // --------------------------------------------------------------------------
    const showN = 20;
    const rawShowTimes: number[] = [];
    const deltaShowTimes: number[] = [];
    const snapClosedTimes: number[] = [];
    const snapTail1kTimes: number[] = [];
    let rawShowReads = 0;
    let deltaShowReads = 0;
    let snapClosedReads = 0;
    let snapTail1kReads = 0;
    let allViewsByteEqual = true;

    const finalSnapPath = join(rootDir, stream, "snapshots", `${slotName(TOTAL_EVENTS)}.snap`);
    const hiddenSnapPath = join(rootDir, stream, "snapshots", `${slotName(TOTAL_EVENTS)}.snap.hidden`);

    for (let i = 0; i < showN; i++) {
      let t = performance.now();
      const rRaw = loadShowView(rootDir, stream, runId, "raw-q04");
      rawShowTimes.push(performance.now() - t);
      rawShowReads = rRaw.metrics.fileReads;

      t = performance.now();
      const rDelta = loadShowView(rootDir, stream, runId, "cursor-delta");
      deltaShowTimes.push(performance.now() - t);
      deltaShowReads = rDelta.metrics.fileReads;

      t = performance.now();
      const rSnap0 = loadShowView(rootDir, stream, runId, "snapshot-cursor");
      snapClosedTimes.push(performance.now() - t);
      snapClosedReads = rSnap0.metrics.fileReads;

      // Measure active-run worst case (1,000-record tail after 9,000 snapshot)
      renameSync(finalSnapPath, hiddenSnapPath);
      t = performance.now();
      const rSnap1k = loadShowView(rootDir, stream, runId, "snapshot-cursor");
      snapTail1kTimes.push(performance.now() - t);
      snapTail1kReads = rSnap1k.metrics.fileReads;
      renameSync(hiddenSnapPath, finalSnapPath);

      if (i === 0) {
        const s0 = formatShowOutput(rRaw.view);
        if (
          formatShowOutput(rDelta.view) !== s0 ||
          formatShowOutput(rSnap0.view) !== s0 ||
          formatShowOutput(rSnap1k.view) !== s0
        ) {
          allViewsByteEqual = false;
        }
      }
    }

    const compileN = 10;
    const compRawTimes: number[] = [];
    const compDeltaTimes: number[] = [];
    const compSnapTimes: number[] = [];
    let compStepCount = 0;
    for (let i = 0; i < compileN; i++) {
      const cRaw = compileRunToScript({
        rootDir,
        stream,
        runId,
        mode: "raw-q04",
        outPath: join(scratchDir, "c10k-raw.ts"),
        cdpClientImportPath: CDP_CLIENT_PATH,
      });
      compRawTimes.push(cRaw.compileMs);
      compStepCount = cRaw.stepCount;

      const cDelta = compileRunToScript({
        rootDir,
        stream,
        runId,
        mode: "cursor-delta",
        outPath: join(scratchDir, "c10k-delta.ts"),
        cdpClientImportPath: CDP_CLIENT_PATH,
      });
      compDeltaTimes.push(cDelta.compileMs);

      const cSnap = compileRunToScript({
        rootDir,
        stream,
        runId,
        mode: "snapshot-cursor",
        outPath: join(scratchDir, "c10k-snap.ts"),
        cdpClientImportPath: CDP_CLIENT_PATH,
      });
      compSnapTimes.push(cSnap.compileMs);
    }

    const exportN = 10;
    const expRawTimes: number[] = [];
    const expDeltaTimes: number[] = [];
    const expSnapTimes: number[] = [];
    let expRawBytes = 0;
    let expDeltaBytes = 0;
    let expSnapBytes = 0;
    let expRawReads = 0;
    let expDeltaReads = 0;
    let expSnapReads = 0;
    const bundlePath = join(scratchDir, "run_10k.bjrun");

    for (let i = 0; i < exportN; i++) {
      const eRaw = exportNonVideoBundle({ rootDir, stream, runId, mode: "raw-q04", outPath: bundlePath });
      expRawTimes.push(eRaw.exportMs);
      expRawBytes = eRaw.compressedBytes;
      expRawReads = eRaw.fileReads;

      const eDelta = exportNonVideoBundle({ rootDir, stream, runId, mode: "cursor-delta", outPath: bundlePath });
      expDeltaTimes.push(eDelta.exportMs);
      expDeltaBytes = eDelta.compressedBytes;
      expDeltaReads = eDelta.fileReads;

      const eSnap = exportNonVideoBundle({ rootDir, stream, runId, mode: "snapshot-cursor", outPath: bundlePath });
      expSnapTimes.push(eSnap.exportMs);
      expSnapBytes = eSnap.compressedBytes;
      expSnapReads = eSnap.fileReads;
    }

    const offlineVerify = verifyOfflineBundle(bundlePath, SECRET_CANARY);

    // --------------------------------------------------------------------------
    // 7. Local HTTP object-store scaling probe (0 ms loopback + 40 ms remote RTT)
    // --------------------------------------------------------------------------
    const http0 = await runHttpObjectStoreProbe(rootDir, stream, runId, TOTAL_EVENTS, 0, 32);
    const http40 = await runHttpObjectStoreProbe(rootDir, stream, runId, TOTAL_EVENTS, 40, 32);

    const rawShowSum = summarizeLatencies(rawShowTimes);
    const deltaShowSum = summarizeLatencies(deltaShowTimes);
    const snap0Sum = summarizeLatencies(snapClosedTimes);
    const snap1kSum = summarizeLatencies(snapTail1kTimes);
    const compRawSum = summarizeLatencies(compRawTimes);
    const compDeltaSum = summarizeLatencies(compDeltaTimes);
    const compSnapSum = summarizeLatencies(compSnapTimes);
    const expRawSum = summarizeLatencies(expRawTimes);
    const expDeltaSum = summarizeLatencies(expDeltaTimes);
    const expSnapSum = summarizeLatencies(expSnapTimes);

    return {
      dataset: {
        events: TOTAL_EVENTS,
        durationMs: RUN_DURATION_MS,
        actionSteps,
        nonVideoBlobs,
        nonVideoBlobBytes,
        deltaSegments: TOTAL_EVENTS / SEGMENT_SIZE,
        snapshots: TOTAL_EVENTS / SNAPSHOT_INTERVAL,
        maxInlineRecordBytes,
        secretCanaryMatchesInJournal,
      },
      controlPlaneRestart10k: restartResults,
      gapDetection: {
        cursorDeltaStoppedAtSeq,
        cursorDeltaCode,
        snapshotCursorStreamStoppedAtSeq,
        snapshotCursorStreamCode,
        snapshotShowSkippedHistoricalGapBehindLaterSnapshot,
      },
      zeroSecondHistoryRebuild: {
        showMatchesAfterDelete: rebuiltShowText === baselineShowText,
        eventsShaMatchesAfterDelete: rebuiltSha === canonicalAllSha,
      },
      webhooks: {
        unicodeEventsDelivered: whState.delivered.length,
        total503Retries,
        midRetrySigkillRestarted,
        identicalEventIdAcrossAllRetries,
        identicalRawBodyAcrossAllRetries,
        nodeVerifierPassed: nodePassed,
        nodeVerifierTotal: nodeTotal,
        pythonVerifierPassed: pyPassed,
        pythonVerifierTotal: pyTotal,
        tamperedBodyRejectedByBoth,
        deadLetterRecorded: whState.deadLetters.length === 1,
        deadLetterEventIdStable,
        deadLetterReplaySucceeded,
      },
      benchmarksLocal: {
        show: {
          allViewsByteEqual,
          rawQ04: { n: showN, p50Ms: rawShowSum.p50Ms, p95Ms: rawShowSum.p95Ms, maxMs: rawShowSum.maxMs, fileReads: rawShowReads },
          cursorDelta: { n: showN, p50Ms: deltaShowSum.p50Ms, p95Ms: deltaShowSum.p95Ms, maxMs: deltaShowSum.maxMs, fileReads: deltaShowReads },
          snapshotClosedTail0: { n: showN, p50Ms: snap0Sum.p50Ms, p95Ms: snap0Sum.p95Ms, maxMs: snap0Sum.maxMs, fileReads: snapClosedReads },
          snapshotActiveTail1000: { n: showN, p50Ms: snap1kSum.p50Ms, p95Ms: snap1kSum.p95Ms, maxMs: snap1kSum.maxMs, fileReads: snapTail1kReads },
        },
        compile10k: {
          rawQ04: { n: compileN, p50Ms: compRawSum.p50Ms, maxMs: compRawSum.maxMs, stepCount: compStepCount },
          cursorDelta: { n: compileN, p50Ms: compDeltaSum.p50Ms, maxMs: compDeltaSum.maxMs, stepCount: compStepCount },
          snapshotClosed: { n: compileN, p50Ms: compSnapSum.p50Ms, maxMs: compSnapSum.maxMs, stepCount: compStepCount },
        },
        export10MinNonVideo: {
          rawQ04: { n: exportN, p50Ms: expRawSum.p50Ms, maxMs: expRawSum.maxMs, compressedBytes: expRawBytes, fileReads: expRawReads },
          cursorDelta: { n: exportN, p50Ms: expDeltaSum.p50Ms, maxMs: expDeltaSum.maxMs, compressedBytes: expDeltaBytes, fileReads: expDeltaReads },
          snapshotCursor: { n: exportN, p50Ms: expSnapSum.p50Ms, maxMs: expSnapSum.maxMs, compressedBytes: expSnapBytes, fileReads: expSnapReads },
          offlineVerify,
        },
      },
      httpObjectStoreProbe: {
        loopback0ms: http0,
        simulated40msRtt: http40,
      },
    };
  } finally {
    webhookServer.stop(true);
  }
}
