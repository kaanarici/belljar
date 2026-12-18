// SPDX-License-Identifier: Apache-2.0
// The agent's view of its session owners: adoption from records on disk, spawning, lookup by lease and create
// key, and tombstones that let any later agent answer for a session that is gone.

import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, closeSync, openSync } from "node:fs";
import { join } from "node:path";
import type { LeaseSummaryV1 } from "@belljar/contracts";
import { registerOwnerDirectory } from "./lease-directory.ts";
import { DaemonHttpError } from "./ops.ts";
import {
  type OwnerRecord,
  readOwnerRecords,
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

export class OwnerRegistry {
  private readonly owners = new Map<string, Owner>();
  private readonly byLease = new Map<string, Owner>();
  private readonly byKey = new Map<string, Owner>();
  private readonly pendingKeys = new Map<string, Promise<Owner>>();
  /** Leases whose owner is gone, with why; persisted as tombstones so a successor answers the same. */
  private readonly goneLeases = new Map<string, Tombstone["reason"]>();
  private readonly endedKeys = new Set<string>();
  spawning = 0;
  /** Set while `daemon stop` ends owners, so their exits are not recorded as lost sessions. */
  stopping = false;

  constructor(
    private readonly dir: string,
    private readonly debug: Debug,
    private readonly spawnArgs: { command: readonly string[]; env: Record<string, string | undefined> },
  ) {
    registerOwnerDirectory(dir, async (principalId, matches) => {
      const live = this.all().filter(
        ({ record }) => !record.retired && record.principalId === principalId && matches(record.labels ?? {}),
      );
      return (await Promise.all(live.map((owner) => owner.list(principalId)))).flat();
    });
  }

  get size(): number {
    return this.owners.size;
  }

  get occupied(): number {
    let count = this.spawning;
    for (const owner of this.owners.values()) if (!owner.record.retired) count += 1;
    return count;
  }

  all(): Owner[] {
    return [...this.owners.values()];
  }

  gone(leaseId: string): Tombstone["reason"] | undefined {
    return this.goneLeases.get(leaseId);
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

  /** The listener copy held by any live owner (after the agent that bound it died). */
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
    if (t.leaseId) this.goneLeases.set(t.leaseId, t.reason);
    if (t.createKey) this.endedKeys.add(t.createKey);
  }

  private forget(owner: Owner, lost: boolean): void {
    if (owner.ended) return;
    owner.ended = true;
    this.owners.delete(owner.slot);
    const { leaseId, createKey } = owner.record;
    if (leaseId) this.byLease.delete(leaseId);
    if (createKey) this.byKey.delete(createKey);
    const t = { ...owner.record, reason: lost ? ("lost" as const) : ("ended" as const) };
    this.bury(t);
    if (lost) {
      writeTombstone(this.dir, t);
      removeOwnerFiles(this.dir, owner.slot);
    }
  }

  private async connect(slot: string, createKey?: string): Promise<Owner> {
    let owner: Owner | undefined;
    let pending:
      | { id: string; resolve: (rows: LeaseSummaryV1[]) => void; promise: Promise<LeaseSummaryV1[]> }
      | undefined;
    let clean = false;
    let retired = false;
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
          if (owner) owner.record.retired = true;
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
    if (!record) {
      client.bell.close();
      throw new OwnerSilent(slot);
    }
    if (retired) record.retired = true;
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
    this.owners.set(slot, owner);
    if (record.leaseId) this.byLease.set(record.leaseId, owner);
    if (record.createKey) this.byKey.set(record.createKey, owner);
    return owner;
  }

  /** Adopts every owner on disk that answers on its control socket; the rest are lost sessions. */
  async scan(): Promise<number> {
    let adopted = 0;
    for (const t of readTombstones(this.dir)) this.bury(t);
    for (const rec of readOwnerRecords(this.dir)) {
      if (this.owners.has(rec.slot)) continue;
      try {
        await this.connect(rec.slot);
        adopted += 1;
      } catch (error) {
        this.debug("owner_unreachable", { slot: rec.slot, silent: error instanceof OwnerSilent });
        if (error instanceof OwnerSilent) continue;
        const t = { ...rec, reason: "lost" as const };
        this.bury(t);
        writeTombstone(this.dir, t);
        removeOwnerFiles(this.dir, rec.slot);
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
    for (const owner of this.owners.values()) owner.client.bell.send({ t: "end", graceMs });
    const deadline = Date.now() + graceMs + 2_000;
    while (this.owners.size > 0 && Date.now() < deadline) await Bun.sleep(25);
  }
}
