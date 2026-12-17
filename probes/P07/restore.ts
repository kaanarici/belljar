// SPDX-License-Identifier: Apache-2.0
/**
 * P07 Restore, Crash-Cut, Fault-Injection & Scale Probe:
 *   "Which store survives loss of the entire catalog?"
 *
 * Compares:
 *   - Alt A ("conditional-heads"): Blob segments + conditional per-stream heads (reusing P04's CAS contract)
 *   - Alt B ("fenced-manifest"): Blob segments + single epoch-fenced manifest publisher (reusing P04's epoch fencing)
 *   - Negative Control ("negative-control"): SQL-primary ack + blob-list rebuild (proves harness catches lost acks & orphans)
 *
 * Run:
 *   bun probes/P07/restore.ts [--out /tmp/p07.json]
 */
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { arch, cpus, loadavg, platform, release, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isPidAlive, MIB, r2, r3, summarizeLatencies } from "../../bench/arch-suite/src/metrics.ts";
import {
  atomicWriteDurable,
  BlobStore,
  type CommittedRecord,
  type CutBoundary,
  computeHeadSelfDigest,
  DisposableCatalog,
  decodeAndVerifySegment,
  deleteCatalogCompletely,
  encodeEncryptedSegment,
  isEnospcError,
  type ManifestDeltaRef,
  type ManifestDeltaSegment,
  type ManifestHead,
  PublishHost,
  type PublishReply,
  rebuildCatalogFromBlobStore,
  type StoreMode,
  type StreamHead,
  type StreamType,
  sha256Hex,
  shardOf,
  streamKeyHash,
} from "./publish.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("./publish.ts", import.meta.url));
const ONE_GIB = 1024 * 1024 * 1024;
const FOUR_MIB = 4 * 1024 * 1024;

// ============================================================================
// Real OS Child Process Manager (for genuine SIGKILL crash cuts)
// ============================================================================

