// SPDX-License-Identifier: Apache-2.0
// Agent front: owns the public listener, hands lease connections to owners over SCM_RIGHTS, relays other
// routes locally, and inherits the listener on restart/crash without disrupting live owners.

import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { expiryMessage, HTTP_V1_ROUTES, hashScopedToken, matchCdpDiscoveryPath } from "@belljar/contracts";
import { extractBearerToken } from "./auth.ts";
import { LOCK_EX, LOCK_NB, libc } from "./effect-disk.ts";
import { type CreateDaemonOptions, startDaemon } from "./factory.ts";
import { type FdPass, loadFdPass } from "./fdpass.ts";
import { isRecordingExport } from "./http.ts";
import { agentOwners } from "./http-lease-routes.ts";
import type { DaemonHttpServer } from "./http-request.ts";
import { makeErrorResponse } from "./http-request.ts";
import { agentDebug, askListener, type Debug, type Owner, OwnerRegistry } from "./owner-registry.ts";
import {
  type ControlClient,
  connectControl,
  connectUpstream,
  type FdChannel,
  Relay,
  type RelayData,
  serveControl,
} from "./owner-wire.ts";
import type { LoginPlace } from "./profile-dir.ts";

const MAX_HEAD_BYTES = 16 * 1024;
const HEAD_TIMEOUT_MS = 10_000;

export interface AgentOptions {
  dir: string;
  hostname: string;
  port: number;
  maxOwners: number;
  /** argv that runs this binary's daemon as an owner; the agent appends the owner flags. */
  ownerCommand: readonly string[];
  ownerEnv: Record<string, string | undefined>;
  /** Told to every owner, also those an earlier agent started. */
  logins?: LoginPlace;
  daemon: CreateDaemonOptions;
  drainGraceMs?: number;
  /** Accepted connections still waiting for a request head; past this, new ones get an immediate 503. */
  maxPendingConnections?: number;
  onExit: () => void;
}

export interface Agent {
  readonly origin: string;
  readonly nodeId: string;
  readonly bootId: string;
  /** How this agent got its listener: bound fresh, from the previous agent, or from a surviving owner. */
  readonly listenerSource: "bound" | "agent" | "owner";
  readonly adopted: number;
}

interface Head {
  method: string;
  path: string;
  headers: Map<string, string>;
  ticketHash?: string;
}

type FrontData = {
  /** Handed to an owner, relayed or answered; until then a retiring agent must not exit. */
  settled?: boolean;
  recording?: boolean;
  relay?: Relay;
};
type FrontSocket = Bun.Socket<FrontData>;

function parseHead(buf: Uint8Array): Head | null {
  const text = Buffer.from(buf.subarray(0, MAX_HEAD_BYTES)).toString("latin1");
  const end = text.indexOf("\r\n\r\n");
  if (end < 0) return null;
  const [line = "", ...rest] = text.slice(0, end).split("\r\n");
  const [method = "", target = ""] = line.split(" ");
  const headers = new Map<string, string>();
  for (const h of rest) {
    const colon = h.indexOf(":");
    if (colon > 0) {
      const name = h.slice(0, colon).trim().toLowerCase();
      if (!headers.has(name)) headers.set(name, h.slice(colon + 1).trim());
    }
  }
  const path = target.split("?", 1)[0] ?? "";
  const query = target.slice(path.length + 1);
  const head: Head = { method, path, headers };
  const resource = /^\/v1\/leases\/[^/]+(\/cdp\/.*)$/.exec(path)?.[1];
  if (
    method === "GET" &&
    resource &&
    query &&
    !headers.has("authorization") &&
    (resource === "/cdp/ws" || matchCdpDiscoveryPath(resource, "/cdp"))
  ) {
    const params = new URLSearchParams(query);
    const ticket = params.get("ticket")?.trim();
    if (ticket && !params.get("token")?.trim()) head.ticketHash = hashScopedToken(ticket);
  }
  return head;
}

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  410: "Gone",
  413: "Payload Too Large",
  429: "Too Many Requests",
  503: "Service Unavailable",
};

