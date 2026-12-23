import type { SocketData } from "@belljar/bridge";
import {
  ATTEMPT_HEADER,
  badRequest,
  type CallOffReply,
  type DecodeResult,
  decode,
  decodeControlRequest,
  decodeOpRequest,
  decodeRegisterLeaseSecretRequest,
  decodeRetirementReason,
  decodeRotateProxyRequest,
  decodeSegment,
  decodeStartLeaseTraceRequest,
  EFFECT_RUN_HEADER,
  extractBearerToken,
  fileReply,
  HTTP_V1_ROUTES,
  HttpError,
  ignored,
  int,
  isLoopbackHost,
  isPageOp,
  isPlainObject,
  isValidSecretName,
  isValidTraceId,
  jsonReply,
  list,
  matchCdpDiscoveryPath,
  object,
  parseIfMatchGeneration,
  profileName,
  readJson,
  serveLeaseArchive,
  text,
  traceReplyHeaders,
  UPLOAD_FILENAME_HEADER,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { Server } from "bun";
import { auditEgress, auditSecrets } from "./audit.ts";
import { type DaemonCredentials, forbidden, requireActor, unauthorized } from "./auth.ts";
import { gatewayFor, handleControl } from "./control.ts";
import { actOnce } from "./effects.ts";
import { archiveTrace, receiveUpload, traceSummary } from "./files.ts";
import type { Lease } from "./lease.ts";
import { type LeaseManager, staleGeneration } from "./leases.ts";
import * as Live from "./live.ts";
import { leaseOver } from "./ops.ts";
import { profileRefusal } from "./profiles.ts";
import { checkedProxyHosts } from "./proxies.ts";

const log = ignored("routes");

export interface RouteOptions {
  readonly manager: LeaseManager;
  readonly credentials: DaemonCredentials;
  /** Where this daemon is reached from outside. */
  readonly origin: string;
  /** Lets a caller swap a session's proxy for one on this machine. */
  readonly allowLoopbackProxy?: boolean;
  readonly allowRemoteProxyDns?: boolean;
}
export interface LeaseCall extends RouteOptions, Live.SessionCall {
  readonly server: Server<SocketData>;
  /** The last part of the path, where the route has a name there. */
  readonly name: string;
}
type Route = (call: LeaseCall) => Promise<Response | undefined> | Response;

/** The body, checked. `after` runs once it has arrived: a token may have been revoked while it did. */
export async function readBody<T>(
  req: Request,
  check: (raw: unknown) => DecodeResult<T>,
  code?: "invalid_argument",
) {
  const body = check(await readJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES));
  if (body.ok) return body.value;
  throw code
    ? new HttpError(400, code, body.reason, undefined, { retryable: false })
    : badRequest(body.reason, body.message);
}

export function parseWait(url: URL, fallback: number, max: number): number {
  const raw = url.searchParams.get("waitMs") || `${fallback}`;
  if (!/^\d+$/.test(raw)) throw badRequest("invalid_waitMs");
  return Math.min(max, Number(raw));
}

function ifMatch(req: Request): number {
  const header = req.headers.get("if-match");
  if (!header) throw new HttpError(428, "precondition_required", "missing_if_match_generation");
  const generation = parseIfMatchGeneration(header);
  if (generation === null) throw badRequest("invalid_if_match_format");
  return generation;
}

/** The session a full token opens, at the generation the caller believes it has. */
function openToChange(call: LeaseCall) {
  const opened = Live.openFiles(call, true);
  if (ifMatch(call.req) !== opened.managed.browser.generation) throw staleGeneration();
  return opened;
}

const idempotencyKeyOf = (req: Request) => req.headers.get("idempotency-key")?.trim() || undefined;
const isGrant = (token: string | undefined) => token?.startsWith("belljar_g1_") === true;

const status: Route = async ({ manager, credentials, req, url, leaseId, token, requestId }) => {
  if (!token) throw unauthorized("missing_credentials");
  const actor = isGrant(token) ? undefined : requireActor(req, credentials);
  const scopes = ["owner_bootstrap", "session", "cdp_owner", "cdp_observer"] as const;
  const { principalId } = actor ?? manager.grants.verify(token, leaseId, scopes);
  const wantsOwner = url.searchParams.get("include") === "owner";
  if (wantsOwner && !actor) throw forbidden("include_owner_requires_creating_api_key");
  const waitMs = parseWait(url, 0, WIRE_LIMITS.MAX_GET_WAIT_MS);
  const who = { principalId, owner: wantsOwner ? actor : undefined };
  return jsonReply(200, await manager.statusOf(leaseId, who, waitMs, req.signal), requestId);
};

