// SPDX-License-Identifier: Apache-2.0
// A daemon or a router: its sessions, and what it keeps between them.
import type * as Contracts from "@belljar/contracts";
import {
  ControlAuthError,
  checkExtension,
  decodeLabels,
  HTTP_V1_ROUTES,
  ignored,
  LeaseExpiredError,
  MAX_EXTENSIONS_PER_LEASE,
} from "@belljar/contracts";
import { readExtension } from "@belljar/engine";
import { GraduatedReadsClient } from "./graduated-reads.ts";
import { type Held, HeldSession } from "./held-session.ts";
import type { SessionSpec } from "./open-options.ts";
import { idSegment, RemoteFiles, WorkspaceHandle } from "./remote-files.ts";
import { exists, RemoteHttpError, RemoteServer, type RemoteServerOptions } from "./remote-http.ts";
import { RemoteSession } from "./remote-session.ts";

const log = ignored("remote");

/** Ended sessions whose files can still be asked for by lease id. */
const MAX_REMEMBERED = 256;

/** Chrome extensions kept on the server. Load them with `open({ extensionIds })`. */
export class ExtensionsClient {
  constructor(private readonly server: RemoteServer) {}

  #path(id: string): string {
    return `${HTTP_V1_ROUTES.extensions}/${idSegment(id, "invalid_extension_id")}`;
  }
  /** ZIP bytes, or the path of a `.zip` or a folder. Checked here first, as the server will. */
  async upload(id: string, source: string | Uint8Array): Promise<Contracts.ExtensionRecord> {
    const path = this.#path(id);
    const archive = readExtension(source);
    checkExtension(archive);
    const headers = { "content-type": "application/zip" };
    return this.server.json(path, { method: "PUT", headers, body: new Uint8Array(archive) });
  }
  async list(): Promise<Contracts.ExtensionRecord[]> {
    return [...(await this.server.json<Contracts.ListExtensionsReply>(HTTP_V1_ROUTES.extensions)).extensions];
  }
  async get(id: string): Promise<Contracts.ExtensionRecord | null> {
    idSegment(id, "invalid_extension_id");
    return (await this.list()).find(({ extensionId }) => extensionId === id) ?? null;
  }
  async delete(id: string): Promise<boolean> {
    return (await this.server.json<{ deleted: boolean }>(this.#path(id), { method: "DELETE" })).deleted;
  }
}

export interface WebhookDlqQuery {
  webhookId?: string;
  limit?: number;
}

/** Events sent to a URL of yours, and those that could not be delivered. */
export class WebhooksClient {
  constructor(private readonly server: RemoteServer) {}

  register(body: Contracts.CreateWebhook): Promise<Contracts.RegisteredWebhook> {
    return this.server.json("/v1/webhooks", { method: "POST", json: body });
  }
  async list(): Promise<Contracts.Webhook[]> {
    return (await this.server.json<{ webhooks: Contracts.Webhook[] }>("/v1/webhooks")).webhooks;
  }
  delete(id: string): Promise<boolean> {
    const path = `/v1/webhooks/${encodeURIComponent(id)}`;
    return exists(this.server.send(path, { method: "DELETE" }));
  }
  /** Newest first. */
  async undelivered({ webhookId, limit }: WebhookDlqQuery = {}): Promise<Contracts.WebhookDeadLetter[]> {
    const query = new URLSearchParams();
    if (webhookId !== undefined) query.set("webhookId", webhookId);
    if (limit !== undefined) query.set("limit", String(limit));
    type Reply = { deliveries: Contracts.WebhookDeadLetter[] };
    return (await this.server.json<Reply>(`/v1/webhooks/dlq?${query}`)).deliveries;
  }
  /** Sends it again, with as many attempts as a new one. */
  async retry(deliveryId: string): Promise<Contracts.WebhookDeadLetter> {
    const path = `/v1/webhooks/dlq/${encodeURIComponent(deliveryId)}/retry`;
    return (await this.server.json<{ delivery: Contracts.WebhookDeadLetter }>(path, { method: "POST" }))
      .delivery;
  }
  drop(deliveryId: string): Promise<boolean> {
    const path = `/v1/webhooks/dlq/${encodeURIComponent(deliveryId)}`;
    return exists(this.server.send(path, { method: "DELETE" }));
  }
}

export type AuditEventsQuery = Contracts.AuditQuery & {
  /** Sees every tenant's events, not only the API key's own. */
  adminToken?: string;
};

export function listAuditEvents(
  server: RemoteServer,
  { adminToken, ...filters }: AuditEventsQuery = {},
): Promise<Contracts.AuditQueryPage> {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(filters))
    if (value !== undefined) query.set(name, String(value));
  return server.json(`${HTTP_V1_ROUTES.audit}?${query}`, adminToken ? { token: adminToken } : {});
}

export class RemoteBrowsers {
  readonly server: RemoteServer;
  readonly extensions: ExtensionsClient;
  readonly webhooks: WebhooksClient;
  readonly graduatedReads: GraduatedReadsClient;
  /** Routers find a session by its handle, callers know it by its lease id. */
  readonly #handles = new Map<string, string>();

  constructor(options: RemoteServerOptions) {
    this.server = new RemoteServer(options);
    this.extensions = new ExtensionsClient(this.server);
    this.webhooks = new WebhooksClient(this.server);
    this.graduatedReads = new GraduatedReadsClient(this.server);
  }

  #remember(leaseId: string, handle: string): void {
    this.#handles.set(leaseId, handle);
    if (this.#handles.size <= MAX_REMEMBERED) return;
    const [oldest] = this.#handles.keys();
    if (oldest) this.#handles.delete(oldest);
  }

