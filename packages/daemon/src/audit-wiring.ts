// SPDX-License-Identifier: Apache-2.0
// Wires the node's AuditService into the daemon: lease lifecycle, grants, files, secrets, egress, routes.
import { debuglog } from "node:util";
import {
  type AccessAuditLog,
  ANON_DENIAL_BUCKET_MS,
  type ArtifactHttp,
  type ArtifactStore,
  type BrowserControl,
  classifyAnonDenialReason,
  type NetworkReceipt,
  type OpReply,
  type OpRequest,
  type RetirementReceipt,
  type WebhookOptions,
} from "@belljar/contracts";
import {
  AuditHttp,
  type AuditRecordInput,
  AuditService,
  createBridgedAccessAuditLog,
} from "@belljar/contracts/audit";
import { type DaemonAuthStore, extractBearerToken } from "./auth.ts";

const log = debuglog("belljar");
type WorkspaceAuditHook = NonNullable<Parameters<typeof ArtifactHttp.serveWorkspaceRoute>[5]>;
/** The slice of a managed lease audit reads (kept structural so lease-model can import this module). */
interface AuditedLease {
  readonly leaseId: string;
  readonly principalId: string;
  readonly credentialId: string;
  readonly failureCode?: string;
  readonly control?: Pick<BrowserControl, "networkReceipts">;
}
/** Transport failures (`net::ERR_*`) are not policy blocks; every other refused receipt is. */
const isPolicyBlock = (r: NetworkReceipt) =>
  !r.allowed &&
  !!r.blockedReason &&
  r.blockedReason !== "network_error" &&
  !r.blockedReason.startsWith("net::");

/** Secret handle names paired with their step index in `act` or `run`. */
function secretSteps(request: OpRequest): Array<{ index: number; handleName: string }> {
  type SecretStep = { secret?: unknown };
  const args = request.args as { step?: SecretStep; steps?: readonly SecretStep[] } | undefined;
  const steps = request.op === "act" ? [args?.step] : request.op === "run" ? (args?.steps ?? []) : [];
  const out: Array<{ index: number; handleName: string }> = [];
  for (let index = 0; index < steps.length; index++) {
    const s = steps[index];
    if (typeof s?.secret === "string") out.push({ index, handleName: s.secret });
  }
  return out;
}

const MAX_EGRESS_SEEN_PER_LEASE = 4096;

/** One per node. Every hook is fire-and-forget and never throws into the request path. */
export class DaemonAudit {
  private readonly retiredSeen = new WeakSet<AuditedLease>();
  private readonly egressSeen = new WeakMap<AuditedLease, Set<string>>();

  constructor(readonly service: AuditService) {}

  record(input: AuditRecordInput): void {
    this.service.recordAsync(input);
  }

  leaseCreated(lease: AuditedLease): void {
    this.record({
      event: "lease.created",
      principalId: lease.principalId,
      credentialId: lease.credentialId,
      leaseId: lease.leaseId,
      outcome: "ok",
    });
  }

  leaseRetired(lease: AuditedLease, receipt: RetirementReceipt): void {
    if (this.retiredSeen.has(lease) || receipt.leaseId !== lease.leaseId) return;
    this.retiredSeen.add(lease);
    const lost = Boolean(lease.failureCode) || receipt.reason === "engine_crash";
    this.record({
      event: lost ? "lease.lost" : "lease.ended",
      principalId: lease.principalId,
      credentialId: lease.credentialId,
      leaseId: lease.leaseId,
      outcome: lost ? "error" : "ok",
      reason: lease.failureCode ?? receipt.reason,
    });
  }

  /** Emits each refused network receipt once (exfiltration as `secret.exfil_blocked`); call before teardown. */
  observeEgress(lease: AuditedLease): void {
    let receipts: NetworkReceipt[];
    try {
      receipts = lease.control?.networkReceipts() ?? [];
    } catch (error) {
      log(`audit: network receipts unavailable for ${lease.leaseId}: ${error}`);
      return;
    }
    const seen = this.egressSeen.get(lease) ?? new Set<string>();
    this.egressSeen.set(lease, seen);
    for (const r of receipts) {
      const key = `${r.requestId}:${r.startedAtMs}`;
      if (!isPolicyBlock(r) || seen.has(key)) continue;
      if (seen.size >= MAX_EGRESS_SEEN_PER_LEASE) {
        const oldest = seen.values().next().value;
        if (oldest !== undefined) seen.delete(oldest);
      }
      seen.add(key);
      const exfil = r.blockedReason?.startsWith("exfiltration") === true;
      this.record({
        event: exfil ? "secret.exfil_blocked" : "egress.blocked",
        principalId: lease.principalId,
        leaseId: lease.leaseId,
        outcome: "denied",
        resourceId: r.origin,
        ...(r.blockedReason ? { reason: r.blockedReason } : {}),
        meta: { method: r.method, resourceType: r.resourceType },
      });
    }
  }

