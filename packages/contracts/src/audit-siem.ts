// SPDX-License-Identifier: Apache-2.0
// Audit export to an artifact store, batched signed SIEM delivery, and the AuditService that owns both.
import { createHash, randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import { gzipSync } from "node:zlib";
import { ArtifactConflictError, type ArtifactStore } from "./artifact-types.ts";
import { MemoryAuditStore } from "./audit-store.ts";
import {
  type AuditEvent,
  type AuditEventInput,
  type AuditExportManifest,
  type AuditExportReply,
  type AuditExportRequest,
  type AuditQuery,
  type AuditQueryPage,
  type AuditStore,
  auditExportArchiveKey,
  auditExportManifestKey,
  auditWatermarkKey,
  decodeAuditExportManifest,
} from "./audit-types.ts";
import { deliverSignedWebhook, type ResolvedWebhookTarget, resolveSafeWebhookTarget } from "./webhooks.ts";

const log = debuglog("belljar");
const SIEM_TARGET_TTL_MS = 5 * 60 * 1000;
const SIEM_CLOSE_DEADLINE_MS = 5_000;
const MAX_PENDING_WRITES = 10_000;

async function putImmutable(
  store: ArtifactStore,
  key: string,
  body: Uint8Array,
  contentType: string,
  expectedSha256: string,
): Promise<void> {
  try {
    await store.put(key, body, { contentType, ifNoneMatch: "*" });
  } catch (error) {
    if (error instanceof ArtifactConflictError) {
      const existing = await store.head(key);
      if (existing?.sha256 === expectedSha256) return;
    }
    throw error;
  }
}

/** Writes `<key>.jsonl.gz` and `<key>.manifest.json` for one contiguous range; no-op when the range is empty. */
export async function exportAuditLogsToArtifactStore(options: {
  nodeId: string;
  store: AuditStore;
  artifactStore: ArtifactStore;
  request?: AuditExportRequest;
  nowMs?: number;
}): Promise<AuditExportReply> {
  const events = await options.store.exportRange(options.request ?? {});
  const first = events[0];
  const last = events.at(-1);
  if (!first || !last) return { exported: false, count: 0 };
  const nowMs = options.nowMs ?? Date.now();
  const archive = gzipSync(Buffer.from(events.map((e) => `${JSON.stringify(e)}\n`).join("")));
  const archiveSha256 = createHash("sha256").update(archive).digest("hex");
  const archiveKey = auditExportArchiveKey(nowMs, options.nodeId, first.seq, last.seq, last.hash);
  const manifestKey = auditExportManifestKey(nowMs, options.nodeId, first.seq, last.seq, last.hash);
  const manifest: AuditExportManifest = {
    version: 1,
    nodeId: options.nodeId,
    exportedAtMs: nowMs,
    fromSeq: first.seq,
    toSeq: last.seq,
    count: events.length,
    firstPrevHash: first.prevHash,
    firstHash: first.hash,
    lastHash: last.hash,
    archiveKey,
    archiveSha256,
    archiveBytes: archive.byteLength,
    compression: "gzip",
    format: "jsonl",
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifest));
  await putImmutable(options.artifactStore, archiveKey, archive, "application/gzip", archiveSha256);
  let storedManifest = manifest;
  try {
    await options.artifactStore.put(manifestKey, manifestBytes, {
      contentType: "application/json",
      ifNoneMatch: "*",
    });
  } catch (error) {
    if (error instanceof ArtifactConflictError) {
      const existingObj = await options.artifactStore.get(manifestKey);
      let existing: AuditExportManifest | null = null;
      if (existingObj) {
        try {
          existing = decodeAuditExportManifest(JSON.parse(new TextDecoder().decode(existingObj.body)));
        } catch (parseErr) {
          log(`audit: corrupt existing manifest at ${manifestKey}: ${String(parseErr)}`);
        }
      }
      if (
        existing &&
        existing.archiveKey === manifest.archiveKey &&
        existing.archiveSha256 === manifest.archiveSha256 &&
        existing.firstHash === manifest.firstHash &&
        existing.lastHash === manifest.lastHash
      ) {
        storedManifest = existing;
      } else {
        throw error;
      }
    } else {
      throw error;
    }
  }
  return { exported: true, count: events.length, manifest: storedManifest };
}

