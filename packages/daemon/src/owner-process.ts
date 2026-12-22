// SPDX-License-Identifier: Apache-2.0
// A session owner: one detached process per lease. It runs the daemon's lease code on a private unix socket and
// holds Chrome's pipe, the lease's grants and tickets, and every client socket the agent hands it, so an agent
// restart or SIGKILL touches none of them. It also keeps a copy of the public listener so the port outlives the
// agent, and gives that copy to a successor agent on request.

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { debuglog, promisify } from "node:util";
import { hashScopedToken, type RetirementReceipt } from "@belljar/contracts";
import { type CreateDaemonOptions, startDaemon } from "./factory.ts";
import { adoptFd, loadFdPass } from "./fdpass.ts";
import { recordingSocket } from "./http.ts";
import {
  type Bell,
  connectUpstream,
  type FdChannel,
  Relay,
  relayHandlers,
  serveControl,
} from "./owner-wire.ts";
import type { LoginPlace } from "./profile-dir.ts";

/** A process's state and start time, `gone` when it no longer exists, `unknown` when it cannot be read. */
export type ProcessStart = { zombie: boolean; startedMs: number } | "gone" | "unknown";
export type ProcessProbe = (pid: number) => Promise<ProcessStart>;

/** `/proc/<pid>/stat`: state is field 3 and starttime (clock ticks since boot) field 22, after the last `)`. */
export function parseProcStat(stat: string, bootTimeMs: number, clockTicks = 100): ProcessStart {
  const fields = stat
    .slice(stat.lastIndexOf(")") + 1)
    .trim()
    .split(/\s+/);
  const ticks = Number(fields[19]);
  if (!stat.includes(")") || !fields[0] || !Number.isSafeInteger(ticks) || ticks < 0) return "unknown";
  return {
    zombie: fields[0] === "Z" || fields[0] === "X",
    startedMs: bootTimeMs + (ticks * 1000) / clockTicks,
  };
}

/** Boot time from `/proc/stat` (`btime`, whole seconds), the base `ps` itself uses on Linux. */
export function parseBootTimeMs(procStat: string): number | undefined {
  const sec = Number(/^btime\s+(\d+)\s*$/m.exec(procStat)?.[1]);
  return Number.isSafeInteger(sec) && sec > 0 ? sec * 1000 : undefined;
}

/** False only on `ESRCH`: a permission error or anything else is no evidence that the process exited. */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * Linux reads `/proc` with plain fs (slim images ship no `ps`; USER_HZ is 100 on every mainstream arch).
 * Elsewhere `/bin/ps` runs asynchronously so the agent's accept loop never blocks on it.
 */
