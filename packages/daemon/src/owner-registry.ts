// SPDX-License-Identifier: Apache-2.0
// The agent's view of its session owners: adoption from records on disk, spawning, lookup by lease and create
// key, and tombstones that let a later agent answer for a session that is gone.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync, statSync } from "node:fs";
import { join } from "node:path";
import type { LeaseSummaryV1, RetirementReceipt } from "@belljar/contracts";
import { registerOwnerDirectory } from "./lease-directory.ts";
import { DaemonHttpError } from "./ops.ts";
import {
  type OwnerRecord,
  type ProcessProbe,
  type ProcessStart,
  pidExists,
  readOwnerRecords,
  readProcessStart,
  readTombstone,
  readTombstones,
  removeOwnerFiles,
  TicketRoutes,
  type Tombstone,
  TombstoneIndex,
  writeTombstone,
} from "./owner-process.ts";
import { type ControlClient, connectControl, type WireMsg } from "./owner-wire.ts";
import type { LoginPlace } from "./profile-dir.ts";
import type { DaemonWebhooks } from "./webhooks.ts";

const OWNER_BOOT_MS = 15_000;
const HELLO_MS = 2_000;
const BELL_EVENTS = new Set(["handoff.paused", "handoff.resumed", "recording.ready"]);

export type Debug = (event: string, extra?: Record<string, unknown>) => void;

export function agentDebug(dir: string): Debug {
  if (!process.env.BELLJAR_AGENT_DEBUG) return () => {};
  return (event, extra = {}) =>
    appendFileSync(
      join(dir, "agent.log"),
      `${JSON.stringify({ t: Date.now(), pid: process.pid, event, ...extra })}\n`,
    );
}

export interface Owner {
  slot: string;
  record: OwnerRecord;
  client: ControlClient;
  tickets: TicketRoutes;
  ended: boolean;
  list(principalId: string): Promise<LeaseSummaryV1[]>;
}

/** An owner that accepted the connection but never answered: alive, so neither adopted nor lost. */
class OwnerSilent extends Error {}

/** Asks a control peer for its copy of the public listener. */
export function askListener(peer: ControlClient): { fd: number; origin: string } | null {
  peer.post({ t: "listener" });
  for (const { msg, fds } of peer.ch.read(3_000)) {
    if (msg.t === "listener" && fds[0] !== undefined) return { fd: fds[0], origin: String(msg.origin) };
  }
  return null;
}

// Start times are whole seconds at best. A process born after the record cannot be its owner; older records
// predate startedAtMs, so use their last write as an upper bound. A live pid whose identity cannot be read is
// kept: wrongly burying a live session deletes its sockets, while a dead one is still caught by kill(pid, 0).
export async function sameProcess(dir: string, record: OwnerRecord, probe: ProcessProbe): Promise<boolean> {
  const { pid, slot } = record;
  if (!Number.isSafeInteger(pid) || pid <= 0 || !pidExists(pid)) return false;
  const stamp = record.startedAtMs ?? statSync(join(dir, `${slot}.json`), { throwIfNoEntry: false })?.mtimeMs;
  if (!stamp) return false;
  const start = await probe(pid).catch((): ProcessStart => "unknown");
  if (start === "unknown") return true;
  if (start === "gone" || start.zombie) return false;
  return start.startedMs <= stamp + 1000 && (!record.startedAtMs || start.startedMs >= stamp - OWNER_BOOT_MS);
}

export class OwnerRegistry {
  private scanning?: Promise<number>;
  private nextScan = 0;
  private readonly starting = new Set<string>();
  private readonly unreachable = new Map<string, OwnerRecord>();
  /** Bumped when a slot is adopted or finalized, so a probe started earlier cannot act on stale state. */
  private readonly generations = new Map<string, number>();
  private readonly owners = new Map<string, Owner>();
  private readonly byLease = new Map<string, Owner>();
  private readonly byKey = new Map<string, Owner>();
  private readonly pendingKeys = new Map<string, Promise<Owner>>();
  /** Leases whose owner is gone, with why; persisted as tombstones so a successor answers the same. */
  private readonly goneLeases: TombstoneIndex;
  private readonly endedKeys: TombstoneIndex;
  webhooks?: DaemonWebhooks;
  private stopDeadline?: number;
  spawning = 0;
  /** Set while `daemon stop` ends owners, so their exits are not recorded as lost sessions. */
  stopping = false;