  /** A session's files, while it is open or as they were kept when it closed. */
  files(leaseIdOrHandle: string): RemoteFiles {
    return new RemoteFiles(this.server, this.#handles.get(leaseIdOrHandle) ?? leaseIdOrHandle);
  }
  workspace(id: string): WorkspaceHandle {
    return new WorkspaceHandle(this.server, id);
  }

  /** `held` has it until this returns it, and keeps it if it could not be ended either. */
  async open(spec: SessionSpec, requestId: string, held = new Set<Held>()): Promise<RemoteSession> {
    if ((spec.extensionIds?.length ?? 0) > MAX_EXTENSIONS_PER_LEASE)
      throw new RemoteHttpError({ status: 400, code: "bad_request", reason: "too_many_extensions" });
    const { allowedOrigins, allowLoopbackOrigins, allowPublicInternet, followOffsiteRedirects } =
      spec.egressPolicy;
    const { stripResourceTypes, maxBytes, readOnly } = spec.egressPolicy;
    const { labels, workspaceId, extensionIds, renderProfile, enablePdfViewer } = spec;
    const json = {
      ttlMs: Math.max(1_000, Math.floor(spec.deadlineMs - Date.now())),
      labels,
      workspaceId,
      extensionIds: extensionIds?.length ? extensionIds : undefined,
      renderProfile,
      enablePdfViewer,
      profileId: spec.serverProfile?.profileId,
      profileAllowedOrigins: spec.serverProfile?.allowedOrigins && [...spec.serverProfile.allowedOrigins],
      persona: spec.persona,
      stealth: spec.stealth,
      humanize: spec.humanize,
      egress: {
        allowedOrigins,
        allowLoopbackOrigins,
        allowPublicInternet,
        followOffsiteRedirects,
        stripResourceTypes,
        maxBytes,
        readOnly,
      },
    } satisfies Contracts.CreateLease;
    const mine = new HeldSession(this.server, held, (signal) =>
      this.server.json<Contracts.CreateReply>(`${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        headers: { "idempotency-key": requestId },
        json,
        signal,
      }),
    );
    const { handle, status } = await mine.open();
    this.#remember(status.leaseId, handle);
    try {
      const session = await this.#attach(handle, status, spec.capability ?? "full", mine, renderProfile);
      held.delete(mine);
      return session;
    } catch (error) {
      await mine.close("engine_crash").catch(log);
      throw error;
    }
  }

  async #attach(
    handle: string,
    known: Contracts.LeaseStatus,
    capability: Contracts.ControlCapability | undefined,
    held?: HeldSession,
    renderProfile?: Contracts.RenderProfile,
  ): Promise<RemoteSession> {
    const { leaseId, deadlineMs } = known;
    let status = known;
    while (!status.ready || !status.owner) {
      if (status.failureCode) throw new Error(`Remote lease readiness failed: ${status.failureCode}`);
      const leftMs = deadlineMs - Date.now();
      if (status.state === "reaped" || status.state === "revoked" || leftMs <= 0)
        throw new LeaseExpiredError(leaseId, deadlineMs);
      if (status.ready)
        throw new ControlAuthError(
          "capability_exceeded",
          leaseId,
          "only the API key that opened it may attach",
        );
      const path = `${HTTP_V1_ROUTES.lease(handle)}?waitMs=${Math.min(2_000, leftMs)}&include=owner`;
      status = await this.server.json<Contracts.LeaseStatus>(path, {
        lease: { leaseId, generation: status.generation },
      });
    }
    const { ready, owner } = status;
    const attached = await this.server.json<Contracts.ControlAttachReply>(
      HTTP_V1_ROUTES.leaseControl(handle),
      {
        method: "POST",
        token: owner.token,
        lease: { leaseId, generation: ready.lease.generation },
        json: { op: "attach", capability: capability ?? status.attachedCapability ?? owner.capability },
      },
    );
    const lease = { leaseId, generation: ready.lease.generation };
    held ??= HeldSession.at(this.server, handle, lease);
    return new RemoteSession(this.server, { handle, ready, status, attached, held, renderProfile });
  }

  async list({
    labels = {},
    label,
  }: {
    labels?: Record<string, string>;
    label?: string;
  } = {}): Promise<Contracts.LeaseSummaryV1[]> {
    const checked = decodeLabels(labels);
    if (!checked.ok) throw new TypeError(checked.reason);
    const query = new URLSearchParams(label === undefined ? [] : [["label", label]]);
    for (const [name, value] of Object.entries(checked.value)) query.append("label", `${name}=${value}`);
    const { leases } = await this.server.json<Contracts.ListLeasesReplyV1>(
      `${HTTP_V1_ROUTES.leases}?${query}`,
    );
    return leases;
  }

  /** A session someone else opened with the same API key. */
  async attach(leaseIdOrHandle: string): Promise<RemoteSession> {
    const handle = this.#handles.get(leaseIdOrHandle) ?? leaseIdOrHandle;
    // Asked of the server that has it, so it does not matter which others are up.
    const path = `${HTTP_V1_ROUTES.lease(handle)}?include=owner`;
    const status = await this.server.json<Contracts.LeaseStatus>(path);
    this.#remember(status.leaseId, handle);
    return this.#attach(handle, status, undefined);
  }

  fetch(request: Contracts.RemoteFetchRequest, signal?: AbortSignal): Promise<Contracts.RemoteFetchReply> {
    return this.server.json(HTTP_V1_ROUTES.fetch, { method: "POST", json: request, signal });
  }
}