const end: Route = async ({ manager, credentials, req, url, leaseId, requestId }) => {
  const actor = requireActor(req, credentials);
  const generation = ifMatch(req);
  const reason = decodeRetirementReason(url.searchParams.get("reason"));
  if (!reason.ok) throw badRequest(reason.reason);
  const isSync = /^(1|true)$/.test(url.searchParams.get("sync") ?? "");
  return jsonReply(200, await manager.remove(leaseId, generation, actor, reason.value, isSync), requestId);
};

const control: Route = async (call) => {
  const { manager, req, leaseId, token, requestId } = call;
  const verify = () => manager.grants.verify(token, leaseId, ["owner_bootstrap", "session"]);
  verify();
  const generation = ifMatch(req);
  const request = await readBody(req, decodeControlRequest);
  const answer = handleControl(manager, verify(), generation, request, idempotencyKeyOf(req), call);
  if (answer.status !== 204) return jsonReply(answer.status, answer.reply, requestId);
  return new Response(null, {
    status: 204,
    headers: { "x-request-id": requestId, "cache-control": "no-store" },
  });
};

const EVENTS = {
  handoffPause: ["paused_for_human", "handoff.paused"],
  handoffResume: ["resumed", "handoff.resumed"],
} as const;

const ops: Route = async ({ manager, req, leaseId, token, requestId }) => {
  const { audit, webhooks } = manager.options;
  manager.grants.verify(token, leaseId, ["session"]);
  const generation = ifMatch(req);
  const raw = await readJson(req, WIRE_LIMITS.MAX_JSON_INPUT_BYTES);
  const decoded = decodeOpRequest(raw);
  if (!decoded.ok) {
    const code = isPlainObject(raw) && isPageOp(raw.op) ? "invalid_argument" : "bad_request";
    throw new HttpError(400, code, decoded.reason, undefined, { retryable: false });
  }
  const request = decoded.value;
  const { managed, runtime, grant } = manager.open(token, leaseId, ["session"]);
  const { principalId } = managed;
  const recheck = () => {
    if (managed.isOver) throw leaseOver();
    manager.grants.verify(token, leaseId, ["session"]);
    if (generation !== managed.browser.generation) throw staleGeneration();
  };
  const idempotencyKey = idempotencyKeyOf(req);
  const attempt = req.headers.get(ATTEMPT_HEADER)?.trim().slice(0, 128) || undefined;
  const run = req.headers.get(EFFECT_RUN_HEADER)?.trim();
  if (run && !idempotencyKey)
    throw new HttpError(400, "invalid_argument", "effect_run_requires_idempotency_key");
  const durable =
    run && idempotencyKey && request.op === "act"
      ? () =>
          actOnce(
            { principalId, run, key: idempotencyKey },
            request.args.step,
            request.args.options,
            runtime,
            recheck,
          )
      : undefined;
  const { reply, json } = await managed.ops
    .dispatch({ runtime, grant, request, idempotencyKey, durable, recheck, signal: req.signal, attempt })
    .finally(() => auditEgress(audit, managed));
  auditSecrets(audit, managed, request, reply);
  // The session keeps one object per event, so a pause that is repeated or replayed is not a second one.
  const [state, event] = EVENTS[request.op as keyof typeof EVENTS] ?? [];
  const last = event && runtime.handoff().events().at(-1);
  const isNew = last !== undefined && last.state === state && !managed.announced.has(last);
  if (isNew) {
    managed.announced.add(last);
    webhooks.emit(principalId, event as "handoff.paused", leaseId);
  }
  return jsonReply(200, json, requestId, isNew && event ? { "x-belljar-event": event } : {});
};

/** For a caller who got no answer: what it asked for had begun, or never will. */
const callOff: Route = ({ manager, leaseId, token, name, requestId }) => {
  const { managed } = manager.open(token, leaseId, ["session"]);
  return jsonReply(200, { begun: managed.ops.callOff(name) } satisfies CallOffReply, requestId);
};

/**
 * The session a caller may read files of. A tenant's API key reads its own live session; undefined means the
 * session is over and what was kept of it may be read instead.
 */
function openForReading(call: LeaseCall) {
  if (isGrant(call.token)) return { by: undefined, live: Live.openFiles(call, false) };
  const by = requireActor(call.req, call.credentials);
  const managed = call.manager.leases.get(call.leaseId);
  const isMine = managed?.principalId === by.principalId && !managed.isOver;
  return { by, live: isMine && managed.running ? { managed, ...managed.running } : undefined };
}
function readArchive(
  call: LeaseCall,
  kind: "downloads" | "traces",
  by: { principalId: string } | undefined,
  name?: string,
) {
  const { artifacts: store, audit } = call.manager.options;
  const { principalId = "" } = by ?? {};
  return serveLeaseArchive(
    { store, principalId, requestId: call.requestId, audit },
    call.leaseId,
    kind,
    name,
  );
}