  constructor(
    private readonly dir: string,
    private readonly debug: Debug,
    private readonly spawnArgs: {
      command: readonly string[];
      env: Record<string, string | undefined>;
      logins?: LoginPlace | undefined;
    },
    readonly maxOwners: number,
    private readonly probe: ProcessProbe = readProcessStart,
  ) {
    this.goneLeases = new TombstoneIndex(dir, "leaseId");
    this.endedKeys = new TombstoneIndex(dir, "createKey");
    for (const t of readTombstones(dir)) this.bury(t);
    registerOwnerDirectory(dir, async (principalId, matches) => {
      const live = this.all().filter(
        ({ record }) => !record.retired && record.principalId === principalId && matches(record.labels ?? {}),
      );
      return (await Promise.all(live.map((owner) => owner.list(principalId)))).flat();
    });
  }

  get active(): number {
    let count = 0;
    for (const { record } of this.owners.values()) if (record.leaseId && !record.retired) count++;
    for (const record of this.unreachable.values()) if (record.leaseId && !record.retired) count++;
    return count;
  }

  get size(): number {
    return this.owners.size;
  }

  get occupied(): number {
    let count = this.spawning;
    for (const rec of this.unreachable.values()) if (!rec.retired) count += 1;
    for (const owner of this.owners.values()) if (!owner.record.retired) count += 1;
    return count;
  }

  get atCapacity(): boolean {
    const active = this.occupied;
    const retired = this.size + this.unreachable.size + this.spawning - active;
    return active >= this.maxOwners || retired >= this.maxOwners;
  }

  all(): Owner[] {
    return [...this.owners.values()];
  }
  gone(leaseId: string): Tombstone["reason"] | undefined {
    return this.goneLeases.get(leaseId)?.reason;
  }
  endReason(leaseId: string): RetirementReceipt["reason"] | undefined {
    return this.goneLeases.get(leaseId)?.retirement?.reason;
  }
  hasReceipt(leaseId: string): boolean {
    return Boolean(this.goneLeases.get(leaseId)?.retirement);
  }

  terminal(leaseId: string, principalId?: string) {
    const record = this.goneLeases.get(leaseId);
    if (!record?.retirement || record.reason !== "ended") return;
    if (!principalId || record.principalId !== principalId)
      throw new DaemonHttpError(404, "not_found", "lease_not_found");
    return record.retirement;
  }
  async recover(): Promise<void> {
    if (this.unreachable.size) await this.scan();
  }
  leaseUnavailable(leaseId: string): boolean {
    for (const rec of this.unreachable.values()) if (rec.leaseId === leaseId) return true;
    return false;
  }
  keyUnavailable(key: string): boolean {
    for (const rec of this.unreachable.values()) if (rec.createKey === key) return true;
    return false;
  }
  keyOwner(key: string): Owner | undefined {
    return this.byKey.get(key);
  }
  keyEnded(key: string): boolean {
    return Boolean(this.endedKeys.get(key));
  }
  keyPending(key: string): boolean {
    return this.pendingKeys.has(key);
  }

  /** The listener copy held by a live owner (after the agent that bound it died). */
  async listenerFromOwners(): Promise<{ fd: number; origin: string } | null> {
    for (const rec of readOwnerRecords(this.dir)) {
      try {
        const peer = await connectControl(
          join(this.dir, rec.slot),
          () => {},
          () => {},
        );
        const got = askListener(peer);
        this.debug("ask_owner", { slot: rec.slot, got: Boolean(got) });
        peer.bell.close();
        if (got) return got;
      } catch (error) {
        this.debug("ask_owner_failed", { slot: rec.slot, error: String(error) });
      }
    }
    return null;
  }