export interface SiemWebhookConfig {
  readonly nodeId: string;
  readonly url: string;
  readonly secret: string;
  readonly allowLoopback?: boolean;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly flushIntervalMs?: number;
  readonly maxQueuedEvents?: number;
  readonly fetch?: typeof globalThis.fetch;
}

const positive = (raw: number | undefined, fallback: number) =>
  raw !== undefined && Number.isInteger(raw) && raw > 0 ? raw : fallback;

/**
 * Batches audit events to one SIEM endpoint, signed like Belljar webhooks (`x-belljar-signature-256`).
 * The URL resolves once through the webhook SSRF guard and every batch dials the pinned address.
 * Sends are sequential, so batches arrive in `seq` order; a full queue drops its oldest events.
 */
export class SiemWebhookDispatcher {
  private readonly queue: AuditEvent[] = [];
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueued: number;
  private readonly cancellation = new AbortController();
  private cachedTarget: { target: ResolvedWebhookTarget; expiresAtMs: number } | undefined;
  private resolvingTarget: Promise<ResolvedWebhookTarget | undefined> | undefined;
  private sending: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private inFlight = 0;
  private closed = false;
  deliveredBatches = 0;
  deliveredEvents = 0;
  failedBatches = 0;
  droppedEvents = 0;

  constructor(private readonly config: SiemWebhookConfig) {
    if (config.secret.length < 16) throw new TypeError("siem_secret_too_short");
    this.batchSize = Math.min(positive(config.batchSize, 50), 1000);
    this.flushIntervalMs = positive(config.flushIntervalMs, 1000);
    this.maxQueued = positive(config.maxQueuedEvents, 10_000);
  }

  get outstanding(): number {
    return this.queue.length + this.inFlight;
  }

  private async resolveTarget(): Promise<ResolvedWebhookTarget | undefined> {
    if (this.cachedTarget && Date.now() < this.cachedTarget.expiresAtMs) return this.cachedTarget.target;
    this.resolvingTarget ??= resolveSafeWebhookTarget(this.config.url, this.config.allowLoopback === true)
      .then((resolved) => {
        if (resolved) this.cachedTarget = { target: resolved, expiresAtMs: Date.now() + SIEM_TARGET_TTL_MS };
        else this.cachedTarget = undefined;
        return resolved;
      })
      .catch((error: unknown) => {
        log(`audit: siem destination resolution failed: ${error}`);
        this.cachedTarget = undefined;
        return undefined;
      })
      .finally(() => {
        this.resolvingTarget = undefined;
      });
    return this.resolvingTarget;
  }

  /** Resolves and pins the destination; `false` when the SSRF guard refuses it or DNS fails. */
  async validate(): Promise<boolean> {
    return (await this.resolveTarget()) !== undefined;
  }

  enqueue(event: AuditEvent): void {
    if (this.closed) {
      this.droppedEvents += 1;
      return;
    }
    this.queue.push(event);
    if (this.queue.length > this.maxQueued) {
      this.droppedEvents += this.queue.length - this.maxQueued;
      this.queue.splice(0, this.queue.length - this.maxQueued);
    }
    if (this.queue.length >= this.batchSize) void this.kick();
    else if (!this.timer && !this.sending) {
      this.timer = setTimeout(() => {
        this.timer = undefined;
        void this.kick();
      }, this.flushIntervalMs);
      this.timer.unref?.();
    }
  }