export async function readProcessStart(
  pid: number,
  opts: {
    platform?: NodeJS.Platform;
    procRoot?: string;
    ps?: string;
    exists?: (pid: number) => boolean;
  } = {},
): Promise<ProcessStart> {
  const unknown = (e: unknown): null => {
    debuglog("belljar")(`owner: process ${pid} identity unreadable: ${String(e)}`);
    return null;
  };
  if ((opts.platform ?? process.platform) === "linux") {
    const root = opts.procRoot ?? "/proc";
    const stat = await readFile(join(root, String(pid), "stat"), "utf8").catch((e: NodeJS.ErrnoException) =>
      e.code === "ENOENT" || e.code === "ESRCH" ? "missing" : unknown(e),
    );
    // A missing entry proves nothing while the pid still answers (an absent or partial /proc mount);
    // only ESRCH from the pid itself is evidence of exit.
    if (stat === "missing") return (opts.exists ?? pidExists)(pid) ? "unknown" : "gone";
    if (stat === null) return "unknown";
    const boot = await readFile(join(root, "stat"), "utf8").catch(unknown);
    const bootMs = boot === null ? undefined : parseBootTimeMs(boot);
    return bootMs === undefined ? "unknown" : parseProcStat(stat, bootMs);
  }
  const args = ["-p", String(pid), "-o", "stat=", "-o", "lstart="];
  const env = { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" };
  const ran = await promisify(execFile)(opts.ps ?? "/bin/ps", args, { encoding: "utf8", env, timeout: 1000 })
    .then((r) => r.stdout)
    .catch(unknown);
  const match = ran?.trim().match(/^(\S+)\s+(.+)$/);
  const startedMs = match ? Date.parse(`${match[2]} UTC`) : Number.NaN;
  if (!match?.[1] || Number.isNaN(startedMs)) return "unknown";
  return { zombie: match[1].startsWith("Z"), startedMs };
}

/** Short-lived routing hints only. The issuing owner still verifies the complete ticket and lease. */
export class TicketRoutes extends Map<string, number> {
  remember(hash: string, expiresAtMs: number): void {
    if (this.size >= 4096) this.delete(this.keys().next().value as string);
    this.set(hash, expiresAtMs);
  }

  active(hash: string): boolean {
    return (this.get(hash) ?? 0) >= Date.now();
  }
}

/** The public listener arrives on this fd when the agent spawns an owner. */
export const OWNER_LISTENER_FD = 3;

export interface OwnerRecord {
  slot: string;
  pid: number;
  /** Fresh per process; the agent adopts by control socket and this id, never by PID. */
  incarnation: string;
  origin: string;
  leaseId?: string;
  principalId?: string;
  labels?: Record<string, string>;
  retired?: boolean;
  lost?: boolean;
  retirement?: RetirementReceipt;
  createKey?: string;
  startedAtMs: number;
}

export function readOwnerRecords(dir: string): OwnerRecord[] {
  const out: OwnerRecord[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json") || name === "agent.json") continue;
    try {
      out.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as OwnerRecord);
    } catch (error) {
      // A torn record is skipped; the owner's control socket, not this file, decides liveness.
      debuglog("belljar")(`owner record ${name} unreadable: ${String(error)}`);
    }
  }
  return out;
}

/** What a successor must still answer for a session that is gone: its lease and its create key. */
export interface Tombstone {
  slot: string;
  leaseId?: string;
  createKey?: string;
  principalId?: string;
  retirement?: RetirementReceipt;
  lost?: boolean;
  reason: "lost" | "ended";
  atMs: number;
}

const TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000;

export function writeTombstone(dir: string, t: Omit<Tombstone, "atMs">): void {
  if (!t.leaseId && !t.createKey) return;
  const path = join(dir, `${t.slot}.tomb`);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({
      slot: t.slot,
      leaseId: t.leaseId,
      createKey: t.createKey,
      reason: t.reason,
      lost: t.lost,
      principalId: t.principalId,
      retirement: t.retirement,
      atMs: Date.now(),
    }),
    { mode: 0o600 },
  );
  renameSync(tmp, path);
}

export function readTombstone(dir: string, slot: string): Tombstone | undefined {
  const path = join(dir, `${slot}.tomb`);
  try {
    const t = JSON.parse(readFileSync(path, "utf8")) as Tombstone;
    if (Date.now() - t.atMs <= TOMBSTONE_TTL_MS) return t;
    if (t.leaseId) rmSync(indexPath(dir, "leaseId", t.leaseId), { force: true });
    if (t.createKey) rmSync(indexPath(dir, "createKey", t.createKey), { force: true });
    rmSync(path, { force: true });
  } catch (error) {
    debuglog("belljar")(`tombstone ${slot} unreadable: ${String(error)}`);
  }
}

type IndexField = "leaseId" | "createKey";
const indexPath = (dir: string, field: IndexField, key: string) =>
  join(dir, `${field}-${hashScopedToken(key)}.idx`);

// Eviction must never make a create key reusable. Spill just a slot pointer, and check the
// original receipt and its TTL on a cold lookup. No directory scans on the request path.
export class TombstoneIndex {
  private readonly entries = new Map<string, Tombstone>();
  private spilled = false;
  constructor(
    private readonly dir: string,
    private readonly field: IndexField,
  ) {}
  get size() {
    return this.entries.size;
  }
  remember(t: Tombstone) {
    const key = t[this.field];
    if (!key) return;
    this.entries.delete(key);
    this.entries.set(key, t);
    if (this.entries.size > 4096) {
      const oldest = this.entries.keys().next().value as string;
      const slot = this.entries.get(oldest)?.slot;
      if (slot) {
        const path = indexPath(this.dir, this.field, oldest);
        const tmp = `${path}.${process.pid}.tmp`;
        writeFileSync(tmp, slot, { mode: 0o600 });
        renameSync(tmp, path);
        this.spilled = true;
      }
      this.entries.delete(oldest);
    }
  }
  get(key: string): Tombstone | undefined {
    const t = this.entries.get(key);
    if (t) {
      this.entries.delete(key);
      if (Date.now() - t.atMs > TOMBSTONE_TTL_MS) return;
      this.entries.set(key, t);
      return t;
    }
    if (!this.spilled) return;
    const path = indexPath(this.dir, this.field, key);
    if (!existsSync(path)) return;
    const slot = readFileSync(path, "utf8");
    if (!/^[0-9a-f]{8}$/.test(slot)) return;
    const cold = readTombstone(this.dir, slot);
    if (cold?.[this.field] === key) return cold;
  }
}