  private bury(t: Omit<Tombstone, "atMs">, notify = false): void {
    const entry = { atMs: Date.now(), ...t };
    const { leaseId, principalId } = entry;
    if (notify && leaseId && principalId && !this.gone(leaseId)) {
      const lost = entry.reason === "lost" || entry.lost || entry.retirement?.reason === "engine_crash";
      this.webhooks?.emit(principalId, lost ? "lease.lost" : "lease.ended", leaseId);
    }
    this.goneLeases.remember(entry);
    this.endedKeys.remember(entry);
    this.unreachable.delete(t.slot);
    this.advance(t.slot);
  }

  private generation(slot: string): number {
    return this.generations.get(slot) ?? 0;
  }

  private advance(slot: string): void {
    const next = this.generation(slot) + 1;
    this.generations.delete(slot);
    this.generations.set(slot, next);
    if (this.generations.size > 8192) this.generations.delete(this.generations.keys().next().value as string);
  }

  private forget(owner: Owner, lost: boolean): void {
    if (owner.ended) return;
    owner.ended = true;
    this.owners.delete(owner.slot);
    const { leaseId, createKey } = owner.record;
    if (leaseId) this.byLease.delete(leaseId);
    if (createKey) this.byKey.delete(createKey);
    if (!lost || owner.record.retired) {
      this.finishRecord(owner.record, false);
      return;
    }
    // A failed transport is not a dead session. Reserve its key and capacity while its identity is checked.
    this.unreachable.set(owner.slot, owner.record);
    this.nextScan = 0;
    void sameProcess(this.dir, owner.record, this.probe)
      .then((alive) => {
        if (this.unreachable.get(owner.slot) !== owner.record) return;
        if (!alive) {
          this.finishRecord(owner.record, true);
          return;
        }
        setTimeout(() => {
          if (!this.stopping && this.unreachable.has(owner.slot))
            void this.recover().catch((error) => this.debug("recover_failed", { error: String(error) }));
        }, 300).unref();
      })
      .catch((error) => this.debug("identity_check_failed", { slot: owner.slot, error: String(error) }));
  }

  private finishRecord(record: OwnerRecord, lost: boolean): void {
    // The owner can commit its receipt and exit between a scan/hello and the final bell.
    const final = lost ? readTombstone(this.dir, record.slot) : undefined;
    if (
      final?.reason === "ended" &&
      final.leaseId === record.leaseId &&
      final.createKey === record.createKey
    ) {
      this.bury(final, true);
      removeOwnerFiles(this.dir, record.slot);
      return;
    }
    const reason = lost && !record.retired ? "lost" : "ended";
    const t = { ...record, reason } as const;
    this.bury(t, true);
    if (lost) {
      writeTombstone(this.dir, t);
      removeOwnerFiles(this.dir, record.slot);
    }
  }