  /** Sends everything queued, including events enqueued while flushing. */
  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    while (this.queue.length || this.sending) await this.kick();
  }

  async close(deadlineMs = SIEM_CLOSE_DEADLINE_MS): Promise<void> {
    this.closed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const bounded = Promise.race([
      this.flush(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, deadlineMs));
        timer.unref?.();
      }),
    ]);
    try {
      await bounded;
    } finally {
      clearTimeout(timer);
    }
    this.cancellation.abort();
    if (this.queue.length) {
      this.droppedEvents += this.queue.length;
      this.queue.length = 0;
    }
    await this.sending;
  }

  private kick(): Promise<void> {
    this.sending ??= this.drain().finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  private async drain(): Promise<void> {
    while (this.queue.length && !this.cancellation.signal.aborted) {
      const batch = this.queue.splice(0, this.batchSize);
      this.inFlight = batch.length;
      await this.send(batch);
      this.inFlight = 0;
    }
  }

  private async send(events: AuditEvent[]): Promise<void> {
    const target = await this.resolveTarget();
    if (!target) {
      this.failedBatches += 1;
      log("audit: siem destination refused by the SSRF guard");
      return;
    }
    const batchId = randomUUID();
    const body = JSON.stringify({
      schema: "belljar.audit.v1",
      batchId,
      nodeId: this.config.nodeId,
      sentAtMs: Date.now(),
      events,
    });
    try {
      await deliverSignedWebhook({
        target,
        secret: this.config.secret,
        body,
        event: "audit.batch",
        deliveryId: batchId,
        timeoutMs: positive(this.config.timeoutMs, 5000),
        signal: this.cancellation.signal,
        ...(this.config.fetch ? { fetch: this.config.fetch } : {}),
      });
      if (this.cancellation.signal.aborted) return;
      this.deliveredBatches += 1;
      this.deliveredEvents += events.length;
    } catch (error) {
      if (this.cancellation.signal.aborted) return;
      this.cachedTarget = undefined;
      this.failedBatches += 1;
      log(`audit: siem batch ${batchId} failed: ${error}`);
    }
  }
}

export interface AuditServiceOptions {
  readonly nodeId: string;
  readonly store?: AuditStore;
  /** Close `store` on `close()`. Default: true only for the built-in memory store. */
  readonly ownsStore?: boolean;
  readonly artifactStore?: ArtifactStore;
  readonly siem?: SiemWebhookConfig | SiemWebhookDispatcher;
  /** Scheduled incremental export to `artifactStore` (needs one); the timer is unref'd. */
  readonly exportIntervalMs?: number;
}
export type AuditRecordInput = Omit<AuditEventInput, "nodeId"> & { nodeId?: string };

interface Watermark {
  readonly version: 1;
  readonly nodeId: string;
  readonly lastSeq: number;
  readonly updatedAtMs: number;
}

/** Single audit owner per node: ordered appends, SIEM fan-out, on-demand and scheduled export. */
export class AuditService {
  readonly nodeId: string;
  readonly store: AuditStore;
  readonly siem: SiemWebhookDispatcher | undefined;
  private readonly artifactStore: ArtifactStore | undefined;
  private readonly ownsStore: boolean;
  private readonly pending = new Set<Promise<unknown>>();
  private tail: Promise<unknown> = Promise.resolve();
  private exportTail: Promise<unknown> = Promise.resolve();
  private readonly interval: ReturnType<typeof setInterval> | undefined;
  private closed = false;
  writeErrors = 0;
  exportErrors = 0;

  constructor(options: AuditServiceOptions) {
    this.nodeId = options.nodeId;
    this.store = options.store ?? new MemoryAuditStore();
    this.ownsStore = options.ownsStore ?? options.store === undefined;
    this.artifactStore = options.artifactStore;
    const siem = options.siem;
    this.siem = siem instanceof SiemWebhookDispatcher || !siem ? siem : new SiemWebhookDispatcher(siem);
    if (options.exportIntervalMs !== undefined) {
      if (!this.artifactStore) throw new TypeError("audit_export_interval_requires_artifact_store");
      this.interval = setInterval(
        () => void this.scheduledExport(),
        positive(options.exportIntervalMs, 60_000),
      );
      this.interval.unref?.();
    }
  }

  get hasArtifactStore(): boolean {
    return this.artifactStore !== undefined;
  }

  /** Appends in call order. Never rejects: a store failure is logged, counted and resolves `null`. */
  record(input: AuditRecordInput): Promise<AuditEvent | null> {
    if (this.closed || this.pending.size >= MAX_PENDING_WRITES) {
      this.writeErrors += 1;
      return Promise.resolve(null);
    }
    const run = this.tail
      .then(() => this.store.append({ ...input, nodeId: input.nodeId ?? this.nodeId }))
      .then(
        (event) => {
          this.siem?.enqueue(event);
          return event;
        },
        (error: unknown) => {
          this.writeErrors += 1;
          log(`audit: append ${input.event} failed: ${error}`);
          return null;
        },
      );
    this.tail = run;
    this.pending.add(run);
    void run.finally(() => this.pending.delete(run));
    return run;
  }

