// SPDX-License-Identifier: Apache-2.0
// The agent's view of its session owners: adoption from records on disk, spawning, lookup by lease and create
// key, and tombstones that let a later agent answer for a session that is gone.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { LeaseSummaryV1, RetirementReceipt } from "@belljar/contracts";
import { registerOwnerDirectory } from "./lease-directory.ts";
import { DaemonHttpError } from "./ops.ts";
import {
  type OwnerRecord,
  readOwnerRecords,
  readTombstone,
  readTombstones,
  removeOwnerFiles,
  TicketRoutes,
  type Tombstone,
  writeTombstone,
} from "./owner-process.ts";
import { type ControlClient, connectControl, type WireMsg } from "./owner-wire.ts";

const OWNER_BOOT_MS = 15_000;
const HELLO_MS = 2_000;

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

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class OwnerRegistry {
  private scanning?: Promise<number>;
  private nextScan = 0;
  private readonly starting = new Set<string>();
  private readonly unreachable = new Map<string, OwnerRecord>();
  private readonly owners = new Map<string, Owner>();
  private readonly byLease = new Map<string, Owner>();
  private readonly byKey = new Map<string, Owner>();
  private readonly pendingKeys = new Map<string, Promise<Owner>>();
  /** Leases whose owner is gone, with why; persisted as tombstones so a successor answers the same. */
  private readonly goneLeases = new Map<string, Omit<Tombstone, "atMs">>();
  private readonly endedKeys = new Set<string>();
  spawning = 0;
  /** Set while `daemon stop` ends owners, so their exits are not recorded as lost sessions. */
  stopping = false;

  constructor(
    private readonly dir: string,
    private readonly debug: Debug,
    private readonly spawnArgs: { command: readonly string[]; env: Record<string, string | undefined> },
    readonly maxOwners: number,
  ) {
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

  all(): Owner[] {
    return [...this.owners.values()];
  }

  gone(leaseId: string): Tombstone["reason"] | undefined {
    return this.goneLeases.get(leaseId)?.reason;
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
    return this.endedKeys.has(key);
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

  private bury(t: Omit<Tombstone, "atMs">): void {
    if (t.leaseId) this.goneLeases.set(t.leaseId, t);
    this.unreachable.delete(t.slot);
    if (t.createKey) this.endedKeys.add(t.createKey);
  }

  private forget(owner: Owner, lost: boolean): void {
    if (owner.ended) return;
    owner.ended = true;
    this.owners.delete(owner.slot);
    const { leaseId, createKey } = owner.record;
    if (leaseId) this.byLease.delete(leaseId);
    if (createKey) this.byKey.delete(createKey);
    if (lost && isAlive(owner.record.pid)) {
      if (owner.record.retired) {
        this.bury({ ...owner.record, reason: "ended" });
        return;
      }
      // A failed transport is not a dead session. Reserve its key and capacity until re-adoption.
      this.unreachable.set(owner.slot, owner.record);
      this.nextScan = 0;
      return;
    }
    this.finishRecord(owner.record, lost);
  }

  private finishRecord(record: OwnerRecord, lost: boolean): void {
    // The owner can commit its receipt and exit between a scan/hello and the final bell.
    const final = lost ? readTombstone(this.dir, record.slot) : undefined;
    if (
      final?.reason === "ended" &&
      final.leaseId === record.leaseId &&
      final.createKey === record.createKey
    ) {
      this.bury(final);
      removeOwnerFiles(this.dir, record.slot);
      return;
    }
    const reason = lost && !record.retired ? "lost" : "ended";
    const t = { ...record, reason } as const;
    this.bury(t);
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
    let retired = false;
    let retirement: RetirementReceipt | undefined;
    const tickets = new TicketRoutes();
    let hello!: (rec: OwnerRecord) => void;
    const helloP = new Promise<OwnerRecord>((resolve) => {
      hello = resolve;
    });
    const client = await connectControl(
      join(this.dir, slot),
      (msg: WireMsg) => {
        if (msg.t === "hello") hello(msg as unknown as OwnerRecord);
        else if (msg.t === "directory" && pending && msg.id === pending.id && Array.isArray(msg.leases)) {
          pending.resolve(msg.leases as LeaseSummaryV1[]);
        } else if (msg.t === "bye") clean = true;
        else if (msg.t === "ticket" && typeof msg.hash === "string" && typeof msg.expiresAtMs === "number") {
          tickets.remember(msg.hash, msg.expiresAtMs);
        } else if (msg.t === "retired") {
          retired = true;
          retirement = msg.retirement as RetirementReceipt | undefined;
          if (owner) Object.assign(owner.record, { retired, retirement });
        } else if (msg.t === "lease" && owner && typeof msg.leaseId === "string") {
          owner.record.leaseId = msg.leaseId;
          if (typeof msg.principalId === "string") owner.record.principalId = msg.principalId;
          owner.record.labels = msg.labels as Record<string, string>;
          this.byLease.set(msg.leaseId, owner);
        }
      },
      () => {
        pending?.resolve([]);
        if (owner) this.forget(owner, !clean && !this.stopping);
      },
    );
    client.bell.send({ t: "hello", ...(createKey ? { createKey } : {}) });
    const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), HELLO_MS).unref?.());
    const record = await Promise.race([helloP, timeout]);
    if (!record || client.ch.closed) {
      client.bell.close();
      throw new OwnerSilent(slot);
    }
    if (retired) Object.assign(record, { retired, retirement });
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
    this.unreachable.delete(slot);
    this.owners.set(slot, owner);
    if (record.leaseId) this.byLease.set(record.leaseId, owner);
    if (record.createKey) this.byKey.set(record.createKey, owner);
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
    for (const t of readTombstones(this.dir)) this.bury(t);
    const records = new Map(this.unreachable);
    for (const rec of readOwnerRecords(this.dir)) records.set(rec.slot, rec);
    for (const rec of records.values()) {
      if (this.owners.has(rec.slot) || this.starting.has(rec.slot)) continue;
      try {
        await this.connect(rec.slot);
        adopted += 1;
      } catch (error) {
        this.debug("owner_unreachable", { slot: rec.slot, silent: error instanceof OwnerSilent });
        if (isAlive(rec.pid)) this.unreachable.set(rec.slot, rec);
        else this.finishRecord(rec, true);
      }
    }
    return adopted;
  }

  async find(leaseId: string): Promise<Owner | undefined> {
    const known = this.byLease.get(leaseId);
    if (known || this.goneLeases.has(leaseId)) return known;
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

  /** `daemon stop`: ask every owner to end its session and wait for them to go. */
  async endAll(graceMs: number): Promise<void> {
    this.stopping = true;
    this.nextScan = 0;
    await this.recover();
    for (const owner of this.owners.values()) owner.client.bell.send({ t: "end", graceMs });
    const deadline = Date.now() + graceMs + 2_000;
    while (this.owners.size > 0 && Date.now() < deadline) await Bun.sleep(25);
  }
}
