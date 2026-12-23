// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { debuglog } from "node:util";
import { cdpSockets, type SocketData } from "@belljar/bridge";
import {
  ADMISSION_REFUSALS,
  type AuditLog,
  assertSameOrigin,
  badRequest,
  type CreateReply,
  decode,
  decodeCreateLease,
  decodeLabelFilters,
  decodeSegment,
  type GraduatedReads,
  HTTP_V1_ROUTES,
  HttpError,
  isLoopbackHost,
  jsonReply,
  list,
  metricsReply,
  object,
  PROTOCOL_VERSION,
  placeOf,
  ROUTER_PRINCIPAL_HEADER,
  replyToError,
  serveArtifacts,
  text,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { Server } from "bun";
import { type Actor, actorOf, forbidden, holdsToken, requireActor, unauthorized } from "./auth.ts";
import { serveEffects } from "./effects.ts";
import type { DrainResult, LeaseManager } from "./leases.ts";
import { toHttpError } from "./ops.ts";
import type { Owners } from "./owners.ts";
import { fetchRoute, graduatedReadRoute, type ReadOptions } from "./reads.ts";
import { parseWait, type RouteOptions, readBody, serveLease } from "./routes.ts";

export interface HttpOptions extends Omit<RouteOptions, "origin">, ReadOptions {
  readonly reads: GraduatedReads;
  readonly hostname?: string;
  readonly port?: number;
  /** Listen on this Unix socket instead. */
  readonly unix?: string;
  readonly publicOrigin?: string;
  /** Exit after this long without a session or a request. */
  readonly idleShutdownMs?: number;
  readonly onIdleShutdown?: () => void;
  /** Set when sessions run in processes of their own. */
  readonly owners?: Owners;
  readonly onClosed: () => Promise<void>;
}

export interface DaemonServer {
  readonly nodeId: string;
  readonly bootId: string;
  readonly hostname: string;
  readonly port: number;
  readonly origin: string;
  readonly manager: LeaseManager;
  readonly audit: AuditLog;
  drain(graceMs?: number): Promise<DrainResult>;
  close(): Promise<void>;
}

function metrics(
  manager: LeaseManager,
  sockets: ReturnType<typeof cdpSockets>["stats"],
  owners: Owners | undefined,
  requestId: string,
): Response {
  const { active, creates, refusals, nodeState } = manager;
  const ending = active.filter((lease) => lease.isOver);
  const failed = ending.filter((lease) => lease.hasFailedToEnd).length;
  const states = ["healthy", "not_ready", "draining", "shutting_down"];
  const leases = {
    active: active.length - ending.length + (owners?.active ?? 0),
    reaping: ending.length - failed,
    reap_failed: failed,
  };
  const { activeSlots, warmSlots, startingSlots, maxActiveSlots, refusing, memory, cpuPressure } =
    owners?.capacity() ?? manager.capacity();
  const slots = { active: activeSlots, warm: warmSlots, starting: startingSlots, most: maxActiveSlots };
  const by = (label: string, counts: Iterable<[string | number, number]>) =>
    [...counts].map(([key, count]) => [`${label}="${key}"`, count] as const);
  return metricsReply(
    "belljar_daemon",
    [
      [
        "node_state",
        "gauge",
        "Lifecycle state of this daemon (1 = current).",
        by(
          "state",
          states.map((state) => [state, Number(state === nodeState)]),
        ),
      ],
      ["leases", "gauge", "Sessions by state.", by("state", Object.entries(leases))],
      ["outstanding_work", "gauge", "Sessions being created or ended.", manager.outstanding],
      [
        "lease_creates_total",
        "counter",
        "Create requests by outcome.",
        by("outcome", Object.entries(creates)),
      ],
      ["admission_refusals_total", "counter", "Refused creates by reason.", by("reason", refusals)],
      [
        "refusing",
        "gauge",
        "Why the next create would be refused (1 = now).",
        by(
          "reason",
          ADMISSION_REFUSALS.map((reason) => [reason, Number(reason === refusing)]),
        ),
      ],
      [
        "slots",
        "gauge",
        "Browsers by use, and the most there is room for now.",
        by("use", Object.entries(slots)),
      ],
      [
        "memory_mib",
        "gauge",
        "What admission knows of the memory: a session needs perSession of available less reserve and growth.",
        by(
          "part",
          Object.entries(memory ?? {}).map(([name, value]) => [name.replace("MiB", ""), value]),
        ),
      ],
      ["cpu_pressure", "gauge", "Part of the time in which work waited for a processor.", cpuPressure ?? 0],
      ["evictions_total", "counter", "Sessions ended because memory ran out.", manager.evicted],
      ["egress_bytes_total", "counter", "Bytes sessions have loaded.", manager.egressBytes],
      ["ws_connections_active", "gauge", "Open CDP WebSockets.", sockets.active],
      ["ws_connections_total", "counter", "CDP WebSockets opened.", sockets.total],
      ["ws_closes_total", "counter", "CDP WebSockets closed, by code.", by("code", sockets.closes)],
    ],
    requestId,
  );
}

const leaseEnds = object<{ leaseIds: string[] }>(
  { leaseIds: list(text(256), WIRE_LIMITS.MAX_LEASE_ENDS) },
  { required: "all" },
);

export function serveDaemon(options: HttpOptions): DaemonServer {
  const { manager, credentials, owners, hostname = "127.0.0.1" } = options;
  const { audit, webhooks, nodeId, bootId, artifacts } = manager.options;
  let lastActivityAtMs = Date.now();
  let busy = 0;
  const touch = () => {
    lastActivityAtMs = Date.now();
  };
  const { websocket, stats } = cdpSockets(touch);
  if (owners)
    owners.onLost = (leaseId) => {
      for (const { principalId } of credentials.apiKeys)
        manager
          .reportLost(leaseId, principalId)
          .catch((error: unknown) => debuglog("belljar")(`lost session: ${error}`));
    };
  const fetchPage = fetchRoute(options);
  const graduatedReads = graduatedReadRoute(options.reads, options);

  /** Where a caller may have its webhooks sent. Receivers on this machine need the operator's leave besides. */
  const permitsWebhook = (actor: Actor) => (url: URL) => {
    const isLocal = isLoopbackHost(url.hostname);
    const listed = isLocal ? actor.allowLoopbackOrigins : actor.allowedOrigins;
    return (
      (isLocal && actor.allowAnyLoopback) ||
      (listed?.includes(url.origin) ?? actor.allowPublicInternet !== false)
    );
  };

  async function create(req: Request, url: URL, requestId: string): Promise<Response> {
    const actor = requireActor(req, credentials);
    const key = req.headers.get("idempotency-key")?.trim();
    if (!key || key.length > 256) throw badRequest("missing_idempotency_key");
    const waitMs = parseWait(url, WIRE_LIMITS.DEFAULT_CREATE_WAIT_MS, WIRE_LIMITS.MAX_CREATE_WAIT_MS);
    if (owners && manager.nodeState === "healthy") {
      const { principalId, keyId } = actor;
      const isKnown = async () =>
        (await manager.options.journal.find({ principalId, keyId, idempotencyKey: key })) !== undefined;
      const created = await owners.create(req.clone() as Request, url, actor, key, isKnown);
      if (created) return created;
    }
    const asked = await readBody(req, decodeCreateLease);
    const { status, reply } = await manager.create(actor, key, asked, { waitMs, signal: req.signal });
    const endsWith = owners ? undefined : placeOf(server.port ?? 0);
    const location = HTTP_V1_ROUTES.lease(reply.handle);
    return jsonReply(status, { ...reply, endsWith } satisfies CreateReply, requestId, { location });
  }

  function drainOverHttp(req: Request, url: URL, requestId: string): Response {
    if (!credentials.adminTokens?.length) throw forbidden("admin_drain_disabled");
    if (!holdsToken(req, credentials.adminTokens)) throw unauthorized("invalid_admin_credential");
    const raw = url.searchParams.get("graceMs");
    if (raw && !/^\d+$/.test(raw)) throw badRequest("invalid_graceMs");
    const graceMs = raw ? Number(raw) : undefined;
    audit.record({ event: "admin.drain", principalId: null, outcome: "ok", meta: { graceMs } });
    void endAll(graceMs);
    const { nodeState: state, active, outstanding: outstandingWork } = manager;
    return jsonReply(202, { ok: true, state, activeLeases: active.length, outstandingWork }, requestId);
  }

  async function leases(req: Request, url: URL, requestId: string): Promise<Response> {
    const { principalId } = requireActor(req, credentials);
    const filters = decodeLabelFilters(url.searchParams);
    if (!filters.ok) throw badRequest(filters.reason);
    const all = owners ? await owners.list(url.search) : manager.list(principalId);
    const found = all.filter(({ labels }) => filters.value.every(([key, value]) => labels[key] === value));
    // A router checks that the list is of the daemon and tenant it asked for.
    return jsonReply(200, { leases: found }, requestId, {
      "x-belljar-boot-id": bootId,
      [ROUTER_PRINCIPAL_HEADER]: encodeURIComponent(principalId),
    });
  }

  async function route(
    req: Request,
    url: URL,
    server: Server<SocketData>,
    requestId: string,
  ): Promise<Response | undefined> {
    const { pathname: path } = url;
    const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
    const { nodeState: state } = manager;
    if (path.startsWith("/v1/")) assertSameOrigin(req, origin);
    switch (`${req.method} ${path}`) {
      case "GET /livez":
        return jsonReply(200, { ok: true, state }, requestId);
      case "GET /readyz":
        return jsonReply(state === "healthy" ? 200 : 503, { ok: state === "healthy", state }, requestId);
      case "GET /metrics":
        return metrics(manager, owners?.relay.stats ?? stats, owners, requestId);
      case "GET /v1/version":
        return jsonReply(200, PROTOCOL_VERSION, requestId);
      case "GET /v1/health": {
        const health = state === "healthy" ? "accepting" : state === "draining" ? state : "unhealthy";
        return jsonReply(state === "healthy" ? 200 : 503, { state: health }, requestId);
      }
      case "GET /v1/capacity":
        if (!holdsToken(req, credentials.capacityReaderKeys))
          throw unauthorized("invalid_capacity_credential");
        return jsonReply(200, manager.capacity(), requestId);
      case "POST /v1/lease-ends": {
        if (!holdsToken(req, credentials.capacityReaderKeys))
          throw unauthorized("invalid_capacity_credential");
        const { leaseIds } = await readBody(req, (raw) => decode(leaseEnds, raw));
        return jsonReply(200, { ends: await manager.ends(leaseIds) }, requestId);
      }
      case "POST /v1/admin/drain":
        return drainOverHttp(req, url, requestId);
      case "POST /v1/leases":
        return create(req, url, requestId);
      case "GET /v1/leases":
        return leases(req, url, requestId);
      case "POST /v1/fetch":
        return fetchPage(req, requireActor(req, credentials), requestId);
      case "GET /v1/audit": {
        const { principalId } = actorOf(req, credentials) ?? {};
        return audit.serve(
          req,
          { principalId, isAdmin: holdsToken(req, credentials.adminTokens) },
          requestId,
        );
      }
    }
    if (path.startsWith("/v1/leases/")) {
      const leaseId = decodeSegment(path.split("/")[3] ?? "", "invalid_lease_id");
      const answer = owners ? await owners.serve(req, url, leaseId, origin, server as never) : false;
      if (answer !== false) return answer;
      try {
        return await serveLease(req, url, server, requestId, { ...options, origin });
      } catch (error) {
        throw await manager.explain(leaseId, error);
      }
    }
    if (path.startsWith("/v1/effects/")) return serveEffects(req, credentials, requestId);
    if (under("/v1/graduated-reads")) return graduatedReads(req, requireActor(req, credentials), requestId);
    if (under("/v1/webhooks")) {
      const actor = requireActor(req, credentials);
      return webhooks.serve(req, actor.principalId, requestId, permitsWebhook(actor));
    }
    if (under("/v1/workspaces") || under("/v1/extensions")) {
      const { principalId } = requireActor(req, credentials);
      const served = serveArtifacts(req, { store: artifacts, principalId, requestId, audit });
      if (served) return served;
    }
    throw new HttpError(404, "not_found", "route_not_found");
  }

  function recordDenial(req: Request, path: string, { status, code, reason = code, extra }: HttpError): void {
    const isForeign = extra.principalId !== undefined && (status === 404 || status === 410);
    if (status !== 401 && status !== 403 && !isForeign) return;
    const actor = extra.principalId ? undefined : actorOf(req, credentials);
    const principalId = extra.principalId ?? actor?.principalId;
    if (!principalId) return;
    const credentialId = extra.credentialId ?? actor?.keyId;
    audit.record({
      event: "auth.denied",
      principalId,
      credentialId,
      outcome: "denied",
      reason,
      meta: { op: path, code, status },
    });
  }

  const { unix } = options;
  const server = Bun.serve<SocketData>({
    ...(unix ? { unix } : { hostname, port: options.port ?? 0 }),
    websocket: (owners?.relay.websocket as typeof websocket | undefined) ?? websocket,
    async fetch(req, srv) {
      const requestId = randomUUID();
      const url = new URL(req.url);
      busy += 1;
      touch();
      // An export says nothing while it encodes, for longer than an idle connection may live.
      if (url.pathname.endsWith("/live/recording/export")) srv.timeout(req, 0);
      try {
        return await route(req, url, srv, requestId);
      } catch (error) {
        const refusal = toHttpError(error);
        recordDenial(req, url.pathname, refusal);
        return replyToError(refusal.reason === "operation_failed" ? error : refusal, req, requestId);
      } finally {
        busy -= 1;
        touch();
      }
    },
  });
  const port = server.port ?? 0;
  const origin = options.publicOrigin ?? `http://${hostname}:${port}`;

  const { idleShutdownMs } = options;
  const idle =
    idleShutdownMs &&
    setInterval(
      () => {
        const isBusy = busy > 0 || manager.active.length > 0 || manager.outstanding > 0 || owners?.active;
        if (isBusy || Date.now() - lastActivityAtMs < idleShutdownMs) return;
        void drain(0).then(options.onIdleShutdown);
      },
      Math.min(1_000, Math.max(100, idleShutdownMs / 4)),
    );
  if (idle) idle.unref();

  /** Sessions in other processes end at once: nobody would be left to end them later. */
  const endAll = async (graceMs?: number) => (await Promise.all([manager.drain(graceMs), owners?.end()]))[0];
  let drained: Promise<DrainResult> | undefined;
  const drain = (graceMs?: number): Promise<DrainResult> => {
    drained ??= (async () => {
      if (idle) clearInterval(idle);
      const result = await endAll(graceMs);
      server.stop(true);
      await options.onClosed();
      return result;
    })();
    return drained;
  };
  return {
    nodeId,
    bootId,
    hostname,
    port,
    origin,
    manager,
    audit,
    drain,
    close: async () => void (await drain(0)),
  };
}