  /** Fire-and-forget `record`; `flush()` still waits for it. */
  recordAsync(input: AuditRecordInput): void {
    void this.record(input);
  }

  query(query: AuditQuery): Promise<AuditQueryPage> {
    return this.store.query(query);
  }

  /** Exports after pending appends land, then records `audit.exported`. Throws without an artifact store. */
  exportNow(request: AuditExportRequest = {}): Promise<AuditExportReply> {
    const run = this.exportTail.then(() => this.exportOnce(request));
    this.exportTail = run.catch((e: unknown) => log(`audit: export failed: ${e}`));
    return run;
  }

  private async exportOnce(request: AuditExportRequest): Promise<AuditExportReply> {
    const artifactStore = this.artifactStore;
    if (!artifactStore) throw new Error("artifact_store_unavailable");
    await Promise.all(this.pending);
    const reply = await exportAuditLogsToArtifactStore({
      nodeId: this.nodeId,
      store: this.store,
      artifactStore,
      request,
    });
    if (reply.exported) {
      const { fromSeq, toSeq, count, archiveKey, archiveSha256 } = reply.manifest;
      await this.record({
        event: "audit.exported",
        principalId: null,
        outcome: "ok",
        resourceId: archiveKey,
        meta: { fromSeq, toSeq, count, archiveSha256 },
      });
    }
    return reply;
  }

  private async readWatermark(artifactStore: ArtifactStore): Promise<number> {
    const found = await artifactStore.get(auditWatermarkKey(this.nodeId));
    if (!found) return 0;
    const parsed = JSON.parse(new TextDecoder().decode(found.body)) as Partial<Watermark>;
    if (!Number.isSafeInteger(parsed.lastSeq) || Number(parsed.lastSeq) < 0)
      throw new Error("corrupt_watermark");
    return Number(parsed.lastSeq);
  }

  /** One scheduled step: serialized on `exportTail`, exports `(watermark, latest]` unless only prior exports exist. */
  scheduledExport(): Promise<AuditExportReply | undefined> {
    if (!this.artifactStore || this.closed) return Promise.resolve(undefined);
    const run = this.exportTail.then(() => this.scheduledExportOnce());
    this.exportTail = run.catch((e: unknown) => log(`audit: scheduled export failed: ${e}`));
    return run;
  }

  private async scheduledExportOnce(): Promise<AuditExportReply | undefined> {
    const artifactStore = this.artifactStore;
    if (!artifactStore || this.closed) return undefined;
    try {
      const fromSeq = (await this.readWatermark(artifactStore)) + 1;
      const peek = await this.store.exportRange({ fromSeq, maxEvents: 8 });
      if (peek.length < 8 && peek.every((e) => e.event === "audit.exported")) {
        return { exported: false, count: 0 };
      }
      const reply = await this.exportOnce({ fromSeq });
      if (reply.exported) {
        const mark: Watermark = {
          version: 1,
          nodeId: this.nodeId,
          lastSeq: reply.manifest.toSeq,
          updatedAtMs: Date.now(),
        };
        await artifactStore.put(auditWatermarkKey(this.nodeId), Buffer.from(JSON.stringify(mark)), {
          contentType: "application/json",
        });
      }
      return reply;
    } catch (error) {
      this.exportErrors += 1;
      log(`audit: scheduled export failed: ${error}`);
      return undefined;
    }
  }

  /** Waits for every in-flight append, export and SIEM batch. */
  async flush(): Promise<void> {
    while (this.pending.size) await Promise.all(this.pending);
    await this.exportTail;
    await this.siem?.flush();
  }

  async close(): Promise<void> {
    clearInterval(this.interval);
    await this.exportTail;
    this.closed = true;
    while (this.pending.size) await Promise.all(this.pending);
    await this.siem?.close();
    if (this.ownsStore) await this.store.close();
  }
}
