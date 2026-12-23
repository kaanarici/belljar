// SPDX-License-Identifier: Apache-2.0
// One address in front of many daemons: it knows the tenants, finds a daemon for each new session, and passes
// everything about a session on to the daemon that has it.

import { randomUUID } from "node:crypto";
import {
  type ArtifactStore,
  AUDIT_TABLES,
  AuditLog,
  assertSameOrigin,
  badRequest,
  closeDb,
  type Db,
  decodeCreateLease,
  decodeRemoteFetchRequest,
  decodeSegment,
  EFFECT_RUN_HEADER,
  errorReply,
  exclusively,
  extractBearerToken,
  findConstantTimeMatch,
  type GraduatedReadExecutionResult,
  GraduatedReads,
  graduatedReadUsesLoopback,
  HTTP_V1_ROUTES,
  HttpError,
  ignored,
  isLoopbackHost,
  isUnsent,
  jsonReply,
  type LeaseEnd,
  type LeaseSummaryV1,
  type ListLeasesReplyV1,
  metricsReply,
  openDbOnceUp,
  type PendingLease,
  PROTOCOL_VERSION,
  READ_TABLES,
  type RelayData,
  ROUTER_PRINCIPAL_HEADER,
  type RunGraduatedReadRequest,
  readJson,
  relayLease,
  replyToError,
  SqlReads,
  serveArtifacts,
  serveLeaseArchive,
  signRouterPrincipalAssertion,
  socketRelay,
  WEBHOOK_TABLES,
  type WebhookEvent,
  Webhooks,
  WIRE_LIMITS,
  type WireErrorBody,
} from "@belljar/contracts";
import type { Server } from "bun";
import { Handles, type Route } from "./handles.ts";
import { INTENT_TABLES, Intents } from "./intents.ts";
import { type Node, type NodeConfig, Nodes } from "./nodes.ts";
import { leaseLost, Placement } from "./placement.ts";
import { SESSION_TABLES, Sessions } from "./sessions.ts";

const log = ignored("router");

export interface RouterApiKey {
  readonly key: string;
  readonly principalId: string;
  readonly keyId: string;
}
export interface RouterOptions {
  readonly hostname?: string;
  readonly port?: number;
  readonly publicOrigin?: string;
  readonly nodes: readonly NodeConfig[];
  readonly apiKeys: readonly RouterApiKey[];
  /** At least 32 bytes, the same on every replica. */
  readonly routeSecret: string;
  /** `:memory:`, a SQLite file for this router alone, or a `postgres://` URL that replicas share. */
  readonly intentsDb: string;
  /** Default: the Postgres database, or else in memory. */
  readonly auditDb?: string;
  readonly controlDb?: string;
  readonly encryptionKey?: Uint8Array;
  readonly artifacts?: ArtifactStore;
  readonly capacityKey?: string;
  /** Lets daemons take this router's word for who is calling. Without it, callers' own keys are passed on. */
  readonly nodeServiceToken?: string;
  readonly adminTokens?: readonly string[];
  readonly routerId?: string;
  /** 0 means no limit. */
  readonly maxIntents?: number;
  readonly maxIntentsPerTenant?: number;
  /** 0 turns it off. */
  readonly reconcileIntervalMs?: number;
  /** Hosts that webhooks may go to, with a port unless it is 443. */
  readonly webhookHosts?: readonly string[];
  readonly allowLoopbackWebhooks?: boolean;
  readonly allowLoopbackGraduatedReads?: boolean;
  readonly fetch?: typeof globalThis.fetch;
}
export interface RouterServer {
  readonly origin: string;
  readonly port: number;
  readonly routerId: string;
  /** Settles once the database is open and every daemon was asked. */
  readonly ready: Promise<void>;
  readonly nodes: Nodes;
  readonly audit: AuditLog;
  close(): Promise<void>;
}

type Caller = RouterApiKey;
const unauthorized = (reason = "invalid_api_key") => new HttpError(401, "unauthorized", reason);
const notFound = (reason: string, caller?: Caller) =>
  new HttpError(404, "not_found", reason, undefined, {
    principalId: caller?.principalId,
    credentialId: caller?.keyId,
  });
const unavailable = (reason: string) =>
  new HttpError(503, "service_unavailable", reason, 1_000, { retryable: true });
/** An action's log is kept by the daemon it ran on, where a router's callers could not read or settle it. */
const noDurableActions = () =>
  new HttpError(501, "unsupported_remote_operation", "durable_actions_unsupported_by_router", undefined, {
    retryable: false,
  });