class SpawnedHostWorker {
  public readonly pid: number;
  public readonly origin: string;
  private readonly proc: ChildProcess;
  private readonly cutWaiters = new Map<
    string,
    { resolve: () => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly observedCuts = new Set<string>();
  private readonly exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private readonly stderrChunks: string[] = [];

  private constructor(
    proc: ChildProcess,
    pid: number,
    origin: string,
    cutWaiters: Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>,
    observedCuts: Set<string>,
    exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>,
    stderrChunks: string[],
  ) {
    this.proc = proc;
    this.pid = pid;
    this.origin = origin;
    this.cutWaiters = cutWaiters;
    this.observedCuts = observedCuts;
    this.exitPromise = exitPromise;
    this.stderrChunks = stderrChunks;
  }

  static async spawn(params: {
    mode: StoreMode;
    blobDir: string;
    dbPath: string;
    keyHex: string;
    compactThreshold?: number;
    isolatedHome: string;
  }): Promise<SpawnedHostWorker> {
    mkdirSync(params.isolatedHome, { recursive: true, mode: 0o700 });
    const proc = spawn(
      process.execPath,
      [
        WORKER_SCRIPT,
        "--worker",
        "--mode",
        params.mode,
        "--blob-dir",
        params.blobDir,
        "--db-path",
        params.dbPath,
        "--key-hex",
        params.keyHex,
        "--compact",
        String(params.compactThreshold ?? 0),
      ],
      {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, HOME: params.isolatedHome },
      },
    );

    const cutWaiters = new Map<string, { resolve: () => void; timer: ReturnType<typeof setTimeout> }>();
    const observedCuts = new Set<string>();
    const stderrChunks: string[] = [];

    const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      proc.once("exit", (code, signal) => {
        for (const w of cutWaiters.values()) clearTimeout(w.timer);
        cutWaiters.clear();
        resolve({ code, signal });
      });
    });

    if (proc.stderr) {
      proc.stderr.on("data", (d: Buffer) => {
        stderrChunks.push(d.toString("utf8"));
      });
    }

    const ready = await new Promise<{ origin: string; pid: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Worker startup timeout. stderr=${stderrChunks.join("")}`));
      }, 15_000);
      if (!proc.stdout) {
        clearTimeout(timer);
        reject(new Error("Worker stdout missing"));
        return;
      }
      const rl = createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        if (line.startsWith("READY:")) {
          const rest = line.slice("READY:".length);
          const lastColon = rest.lastIndexOf(":");
          const origin = rest.slice(0, lastColon);
          const pid = Number(rest.slice(lastColon + 1));
          clearTimeout(timer);
          resolve({ origin, pid });
        } else if (line.startsWith("CUT_READY:")) {
          const key = line.slice("CUT_READY:".length);
          observedCuts.add(key);
          const waiter = cutWaiters.get(key);
          if (waiter) {
            clearTimeout(waiter.timer);
            cutWaiters.delete(key);
            waiter.resolve();
          }
        }
      });
      proc.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(
          new Error(
            `Worker exited before READY (code=${String(code)}, signal=${String(signal)}): ${stderrChunks.join("")}`,
          ),
        );
      });
    });

    return new SpawnedHostWorker(
      proc,
      ready.pid,
      ready.origin,
      cutWaiters,
      observedCuts,
      exitPromise,
      stderrChunks,
    );
  }

  waitForCutReady(boundary: CutBoundary, cutId: string, timeoutMs = 15_000): Promise<void> {
    const key = `${boundary}:${cutId}`;
    if (this.observedCuts.has(key)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cutWaiters.delete(key);
        reject(new Error(`Timeout waiting for CUT_READY:${key}. stderr=${this.stderrChunks.join("")}`));
      }, timeoutMs);
      this.cutWaiters.set(key, { resolve, timer });
    });
  }

  async sigkill(): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // already dead
    }
    return await this.exitPromise;
  }

  async stopGracefully(): Promise<void> {
    if (!isPidAlive(this.pid)) return;
    try {
      this.proc.kill("SIGTERM");
    } catch {
      return;
    }
    await Promise.race([
      this.exitPromise,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          try {
            this.proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          resolve();
        }, 3_000),
      ),
    ]);
  }
}

async function httpPostJson<T>(
  origin: string,
  path: string,
  body: unknown,
): Promise<{ status: number; data: T }> {
  const res = await fetch(`${origin}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

async function httpGetJson<T>(origin: string, path: string): Promise<{ status: number; data: T }> {
  const res = await fetch(`${origin}${path}`);
  const data = (await res.json()) as T;
  return { status: res.status, data };
}

// ============================================================================
// Suite 1: 100 Real SIGKILL Crash Cuts + file_up_down + Delete DB & Rebuild
// ============================================================================

interface OracleEntry {
  readonly projectId: string;
  readonly streamType: StreamType;
  readonly streamId: string;
  readonly seq: number;
  readonly dedupeKey: string;
  readonly payloadSha256: string;
  readonly segmentSha256: string;
  readonly segmentKey: string;
  readonly isFileUpload: boolean;
}

interface CrashCutSuiteResult {
  readonly mode: StoreMode;
  readonly totalSigkillCuts: number;
  readonly cutsByBoundary: Record<string, number>;
  readonly survivingWorkerPids: number;
  readonly acknowledgedActiveExpected: number;
  readonly lostAcknowledgedObjects: number;
  readonly partialSuccessesOrOrphanPromotions: number;
  readonly tombstoneResurrections: number;
  readonly expiredResurrections: number;
  readonly offNodeDigestMatches: number;
  readonly offNodeDigestTotal: number;
  readonly offNodeDigestMatchPct: number;
  readonly fileUpDownMatches: number;
  readonly fileUpDownTotal: number;
  readonly idempotentRecoveries: number;
  readonly midRunDbDeletes: number;
  readonly finalRebuildMs: number;
  readonly orphansIgnoredOnRebuild: number;
  readonly durationSec: number;
}

async function runCrashCutSuite(
  mode: StoreMode,
  workDir: string,
  cutsPerBoundary: number,
): Promise<CrashCutSuiteResult> {
  const t0 = performance.now();
  const root = join(workDir, `suite1-${mode}`);
  const blobDir = join(root, "blob-store");
  const primaryDbPath = join(root, "primary-catalog", "catalog.sqlite");
  const offNodeDbPath = join(root, "off-node-catalog", "rebuilt.sqlite");
  const workerHome = join(root, "home");
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });

  const masterKey = randomBytes(32);
  const keyHex = masterKey.toString("hex");
  const projectId = "proj_belljar_p07";

  // Seed recoverable encrypted project config into blob store.
  const initStore = new BlobStore(blobDir);
  initStore.writeProjectConfig(masterKey, projectId, { retentionDays: 30, region: "us-east-1" });

  const acknowledgedOracle = new Map<string, OracleEntry>(); // keyed by `${streamType}|${streamId}|${seq}`
  const forbiddenDedupeKeys = new Set<string>();
  const forbiddenStreamIds = new Set<string>();
  const tombstonedStreamIds = new Set<string>();
  const expiredStreamIds = new Set<string>();
  const spawnedPids: number[] = [];

  const cutsByBoundary: Record<string, number> = {
    after_blob_before_head: 0,
    after_head_before_db: 0,
    after_db_before_ack: 0,
    after_ack: 0,
  };

  let idempotentRecoveries = 0;
  let midRunDbDeletes = 0;
  let partialAckErrors = 0;

  const spawnWorker = () =>
    SpawnedHostWorker.spawn({
      mode,
      blobDir,
      dbPath: primaryDbPath,
      keyHex,
      compactThreshold: mode === "fenced-manifest" ? 30 : 0,
      isolatedHome: workerHome,
    }).then((w) => {
      spawnedPids.push(w.pid);
      return w;
    });

  const makePayload = (label: string, sizeBytes = 4096): Buffer => {
    const buf = randomBytes(sizeBytes);
    const stamp = Buffer.from(`|p07|${mode}|${label}|`, "utf8");
    stamp.copy(buf, 0);
    return buf;
  };

  const recordAck = (rec: CommittedRecord, isFileUpload = false) => {
    const k = `${rec.streamType}|${rec.streamId}|${rec.seq}`;
    acknowledgedOracle.set(k, {
      projectId: rec.projectId,
      streamType: rec.streamType,
      streamId: rec.streamId,
      seq: rec.seq,
      dedupeKey: rec.dedupeKey,
      payloadSha256: rec.payloadSha256,
      segmentSha256: rec.segmentSha256,
      segmentKey: rec.segmentKey,
      isFileUpload,
    });
  };

  // --- Cut Boundary 1: after_blob_before_head ---
  const b1Count = mode === "negative-control" ? Math.min(10, cutsPerBoundary) : cutsPerBoundary;
  for (let i = 0; i < b1Count; i++) {
    const w = await spawnWorker();
    const streamId = `cut1-orphan-${i}`;
    const dedupeKey = `dk-cut1-${i}`;
    const payload = makePayload(streamId);
    forbiddenDedupeKeys.add(dedupeKey);
    forbiddenStreamIds.add(streamId);

    const cutWait = w.waitForCutReady("after_blob_before_head", dedupeKey);
    const reqPromise = httpPostJson<PublishReply>(w.origin, "/publish", {
      projectId,
      streamType: "run",
      streamId,
      dedupeKey,
      payloadBase64: payload.toString("base64"),
      cutAt: "after_blob_before_head",
      cutId: dedupeKey,
    }).then(
      () => ({ gotResponse: true }),
      () => ({ gotResponse: false }),
    );

    await cutWait;
    await w.sigkill();
    const outcome = await reqPromise;
    if (outcome.gotResponse) partialAckErrors++;
    cutsByBoundary.after_blob_before_head = (cutsByBoundary.after_blob_before_head ?? 0) + 1;
  }

  // --- Cut Boundary 2: after_head_before_db (skipped for negative-control which has no head) ---
  if (mode !== "negative-control") {
    for (let i = 0; i < cutsPerBoundary; i++) {
      const w = await spawnWorker();
      const streamId = `cut2-head-${i}`;
      const dedupeKey = `dk-cut2-${i}`;
      const payload = makePayload(streamId);
      const expectedPayloadSha = sha256Hex(payload);

      const cutWait = w.waitForCutReady("after_head_before_db", dedupeKey);
      const reqPromise = httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId,
        dedupeKey,
        payloadBase64: payload.toString("base64"),
        cutAt: "after_head_before_db",
        cutId: dedupeKey,
      }).then(
        () => ({ gotResponse: true }),
        () => ({ gotResponse: false }),
      );

      await cutWait;
      await w.sigkill();
      const outcome = await reqPromise;
      if (outcome.gotResponse) partialAckErrors++;
      cutsByBoundary.after_head_before_db = (cutsByBoundary.after_head_before_db ?? 0) + 1;

      // Every 5th cut, delete SQLite DB before recovery to prove pure blob-store idempotency!
      if ((i + 1) % 5 === 0) {
        deleteCatalogCompletely(primaryDbPath);
        const rebuilt = rebuildCatalogFromBlobStore({
          mode,
          blobDir,
          dbPath: primaryDbPath,
          masterKey,
          verifyPayloads: false,
        });
        rebuilt.catalog.close();
        midRunDbDeletes++;
      }

      // Fresh worker recovers idempotently via dedupeKey (per I4: "A lost acknowledgement is queried by key").
      const w2 = await spawnWorker();
      const retry = await httpPostJson<PublishReply>(w2.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId,
        dedupeKey,
        payloadBase64: payload.toString("base64"),
      });
      await w2.stopGracefully();
      if (retry.status === 200 && retry.data.ok && retry.data.record) {
        if (retry.data.record.payloadSha256 !== expectedPayloadSha) {
          partialAckErrors++;
        } else {
          idempotentRecoveries++;
          recordAck(retry.data.record);
        }
      } else {
        partialAckErrors++;
      }
    }

    // --- Cut Boundary 3: after_db_before_ack ---
    for (let i = 0; i < cutsPerBoundary; i++) {
      const w = await spawnWorker();
      const streamId = `cut3-db-${i}`;
      const dedupeKey = `dk-cut3-${i}`;
      const payload = makePayload(streamId);
      const expectedPayloadSha = sha256Hex(payload);

      const cutWait = w.waitForCutReady("after_db_before_ack", dedupeKey);
      const reqPromise = httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "session",
        streamId,
        dedupeKey,
        payloadBase64: payload.toString("base64"),
        cutAt: "after_db_before_ack",
        cutId: dedupeKey,
      }).then(
        () => ({ gotResponse: true }),
        () => ({ gotResponse: false }),
      );

      await cutWait;
      await w.sigkill();
      const outcome = await reqPromise;
      if (outcome.gotResponse) partialAckErrors++;
      cutsByBoundary.after_db_before_ack = (cutsByBoundary.after_db_before_ack ?? 0) + 1;

      const w2 = await spawnWorker();
      const retry = await httpPostJson<PublishReply>(w2.origin, "/publish", {
        projectId,
        streamType: "session",
        streamId,
        dedupeKey,
        payloadBase64: payload.toString("base64"),
      });
      await w2.stopGracefully();
      if (retry.status === 200 && retry.data.ok && retry.data.record) {
        if (retry.data.record.payloadSha256 !== expectedPayloadSha || !retry.data.deduplicated) {
          partialAckErrors++;
        } else {
          idempotentRecoveries++;
          recordAck(retry.data.record);
        }
      } else {
        partialAckErrors++;
      }
    }
  }

  // --- Cut Boundary 4: after_ack (caller receives HTTP 200 ACK -> immediate SIGKILL) ---
  const b4Count = mode === "negative-control" ? Math.min(10, cutsPerBoundary) : cutsPerBoundary;
  for (let i = 0; i < b4Count; i++) {
    const w = await spawnWorker();
    const streamId = `cut4-ack-${i}`;
    const dedupeKey = `dk-cut4-${i}`;
    const payload = makePayload(streamId);

    const cutWait = mode === "negative-control" ? null : w.waitForCutReady("after_ack", dedupeKey);
    const res = await httpPostJson<PublishReply>(w.origin, "/publish", {
      projectId,
      streamType: "run",
      streamId,
      dedupeKey,
      payloadBase64: payload.toString("base64"),
      cutAt: "after_ack",
      cutId: dedupeKey,
    });
    if (res.status === 200 && res.data.ok && res.data.record) {
      recordAck(res.data.record);
    } else {
      partialAckErrors++;
    }

    if (cutWait) {
      await cutWait;
    }
    await w.sigkill();
    cutsByBoundary.after_ack = (cutsByBoundary.after_ack ?? 0) + 1;

    if (mode !== "negative-control" && (i + 1) % 5 === 0) {
      deleteCatalogCompletely(primaryDbPath);
      const rebuilt = rebuildCatalogFromBlobStore({
        mode,
        blobDir,
        dbPath: primaryDbPath,
        masterKey,
        verifyPayloads: false,
      });
      rebuilt.catalog.close();
      midRunDbDeletes++;
    }
  }

  // --- Interleaved file_up_down (5 x 1 MiB uploads + 1 incomplete upload) + tombstones + expired + raw .tmp ---
  let fileUpDownTotal = 0;
  if (mode !== "negative-control") {
    const w = await spawnWorker();
    // 5 x 1 MiB binary file uploads
    for (let i = 0; i < 5; i++) {
      const fileBuf = makePayload(`file-upload-${i}`, MIB);
      const res = await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "upload",
        streamId: `upload-file-${i}`,
        dedupeKey: `dk-upload-${i}`,
        payloadBase64: fileBuf.toString("base64"),
      });
      if (res.status === 200 && res.data.ok && res.data.record) {
        recordAck(res.data.record, true);
        fileUpDownTotal++;
      } else {
        partialAckErrors++;
      }
    }

    // 1 interrupted file upload (must return 503 and never be promoted!)
    const incompleteRes = await httpPostJson<PublishReply>(w.origin, "/upload-incomplete", {
      projectId,
      streamId: "upload-incomplete-0",
      dedupeKey: "dk-upload-incomplete-0",
      partialBase64: makePayload("incomplete-upload", 64 * 1024).toString("base64"),
    });
    if (incompleteRes.status !== 503) partialAckErrors++;
    forbiddenStreamIds.add("upload-incomplete-0");
    forbiddenDedupeKeys.add("dk-upload-incomplete-0");

    // 5 tombstoned runs (R24 deletion: commit then tombstone -> must not resurrect!)
    for (let i = 0; i < 5; i++) {
      const streamId = `tombstone-run-${i}`;
      await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId,
        dedupeKey: `dk-tomb-create-${i}`,
        payloadBase64: makePayload(`tomb-create-${i}`).toString("base64"),
      });
      await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId,
        dedupeKey: `dk-tomb-del-${i}`,
        status: "tombstone",
        payloadBase64: Buffer.from(JSON.stringify({ deleted: true }), "utf8").toString("base64"),
      });
      tombstonedStreamIds.add(streamId);
    }

    // 5 expired runs (expiresAtMs in the past -> must be excluded on rebuild!)
    for (let i = 0; i < 5; i++) {
      const streamId = `expired-run-${i}`;
      await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId,
        dedupeKey: `dk-exp-${i}`,
        expiresAtMs: Date.now() - 60_000,
        payloadBase64: makePayload(`expired-${i}`).toString("base64"),
      });
      expiredStreamIds.add(streamId);
    }

    // 5 raw .tmp partial files in blobs/
    for (let i = 0; i < 5; i++) {
      writeFileSync(join(blobDir, "blobs", `.tmp-stray-crash-${i}`), randomBytes(2048));
    }

    // Kill the host process hard after uploads!
    await w.sigkill();
  }

  // --- DELETE ENTIRE PRIMARY CATALOG DB AND REBUILD OFF-NODE ---
  deleteCatalogCompletely(primaryDbPath);

  const rebuilt = rebuildCatalogFromBlobStore({
    mode,
    blobDir,
    dbPath: offNodeDbPath,
    masterKey,
    verifyPayloads: true,
  });

  const rebuiltRows = rebuilt.catalog.listAllActive();
  rebuilt.catalog.close();

  const rebuiltByKey = new Map<string, CommittedRecord>();
  for (const r of rebuiltRows) {
    rebuiltByKey.set(`${r.streamType}|${r.streamId}|${r.seq}`, r);
  }

  // Verify zero lost acknowledged objects and 100% off-node digest match!
  const offNodeStore = new BlobStore(blobDir);
  let lostAcknowledgedObjects = 0;
  let offNodeDigestMatches = 0;
  let fileUpDownMatches = 0;

  for (const [k, expected] of acknowledgedOracle) {
    const found = rebuiltByKey.get(k);
    if (!found) {
      lostAcknowledgedObjects++;
      continue;
    }
    try {
      const rawSeg = offNodeStore.readBlob(found.segmentKey);
      const decoded = decodeAndVerifySegment(masterKey, rawSeg, {
        segmentSha256: expected.segmentSha256,
        payloadSha256: expected.payloadSha256,
        projectId: expected.projectId,
        streamId: expected.streamId,
        seq: expected.seq,
      });
      if (decoded.header.payloadSha256 === expected.payloadSha256) {
        offNodeDigestMatches++;
        if (expected.isFileUpload) fileUpDownMatches++;
      }
    } catch {
      // digest/decrypt mismatch counts as non-match
    }
  }

  // Verify zero orphan promotions, partial successes, tombstone/expired resurrections!
  let orphanPromotions = 0;
  let tombstoneResurrections = 0;
  let expiredResurrections = 0;
  for (const r of rebuiltRows) {
    const k = `${r.streamType}|${r.streamId}|${r.seq}`;
    if (forbiddenStreamIds.has(r.streamId) || forbiddenDedupeKeys.has(r.dedupeKey)) {
      orphanPromotions++;
    } else if (tombstonedStreamIds.has(r.streamId)) {
      tombstoneResurrections++;
    } else if (expiredStreamIds.has(r.streamId)) {
      expiredResurrections++;
    } else if (!acknowledgedOracle.has(k)) {
      orphanPromotions++;
    }
  }

  const survivingWorkerPids = spawnedPids.filter((pid) => isPidAlive(pid)).length;
  const totalSigkillCuts = Object.values(cutsByBoundary).reduce((a, b) => a + b, 0);
  const offNodeDigestTotal = acknowledgedOracle.size;

  rmSync(root, { recursive: true, force: true });

  return {
    mode,
    totalSigkillCuts,
    cutsByBoundary,
    survivingWorkerPids,
    acknowledgedActiveExpected: offNodeDigestTotal,
    lostAcknowledgedObjects,
    partialSuccessesOrOrphanPromotions: orphanPromotions + partialAckErrors,
    tombstoneResurrections,
    expiredResurrections,
    offNodeDigestMatches,
    offNodeDigestTotal,
    offNodeDigestMatchPct:
      offNodeDigestTotal === 0 ? 100 : r2((offNodeDigestMatches / offNodeDigestTotal) * 100),
    fileUpDownMatches,
    fileUpDownTotal,
    idempotentRecoveries,
    midRunDbDeletes,
    finalRebuildMs: r2(rebuilt.stats.durationMs),
    orphansIgnoredOnRebuild: rebuilt.stats.orphansIgnored,
    durationSec: r2((performance.now() - t0) / 1000),
  };
}