const downloads = async (call: LeaseCall, name?: string): Promise<Response> => {
  const { by, live } = openForReading(call);
  if (!live) return readArchive(call, "downloads", by, name);
  if (name === undefined)
    return jsonReply(200, { downloads: await live.runtime.listDownloads() }, call.requestId);
  const found = live.runtime.resolveDownload(name);
  if (!found.ok) {
    if (found.reason === "download_not_found") throw new HttpError(404, "not_found", found.reason);
    throw new HttpError(found.reason === "download_ambiguous" ? 409 : 400, "bad_request", found.reason);
  }
  const { principalId, leaseId } = live.managed;
  const meta = { bytes: found.bytes };
  call.manager.options.audit.record({
    event: "file.downloaded",
    principalId,
    leaseId,
    resourceId: found.filename,
    outcome: "ok",
    meta,
  });
  return fileReply(Bun.file(found.path), found, call.requestId);
};

const upload: Route = async (call) => {
  const { req, url, manager, requestId } = call;
  const { managed, runtime } = Live.openFiles(call, true);
  const { principalId, leaseId } = managed;
  try {
    const named =
      url.searchParams.get("filename") ??
      decodeSegment(req.headers.get(UPLOAD_FILENAME_HEADER) ?? "", "invalid_filename");
    const length = Number(req.headers.get("content-length") ?? Number.NaN);
    const body = (req.body ?? []) as AsyncIterable<Uint8Array>;
    const receipt = await receiveUpload(
      managed,
      runtime,
      named,
      body,
      Number.isSafeInteger(length) ? length : undefined,
    );
    const meta = { bytes: receipt.bytes };
    manager.options.audit.record({
      event: "file.uploaded",
      principalId,
      leaseId,
      resourceId: receipt.filename,
      outcome: "ok",
      meta,
    });
    return jsonReply(201, receipt, requestId);
  } catch (error) {
    if (req.signal.aborted) throw badRequest("upload_aborted");
    throw error;
  }
};

const traces: Record<"start" | "stop" | "read", Route> = {
  async start(call) {
    openToChange(call);
    const isEmpty = !call.req.body || call.req.headers.get("content-length") === "0";
    const options = isEmpty ? {} : await readBody(call.req, decodeStartLeaseTraceRequest);
    const { managed, runtime } = openToChange(call);
    const { traceId, startedAtMs } = runtime.startTraceRecording(options);
    const { recordCredentialedGets = false } = options;
    const { principalId, leaseId, keyId: credentialId } = managed;
    const meta = { recordCredentialedGets };
    call.manager.options.audit.record({
      event: "trace.started",
      principalId,
      credentialId,
      leaseId,
      resourceId: traceId,
      outcome: "ok",
      meta,
    });
    return jsonReply(201, { traceId, active: true, startedAtMs, recordCredentialedGets }, call.requestId);
  },
  async stop(call) {
    const { managed, runtime } = openToChange(call);
    const { artifacts, audit } = call.manager.options;
    if (!runtime.tracer.active) throw new HttpError(404, "not_found", "trace_not_active");
    const trace = await runtime.stopTraceRecording();
    if (artifacts) await archiveTrace(artifacts, managed, trace).catch(log);
    const summary = traceSummary(managed, trace);
    const { principalId, leaseId, keyId: credentialId } = managed;
    const { bytes, entryCount, archived } = summary;
    const meta = { bytes, entryCount, archived };
    audit.record({
      event: "trace.stopped",
      principalId,
      credentialId,
      leaseId,
      resourceId: summary.traceId,
      outcome: "ok",
      meta,
    });
    return jsonReply(200, summary, call.requestId);
  },
  async read(call) {
    const { name, requestId, manager } = call;
    if (name && !isValidTraceId(name)) throw badRequest("invalid_trace_id");
    const { by, live } = openForReading(call);
    if (!live) return readArchive(call, "traces", by, name || undefined);
    const { managed, runtime } = live;
    if (!name) {
      const finished = runtime.tracer.finished.map((trace) => traceSummary(managed, trace));
      return jsonReply(200, { active: runtime.tracer.active, traces: finished }, requestId);
    }
    const trace = runtime.tracer.find(name);
    if (!trace) throw new HttpError(404, "not_found", "trace_not_found");
    const { principalId, leaseId } = managed;
    const { bytes, sha256 } = trace.summary;
    manager.options.audit.record({
      event: "trace.downloaded",
      principalId,
      credentialId: by?.keyId ?? managed.keyId,
      leaseId,
      resourceId: name,
      outcome: "ok",
      meta: { bytes },
    });
    return fileReply(
      trace.file,
      { filename: `${name}.belljartrace`, bytes, sha256 },
      requestId,
      traceReplyHeaders(trace.summary),
    );
  },
};

