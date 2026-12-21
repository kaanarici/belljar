// SPDX-License-Identifier: Apache-2.0
// Audit export to an artifact store, batched signed SIEM delivery, and the AuditService that owns both.
import { createHash, randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import { gzipSync } from "node:zlib";
import type { ArtifactStore } from "./artifact-types.ts";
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
} from "./audit-types.ts";
import { deliverSignedWebhook, type ResolvedWebhookTarget, resolveSafeWebhookTarget } from "./webhooks.ts";

const log = debuglog("belljar");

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
  const archiveKey = auditExportArchiveKey(nowMs, options.nodeId, first.seq, last.seq);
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
    archiveSha256: createHash("sha256").update(archive).digest("hex"),
    archiveBytes: archive.byteLength,
    compression: "gzip",
    format: "jsonl",
  };
  await options.artifactStore.put(archiveKey, archive, { contentType: "application/gzip" });
  await options.artifactStore.put(
    auditExportManifestKey(nowMs, options.nodeId, first.seq, last.seq),
    Buffer.from(JSON.stringify(manifest)),
    { contentType: "application/json" },
  );
  return { exported: true, count: events.length, manifest };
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
  private target: Promise<ResolvedWebhookTarget | undefined> | undefined;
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

  /** Resolves and pins the destination; `false` when the SSRF guard refuses it or DNS fails. */
  async validate(): Promise<boolean> {
    this.target ??= resolveSafeWebhookTarget(this.config.url, this.config.allowLoopback === true).catch(
      (error: unknown) => {
        log(`audit: siem destination resolution failed: ${error}`);
        return undefined;
      },
    );
    return (await this.target) !== undefined;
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

  async close(): Promise<void> {
    this.closed = true;
    await this.flush();
    this.cancellation.abort();
  }

  private kick(): Promise<void> {
    this.sending ??= this.drain().finally(() => {
      this.sending = undefined;
    });
    return this.sending;
  }

  private async drain(): Promise<void> {
    while (this.queue.length) {
      const batch = this.queue.splice(0, this.batchSize);
      this.inFlight = batch.length;
      await this.send(batch);
      this.inFlight = 0;
    }
  }

  private async send(events: AuditEvent[]): Promise<void> {
    if (!(await this.validate())) {
      this.failedBatches += 1;
      log("audit: siem destination refused by the SSRF guard");
      return;
    }
    const target = await this.target;
    if (!target) return;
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
      this.deliveredBatches += 1;
      this.deliveredEvents += events.length;
    } catch (error) {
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

  /** One scheduled step: exports `(watermark, latest]` unless it holds only earlier `audit.exported` records. */
  async scheduledExport(): Promise<AuditExportReply | undefined> {
    const artifactStore = this.artifactStore;
    if (!artifactStore) return undefined;
    try {
      const fromSeq = (await this.readWatermark(artifactStore)) + 1;
      const peek = await this.store.exportRange({ fromSeq, maxEvents: 8 });
      if (peek.length < 8 && peek.every((e) => e.event === "audit.exported")) {
        return { exported: false, count: 0 };
      }
      const reply = await this.exportNow({ fromSeq });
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
    await this.flush();
    await this.siem?.close();
    if (this.ownsStore) await this.store.close();
  }
}