// ============================================================================
// Suite 2: db_unavailable + Typed 503 + Fence Epoch Rejection
// ============================================================================

interface DbUnavailableSuiteResult {
  readonly mode: StoreMode;
  readonly preOutageCommitted: number;
  readonly createsDuringDbLossTotal: number;
  readonly createsDuringDbLossTyped503: number;
  readonly createsDuringRebuildTotal: number;
  readonly createsDuringRebuildTyped503: number;
  readonly typed503Pct: number;
  readonly orphanBlobsWrittenDuringOutage: number;
  readonly directReadsSucceededDuringOutage: number;
  readonly directReadsTotal: number;
  readonly staleEpochRejected412: boolean;
  readonly postRebuildActiveRecovered: number;
  readonly postRebuildCreatesSucceeded: number;
  readonly durationSec: number;
}

async function runDbUnavailableSuite(mode: StoreMode, workDir: string): Promise<DbUnavailableSuiteResult> {
  const t0 = performance.now();
  const root = join(workDir, `suite2-${mode}`);
  const blobDir = join(root, "blob-store");
  const dbPath = join(root, "catalog", "catalog.sqlite");
  const workerHome = join(root, "home");
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });

  const masterKey = randomBytes(32);
  const keyHex = masterKey.toString("hex");
  const projectId = "proj_db_loss";
  const w = await SpawnedHostWorker.spawn({
    mode,
    blobDir,
    dbPath,
    keyHex,
    isolatedHome: workerHome,
  });

  try {
    // 1. Seed 10 pre-outage acknowledged objects.
    const seeded: CommittedRecord[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId: `pre-outage-${i}`,
        dedupeKey: `dk-pre-${i}`,
        payloadBase64: randomBytes(4096).toString("base64"),
      });
      if (res.status === 200 && res.data.ok && res.data.record) {
        seeded.push(res.data.record);
      }
    }

    const store = new BlobStore(blobDir);
    const blobsBeforeOutage = store.countTotalBlobFiles();
    const epochBefore = store.readEpochFence().epoch;

    // 2. Inject real db_unavailable (closes catalog DB).
    await httpPostJson(w.origin, "/fault/db-unavailable", { unavailable: true });

    let createsDuringDbLossTyped503 = 0;
    const createsDuringDbLossTotal = 20;
    for (let i = 0; i < createsDuringDbLossTotal; i++) {
      const res = await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId: `during-db-loss-${i}`,
        dedupeKey: `dk-loss-${i}`,
        payloadBase64: randomBytes(1024).toString("base64"),
      });
      if (res.status === 503 && res.data.code === "CATALOG_UNAVAILABLE" && !res.data.ok) {
        createsDuringDbLossTyped503++;
      }
    }

    // Verify direct reads of committed blobs continue working during DB outage (I5).
    let directReadsSucceededDuringOutage = 0;
    for (const rec of seeded) {
      const r = await httpGetJson<{ ok: boolean; payloadSha256?: string }>(
        w.origin,
        `/read/${encodeURIComponent(rec.segmentKey)}`,
      );
      if (r.status === 200 && r.data.ok && r.data.payloadSha256 === rec.payloadSha256) {
        directReadsSucceededDuringOutage++;
      }
    }

    // 3. Delete SQLite DB completely and enter reconstructing admission pause.
    deleteCatalogCompletely(dbPath);
    await httpPostJson(w.origin, "/fault/reconstructing", { reconstructing: true });

    let createsDuringRebuildTyped503 = 0;
    const createsDuringRebuildTotal = 10;
    for (let i = 0; i < createsDuringRebuildTotal; i++) {
      const res = await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId: `during-rebuild-${i}`,
        dedupeKey: `dk-reb-${i}`,
        payloadBase64: randomBytes(1024).toString("base64"),
      });
      if (res.status === 503 && res.data.code === "RECONSTRUCTING" && !res.data.ok) {
        createsDuringRebuildTyped503++;
      }
    }

    const blobsAfterOutage = store.countTotalBlobFiles();
    const orphanBlobsWrittenDuringOutage = Math.max(0, blobsAfterOutage - blobsBeforeOutage);

    // 4. Rebuild catalog from blob store (advances epoch fence).
    const rebuildRes = await httpPostJson<{
      ok: boolean;
      stats: { activeObjects: number; fenceEpoch: number };
    }>(w.origin, "/rebuild", {});
    const postRebuildActiveRecovered = rebuildRes.data.stats.activeObjects;

    // 5. Verify stale epoch writer/publisher is rejected with 412 after epoch advance.
    let staleEpochRejected412 = false;
    try {
      const dummyRec: CommittedRecord = {
        projectId,
        streamType: "run",
        streamId: "stale-epoch-probe",
        seq: 1,
        previousDigest: "GENESIS",
        fenceEpoch: epochBefore,
        dedupeKey: "dk-stale-epoch",
        status: "committed",
        expiresAtMs: null,
        segmentKey: "none",
        segmentSha256: "0".repeat(64),
        payloadSha256: "0".repeat(64),
        payloadBytes: 0,
        updatedAtMs: Date.now(),
      };
      if (mode === "conditional-heads") {
        const headWithout: Omit<StreamHead, "headSha256"> = {
          schema: "belljar.p07.head.v1",
          ...dummyRec,
          history: [dummyRec],
        };
        store.putHeadConditional({ ...headWithout, headSha256: computeHeadSelfDigest(headWithout) }, null);
      } else {
        store.publishManifestDelta(epochBefore, [dummyRec]);
      }
    } catch (err) {
      const code = (err as { httpStatus?: number; code?: string }).httpStatus;
      if (code === 412) staleEpochRejected412 = true;
    }

    // 6. Post-rebuild creates succeed cleanly.
    let postRebuildCreatesSucceeded = 0;
    for (let i = 0; i < 5; i++) {
      const res = await httpPostJson<PublishReply>(w.origin, "/publish", {
        projectId,
        streamType: "run",
        streamId: `post-rebuild-${i}`,
        dedupeKey: `dk-post-${i}`,
        payloadBase64: randomBytes(1024).toString("base64"),
      });
      if (res.status === 200 && res.data.ok) postRebuildCreatesSucceeded++;
    }

    const totalLossCreates = createsDuringDbLossTotal + createsDuringRebuildTotal;
    const totalTyped503 = createsDuringDbLossTyped503 + createsDuringRebuildTyped503;

    return {
      mode,
      preOutageCommitted: seeded.length,
      createsDuringDbLossTotal,
      createsDuringDbLossTyped503,
      createsDuringRebuildTotal,
      createsDuringRebuildTyped503,
      typed503Pct: r2((totalTyped503 / totalLossCreates) * 100),
      orphanBlobsWrittenDuringOutage,
      directReadsSucceededDuringOutage,
      directReadsTotal: seeded.length,
      staleEpochRejected412,
      postRebuildActiveRecovered,
      postRebuildCreatesSucceeded,
      durationSec: r2((performance.now() - t0) / 1000),
    };
  } finally {
    await w.stopGracefully();
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Suite 3: disk_full (Real Kernel ENOSPC via macOS hdiutil 4 MiB HFS+ Volume)
// ============================================================================

interface DiskFullSuiteResult {
  readonly mode: StoreMode;
  readonly supported: boolean;
  readonly mechanism: string;
  readonly reason?: string;
  readonly blobEnospcTyped503: boolean;
  readonly blobEnospcLeftoverTmpFiles: number;
  readonly headEnospcTyped503: boolean;
  readonly baselineRecoveredAfterDeleteDb: number;
  readonly baselineExpected: number;
  readonly orphanPromotionsAfterFreeAndRebuild: number;
  readonly postFreeCreatesSucceeded: number;
  readonly durationSec: number;
}

function fillVolumeToEnospc(mountPoint: string): string {
  const fillerPath = join(mountPoint, ".enospc-filler.bin");
  const bigChunk = Buffer.alloc(64 * 1024, 0x5a);
  const smallChunk = Buffer.alloc(1024, 0x5a);
  const tinyChunk = Buffer.alloc(64, 0x5a);
  const fd = openSync(fillerPath, "w", 0o600);
  try {
    for (const chunk of [bigChunk, smallChunk, tinyChunk]) {
      try {
        while (true) {
          writeSync(fd, chunk);
        }
      } catch (err) {
        if (!isEnospcError(err)) throw err;
      }
    }
  } finally {
    closeSync(fd);
  }
  return fillerPath;
}

function countTmpFilesRecursive(dir: string): number {
  let count = 0;
  if (!existsSync(dir)) return 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st: ReturnType<typeof statSync>;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      count += countTmpFilesRecursive(p);
    } else if (name.startsWith(".tmp-")) {
      count++;
    }
  }
  return count;
}