function vaultFor({ browser: { vault } }: Lease) {
  if (!vault) throw badRequest("tripwire_unavailable");
  return vault;
}

const secrets: Record<"register" | "list" | "remove", Route> = {
  async register(call) {
    openToChange(call);
    const { name, value, ...scope } = await readBody(call.req, decodeRegisterLeaseSecretRequest);
    const { managed, control: browser } = openToChange(call);
    const { principalId, leaseId, keyId: credentialId } = managed;
    // Nothing may be filled before the guards that stop a secret from leaving are in place.
    const arm = () =>
      browser.guarded().catch(() => {
        throw new HttpError(503, "service_unavailable", "secret_guards_unavailable", 250, {
          retryable: true,
        });
      });
    const handle = await vaultFor(managed).registerArmed(name, value, { ...scope, principalId }, arm);
    const meta = { type: handle.type ?? "literal", origins: handle.allowedOrigins.length };
    call.manager.options.audit.record({
      event: "secret.registered",
      principalId,
      credentialId,
      leaseId,
      resourceId: name,
      outcome: "ok",
      meta,
    });
    return jsonReply(201, handle, call.requestId);
  },
  list: (call) =>
    jsonReply(200, { secrets: vaultFor(Live.openFiles(call, false).managed).list() }, call.requestId),
  remove(call) {
    const { managed } = openToChange(call);
    const { name, manager, requestId } = call;
    if (!isValidSecretName(name)) throw badRequest("invalid_secret_name");
    const deleted = vaultFor(managed).delete(name);
    const { principalId, leaseId, keyId: credentialId } = managed;
    if (deleted)
      manager.options.audit.record({
        event: "secret.deleted",
        principalId,
        credentialId,
        leaseId,
        resourceId: name,
        outcome: "ok",
      });
    return jsonReply(200, { deleted, name }, requestId);
  },
};

const rotateProxy: Route = async (call) => {
  const { manager, req, leaseId, requestId } = call;
  const { audit } = manager.options;
  openToChange(call);
  const { proxy, closeActiveConnections } = await readBody(req, decodeRotateProxyRequest);
  const allow = { loopback: call.allowLoopbackProxy, remoteDns: call.allowRemoteProxyDns };
  const pinnedProxyHosts = proxy ? await checkedProxyHosts(proxy, allow) : undefined;
  const { managed } = openToChange(call);
  const { machine } = managed.browser;
  if (!machine.rotateProxy) throw new HttpError(501, "bad_request", "proxy_rotation_unsupported");
  const reply = machine.rotateProxy(proxy, { closeActiveConnections, pinnedProxyHosts });
  const { principalId, keyId: credentialId } = managed;
  const { tier, egressLabel, rotationCount } = reply;
  const meta = { tier, egressLabel, rotationCount };
  audit.record({ event: "lease.proxy_rotated", principalId, credentialId, leaseId, outcome: "ok", meta });
  return jsonReply(200, reply, requestId);
};

const profileSave = object<{ profileId: string; allowedOrigins?: string[]; expectedVersion?: number }>(
  {
    profileId: profileName,
    allowedOrigins: list(text(2048), 64),
    expectedVersion: int(0, Number.MAX_SAFE_INTEGER),
  },
  { required: ["profileId"] },
);
const saveProfile: Route = async (call) => {
  const { audit, profiles } = call.manager.options;
  Live.openFiles(call, true);
  const { profileId, allowedOrigins, expectedVersion } = await readBody(call.req, (raw) =>
    decode(profileSave, raw),
  );
  const { managed, runtime } = Live.openFiles(call, true);
  if (!profiles) throw badRequest("profile_store_unavailable");
  const { principalId, leaseId } = managed;
  const save = async () => {
    const captured = await runtime.captureProfileData(allowedOrigins);
    return profiles.saveAsync({ principalId, profileId, ...captured, expectedVersion });
  };
  const saved = await save().catch((error: unknown) => {
    throw profileRefusal(error);
  });
  audit.record({ event: "profile.saved", principalId, leaseId, resourceId: profileId, outcome: "ok" });
  return jsonReply(200, saved, call.requestId);
};