export function* readTombstones(dir: string): Generator<Tombstone> {
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".tomb")) continue;
    const t = readTombstone(dir, name.slice(0, -5));
    if (t) yield t;
  }
}

export function removeOwnerFiles(dir: string, slot: string): void {
  for (const suffix of [".json", ".r", ".b", ".h", ".h.e", ".log"])
    rmSync(join(dir, `${slot}${suffix}`), { force: true });
}

function adopt(
  server: ReturnType<typeof startDaemon>,
  base: string,
  fd: number,
  prefix: Uint8Array,
  recording: boolean,
  permit?: number,
  onDone?: () => void,
) {
  if (process.env.BELLJAR_AGENT_DEBUG) console.error(JSON.stringify({ t: Date.now(), event: "adopt", fd }));
  const relay = new Relay(() => {
    if (permit !== undefined) closeSync(permit);
    onDone?.();
  });
  relay.push(0, prefix);
  adoptFd({ fd, socket: relayHandlers, data: { relay, side: 0 } } as unknown as Bun.FdSocketOptions).catch(
    (error) => {
      console.error(JSON.stringify({ event: "owner_adopt_failed", error: String(error) }));
      relay.shut();
    },
  );
  try {
    connectUpstream(relay, recording ? recordingSocket(server) : `${base}.h`);
  } catch (error) {
    console.error(JSON.stringify({ event: "owner_upstream_failed", error: String(error) }));
    relay.shut();
  }
}

function drainControlChannels(ctx: {
  channels: Set<FdChannel>;
  bells: Set<Bell>;
  fp: Awaited<ReturnType<typeof loadFdPass>>;
  server: ReturnType<typeof startDaemon>;
  base: string;
  origin: string;
  onAdopt: () => () => void;
}): void {
  for (const ch of ctx.channels) {
    for (const { msg, fds } of ch.read(0)) {
      const [fd, ...extra] = fds;
      const permit =
        msg.t === "conn" && fd !== undefined && msg.recording === true ? extra.shift() : undefined;
      for (const x of extra) ctx.fp.close(x);
      if (msg.t === "conn" && fd !== undefined) {
        if (typeof msg.id === "string") {
          for (const bell of ctx.bells) bell.send({ t: "received", id: msg.id });
        }
        adopt(
          ctx.server,
          ctx.base,
          fd,
          Buffer.from(String(msg.prefix ?? ""), "base64"),
          msg.recording === true,
          permit,
          ctx.onAdopt(),
        );
      } else {
        if (fd !== undefined) ctx.fp.close(fd);
        if (msg.t === "listener") ch.send({ t: "listener", origin: ctx.origin }, [OWNER_LISTENER_FD]);
      }
    }
    if (ch.closed) {
      ctx.channels.delete(ch);
      ch.close();
    }
  }
}