async function runDiskFullSuite(mode: StoreMode, workDir: string): Promise<DiskFullSuiteResult> {
  const t0 = performance.now();
  if (platform() !== "darwin") {
    return {
      mode,
      supported: false,
      mechanism: "hdiutil-4m-hfs-plus-enospc",
      reason: "hdiutil is macOS-specific; on Linux use tmpfs/quota mount",
      blobEnospcTyped503: false,
      blobEnospcLeftoverTmpFiles: 0,
      headEnospcTyped503: false,
      baselineRecoveredAfterDeleteDb: 0,
      baselineExpected: 0,
      orphanPromotionsAfterFreeAndRebuild: 0,
      postFreeCreatesSucceeded: 0,
      durationSec: r2((performance.now() - t0) / 1000),
    };
  }

  const root = join(workDir, `suite3-${mode}`);
  const dmgPath = join(root, `p07-enospc-${mode}.dmg`);
  const mountPoint = join(root, "mnt");
  const dbPath = join(root, "catalog", "catalog.sqlite");
  mkdirSync(mountPoint, { recursive: true, mode: 0o700 });

  let mounted = false;
  let host: PublishHost | null = null;
  try {
    execFileSync(
      "hdiutil",
      ["create", "-size", "4m", "-fs", "HFS+", "-volname", `p07_${mode.slice(0, 6)}`, dmgPath],
      { stdio: "ignore", timeout: 20_000 },
    );
    execFileSync("hdiutil", ["attach", "-nobrowse", "-mountpoint", mountPoint, dmgPath], {
      stdio: "ignore",
      timeout: 20_000,
    });
    mounted = true;

    const blobDir = join(mountPoint, "blob-store");
    mkdirSync(blobDir, { recursive: true, mode: 0o700 });
    const masterKey = randomBytes(32);
    const projectId = "proj_enospc";
    host = new PublishHost(mode, blobDir, dbPath, masterKey);

    // 1. Seed 3 acknowledged baseline objects onto the mounted volume.
    const baseline = new Map<string, CommittedRecord>();
    for (let i = 0; i < 3; i++) {
      const reply = await host.publish({
        projectId,
        streamType: "run",
        streamId: `base-run-${i}`,
        dedupeKey: `dk-base-${i}`,
        payload: randomBytes(16 * 1024),
      });
      if (!reply.ok || !reply.record) {
        throw new Error(`Baseline disk_full seed failed: ${reply.code} ${reply.error ?? ""}`);
      }
      baseline.set(reply.record.streamId, reply.record);
    }

    // 2. Sub-case A: Fill volume to real kernel ENOSPC, then attempt publish -> must fail typed 503 STORAGE_FULL!
    const fillerA = fillVolumeToEnospc(mountPoint);
    const enospcBlobReply = await host.publish({
      projectId,
      streamType: "run",
      streamId: "enospc-blob-fail",
      dedupeKey: "dk-enospc-blob",
      payload: randomBytes(64 * 1024),
    });
    const blobEnospcTyped503 =
      !enospcBlobReply.ok && enospcBlobReply.status === 503 && enospcBlobReply.code === "STORAGE_FULL";
    const blobEnospcLeftoverTmpFiles = countTmpFilesRecursive(blobDir);

    // 3. Sub-case B: Free space, stage an immutable 64 KiB blob segment cleanly, then fill to ENOSPC BEFORE head/manifest swap!
    unlinkSync(fillerA);
    const orphanPayload = randomBytes(64 * 1024);
    const orphanEnc = encodeEncryptedSegment(masterKey, {
      projectId,
      streamType: "run",
      streamId: "enospc-head-orphan",
      seq: 1,
      previousDigest: "GENESIS",
      fenceEpoch: host.publisherEpoch,
      dedupeKey: "dk-enospc-head-orphan",
      status: "committed",
      expiresAtMs: null,
      payload: orphanPayload,
    });
    const orphanSegKey = host.store.putBlobImmutable(
      projectId,
      orphanEnc.segmentBytes,
      orphanEnc.segmentSha256,
      true,
    );

    const fillerB = fillVolumeToEnospc(mountPoint);
    let headEnospcTyped503 = false;
    try {
      const rec: CommittedRecord = {
        projectId,
        streamType: "run",
        streamId: "enospc-head-orphan",
        seq: 1,
        previousDigest: "GENESIS",
        fenceEpoch: host.publisherEpoch,
        dedupeKey: "dk-enospc-head-orphan",
        status: "committed",
        expiresAtMs: null,
        segmentKey: orphanSegKey,
        segmentSha256: orphanEnc.segmentSha256,
        payloadSha256: orphanEnc.payloadSha256,
        payloadBytes: orphanPayload.byteLength,
        updatedAtMs: Date.now(),
      };
      if (mode === "conditional-heads") {
        const headWithout: Omit<StreamHead, "headSha256"> = {
          schema: "belljar.p07.head.v1",
          ...rec,
          history: [rec],
        };
        host.store.putHeadConditional(
          { ...headWithout, headSha256: computeHeadSelfDigest(headWithout) },
          null,
        );
      } else {
        host.store.publishManifestDelta(host.publisherEpoch, [rec]);
      }
    } catch (err) {
      if (isEnospcError(err)) {
        headEnospcTyped503 = true; // publish() maps ENOSPC -> 503 STORAGE_FULL
      }
    }

    // 4. Free space, delete SQLite catalog completely, rebuild from mounted blob store!
    unlinkSync(fillerB);
    host.catalog.close();
    deleteCatalogCompletely(dbPath);

    const rebuilt = rebuildCatalogFromBlobStore({
      mode,
      blobDir,
      dbPath,
      masterKey,
      verifyPayloads: true,
    });
    const rebuiltRows = rebuilt.catalog.listAllActive();
    rebuilt.catalog.close();

    let baselineRecoveredAfterDeleteDb = 0;
    let orphanPromotionsAfterFreeAndRebuild = 0;
    for (const r of rebuiltRows) {
      const exp = baseline.get(r.streamId);
      if (exp && exp.payloadSha256 === r.payloadSha256) {
        baselineRecoveredAfterDeleteDb++;
      } else {
        orphanPromotionsAfterFreeAndRebuild++;
      }
    }

    // 5. Restart fresh host against recovered volume & confirm new publishes succeed.
    const host2 = new PublishHost(mode, blobDir, dbPath, masterKey);
    let postFreeCreatesSucceeded = 0;
    for (let i = 0; i < 3; i++) {
      const rep = await host2.publish({
        projectId,
        streamType: "run",
        streamId: `post-enospc-${i}`,
        dedupeKey: `dk-post-enospc-${i}`,
        payload: randomBytes(16 * 1024),
      });
      if (rep.ok && rep.status === 200) postFreeCreatesSucceeded++;
    }
    host2.catalog.close();

    return {
      mode,
      supported: true,
      mechanism: "hdiutil-4m-hfs-plus-enospc",
      blobEnospcTyped503,
      blobEnospcLeftoverTmpFiles,
      headEnospcTyped503,
      baselineRecoveredAfterDeleteDb,
      baselineExpected: baseline.size,
      orphanPromotionsAfterFreeAndRebuild,
      postFreeCreatesSucceeded,
      durationSec: r2((performance.now() - t0) / 1000),
    };
  } finally {
    if (host) {
      try {
        host.catalog.close();
      } catch {
        // ignore
      }
    }
    if (mounted) {
      try {
        execFileSync("hdiutil", ["detach", "-force", mountPoint], { stdio: "ignore", timeout: 20_000 });
      } catch {
        // ignore
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Suite 4: 1 GiB Online Backup (<= 60 s, write pause <= 100 ms) + Timed Restore (<= 300 s)
// ============================================================================

interface BackupManifestFile {
  readonly schema: "belljar.p07.backup.v1";
  readonly mode: StoreMode;
  readonly createdAtMs: number;
  readonly totalBytes: number;
  readonly files: ReadonlyArray<{
    readonly relPath: string;
    readonly bytes: number;
    readonly sha256: string;
  }>;
}

interface BackupRestoreSuiteResult {
  readonly mode: StoreMode;
  readonly datasetPayloadBytes: number;
  readonly backupTotalBytes: number;
  readonly backupFilesCount: number;
  readonly snapshotCutMs: number;
  readonly backupWallSec: number;
  readonly backupThroughputMiBs: number;
  readonly concurrentWritesCompleted: number;
  readonly concurrentWriteErrors: number;
  readonly writePauseP50Ms: number;
  readonly writePauseP95Ms: number;
  readonly writePauseP99Ms: number;
  readonly writePauseMaxMs: number;
  readonly restoreWallSec: number;
  readonly restoreThroughputMiBs: number;
  readonly restoreRebuildCatalogMs: number;
  readonly restoredDatasetObjects: number;
  readonly restoredDigestMatches: number;
  readonly restoredDigestMismatches: number;
}

async function copyFileWithSha256Async(
  srcPath: string,
  dstPath: string,
): Promise<{ bytes: number; sha256: string }> {
  mkdirSync(join(dstPath, ".."), { recursive: true, mode: 0o700 });
  const hash = createHash("sha256");
  const chunkSize = 512 * 1024; // 512 KiB chunks -> yields event loop between chunks so concurrent writer never stalls!
  const buf = Buffer.allocUnsafe(chunkSize);
  const inFd = openSync(srcPath, "r");
  const outFd = openSync(dstPath, "w", 0o600);
  let totalBytes = 0;
  try {
    while (true) {
      const n = readSync(inFd, buf, 0, chunkSize, null);
      if (n <= 0) break;
      const slice = n === chunkSize ? buf : buf.subarray(0, n);
      hash.update(slice);
      let off = 0;
      while (off < n) {
        off += writeSync(outFd, slice, off, n - off);
      }
      totalBytes += n;
      // Cooperative yield so concurrent live publisher writes run smoothly alongside 1 GiB backup I/O.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    closeSync(inFd);
    closeSync(outFd);
  }
  return { bytes: totalBytes, sha256: hash.digest("hex") };
}

async function runBackupAndRestoreSuite(mode: StoreMode, workDir: string): Promise<BackupRestoreSuiteResult> {
  const root = join(workDir, `suite4-${mode}`);
  const primaryBlobDir = join(root, "primary-blob");
  const primaryDbPath = join(root, "primary-db", "catalog.sqlite");
  const backupDir = join(root, "backup-offnode");
  const restoredBlobDir = join(root, "restored-blob");
  const restoredDbPath = join(root, "restored-db", "catalog.sqlite");
  mkdirSync(primaryBlobDir, { recursive: true, mode: 0o700 });
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const masterKey = randomBytes(32);
  const projectId = "proj_1gib_backup";
  const segmentCount = ONE_GIB / FOUR_MIB; // 256 x 4 MiB = exact 1 GiB payload

  try {
    const store = new BlobStore(primaryBlobDir);
    const catalog = new DisposableCatalog(primaryDbPath);
    store.writeProjectConfig(masterKey, projectId, { backupDrill: true });

    // 1. Seed exact 1 GiB (256 x 4 MiB encrypted segments) into primary store.
    const base4MiB = randomBytes(FOUR_MIB);
    const seededRecords: CommittedRecord[] = [];
    const expectedPayloadHashes = new Map<string, string>();

    for (let i = 0; i < segmentCount; i++) {
      const payload = Buffer.from(base4MiB);
      Buffer.from(`|1gib-seg-${mode}-${String(i).padStart(4, "0")}|`, "utf8").copy(payload, 0);
      const streamId = `bulk-seg-${String(i).padStart(4, "0")}`;
      const dedupeKey = `dk-1gib-${i}`;
      const enc = encodeEncryptedSegment(masterKey, {
        projectId,
        streamType: "upload",
        streamId,
        seq: 1,
        previousDigest: "GENESIS",
        fenceEpoch: 1,
        dedupeKey,
        status: "committed",
        expiresAtMs: null,
        payload,
      });
      const segKey = store.putBlobImmutable(projectId, enc.segmentBytes, enc.segmentSha256, false);
      const rec: CommittedRecord = {
        projectId,
        streamType: "upload",
        streamId,
        seq: 1,
        previousDigest: "GENESIS",
        fenceEpoch: 1,
        dedupeKey,
        status: "committed",
        expiresAtMs: null,
        segmentKey: segKey,
        segmentSha256: enc.segmentSha256,
        payloadSha256: enc.payloadSha256,
        payloadBytes: payload.byteLength,
        updatedAtMs: Date.now(),
      };
      seededRecords.push(rec);
      expectedPayloadHashes.set(streamId, enc.payloadSha256);

      if (mode === "conditional-heads") {
        const headWithout: Omit<StreamHead, "headSha256"> = {
          schema: "belljar.p07.head.v1",
          ...rec,
          history: [rec],
        };
        const head: StreamHead = { ...headWithout, headSha256: computeHeadSelfDigest(headWithout) };
        const { dir, path } = store.headPathFor(projectId, "upload", streamId);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(path, JSON.stringify(head));
      }
    }

    if (mode === "fenced-manifest") {
      // Write all 256 seeded entries in one compacted manifest delta so head is linearized.
      store.publishManifestDelta(1, seededRecords, { compactThreshold: 1 });
    }
    catalog.bulkIndexRecords(seededRecords);
    catalog.close();

    // 2. Start live PublishHost + concurrent background writer measuring write latency during 1 GiB online backup!
    const liveHost = new PublishHost(mode, primaryBlobDir, primaryDbPath, masterKey);
    const writeLatenciesMs: number[] = [];
    let concurrentWriteErrors = 0;
    let stopWriter = false;

    const writerLoop = (async () => {
      let seq = 0;
      const smallPayload = randomBytes(4096);
      while (!stopWriter) {
        seq++;
        const rep = await liveHost.publish({
          projectId,
          streamType: "run",
          streamId: `live-write-${seq}`,
          dedupeKey: `dk-live-${seq}`,
          payload: smallPayload,
        });
        if (rep.ok && rep.timingMs !== undefined) {
          writeLatenciesMs.push(rep.timingMs);
        } else {
          concurrentWriteErrors++;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 15));
      }
    })();

    // Give writer 2 ticks before starting online backup.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    // 3. Online 1 GiB Backup: atomic point-in-time snapshot cut + async immutable copy with full SHA-256!
    const tBackup0 = performance.now();
    const immutableFilesToCopy = new Set<string>();
    const snapshottedMutableFiles = new Map<string, Buffer>();

    // Always snapshot epochs + config bytes atomically.
    const fencePath = join(primaryBlobDir, "epochs", "fence.json");
    if (existsSync(fencePath)) {
      snapshottedMutableFiles.set("epochs/fence.json", readFileSync(fencePath));
    }
    for (const f of readdirSync(store.configDir)) {
      immutableFilesToCopy.add(`config/${f}`);
    }

    if (mode === "conditional-heads") {
      // Point-in-time snapshot of committed heads (buffer head JSON bytes atomically so concurrent updates cannot skew!).
      for (const shard of readdirSync(store.headsDir)) {
        const shardPath = join(store.headsDir, shard);
        if (!statSync(shardPath).isDirectory()) continue;
        for (const f of readdirSync(shardPath)) {
          if (!f.endsWith(".head.json")) continue;
          const relHead = `heads/${shard}/${f}`;
          const headBytes = readFileSync(join(shardPath, f));
          snapshottedMutableFiles.set(relHead, headBytes);
          const head = JSON.parse(headBytes.toString("utf8")) as StreamHead;
          for (const rec of head.history) {
            immutableFilesToCopy.add(`blobs/${rec.segmentKey}`);
          }
        }
      }
    } else {
      // Single atomic snapshot of manifests/head.json -> checkpoint + deltas + referenced immutable blobs.
      const mHeadBytes = readFileSync(store.manifestHeadPath());
      snapshottedMutableFiles.set("manifests/head.json", mHeadBytes);
      const mHead = JSON.parse(mHeadBytes.toString("utf8")) as ManifestHead;
      if (mHead.checkpointKey) immutableFilesToCopy.add(`manifests/${mHead.checkpointKey}`);
      for (const d of mHead.tailDeltas) {
        immutableFilesToCopy.add(`manifests/${d.key}`);
      }
      const loaded = store.loadManifestEntriesFromHead(mHead, false);
      for (const rec of loaded.rawEntries) {
        immutableFilesToCopy.add(`blobs/${rec.segmentKey}`);
      }
    }
    const snapshotCutMs = performance.now() - tBackup0;

    // Write snapshotted mutable pointers + stream-copy all immutable segments with full SHA-256 verification.
    const manifestEntries: Array<{ relPath: string; bytes: number; sha256: string }> = [];
    let backupTotalBytes = 0;
    for (const [relPath, buf] of snapshottedMutableFiles) {
      const dst = join(backupDir, "data", relPath);
      mkdirSync(join(dst, ".."), { recursive: true, mode: 0o700 });
      writeFileSync(dst, buf);
      manifestEntries.push({ relPath, bytes: buf.byteLength, sha256: sha256Hex(buf) });
      backupTotalBytes += buf.byteLength;
    }
    for (const relPath of immutableFilesToCopy) {
      const src = join(primaryBlobDir, relPath);
      const dst = join(backupDir, "data", relPath);
      const copied = await copyFileWithSha256Async(src, dst);
      manifestEntries.push({ relPath, bytes: copied.bytes, sha256: copied.sha256 });
      backupTotalBytes += copied.bytes;
    }

    const backupManifest: BackupManifestFile = {
      schema: "belljar.p07.backup.v1",
      mode,
      createdAtMs: Date.now(),
      totalBytes: backupTotalBytes,
      files: manifestEntries,
    };
    atomicWriteDurable(
      backupDir,
      join(backupDir, "backup-manifest.json"),
      JSON.stringify(backupManifest),
      true,
    );
    const backupWallSec = (performance.now() - tBackup0) / 1000;

    // Stop concurrent writer and close primary host.
    stopWriter = true;
    await writerLoop;
    liveHost.catalog.close();

    // 4. WIPE PRIMARY NODE COMPLETELY (frees 1 GiB before restore, keeps peak disk <= 2.1 GiB!).
    rmSync(primaryBlobDir, { recursive: true, force: true });
    deleteCatalogCompletely(primaryDbPath);

    // 5. Timed Restore from off-node backupDir -> brand-new restoredBlobDir + fresh SQLite catalog rebuild!
    const tRestore0 = performance.now();
    const loadedManifest = JSON.parse(
      readFileSync(join(backupDir, "backup-manifest.json"), "utf8"),
    ) as BackupManifestFile;

    let restoreFileMismatches = 0;
    for (const f of loadedManifest.files) {
      const src = join(backupDir, "data", f.relPath);
      const dst = join(restoredBlobDir, f.relPath);
      const restored = await copyFileWithSha256Async(src, dst);
      if (restored.sha256 !== f.sha256 || restored.bytes !== f.bytes) {
        restoreFileMismatches++;
      }
    }

    // Rebuild fresh disposable SQLite catalog from restored bytes (decrypting & verifying all 256 x 4 MiB segments!).
    const rebuilt = rebuildCatalogFromBlobStore({
      mode,
      blobDir: restoredBlobDir,
      dbPath: restoredDbPath,
      masterKey,
      verifyPayloads: true,
    });
    const restoredRows = rebuilt.catalog.listAllActive();
    rebuilt.catalog.close();
    const restoreWallSec = (performance.now() - tRestore0) / 1000;

    let restoredDigestMatches = 0;
    for (const r of restoredRows) {
      const exp = expectedPayloadHashes.get(r.streamId);
      if (exp && exp === r.payloadSha256) {
        restoredDigestMatches++;
      }
    }

    const writeSummary = summarizeLatencies(writeLatenciesMs);

    return {
      mode,
      datasetPayloadBytes: ONE_GIB,
      backupTotalBytes,
      backupFilesCount: loadedManifest.files.length,
      snapshotCutMs: r3(snapshotCutMs),
      backupWallSec: r3(backupWallSec),
      backupThroughputMiBs: r2(backupTotalBytes / MIB / backupWallSec),
      concurrentWritesCompleted: writeSummary.n,
      concurrentWriteErrors,
      writePauseP50Ms: writeSummary.p50Ms,
      writePauseP95Ms: writeSummary.p95Ms,
      writePauseP99Ms: writeSummary.p99Ms,
      writePauseMaxMs: writeSummary.maxMs,
      restoreWallSec: r3(restoreWallSec),
      restoreThroughputMiBs: r2(backupTotalBytes / MIB / restoreWallSec),
      restoreRebuildCatalogMs: r2(rebuilt.stats.durationMs),
      restoredDatasetObjects: expectedPayloadHashes.size,
      restoredDigestMatches,
      restoredDigestMismatches:
        restoreFileMismatches +
        rebuilt.stats.digestMismatches +
        (expectedPayloadHashes.size - restoredDigestMatches),
    };
  } finally {
    // Immediately reclaim all ~2 GiB temp space before next arm!
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Suite 5: 100,000-Run Catalog Rebuild (<= 900 s) + Local HTTP Scaling Probe
// ============================================================================

interface Rebuild100kSuiteResult {
  readonly mode: StoreMode;
  readonly activeRunsSeeded: number;
  readonly tombstonesSeeded: number;
  readonly expiredSeeded: number;
  readonly orphanBlobsSeeded: number;
  readonly activeRunsRebuilt: number;
  readonly tombstonesFiltered: number;
  readonly expiredFiltered: number;
  readonly orphansPromoted: number;
  readonly aggregateDigestMatch: boolean;
  readonly rebuildWallSec: number;
  readonly runsPerSec: number;
  readonly headsOrManifestSegmentsRead: number;
  readonly httpSampleRuns: number;
  readonly httpSampleRequests: number;
  readonly httpSampleMs: number;
  readonly httpExtrapolated100kSec: number;
}

async function runHttpMetadataFetchProbe(
  rootDir: string,
  relPaths: readonly string[],
  concurrency = 32,
): Promise<{ requests: number; durationMs: number }> {
  const server: Server = createServer((req, res) => {
    const rel = decodeURIComponent((req.url ?? "/").slice(1));
    const full = join(rootDir, rel);
    try {
      const data = readFileSync(full);
      res.writeHead(200, { "content-length": String(data.byteLength) });
      res.end(data);
    } catch {
      res.writeHead(404);
      res.end();
    }
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") reject(new Error("bind failed"));
      else resolve(addr.port);
    });
  });

  try {
    const t0 = performance.now();
    let idx = 0;
    const workers = Array.from({ length: Math.min(concurrency, relPaths.length) }, async () => {
      while (true) {
        const cur = idx++;
        if (cur >= relPaths.length) break;
        const r = await fetch(`http://127.0.0.1:${port}/${encodeURIComponent(relPaths[cur] ?? "")}`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        await r.text();
      }
    });
    await Promise.all(workers);
    return { requests: relPaths.length, durationMs: performance.now() - t0 };
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function run100kRebuildSuite(mode: StoreMode, workDir: string): Promise<Rebuild100kSuiteResult> {
  const root = join(workDir, `suite5-${mode}`);
  const blobDir = join(root, "blob-store");
  const dbPath = join(root, "rebuilt-100k.sqlite");
  mkdirSync(blobDir, { recursive: true, mode: 0o700 });

  const ACTIVE_RUNS = 100_000;
  const TOMBSTONES = 500;
  const EXPIRED = 500;
  const ORPHANS = 500;
  const projectId = "proj_100k_scale";
  const nowMs = Date.now();
  const masterKey = randomBytes(32);

  try {
    const store = new BlobStore(blobDir);
    const oracleHash = createHash("sha256");
    const httpSamplePaths: string[] = [];

    // Seed 500 unreferenced orphan blobs in blobs/ (must NEVER be promoted!).
    const orphanDir = join(store.blobsDir, "orphans", "00");
    mkdirSync(orphanDir, { recursive: true, mode: 0o700 });
    for (let i = 0; i < ORPHANS; i++) {
      writeFileSync(join(orphanDir, `orphan-${i}.seg`), `orphan-bytes-${i}`);
    }

    if (mode === "conditional-heads") {
      // Pre-create all 256 shard directories.
      for (let s = 0; s < 256; s++) {
        mkdirSync(join(store.headsDir, s.toString(16).padStart(2, "0")), { recursive: true, mode: 0o700 });
      }

      const writeHeadFast = (rec: CommittedRecord) => {
        const headWithout: Omit<StreamHead, "headSha256"> = {
          schema: "belljar.p07.head.v1",
          ...rec,
          history: [rec],
        };
        const head: StreamHead = { ...headWithout, headSha256: computeHeadSelfDigest(headWithout) };
        const keyHash = streamKeyHash(rec.projectId, rec.streamType, rec.streamId);
        const shard = shardOf(keyHash);
        const rel = `heads/${shard}/${keyHash}.head.json`;
        writeFileSync(join(blobDir, rel), JSON.stringify(head));
        return rel;
      };

      for (let i = 0; i < ACTIVE_RUNS; i++) {
        const streamId = `run_${String(i).padStart(6, "0")}`;
        const payloadSha = sha256Hex(`payload:${streamId}`);
        const segSha = sha256Hex(`seg:${streamId}`);
        oracleHash.update(`${streamId}:${payloadSha}\n`);
        const rel = writeHeadFast({
          projectId,
          streamType: "run",
          streamId,
          seq: 1,
          previousDigest: "GENESIS",
          fenceEpoch: 1,
          dedupeKey: `dk:${streamId}`,
          status: "committed",
          expiresAtMs: null,
          segmentKey: `ns/${shardOf(segSha)}/${segSha}.seg`,
          segmentSha256: segSha,
          payloadSha256: payloadSha,
          payloadBytes: 4096,
          updatedAtMs: nowMs,
        });
        if (i < 2000) httpSamplePaths.push(rel);
      }

      for (let i = 0; i < TOMBSTONES; i++) {
        const streamId = `tomb_${String(i).padStart(4, "0")}`;
        const segSha = sha256Hex(`tomb:${streamId}`);
        writeHeadFast({
          projectId,
          streamType: "run",
          streamId,
          seq: 2,
          previousDigest: "GENESIS",
          fenceEpoch: 1,
          dedupeKey: `dk:${streamId}`,
          status: "tombstone",
          expiresAtMs: null,
          segmentKey: `ns/${shardOf(segSha)}/${segSha}.seg`,
          segmentSha256: segSha,
          payloadSha256: segSha,
          payloadBytes: 64,
          updatedAtMs: nowMs,
        });
      }

      for (let i = 0; i < EXPIRED; i++) {
        const streamId = `exp_${String(i).padStart(4, "0")}`;
        const segSha = sha256Hex(`exp:${streamId}`);
        writeHeadFast({
          projectId,
          streamType: "run",
          streamId,
          seq: 1,
          previousDigest: "GENESIS",
          fenceEpoch: 1,
          dedupeKey: `dk:${streamId}`,
          status: "committed",
          expiresAtMs: nowMs - 60_000,
          segmentKey: `ns/${shardOf(segSha)}/${segSha}.seg`,
          segmentSha256: segSha,
          payloadSha256: segSha,
          payloadBytes: 256,
          updatedAtMs: nowMs,
        });
      }
    } else {
      // Alt B: 100 chained immutable manifest segments of 1,000 active runs each + 10 segments of 100 tombstones/expired.
      const tailDeltas: ManifestDeltaRef[] = [];
      let prevDigest = "GENESIS";
      let mSeq = 0;

      const appendManifestBatch = (entries: CommittedRecord[]) => {
        mSeq++;
        const delta: ManifestDeltaSegment = {
          schema: "belljar.p07.mdelta.v1",
          publisherEpoch: 1,
          manifestSeq: mSeq,
          previousDigest: prevDigest,
          entries,
          createdAtMs: nowMs,
        };
        const raw = Buffer.from(JSON.stringify(delta), "utf8");
        const sha = sha256Hex(raw);
        const relKey = `deltas/e1-s${String(mSeq).padStart(8, "0")}-${sha.slice(0, 12)}.json`;
        writeFileSync(join(store.manifestsDir, relKey), raw);
        tailDeltas.push({ seq: mSeq, key: relKey, sha256: sha, previousDigest: prevDigest });
        prevDigest = sha;
        return `manifests/${relKey}`;
      };

      const batchSize = 1000;
      for (let b = 0; b < ACTIVE_RUNS / batchSize; b++) {
        const batch: CommittedRecord[] = [];
        for (let j = 0; j < batchSize; j++) {
          const i = b * batchSize + j;
          const streamId = `run_${String(i).padStart(6, "0")}`;
          const payloadSha = sha256Hex(`payload:${streamId}`);
          const segSha = sha256Hex(`seg:${streamId}`);
          oracleHash.update(`${streamId}:${payloadSha}\n`);
          batch.push({
            projectId,
            streamType: "run",
            streamId,
            seq: 1,
            previousDigest: "GENESIS",
            fenceEpoch: 1,
            dedupeKey: `dk:${streamId}`,
            status: "committed",
            expiresAtMs: null,
            segmentKey: `ns/${shardOf(segSha)}/${segSha}.seg`,
            segmentSha256: segSha,
            payloadSha256: payloadSha,
            payloadBytes: 4096,
            updatedAtMs: nowMs,
          });
        }
        const rel = appendManifestBatch(batch);
        if (b < 2) httpSamplePaths.push(rel); // 2 segments = 2,000 runs!
      }

      // 5 batches x 100 tombstones + 5 batches x 100 expired runs.
      for (let b = 0; b < 5; b++) {
        const batch: CommittedRecord[] = [];
        for (let j = 0; j < 100; j++) {
          const i = b * 100 + j;
          const streamId = `tomb_${String(i).padStart(4, "0")}`;
          const segSha = sha256Hex(`tomb:${streamId}`);
          batch.push({
            projectId,
            streamType: "run",
            streamId,
            seq: 2,
            previousDigest: "GENESIS",
            fenceEpoch: 1,
            dedupeKey: `dk:${streamId}`,
            status: "tombstone",
            expiresAtMs: null,
            segmentKey: `ns/${shardOf(segSha)}/${segSha}.seg`,
            segmentSha256: segSha,
            payloadSha256: segSha,
            payloadBytes: 64,
            updatedAtMs: nowMs,
          });
        }
        appendManifestBatch(batch);
      }

      for (let b = 0; b < 5; b++) {
        const batch: CommittedRecord[] = [];
        for (let j = 0; j < 100; j++) {
          const i = b * 100 + j;
          const streamId = `exp_${String(i).padStart(4, "0")}`;
          const segSha = sha256Hex(`exp:${streamId}`);
          batch.push({
            projectId,
            streamType: "run",
            streamId,
            seq: 1,
            previousDigest: "GENESIS",
            fenceEpoch: 1,
            dedupeKey: `dk:${streamId}`,
            status: "committed",
            expiresAtMs: nowMs - 60_000,
            segmentKey: `ns/${shardOf(segSha)}/${segSha}.seg`,
            segmentSha256: segSha,
            payloadSha256: segSha,
            payloadBytes: 256,
            updatedAtMs: nowMs,
          });
        }
        appendManifestBatch(batch);
      }

      const mHead: ManifestHead = {
        schema: "belljar.p07.mhead.v1",
        publisherEpoch: 1,
        manifestSeq: mSeq,
        checkpointKey: null,
        checkpointSha256: null,
        checkpointCoveredSeq: 0,
        tailDeltas,
        latestDeltaDigest: prevDigest,
        updatedAtMs: nowMs,
      };
      atomicWriteDurable(store.manifestsDir, store.manifestHeadPath(), JSON.stringify(mHead), true);
    }

    const expectedAggregateDigest = oracleHash.digest("hex");

    // Measure full 100,000-run catalog rebuild from committed bytes with zero pre-existing SQLite DB!
    deleteCatalogCompletely(dbPath);
    const rebuilt = rebuildCatalogFromBlobStore({
      mode,
      blobDir,
      dbPath,
      masterKey,
      nowMs,
      verifyPayloads: false, // Catalog rebuild indexes verified heads/manifests; payload bytes are verified on read/restore.
    });

    const activeRows = rebuilt.catalog.listAllActive();
    rebuilt.catalog.close();

    const actualHash = createHash("sha256");
    let orphansPromoted = 0;
    for (const r of activeRows) {
      if (!r.streamId.startsWith("run_")) {
        orphansPromoted++;
      } else {
        actualHash.update(`${r.streamId}:${r.payloadSha256}\n`);
      }
    }
    const actualAggregateDigest = actualHash.digest("hex");

    // Measure local-HTTP object-store GET scaling for 2,000 runs (2,000 GETs in Alt A vs 2 GETs in Alt B).
    const httpProbe = await runHttpMetadataFetchProbe(blobDir, httpSamplePaths, 32);
    const httpExtrapolated100kSec = (httpProbe.durationMs / 1000) * (ACTIVE_RUNS / 2000);

    const rebuildWallSec = rebuilt.stats.durationMs / 1000;
    return {
      mode,
      activeRunsSeeded: ACTIVE_RUNS,
      tombstonesSeeded: TOMBSTONES,
      expiredSeeded: EXPIRED,
      orphanBlobsSeeded: ORPHANS,
      activeRunsRebuilt: activeRows.length,
      tombstonesFiltered: rebuilt.stats.tombstonesFiltered,
      expiredFiltered: rebuilt.stats.expiredFiltered,
      orphansPromoted,
      aggregateDigestMatch:
        actualAggregateDigest === expectedAggregateDigest && activeRows.length === ACTIVE_RUNS,
      rebuildWallSec: r3(rebuildWallSec),
      runsPerSec: r2(ACTIVE_RUNS / rebuildWallSec),
      headsOrManifestSegmentsRead:
        mode === "conditional-heads" ? rebuilt.stats.headsScanned : rebuilt.stats.manifestSegmentsScanned,
      httpSampleRuns: 2000,
      httpSampleRequests: httpProbe.requests,
      httpSampleMs: r2(httpProbe.durationMs),
      httpExtrapolated100kSec: r3(httpExtrapolated100kSec),
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

// ============================================================================
// Main Runner & Verdict Evaluator
// ============================================================================

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
  const cutsIdx = args.indexOf("--cuts-per-boundary");
  const cutsPerBoundary = cutsIdx >= 0 ? Number(args[cutsIdx + 1]) : 25; // 25 x 4 = 100 cuts per arm

  const t0 = performance.now();
  const loadBefore = loadavg().map((v) => r2(v));
  const workDir = mkdtempSync(join(tmpdir(), "belljar-p07-"));

  try {
    const arms: readonly StoreMode[] = ["conditional-heads", "fenced-manifest"];
    const armReports: Record<string, unknown> = {};

    for (const arm of arms) {
      const crashCuts = await runCrashCutSuite(arm, workDir, cutsPerBoundary);
      const dbUnavailable = await runDbUnavailableSuite(arm, workDir);
      const diskFull = await runDiskFullSuite(arm, workDir);
      const backupRestore = await runBackupAndRestoreSuite(arm, workDir);
      const rebuild100k = await run100kRebuildSuite(arm, workDir);

      const pass =
        crashCuts.totalSigkillCuts >= 100 &&
        crashCuts.lostAcknowledgedObjects === 0 &&
        crashCuts.partialSuccessesOrOrphanPromotions === 0 &&
        crashCuts.tombstoneResurrections === 0 &&
        crashCuts.expiredResurrections === 0 &&
        crashCuts.offNodeDigestMatchPct === 100 &&
        crashCuts.fileUpDownMatches === 5 &&
        crashCuts.survivingWorkerPids === 0 &&
        dbUnavailable.typed503Pct === 100 &&
        dbUnavailable.orphanBlobsWrittenDuringOutage === 0 &&
        dbUnavailable.directReadsSucceededDuringOutage === dbUnavailable.directReadsTotal &&
        dbUnavailable.staleEpochRejected412 &&
        diskFull.supported &&
        diskFull.blobEnospcTyped503 &&
        diskFull.headEnospcTyped503 &&
        diskFull.blobEnospcLeftoverTmpFiles === 0 &&
        diskFull.baselineRecoveredAfterDeleteDb === diskFull.baselineExpected &&
        diskFull.orphanPromotionsAfterFreeAndRebuild === 0 &&
        backupRestore.backupWallSec <= 60 &&
        backupRestore.writePauseMaxMs <= 100 &&
        backupRestore.concurrentWriteErrors === 0 &&
        backupRestore.restoreWallSec <= 300 &&
        backupRestore.restoredDigestMismatches === 0 &&
        rebuild100k.rebuildWallSec <= 900 &&
        rebuild100k.aggregateDigestMatch &&
        rebuild100k.orphansPromoted === 0 &&
        rebuild100k.tombstonesFiltered === 500 &&
        rebuild100k.expiredFiltered === 500;

      armReports[arm] = {
        verdict: pass ? "PASS" : "FAIL",
        crashCuts,
        dbUnavailable,
        diskFull,
        backupRestore,
        rebuild100k,
      };
    }

    // Negative control proves our oracle & rebuild checks catch lost acks & orphan promotions!
    const negControl = await runCrashCutSuite("negative-control", workDir, 10);
    const negFailedAsExpected =
      negControl.lostAcknowledgedObjects > 0 && negControl.partialSuccessesOrOrphanPromotions > 0;

    const loadAfter = loadavg().map((v) => r2(v));
    const report = {
      probe: "P07",
      timestamp: new Date().toISOString(),
      durationSec: r2((performance.now() - t0) / 1000),
      host: {
        platform: platform(),
        arch: arch(),
        release: release(),
        cpuCount: cpus().length,
        totalMemGiB: r2(totalmem() / (1024 * 1024 * 1024)),
        bunVersion: Bun.version,
      },
      loadAvgBefore: loadBefore,
      loadAvgAfter: loadAfter,
      arms: armReports,
      negativeControl: {
        verdict: negFailedAsExpected ? "FAIL (expected)" : "UNEXPECTED_PASS",
        crashCuts: negControl,
      },
    };

    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (outPath) {
      writeFileSync(outPath, json, "utf8");
    }
    process.stdout.write(json);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await main();
}