async function writeError(
  sock: FrontSocket,
  status: number,
  code: "payload_too_large" | "capacity_refused" | "lease_expired" | "lease_lost" | "service_unavailable",
  reason: string,
  retryAfterMs?: number,
  message?: string,
): Promise<void> {
  const res = makeErrorResponse(status, code, randomUUID(), {
    reason,
    ...(message ? { message } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
  return writeResponse(sock, res);
}

async function writeResponse(sock: FrontSocket, res: Response): Promise<void> {
  const { status } = res;
  const body = await res.text();
  let head = `HTTP/1.1 ${status} ${STATUS_TEXT[status] ?? "Error"}\r\n`;
  for (const [k, v] of res.headers) head += `${k}: ${v}\r\n`;
  head += `content-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n`;
  sock.write(head + body);
  sock.end();
}

function socketFd(sock: unknown): number {
  return (sock as { fd: number }).fd;
}

// Pass the lock with the client socket. It survives agent replacement and releases on relay EOF or owner exit.
function exportPermit(dir: string): number | undefined {
  const { flock } = libc();
  for (let i = 0; i < 2; i++) {
    const fd = openSync(join(dir, `export-${i}.lock`), "a", 0o600);
    if (flock(fd, LOCK_EX | LOCK_NB) === 0) return fd;
    closeSync(fd);
  }
  return undefined;
}

/** Routes accepted connections: to owners by fd, to the agent's own server by relay, or answers itself. */
class Front {
  unsettled = 0;
  localRelays = 0;
  server!: DaemonHttpServer;
  origin = "";
  listenFd = -1;
  private ready!: () => void;
  private readonly readyP = new Promise<void>((resolve) => {
    this.ready = resolve;
  });

  constructor(
    private readonly fp: FdPass,
    private readonly owners: OwnerRegistry,
    private readonly httpPath: string,
    private readonly debug: Debug,
    private readonly maxUnsettled = 256,
  ) {}

  start(): void {
    this.ready();
  }

  readonly handlers: Bun.SocketHandler<FrontData> = {
    open: (s) => {
      // Listener `data` is one shared object, so each connection gets its own state here.
      // Every unsettled socket is polled before auth, so idle clients past the cap would starve routing.
      if (this.unsettled >= this.maxUnsettled) {
        s.data = { settled: true };
        void writeError(s, 503, "service_unavailable", "front_connections_full", 1_000);
        return;
      }
      s.data = {};
      this.unsettled += 1;
      // A single Bun data callback may contain a whole upload. Peek without consuming
      // anything so SCM_RIGHTS transfers the original stream with a zero-byte prefix.
      s.pause();
      void this.readHead(s).catch((error) => {
        this.debug("route_error", { error: String(error) });
        s.end();
      });
    },
    data: (s, chunk) => s.data.relay?.push(0, chunk),
    drain: (s) => s.data.relay?.flush(0),
    close: (s) => {
      this.settle(s);
      s.data.relay?.closed(0);
    },
    error: (s) => s.data.relay?.closed(0),
  };

  private async readHead(s: FrontSocket): Promise<void> {
    const deadline = Date.now() + HEAD_TIMEOUT_MS;
    let delay = 1;
    while (!s.data.settled && Date.now() < deadline) {
      const bytes = this.fp.peek(socketFd(s), MAX_HEAD_BYTES);
      if (bytes?.length === 0) break;
      const head = bytes && parseHead(bytes);
      if (head) {
        await this.readyP;
        if (!s.data.settled) return this.route(s, head);
        return;
      }
      if (bytes?.length === MAX_HEAD_BYTES) {
        return writeError(s, 413, "payload_too_large", "request_head_too_large");
      }
      await Bun.sleep(delay);
      delay = Math.min(50, delay * 2);
    }
    if (!s.data.settled) s.end();
  }

  private settle(s: FrontSocket): void {
    if (s.data.settled) return;
    s.data.settled = true;
    this.unsettled -= 1;
  }

  private async handoff(s: FrontSocket, owner: Owner): Promise<boolean> {
    if (s.data.settled) return true;
    if (owner.ended || owner.client.ch.closed) return false;
    if (!owner.client.canHandoff(0)) {
      await writeError(s, 503, "service_unavailable", "owner_handoff_busy", 1_000);
      return true;
    }
    const permit = s.data.recording ? exportPermit(dirname(this.httpPath)) : undefined;
    if (s.data.recording && permit === undefined) {
      await writeError(s, 429, "capacity_refused", "recording_export_busy", 1_000);
      return true;
    }
    let fd: number;
    try {
      fd = this.fp.dup(socketFd(s));
    } catch (error) {
      if (permit !== undefined) closeSync(permit);
      throw error;
    }
    // Keep `s` open until send succeeds so an unsent EPIPE can fall back instead of closing with ECONNRESET.
    if (!owner.client.handoff("", fd, permit)) return false;
    this.settle(s);
    s.close();
    return true;
  }

  private relayLocal(s: FrontSocket): void {
    if (s.data.settled) return;
    this.settle(s);
    this.localRelays += 1;
    const relay = new Relay(() => {
      this.localRelays -= 1;
    });
    s.data.relay = relay;
    relay.attach(0, s as unknown as Bun.Socket<RelayData>);
    s.resume();
    connectUpstream(relay, this.httpPath);
  }

  private async route(s: FrontSocket, head: Head): Promise<void> {
    this.debug("route", { method: head.method, path: head.path });
    // Answer from the same live manager without a second socket between accept and reply.
    if (head.method === "GET" && head.path === HTTP_V1_ROUTES.health) {
      return writeResponse(s, this.server.health());
    }
    const lease = /^\/v1\/leases\/([^/]+)(?:\/|$)/.exec(head.path);
    if (lease?.[1]) {
      // A valid ticket on the wrong lease must be checked by its issuer, not mistaken for an unknown one.
      if (isRecordingExport(head.method, head.path)) s.data.recording = true;
      const hash = head.ticketHash;
      const issuer = hash && this.owners.all().find((owner) => owner.tickets.active(hash));
      const replay =
        (head.method === "GET" || head.method === "DELETE") && head.path === `/v1/leases/${lease[1]}`;
      if (issuer && (await this.handoff(s, issuer))) return;
      return this.routeLease(s, lease[1], replay);
    }
    if (head.method === "POST" && head.path === "/v1/leases") return this.routeCreate(s, head);
    return this.relayLocal(s);
  }

  private async routeLease(s: FrontSocket, segment: string, replay: boolean): Promise<void> {
    let leaseId: string;
    try {
      leaseId = decodeURIComponent(segment);
    } catch {
      return this.relayLocal(s);
    }
    const owner = await this.owners.find(leaseId);
    if (owner && (await this.handoff(s, owner))) return;
    if (this.owners.leaseUnavailable(leaseId))
      return writeError(s, 503, "service_unavailable", "owner_unreachable", 1000);
    const gone = this.owners.gone(leaseId);
    if (replay && gone === "ended" && this.owners.hasReceipt(leaseId)) return this.relayLocal(s);
    const ended = this.owners.endReason(leaseId);
    const message = expiryMessage(ended);
    if (message) return writeError(s, 410, "lease_expired", ended ?? "lease_ended", undefined, message);
    if (gone) return writeError(s, 410, "lease_lost", gone === "lost" ? "owner_lost" : "lease_ended");
    return this.relayLocal(s);
  }

  private async routeCreate(s: FrontSocket, head: Head): Promise<void> {
    const authorization = head.headers.get("authorization");
    const actor = this.server.auth.authenticateApiKey(
      extractBearerToken(new Request("http://x/", { headers: authorization ? { authorization } : {} })),
    );
    const idem = head.headers.get("idempotency-key")?.trim();
    if (!actor || !idem || idem.length > 256) return this.relayLocal(s);
    const key = `${actor.principalId}\u0000${actor.keyId}\u0000${idem}`;
    await this.owners.recover();
    const existing = this.owners.keyOwner(key);
    if (existing && (await this.handoff(s, existing))) return;
    if (this.owners.keyUnavailable(key))
      return writeError(s, 503, "service_unavailable", "owner_unreachable", 1000);
    if (this.owners.keyEnded(key)) return writeError(s, 410, "lease_lost", "create_key_owner_ended");
    if (existing) return writeError(s, 503, "service_unavailable", "owner_unreachable", 1000);
    if (this.owners.stopping || this.server.manager.getNodeState() !== "healthy")
      return writeError(s, 503, "service_unavailable", "host_draining", 1_000);
    if (!this.owners.keyPending(key) && this.owners.atCapacity)
      return writeError(s, 429, "capacity_refused", "host_capacity_exhausted", 1_000);
    try {
      if (await this.handoff(s, await this.owners.create(key, this.origin, this.listenFd))) return;
    } catch (error) {
      this.debug("owner_start_failed", { error: String(error) });
    }
    return writeError(s, 503, "service_unavailable", "owner_start_failed", 1_000);
  }
}

/** The listener from the agent being replaced, else from a live owner; null means bind a fresh one. */
async function inheritListener(agentBase: string, owners: OwnerRegistry, debug: Debug) {
  let oldAgent: ControlClient | undefined;
  try {
    oldAgent = await connectControl(
      agentBase,
      () => {},
      () => {},
    );
    const got = askListener(oldAgent);
    debug("ask_old_agent", { got: Boolean(got) });
    if (got) return { ...got, source: "agent" as const, oldAgent };
  } catch (error) {
    debug("no_old_agent", { error: String(error) });
  }
  const fromOwner = await owners.listenerFromOwners();
  return fromOwner
    ? { ...fromOwner, source: "owner" as const, oldAgent }
    : { source: "bound" as const, oldAgent };
}

function sweepAgentSockets(dir: string): void {
  for (const name of readdirSync(dir)) {
    const match = /^g([1-9]\d*)\.h$/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    try {
      process.kill(Number(match[1]), 0);
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code === "ESRCH" &&
        lstatSync(path, { throwIfNoEntry: false })?.isSocket()
      ) {
        rmSync(path, { force: true });
      }
    }
  }
}

export async function startAgent(options: AgentOptions): Promise<Agent> {
  const { dir } = options;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const fp = await loadFdPass();
  const debug = agentDebug(dir);
  const agentBase = join(dir, "agent");
  const owners = new OwnerRegistry(
    dir,
    debug,
    { command: options.ownerCommand, env: options.ownerEnv, logins: options.logins },
    options.maxOwners,
  );
  sweepAgentSockets(dir);
  const httpPath = join(dir, `g${process.pid}.h`);
  const front = new Front(fp, owners, httpPath, debug, options.maxPendingConnections);

  // 1. The listener. Owners keep a copy, so after a crash the port and its accept queue survive.
  const inherited = await inheritListener(agentBase, owners, debug);
  let listener: Bun.TCPSocketListener<FrontData>;
  if ("fd" in inherited) {
    const opts = { fd: inherited.fd, socket: front.handlers };
    listener = Bun.listen<FrontData>(opts as unknown as Bun.TCPSocketListenOptions<FrontData>);
    front.origin = inherited.origin;
    front.listenFd = inherited.fd;
  } else {
    listener = Bun.listen<FrontData>({
      hostname: options.hostname,
      port: options.port,
      socket: front.handlers,
    });
    const host = options.hostname.includes(":") ? `[${options.hostname}]` : options.hostname;
    front.origin = `http://${host}:${listener.port}`;
    front.listenFd = socketFd(listener);
  }
  const { origin } = front;

  // 2. The agent's own routes (health, capacity, effects, refusals) on a private unix socket.
  let exited = false;
  const exit = () => {
    if (exited) return;
    exited = true;
    rmSync(httpPath, { force: true });
    debug("exit");
    options.onExit();
  };
  front.server = startDaemon({
    ...options.daemon,
    unix: httpPath,
    publicOrigin: origin,
    isBusy: () => front.unsettled > 0 || owners.size > 0 || owners.spawning > 0 || front.localRelays > 0,
    // One request per connection: the front routes every request by its own head.
    closeAfterResponse: true,
    refuseCreates: true,
    handleSignals: false,
    onIdleShutdown: exit,
  });

  const { manager } = front.server;
  owners.webhooks = manager.webhooks;
  agentOwners.set(manager, owners);
  const snapshot = manager.getMetricsSnapshot.bind(manager);
  manager.getMetricsSnapshot = () => ({ ...snapshot(), activeLeases: owners.active });

  // 3. Adopt surviving owners, then answer the next successor.
  const adopted = await owners.scan();
  debug("ready", { source: inherited.source, adopted, origin });
  const rawChannels = new Set<FdChannel>();
  const drainRaw = () => {
    for (const ch of rawChannels) {
      for (const { msg, fds } of ch.read(0)) {
        for (const fd of fds) fp.close(fd);
        if (msg.t === "listener") ch.send({ t: "listener", origin }, [front.listenFd]);
      }
      if (ch.closed) {
        rawChannels.delete(ch);
        ch.close();
      }
    }
  };
  let retiring = false;
  const retire = async () => {
    if (retiring) return;
    retiring = true;
    debug("retire", { owners: owners.size, localRelays: front.localRelays, unsettled: front.unsettled });
    // Stop accepting while draining in-flight sockets; keep control listeners alive so successor paths stay intact.
    listener.stop(false);
    const deadline = Date.now() + 5_000;
    while (
      (front.unsettled > 0 || front.localRelays > 0 || owners.all().some((o) => o.client.pending > 0)) &&
      Date.now() < deadline
    )
      await Bun.sleep(10);
    owners.detachAll();
    exit();
  };
  const control = await serveControl(agentBase, {
    onBellClose: drainRaw,
    onRaw(ch) {
      rawChannels.add(ch);
      drainRaw();
    },
    onBell(bell, msg) {
      if (msg.t === "ring") drainRaw();
      else if (msg.t === "hello") bell.send({ t: "hello", origin, pid: process.pid });
      else if (msg.t === "retire") void retire();
    },
  });

  // `daemon stop`: end every owner's session, then the agent.
  const stopAll = async () => {
    if (owners.stopping || retiring) return;
    await owners.endAll(options.drainGraceMs ?? 10_000);
    await front.server.drain(0);
    control.stop();
    exit();
  };
  process.once("SIGTERM", () => void stopAll());
  process.once("SIGINT", () => void stopAll());

  front.start();
  if (inherited.oldAgent) {
    inherited.oldAgent.bell.send({ t: "retire" });
    inherited.oldAgent.bell.close();
  }
  const { nodeId, bootId } = front.server;
  return { origin, nodeId, bootId, listenerSource: inherited.source, adopted };
}