  /** After an op settles: secret fills (by handle name) and any newly refused egress. */
  opSettled(lease: AuditedLease | undefined, request: OpRequest, reply: OpReply | undefined): void {
    if (!lease) return;
    type StepOutcome = { ok?: unknown; outcome?: unknown; evidence?: { reason?: unknown } };
    const value = reply?.value as (StepOutcome & { steps?: readonly StepOutcome[] }) | undefined;
    for (const { index, handleName } of secretSteps(request)) {
      if (request.op === "run" && Array.isArray(value?.steps) && index >= value.steps.length) continue;
      const stepValue = request.op === "run" && Array.isArray(value?.steps) ? value.steps[index] : value;
      const refused =
        stepValue?.outcome === "secret_origin_refused" ||
        stepValue?.evidence?.reason === "secret_origin_refused";
      const reason =
        typeof stepValue?.evidence?.reason === "string"
          ? stepValue.evidence.reason
          : typeof stepValue?.outcome === "string"
            ? stepValue.outcome
            : undefined;
      this.record({
        event: "secret.filled",
        principalId: lease.principalId,
        leaseId: lease.leaseId,
        resourceId: handleName,
        outcome: refused ? "denied" : stepValue?.ok === true ? "ok" : "error",
        ...(reason ? { reason } : {}),
        meta: { handleName, op: request.op },
      });
    }
    this.observeEgress(lease);
  }

  /** A profile or file the principal touched; `resourceId` is its id or filename, never its content. */
  resource(
    event: "profile.loaded" | "profile.saved" | "file.uploaded" | "file.downloaded",
    principalId: string,
    resourceId: string,
    extra: Pick<AuditRecordInput, "leaseId" | "meta"> = {},
  ): void {
    this.record({ event, principalId, resourceId, outcome: "ok", ...extra });
  }

  readonly workspaceHook: WorkspaceAuditHook = (event, info) =>
    this.record({
      event,
      principalId: info.principalId,
      resourceId: info.filename ? `${info.workspaceId}/${info.filename}` : info.workspaceId,
      outcome: "ok",
      meta: {
        workspaceId: info.workspaceId,
        ...(info.bytes !== undefined ? { bytes: info.bytes } : {}),
        ...(info.deletedFiles !== undefined ? { deletedFiles: info.deletedFiles } : {}),
      },
    });

  /** Records `webhook.created` / `webhook.deleted` (origin only) before chaining the caller's `onMutation`. */
  webhookHook(caller?: WebhookOptions["onMutation"]): NonNullable<WebhookOptions["onMutation"]> {
    return (event, info) => {
      this.record({
        event,
        principalId: info.principalId,
        resourceId: info.webhookId,
        outcome: "ok",
        ...(info.url ? { meta: { origin: info.url } } : {}),
      });
      caller?.(event, info);
    };
  }
}

/** The node's audit owner plus the access-denial log feeding it. */
export interface DaemonAuditWiring {
  readonly audit: DaemonAudit;
  readonly auditLog: AccessAuditLog;
  close(): Promise<void>;
}

/**
 * Uses `service` (flushed, never closed) or an owned in-memory one (closed). A caller's `auditLog` is kept
 * as-is; otherwise denials bridge into the service and anonymous buckets flush on rollover and close.
 */
export function wireDaemonAudit(options: {
  nodeId: string;
  service?: AuditService;
  auditLog?: AccessAuditLog;
  artifactStore?: ArtifactStore;
}): DaemonAuditWiring {
  const owned = options.service === undefined;
  const service =
    options.service ??
    new AuditService({
      nodeId: options.nodeId,
      ...(options.artifactStore ? { artifactStore: options.artifactStore } : {}),
    });
  const bridged = options.auditLog
    ? undefined
    : createBridgedAccessAuditLog({ nodeId: options.nodeId, record: (input) => service.recordAsync(input) });
  const timer = bridged ? setInterval(() => bridged.flush(), ANON_DENIAL_BUCKET_MS) : undefined;
  timer?.unref?.();
  let closing: Promise<void> | undefined;
  return {
    audit: new DaemonAudit(service),
    auditLog: options.auditLog ?? (bridged as AccessAuditLog),
    close() {
      closing ??= (async () => {
        clearInterval(timer);
        bridged?.flush(Date.now(), true);
        await (owned ? service.close() : service.flush());
      })();
      return closing;
    },
  };
}

/** `GET /v1/audit` and `POST /v1/audit/export`; refusals also land on the access-denial log. */
export async function serveAuditRequest(
  req: Request,
  url: URL,
  ctx: { auth: DaemonAuthStore; service: AuditService | undefined; auditLog?: AccessAuditLog },
  requestId: string,
): Promise<Response> {
  const { auth, auditLog } = ctx;
  const isAdmin = auth.authenticateAdmin(extractBearerToken(req));
  const actor = auth.authenticateRequestActor(req);
  const response = await AuditHttp.serveAuditRoute(req, url, {
    service: ctx.service,
    ...(actor ? { principalId: actor.principalId } : {}),
    isAdmin,
    adminConfigured: auth.hasAdminTokens(),
    requestId,
  });
  if (auditLog && (response.status === 401 || response.status === 403)) {
    const body = (await response.clone().json()) as { error?: { reason?: string; code?: string } };
    const code = body.error?.code ?? (response.status === 401 ? "unauthorized" : "forbidden");
    const reason = body.error?.reason ?? code;
    if (actor) {
      auditLog.recordAuthenticatedDenial({
        principalId: actor.principalId,
        credentialId: actor.keyId,
        op: url.pathname,
        code,
        reason,
        status: response.status,
      });
    } else if (!isAdmin) {
      const bearer = extractBearerToken(req);
      auditLog.recordAnonymousDenial(classifyAnonDenialReason(bearer ? reason : "missing_credentials", code));
    }
  }
  return response;
}