/** It was sent to the daemon that has the session, and nothing came back. */
const unreachable = () =>
  new HttpError(503, "owner_unreachable", "owner_node_unreachable", 1_000, { retryable: false });
const LIST_MS = 3_000;
/** A read that failed is not begun again after this long, or at more daemons than this. */
const FAILOVER_MS = 10_000;
const FAILOVER_NODES = 3;

export function startRouter(options: RouterOptions): RouterServer {
  const {
    hostname = "127.0.0.1",
    apiKeys,
    adminTokens = [],
    nodeServiceToken,
    artifacts,
    intentsDb,
  } = options;
  const { routerId = `router-${randomUUID().slice(0, 8)}`, fetch = globalThis.fetch } = options;
  if (!apiKeys.length) throw new Error("a router needs API keys");
  const handles = new Handles(options.routeSecret);
  const { capacityKey } = options;
  const nodes = new Nodes(options.nodes, { capacityKey, fetch, onAnswer: learnEnds });
  const databases: Promise<Db>[] = [];
  const closing = new AbortController();
  const open = (location: string, tables: readonly string[]) => {
    const db = openDbOnceUp(location, tables, closing.signal);
    db.catch(log);
    databases.push(db);
    return db;
  };
  const isPostgres = /^postgres(ql)?:/.test(intentsDb);
  const beside = isPostgres ? intentsDb : ":memory:";
  const isShared = isPostgres || intentsDb === ":memory:";
  const tables = [...INTENT_TABLES, ...SESSION_TABLES];
  const intentsReady = isShared ? open(intentsDb, tables) : claimFile(open(intentsDb, tables), intentsDb);
  intentsReady.catch(log);
  const intents = new Intents(intentsReady, {
    total: options.maxIntents ?? 100_000,
    perTenant: options.maxIntentsPerTenant ?? 10_000,
  });
  const sessions = new Sessions(intentsReady);
  const placement = new Placement(nodes, intents, (route, acquired) => begin(route, acquired), fetch);
  const audit = new AuditLog(open(options.auditDb ?? beside, AUDIT_TABLES), routerId);
  const control = open(options.controlDb ?? beside, [...WEBHOOK_TABLES, ...READ_TABLES]);
  const reads = new GraduatedReads(new SqlReads(control));
  const webhooks = new Webhooks(control, {
    allowLoopback: options.allowLoopbackWebhooks,
    encryptionKey: options.encryptionKey,
    audit,
  });
  const { websocket, stats } = socketRelay();
  const reconcileMs = options.reconcileIntervalMs ?? (isPostgres ? 15_000 : 0);
  const reconciler = reconcileMs > 0 && setInterval(() => void intents.reconcile().catch(log), reconcileMs);
  if (reconciler) reconciler.unref();
  let isDraining = false;
  // What is told of a session has an id of its own, so telling it again changes nothing. It fails when it could
  // not be written down, and is then told again.
  const logBegin = ({ leaseId, principalId }: Route, tsMs: number) =>
    audit.write({
      id: `created:${leaseId}`,
      tsMs,
      event: "lease.created",
      principalId,
      leaseId,
      outcome: "ok",
    });
  async function sendHook(event: WebhookEvent, { leaseId, principalId }: Route, id: string): Promise<void> {
    if (!(await webhooks.emit(principalId, event, leaseId, `${id}:${leaseId}`)))
      throw new Error("the webhook was not queued");
  }
  const begin = (route: Route, acquired: PendingLease) =>
    Promise.all([
      sessions.add(route, acquired),
      logBegin(route, acquired.acquiredAtMs),
      sendHook("lease.created", route, "created"),
    ]);
  function end(route: Route, { event, reason }: Omit<LeaseEnd, "leaseId">): void {
    const { leaseId, principalId } = route;
    const outcome = event === "lease.lost" ? "error" : "ok";
    const tell = async (createdAtMs: number) => {
      // The router that placed it may have died before it had written this down.
      await logBegin(route, createdAtMs);
      await audit.write({ id: `ended:${leaseId}`, event, principalId, leaseId, outcome, reason });
      await sendHook(event, route, "ended");
    };
    void sessions.over(leaseId, tell).catch(log);
  }

  /** Asks a daemon which of its sessions are over. Nobody else can say, and it may not have been asked in time. */
  async function learnEnds(node: Node, about?: readonly Route[]): Promise<void> {
    try {
      const routes = about ?? (await sessions.running(node.nodeId, WIRE_LIMITS.MAX_LEASE_ENDS));
      if (!routes.length) return;
      const byId = new Map(routes.map((route) => [route.leaseId, route]));
      for (const over of await node.ends([...byId.keys()])) {
        const route = byId.get(over.leaseId);
        if (route) end(route, over);
      }
    } catch (error) {
      log(error);
    }
  }

  const holds = (req: Request, tokens: readonly string[]) =>
    findConstantTimeMatch(extractBearerToken(req) ?? "", tokens, (token) => token) !== undefined;
  const callerOf = (req: Request) =>
    findConstantTimeMatch(extractBearerToken(req) ?? "", apiKeys, ({ key }) => key);
  function requireCaller(req: Request): Caller {
    const caller = callerOf(req);
    if (!caller) throw unauthorized();
    return caller;
  }
  /** What a daemon is shown for a caller. */
  function asCaller({ key, principalId, keyId: credentialId }: Caller): Record<string, string> {
    if (!nodeServiceToken) return { authorization: `Bearer ${key}` };
    const assertion = signRouterPrincipalAssertion(nodeServiceToken, { principalId, credentialId });
    return { authorization: `Bearer ${nodeServiceToken}`, [ROUTER_PRINCIPAL_HEADER]: assertion };
  }

  async function create(req: Request, url: URL, requestId: string): Promise<Response> {
    const caller = requireCaller(req);
    const { principalId, keyId: credentialId } = caller;
    const idempotencyKey = req.headers.get("idempotency-key")?.trim();
    if (!idempotencyKey || idempotencyKey.length > 256) throw badRequest("missing_idempotency_key");
    const wait = url.searchParams.get("waitMs") || `${WIRE_LIMITS.DEFAULT_CREATE_WAIT_MS}`;
    if (!/^\d+$/.test(wait)) throw badRequest("invalid_waitMs");
    const asked = decodeCreateLease(await readJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!asked.ok) throw badRequest(asked.reason, asked.message);
    if (isDraining) throw placement.refused("host_draining");
    const { secretsOf } = asked.value;
    const original = secretsOf ? (handles.open(secretsOf) ?? (await sessions.find(secretsOf))) : undefined;
    if (secretsOf && original?.principalId !== principalId) throw notFound("lease_not_found", caller);
    const wanted = { ...asked.value, ...(original && { secretsOf: original.leaseId }) };
    const key = { tenantId: principalId, credentialId, idempotencyKey };
    const waitMs = Math.min(WIRE_LIMITS.MAX_CREATE_WAIT_MS, Number(wait));
    const placed = await placement.create(key, wanted, waitMs, asCaller(caller), original?.nodeId);
    const { node, bootId, reply, status } = placed;
    const { leaseId, acquiredAtMs } = reply.acquired;
    const route = { nodeId: node.nodeId, bootId, leaseId, principalId };
    const handle = handles.seal(route, acquiredAtMs);
    return jsonReply(status, { ...reply, handle, endsWithServer: undefined }, requestId, {
      location: HTTP_V1_ROUTES.lease(handle),
    });
  }

  /** The caller's sessions on every daemon, or an error that names the daemons that did not answer. */
  async function list(req: Request, url: URL, requestId: string): Promise<Response> {
    const caller = requireCaller(req);
    const { principalId } = caller;
    const missingNodes: string[] = [];
    const ask = async ({ nodeId, origin }: Node): Promise<LeaseSummaryV1[]> => {
      try {
        const init = { headers: asCaller(caller), signal: AbortSignal.timeout(LIST_MS) };
        const answer = await fetch(`${origin}${HTTP_V1_ROUTES.leases}${url.search}`, init);
        if (answer.status === 400) {
          const { error } = (await answer.json()) as WireErrorBody;
          throw badRequest(error.reason ?? "bad_request");
        }
        // Whatever sits between here and there could answer for someone else.
        const isTheirs = answer.headers.get(ROUTER_PRINCIPAL_HEADER) === encodeURIComponent(principalId);
        const bootId = answer.headers.get("x-belljar-boot-id");
        if (!answer.ok || !isTheirs || !bootId) throw new Error(`HTTP ${answer.status}`);
        const { leases } = (await answer.json()) as ListLeasesReplyV1;
        return leases.map((lease) => {
          const { leaseId, createdAtMs } = lease;
          return { ...lease, handle: handles.seal({ nodeId, bootId, leaseId, principalId }, createdAtMs) };
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        missingNodes.push(nodeId);
        return [];
      }
    };
    const leases = (await Promise.all(nodes.all.map(ask))).flat();
    if (missingNodes.length)
      return errorReply(unavailable("directory_incomplete"), requestId, { missingNodes });
    return jsonReply(200, { leases: leases.sort((a, b) => a.createdAtMs - b.createdAtMs) }, requestId);
  }

  async function lease(
    req: Request,
    url: URL,
    server: Server<RelayData>,
    requestId: string,
  ): Promise<Response | undefined> {
    const [, segment = "", path = ""] = /^\/v1\/leases\/([^/]+)(.*)$/.exec(url.pathname) ?? [];
    if (req.headers.has(EFFECT_RUN_HEADER)) throw noDurableActions();
    const route = handles.open(segment) ?? (await sessions.find(segment));
    if (!route) throw notFound("invalid_handle");
    const { leaseId, principalId } = route;
    const token = extractBearerToken(req);
    // Everyone but the tenant comes with something its daemon gave out, and the daemon judges that.
    const caller = token && !token.startsWith("belljar_g1_") ? requireCaller(req) : undefined;
    if (caller && caller.principalId !== principalId) throw notFound("lease_not_found", caller);
    const node = nodes.get(route.nodeId);
    const headers = caller && asCaller(caller);
    const archived = () => {
      const [, kind, , name] = /^\/(downloads|traces)(\/([^/]+))?$/.exec(path) ?? [];
      if (!caller || !kind || !artifacts || req.method !== "GET") return undefined;
      const request = { store: artifacts, principalId, requestId, audit };
      const wanted = name === undefined ? undefined : decodeSegment(name, "invalid_filename");
      return serveLeaseArchive(request, leaseId, kind as "downloads" | "traces", wanted);
    };
    const to = { inside: node?.origin ?? "", leaseId, outside: origin, handle: segment, headers };
    const answer =
      node &&
      (await relayLease(req, url, server, to).catch((error: unknown) => {
        if (error instanceof HttpError || req.signal.aborted) throw error;
        node.capacity = undefined;
        // It may have been done: whatever is found out about the session now does not change that.
        if (req.method === "POST" && !isUnsent(error)) throw unreachable();
        return null;
      }));
    if (answer === undefined && node) return undefined;
    if (answer?.ok) {
      const event = answer.headers.get("x-belljar-event") as WebhookEvent | null;
      if (event) webhooks.emit(principalId, event, leaseId);
      // One that is still being taken down is asked about again with the next poll.
      if (req.method === "DELETE" && path === "" && node) await learnEnds(node, [route]);
      return answer;
    }
    // Not there any more? Its files may still be, and if its daemon restarted, the session died with it.
    const isGone = !answer || answer.status === 404 || answer.status === 410;
    const kept = isGone && (await archived()?.catch(log));
    if (kept) return kept;
    if (isGone || answer.status === 401) {
      await node?.poll();
      const { bootId } = node?.capacity ?? {};
      if (!node || (bootId && bootId !== route.bootId)) {
        await answer?.body?.cancel();
        if (node) await learnEnds(node, [route]);
        else end(route, { event: "lease.lost", reason: "owner_boot_lost" });
        throw leaseLost();
      }
    }
    if (!answer) throw req.method === "POST" ? unavailable("owner_node_down") : unreachable();
    return answer;
  }

  /**
   * Any daemon can do this. If asking twice does no harm, another one is asked when one cannot be reached or
   * fails, and when all fail the first one's words are passed on.
   */
  async function anywhere(
    caller: Caller,
    path: string,
    body: string,
    signal: AbortSignal,
    isRepeatable: boolean,
    reason: string,
  ): Promise<Response> {
    const headers = { ...asCaller(caller), "content-type": "application/json" };
    const end = Date.now() + FAILOVER_MS;
    const answers: Response[] = [];
    for (const node of nodes.inTurn()) {
      if (answers.length === FAILOVER_NODES || Date.now() > end) break;
      try {
        const answer = await fetch(`${node.origin}${path}`, {
          method: "POST",
          headers,
          body,
          signal,
          redirect: "error",
        });
        answers.push(answer);
        if (!isRepeatable || answer.status < 500) break;
      } catch (error) {
        if (signal.aborted) throw error;
        node.capacity = undefined;
        if (!isRepeatable) break;
      }
    }
    const best = answers.find(({ status }) => status < 500) ?? answers[0];
    for (const answer of answers) if (answer !== best) await answer.body?.cancel();
    if (!best) throw unavailable(reason);
    return best;
  }

  async function fetchPage(req: Request, requestId: string): Promise<Response> {
    const caller = requireCaller(req);
    const asked = decodeRemoteFetchRequest(await readJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
    if (!asked.ok) throw badRequest(asked.reason);
    const { method = "GET" } = asked.value as { method?: string };
    const isRepeatable = method === "GET" || method === "HEAD";
    const body = JSON.stringify(asked.value);
    const { fetch: path } = HTTP_V1_ROUTES;
    const answer = await anywhere(caller, path, body, req.signal, isRepeatable, "no_fetch_node_available");
    return jsonReply(answer.status, await answer.text(), requestId);
  }

  function storedReads(req: Request, requestId: string): Promise<Response> {
    const caller = requireCaller(req);
    const run = async (request: RunGraduatedReadRequest): Promise<GraduatedReadExecutionResult> => {
      const { graduatedReadRun: path } = HTTP_V1_ROUTES;
      const reason = "no_graduated_read_node_available";
      const answer = await anywhere(caller, path, JSON.stringify(request), req.signal, true, reason);
      if (answer.ok) return (await answer.json()) as GraduatedReadExecutionResult;
      const { error } = (await answer.json()) as WireErrorBody;
      throw new HttpError(answer.status, error.code, error.reason, error.retryAfterMs, {
        retryable: error.retryable,
      });
    };
    return reads.serve(req, caller.principalId, requestId, {
      run,
      permits(plan) {
        if (graduatedReadUsesLoopback(plan) && !options.allowLoopbackGraduatedReads)
          throw new HttpError(403, "forbidden", "loopback_origin_forbidden");
      },
    });
  }

  const permitsWebhook = ({ hostname, host }: URL): boolean =>
    isLoopbackHost(hostname)
      ? options.allowLoopbackWebhooks === true
      : options.webhookHosts?.includes(host) === true;

  /** Undefined when this router can reach sessions and the place where creates are written down. */
  async function whyNotReady(): Promise<string | undefined> {
    if (isDraining) return "host_draining";
    const works = await intents.count().then(
      () => true,
      () => false,
    );
    if (!works) return "intent_store_unavailable";
    return nodes.all.some((node) => node.isReachable) ? undefined : "no_node_reached";
  }

  async function route(
    req: Request,
    url: URL,
    server: Server<RelayData>,
    requestId: string,
  ): Promise<Response | undefined> {
    const { pathname: path } = url;
    const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
    if (path.startsWith("/v1/")) assertSameOrigin(req, origin);
    switch (`${req.method} ${path}`) {
      case "GET /livez":
        return jsonReply(200, { ok: true }, requestId);
      case "GET /readyz": {
        const reason = await whyNotReady();
        const state = isDraining ? "draining" : reason ? "not_ready" : "healthy";
        return reason
          ? errorReply(unavailable(reason), requestId, { ok: false, state })
          : jsonReply(200, { ok: true, state }, requestId);
      }
      case "GET /v1/health": {
        const isAccepting = !(await whyNotReady()) && nodes.all.some((node) => node.isOpen);
        const state = isDraining ? "draining" : isAccepting ? "accepting" : "unhealthy";
        return jsonReply(isAccepting ? 200 : 503, { state }, requestId);
      }
      case "GET /metrics":
        return metrics(requestId);
      case "GET /v1/version":
        return jsonReply(200, PROTOCOL_VERSION, requestId);
      case "POST /v1/admin/drain":
        if (!adminTokens.length) throw new HttpError(403, "forbidden", "admin_drain_disabled");
        if (!holds(req, adminTokens)) throw unauthorized("invalid_admin_credential");
        if (!isDraining) audit.record({ event: "admin.drain", principalId: null, outcome: "ok" });
        isDraining = true;
        return jsonReply(202, { ok: true, state: "draining" }, requestId);
      case "POST /v1/leases":
        return create(req, url, requestId);
      case "GET /v1/leases":
        return list(req, url, requestId);
      case "POST /v1/fetch":
        return fetchPage(req, requestId);
      case "GET /v1/audit": {
        const principalId = callerOf(req)?.principalId;
        return audit.serve(req, { principalId, isAdmin: holds(req, adminTokens) }, requestId);
      }
    }
    if (path.startsWith("/v1/leases/")) return lease(req, url, server, requestId);
    if (under("/v1/effects")) throw noDurableActions();
    if (under("/v1/graduated-reads")) return storedReads(req, requestId);
    if (under("/v1/webhooks"))
      return webhooks.serve(req, requireCaller(req).principalId, requestId, permitsWebhook);
    if (under("/v1/workspaces") || under("/v1/extensions")) {
      const { principalId } = requireCaller(req);
      const served = serveArtifacts(req, { store: artifacts, principalId, requestId, audit });
      if (served) return served;
    }
    throw notFound("route_not_found");
  }

  async function metrics(requestId: string): Promise<Response> {
    const intentsHeld = await intents.count().catch(() => 0);
    const isReady = (await whyNotReady()) === undefined;
    const by = (label: string, counts: Iterable<[string | number, number]>) =>
      [...counts].map(([key, count]) => [`${label}="${key}"`, count] as const);
    const { creates, refusals } = placement;
    const accepting = nodes.all.filter((node) => node.isOpen);
    const reachable = nodes.all.filter((node) => node.isReachable);
    const byState = Object.entries({ reachable: reachable.length, accepting: accepting.length });
    const freeSlots = accepting.reduce((sum, { room }) => sum + Math.max(0, room), 0);
    return metricsReply(
      "belljar_router",
      [
        ["ready", "gauge", "Whether this router can reach a daemon and its database.", Number(isReady)],
        ["nodes", "gauge", "Daemons that answer, and that take new sessions.", by("state", byState)],
        ["free_slots", "gauge", "Sessions there is room for, as the daemons last said.", freeSlots],
        ["draining", "gauge", "Whether this router is draining (1 = draining).", Number(isDraining)],
        ["intents_total", "gauge", "Create requests that count against --max-intents.", intentsHeld],
        [
          "lease_creates_total",
          "counter",
          "Create requests by outcome.",
          by("outcome", Object.entries(creates)),
        ],
        ["admission_refusals_total", "counter", "Refused creates by reason.", by("reason", refusals)],
        ["ws_connections_active", "gauge", "Open CDP WebSockets.", stats.active],
        ["ws_connections_total", "counter", "CDP WebSockets opened.", stats.total],
        ["ws_closes_total", "counter", "CDP WebSockets closed, by code.", by("code", stats.closes)],
      ],
      requestId,
    );
  }

  const server = Bun.serve<RelayData>({
    hostname,
    port: options.port ?? 0,
    websocket,
    async fetch(req, server) {
      const requestId = randomUUID();
      const url = new URL(req.url);
      // Daemons bound how long an operation or an export takes, and say nothing until it is done.
      if (path.test(url.pathname)) server.timeout(req, 0);
      try {
        return await route(req, url, server, requestId);
      } catch (error) {
        if (error instanceof HttpError && error.extra.principalId) {
          const { reason, status, code, extra } = error;
          const meta = { op: url.pathname, code, status };
          audit.record({
            event: "auth.denied",
            principalId: extra.principalId ?? null,
            credentialId: extra.credentialId,
            outcome: "denied",
            reason,
            meta,
          });
        }
        return replyToError(error, req, requestId);
      }
    },
  });
  const origin = new URL(options.publicOrigin ?? `http://${hostname}:${server.port}`).origin;

  return {
    origin,
    port: server.port ?? 0,
    routerId,
    nodes,
    audit,
    ready: intentsReady.then(() => Promise.all([...databases, nodes.poll()])).then(() => {}),
    async close() {
      closing.abort();
      nodes.close();
      if (reconciler) clearInterval(reconciler);
      server.stop(true);
      await webhooks.close();
      await audit.flush().catch(log);
      for (const db of databases) await db.then(closeDb).catch(log);
    },
  };
}

const path = /^\/v1\/leases\/[^/]+\/(ops|live\/recording\/export)$/;

/** Holds the file until this process ends, however it ends: two routers would not know each other's sessions. */
async function claimFile(opening: Promise<Db>, file: string): Promise<Db> {
  try {
    const db = await opening;
    await db.unsafe("PRAGMA locking_mode = EXCLUSIVE");
    await exclusively(db, async (tx) => tx`DELETE FROM belljar_intents WHERE keep_until_ms < 0`);
    return db;
  } catch (error) {
    if (!/locked|busy/i.test(String(error))) throw error;
    throw new Error(
      `Another router has ${file} open. Only one router may use a SQLite file; replicas need Postgres.`,
    );
  }
}