/** CDP for drivers: by a token in a header or, on this machine only, a short-lived ticket in the URL. */
async function openCdp({ manager, url, origin, leaseId, token }: LeaseCall) {
  if (token) {
    const grant = manager.grants.verify(token, leaseId, ["cdp_owner", "cdp_observer"]);
    return { gateway: await gatewayFor(manager, leaseId, grant), query: "" };
  }
  const raw = url.searchParams.get("token");
  if (raw)
    throw unauthorized(
      raw.startsWith("belljar_sk_") ? "api_key_in_url_forbidden" : "raw_token_in_url_forbidden",
    );
  const ticket = url.searchParams.get("ticket")?.trim();
  if (!ticket) throw unauthorized("missing_bearer");
  if (![new URL(origin), url].every(({ hostname }) => isLoopbackHost(hostname)))
    throw forbidden("loopback_ticket_requires_loopback");
  const grant = manager.grants.verifyTicket(ticket, leaseId);
  return {
    gateway: await gatewayFor(manager, leaseId, grant),
    query: `?ticket=${encodeURIComponent(ticket)}`,
  };
}
async function cdpDiscovery(call: LeaseCall, what: "version" | "list"): Promise<Response> {
  const { gateway, query } = await openCdp(call);
  const wsUrl = `${call.origin.replace(/^http/, "ws")}${HTTP_V1_ROUTES.leaseCdpWs(call.leaseId)}${query}`;
  return jsonReply(200, await gateway[what](wsUrl), call.requestId);
}
const cdpSocket: Route = async (call) => {
  const { gateway } = await openCdp(call);
  if (call.server.upgrade(call.req, { data: { gateway } })) return undefined;
  throw badRequest("websocket_upgrade_required");
};

/** By method and what follows the lease id; `*` is a name. */
const ROUTES: Readonly<Record<string, Route>> = {
  "GET ": status,
  "DELETE ": end,
  "POST /control": control,
  "POST /ops": ops,
  "DELETE /ops/*": callOff,
  "GET /downloads": (call) => downloads(call),
  "GET /downloads/*": (call) => downloads(call, call.name),
  "GET /uploads": (call) => {
    const { live } = openForReading(call);
    if (!live) throw new HttpError(404, "not_found", "lease_not_found");
    return jsonReply(200, { uploads: live.runtime.listUploads() }, call.requestId);
  },
  "POST /uploads": upload,
  "POST /traces/start": traces.start,
  "POST /traces/stop": traces.stop,
  "GET /traces": traces.read,
  "GET /traces/*": traces.read,
  "POST /secrets": secrets.register,
  "GET /secrets": secrets.list,
  "DELETE /secrets/*": secrets.remove,
  "POST /proxy": rotateProxy,
  "POST /profile/save": saveProfile,
  "GET /live": Live.livePage,
  "GET /live/stream": Live.liveStream,
  "GET /live/frame": Live.liveFrame,
  "POST /live/input": (call) => Live.liveInput(call, false),
  "POST /live/return": (call) => Live.liveInput(call, true),
  "GET /live/recording": (call) => Live.recording(call, "status"),
  "POST /live/recording/start": (call) => Live.recording(call, "start"),
  "POST /live/recording/stop": (call) => Live.recording(call, "stop"),
  "GET /live/recording/export": Live.exportRecording,
  "GET /cdp/ws": cdpSocket,
};

export async function serveLease(
  req: Request,
  url: URL,
  server: Server<SocketData>,
  requestId: string,
  options: RouteOptions,
): Promise<Response | undefined> {
  const [, rawId = "", path = ""] = /^\/v1\/leases\/([^/]+)(\/.*)?$/.exec(url.pathname) ?? [];
  const leaseId = decodeSegment(rawId, "invalid_lease_id");
  if (!leaseId || leaseId.length > 256 || /\/|\.\./.test(leaseId)) throw badRequest("invalid_lease_id");
  const call = { ...options, req, url, server, requestId, leaseId, name: "", token: extractBearerToken(req) };
  const discovery = req.method === "GET" && matchCdpDiscoveryPath(path, "/cdp");
  if (discovery) return cdpDiscovery(call, discovery);
  const route = ROUTES[`${req.method} ${path}`];
  if (route) return route(call);
  const [, folder, name = ""] = /^(.+\/)([^/]+)$/.exec(path) ?? [];
  const named = ROUTES[`${req.method} ${folder}*`];
  if (!named) throw new HttpError(404, "not_found", "route_not_found");
  return named({
    ...call,
    name: decodeSegment(name, folder === "/downloads/" ? "invalid_filename" : "invalid_name"),
  });
}