export async function runOwner(params: {
  dir: string;
  slot: string;
  origin: string;
  daemon: CreateDaemonOptions;
  /** Called with where the server keeps its logins, each time one takes this session on. */
  onServer?: (logins: LoginPlace) => void;
  maxLingerMs?: number;
}): Promise<number> {
  const { dir, slot, origin } = params;
  const fp = await loadFdPass();
  const base = join(dir, slot);
  const record: OwnerRecord = {
    slot,
    pid: process.pid,
    incarnation: randomUUID(),
    origin,
    startedAtMs: Date.now() - process.uptime() * 1000,
  };
  const writeRecord = () => {
    const tmp = `${base}.json.tmp`;
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmp, `${base}.json`);
  };
  const channels = new Set<FdChannel>();
  const bells = new Set<Bell>();
  let activeRelays = 0;
  let exiting = false;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });

  writeRecord();
  const server = startDaemon({
    ...params.daemon,
    unix: `${base}.h`,
    publicOrigin: origin,
    closeAfterResponse: true,
    // Exits shortly after its lease is reaped, or when the create it was spawned for never arrives.
    idleShutdownMs: 3_000,
    onIdleShutdown: () => finish(),
    handleSignals: true,
    onSignalExit: () => finish(),
    onLeaseAdmitted: (leaseId) => {
      record.leaseId = leaseId;
      const metadata = server.manager.ownerMetadata(leaseId);
      Object.assign(record, metadata);
      writeRecord();
      for (const bell of bells) bell.send({ t: "lease", leaseId, ...metadata });
    },
  });

  const tickets = new TicketRoutes();
  server.manager.access.onTicketIssued = (hash, expiresAtMs) => {
    tickets.remember(hash, expiresAtMs);
    for (const bell of bells) bell.send({ t: "ticket", hash, expiresAtMs });
  };

  // The agent owns subscriptions. Preserve the manager's replay filtering and failure classification.
  server.manager.webhooks.emit = (_principal, event, leaseId) => {
    if (event === "lease.lost") record.lost = true;
    if (event === "handoff.paused" || event === "handoff.resumed" || event === "recording.ready")
      for (const bell of bells) bell.send({ t: "handoff", event, leaseId });
  };

  // Release admission independently of process exit. The retiring owner can still flush its receipt.
  let linger: ReturnType<typeof setTimeout> | undefined;
  server.manager.onLeaseRetired((leaseId) => {
    if (leaseId !== record.leaseId || record.retired) return;
    record.retired = true;
    record.retirement = server.manager.access.retirement(leaseId);
    writeRecord();
    writeTombstone(dir, { ...record, reason: "ended" });
    linger = setTimeout(finish, params.maxLingerMs ?? 5000);
    for (const bell of bells)
      bell.send({ t: "retired", leaseId, retirement: record.retirement, lost: record.lost });
  });

  const drain = () =>
    drainControlChannels({
      channels,
      bells,
      fp,
      server,
      base,
      origin,
      onAdopt: () => {
        activeRelays += 1;
        return () => {
          activeRelays -= 1;
        };
      },
    });

  const control = await serveControl(base, {
    onRaw(ch) {
      channels.add(ch);
      drain();
    },
    onBell(bell, msg) {
      bells.add(bell);
      if (msg.t === "ring") {
        drain();
      } else if (msg.t === "hello") {
        if (exiting) {
          bell.send({ t: "bye" });
          bell.close();
          return;
        }
        if (msg.logins) params.onServer?.(msg.logins as LoginPlace);
        if (typeof msg.createKey === "string" && !record.createKey) {
          record.createKey = msg.createKey;
          writeRecord();
        }
        for (const [hash, expiresAtMs] of tickets) {
          if (tickets.active(hash)) bell.send({ t: "ticket", hash, expiresAtMs });
          else tickets.delete(hash);
        }
        bell.send({ t: "hello", ...record });
      } else if (msg.t === "directory" && typeof msg.principalId === "string") {
        bell.send({ t: "directory", id: msg.id, leases: server.manager.listLeases(msg.principalId) });
      } else if (msg.t === "end") {
        void server.drain(Number(msg.graceMs ?? 5_000)).finally(finish);
      }
    },
    onBellClose(bell) {
      bells.delete(bell);
      drain();
    },
  });
  await finished;
  exiting = true;
  clearTimeout(linger);
  // Tombstone and notify agents before closing channels so in-flight handoffs finish without EPIPE/ECONNRESET.
  writeTombstone(dir, { ...record, reason: "ended" });
  drain();
  for (const bell of bells) bell.send({ t: "bye" });
  const exitBy = Date.now() + 100;
  while ((bells.size > 0 || channels.size > 0 || activeRelays > 0) && Date.now() < exitBy) {
    drain();
    await Bun.sleep(2);
  }
  for (const ch of channels) ch.close();
  removeOwnerFiles(dir, slot);
  control.stop();
  void server.close();
  return 0;
}