  private async connect(slot: string, createKey?: string): Promise<Owner> {
    let owner: Owner | undefined;
    let pending:
      | { id: string; resolve: (rows: LeaseSummaryV1[]) => void; promise: Promise<LeaseSummaryV1[]> }
      | undefined;
    let clean = false;
    let greeting: OwnerRecord | undefined;
    const tickets = new TicketRoutes();
    let hello!: (rec: OwnerRecord | null) => void;
    const helloP = new Promise<OwnerRecord | null>((resolve) => {
      hello = resolve;
    });
    let client: ControlClient | undefined;
    client = await connectControl(
      join(this.dir, slot),
      (msg: WireMsg) => {
        if (msg.t === "hello") {
          greeting = msg as unknown as OwnerRecord;
          hello(greeting);
        } else if (msg.t === "directory" && pending && msg.id === pending.id && Array.isArray(msg.leases)) {
          pending.resolve(msg.leases as LeaseSummaryV1[]);
        } else if (msg.t === "bye") {
          clean = true;
          hello(null);
          if (owner) this.forget(owner, false);
          client?.closeWhenIdle();
        } else if (
          msg.t === "ticket" &&
          typeof msg.hash === "string" &&
          typeof msg.expiresAtMs === "number"
        ) {
          tickets.remember(msg.hash, msg.expiresAtMs);
        } else if (greeting) {
          const rec = greeting;
          if (msg.t === "retired" && !rec.retired) {
            rec.retired = true;
            rec.retirement = msg.retirement as RetirementReceipt | undefined;
            rec.lost = msg.lost === true;
            this.bury({ ...rec, reason: "ended" }, true);
          } else if (msg.t === "lease" && typeof msg.leaseId === "string" && !rec.leaseId) {
            rec.leaseId = msg.leaseId;
            if (typeof msg.principalId === "string") rec.principalId = msg.principalId;
            rec.labels = msg.labels as Record<string, string>;
            if (owner) this.byLease.set(msg.leaseId, owner);
            if (rec.principalId) this.webhooks?.emit(rec.principalId, "lease.created", msg.leaseId);
          } else if (
            msg.t === "handoff" &&
            rec.principalId &&
            rec.leaseId &&
            typeof msg.event === "string" &&
            BELL_EVENTS.has(msg.event)
          ) {
            this.webhooks?.emit(
              rec.principalId,
              msg.event as "handoff.paused" | "handoff.resumed" | "recording.ready",
              rec.leaseId,
            );
          }
        }
      },
      () => {
        pending?.resolve([]);
        if (owner) this.forget(owner, !clean && !this.stopping);
      },
    );
    client.bell.send({ t: "hello", logins: this.spawnArgs.logins, ...(createKey ? { createKey } : {}) });
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), HELLO_MS).unref?.());
    const record = await Promise.race([helloP, timeout]);
    if (!record || clean || client.ch.closed) {
      client.bell.close();
      throw clean ? new Error("owner_exiting") : new OwnerSilent(slot);
    }
    const list = (principalId: string) => {
      if (pending) return pending.promise;
      const id = randomUUID();
      const result = Promise.withResolvers<LeaseSummaryV1[]>();
      const timer = setTimeout(
        () => result.reject(new DaemonHttpError(503, "service_unavailable", "owner_directory_timeout")),
        HELLO_MS,
      );
      const promise = result.promise.finally(() => {
        clearTimeout(timer);
        pending = undefined;
      });
      pending = { id, resolve: result.resolve, promise };
      client.bell.send({ t: "directory", id, principalId });
      return promise;
    };
    owner = { slot, record, client, tickets, ended: false, list };
    if (record.retired) this.bury({ ...record, reason: "ended" }, this.unreachable.has(slot));
    this.unreachable.delete(slot);
    this.advance(slot);
    this.owners.set(slot, owner);
    if (record.leaseId) this.byLease.set(record.leaseId, owner);
    if (record.createKey) this.byKey.set(record.createKey, owner);
    if (this.stopping) this.end(owner);
    return owner;
  }

  /** Coalesce misses. A live but disconnected process still reserves its key and capacity. */
  scan(): Promise<number> {
    if (this.scanning) return this.scanning;
    if (Date.now() < this.nextScan) return Promise.resolve(0);
    this.scanning = this.adoptRecords().finally(() => {
      this.nextScan = Date.now() + 250;
      this.scanning = undefined;
    });
    return this.scanning;
  }

  private async adoptRecords(): Promise<number> {
    let adopted = 0;
    const records = new Map(this.unreachable);
    // During stop, live owners are already draining. Never re-adopt one from a stale disk snapshot.
    if (!this.stopping) for (const rec of readOwnerRecords(this.dir)) records.set(rec.slot, rec);
    // Sampled with the snapshot: a slot adopted or finalized after this point is no longer ours to decide.
    const sampled = new Map(Array.from(records.keys(), (slot) => [slot, this.generation(slot)]));
    const stale = (slot: string) => this.generation(slot) !== sampled.get(slot);
    const adopt = async (rec: OwnerRecord) => {
      if (this.owners.has(rec.slot) || this.starting.has(rec.slot) || stale(rec.slot)) return;
      try {
        await this.connect(rec.slot);
        adopted += 1;
      } catch (error) {
        this.debug("owner_unreachable", { slot: rec.slot, silent: error instanceof OwnerSilent });
        if (stale(rec.slot)) return;
        const alive = error instanceof OwnerSilent || (await sameProcess(this.dir, rec, this.probe));
        if (stale(rec.slot)) return;
        if (alive) this.unreachable.set(rec.slot, rec);
        else this.finishRecord(rec, true);
      }
    };
    if (this.stopping) await Promise.all(Array.from(records.values(), adopt));
    else for (const rec of records.values()) await adopt(rec);
    return adopted;
  }

  async find(leaseId: string): Promise<Owner | undefined> {
    const known = this.byLease.get(leaseId);
    if (known || this.goneLeases.get(leaseId)) return known;
    await this.scan();
    return this.byLease.get(leaseId);
  }

  /** One owner per create key, even when requests with the same key race. */
  create(key: string, origin: string, listenFd: number): Promise<Owner> {
    const pending = this.pendingKeys.get(key);
    if (pending) return pending;
    this.spawning += 1;
    const p = this.spawnOwner(key, origin, listenFd).finally(() => {
      this.spawning -= 1;
      this.pendingKeys.delete(key);
    });
    this.pendingKeys.set(key, p);
    return p;
  }

  private async spawnOwner(createKey: string, origin: string, listenFd: number): Promise<Owner> {
    const slot = randomBytes(4).toString("hex");
    this.starting.add(slot);
    try {
      const log = openSync(join(this.dir, `${slot}.log`), "a", 0o600);
      const [cmd = process.execPath, ...args] = this.spawnArgs.command;
      const child = spawn(
        cmd,
        [...args, "--owner-dir", this.dir, "--owner-slot", slot, "--public-origin", origin],
        {
          detached: true,
          stdio: ["ignore", log, log, listenFd],
          env: this.spawnArgs.env,
        },
      );
      child.unref();
      closeSync(log);
      let exited = false;
      child.once("exit", () => {
        exited = true;
      });
      const deadline = Date.now() + OWNER_BOOT_MS;
      while (Date.now() < deadline && !exited) {
        try {
          return await this.connect(slot, createKey);
        } catch {
          await Bun.sleep(15);
        }
      }
      if (!exited) child.kill("SIGKILL");
      removeOwnerFiles(this.dir, slot);
      throw new Error("owner_start_failed");
    } finally {
      this.starting.delete(slot);
    }
  }

  /** Planned replacement: drop our channels and leave every owner running. */
  detachAll(): void {
    for (const owner of this.owners.values()) {
      owner.ended = true;
      owner.client.bell.close();
    }
  }

  private end(owner: Owner) {
    const graceMs = Math.max(0, (this.stopDeadline ?? 0) - Date.now());
    owner.client.bell.send({ t: "end", graceMs });
  }

  async endAll(graceMs: number): Promise<void> {
    this.stopping = true;
    this.stopDeadline = Date.now() + graceMs;
    for (const owner of this.owners.values()) this.end(owner);
    this.nextScan = 0;
    const deadline = this.stopDeadline + 2000;
    if (this.unreachable.size || this.scanning) {
      const timeout = Promise.withResolvers<void>();
      const timer = setTimeout(timeout.resolve, Math.max(0, deadline - Date.now()));
      try {
        await Promise.race([this.scan(), timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    }
    while ((this.owners.size || this.spawning) && Date.now() < deadline) await Bun.sleep(25);
  }
}
