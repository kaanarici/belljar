// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import type * as Contracts from "@belljar/contracts";
import {
  canonicalWireJson,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  isValidWorkspaceId,
  sessionTooLong,
  WIRE_LIMITS,
} from "@belljar/contracts";
import { isValidExtensionId, MAX_EXTENSIONS_PER_LEASE } from "@belljar/contracts/extensions";
import { isValidEngineLabel } from "@belljar/contracts/stealth";
import { buildCliEgressPolicy, parseAllowList } from "./allow.ts";
import { getStringList, parsePositiveIntOption } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import { retireCursor, sessionEnd } from "./browse-daemon.ts";
import * as Browse from "./browse-state.ts";
import { requestOp, type WireFailure, wireExit, wireRequest } from "./browse-wire.ts";
import { parseSessionStealthFlags } from "./stealth-flags.ts";

export async function openSession(command: BrowseRequest) {
  const { pos, values, badRequest, lockPath, sessionName, runtimeDir, keyOpt, fail, explicitEndpoint } =
    command;
  const targetUrl = pos[0];
  if (!targetUrl || pos.length > 1) return badRequest("Usage: belljar browse open <url> [options]");
  const allowArgs = getStringList(values.allow);
  const allowCheck = parseAllowList(allowArgs.length > 0 ? allowArgs : [targetUrl], {
    allowLoopback: true,
    flagName: allowArgs.length > 0 ? "--allow" : "<url>",
  });
  if (!allowCheck.ok) return badRequest(allowCheck.message);
  const ttlCheck = parsePositiveIntOption(
    "--ttl-ms",
    typeof values["ttl-ms"] === "string" ? values["ttl-ms"] : undefined,
    1_000,
  );
  if (!ttlCheck.ok) return badRequest(ttlCheck.error);
  const ttlMs = ttlCheck.value ?? 5 * 60_000;
  const tooLong = sessionTooLong(ttlMs);
  if (tooLong) return badRequest(`--ttl-ms: ${tooLong}`);
  const stealthCheck = parseSessionStealthFlags(values);
  if (!stealthCheck.ok) return badRequest(stealthCheck.error);
  const workspaceId = typeof values.workspace === "string" ? values.workspace.trim() : undefined;
  if (workspaceId !== undefined && !isValidWorkspaceId(workspaceId)) {
    return badRequest("--workspace must match [a-z0-9][a-z0-9._-]{0,63}");
  }
  const extensionIds = getStringList(values["extension-id"]).map((id) => id.trim());
  const badExtensionId = extensionIds.find((id) => !isValidExtensionId(id));
  if (badExtensionId !== undefined) return badRequest(`Invalid --extension-id "${badExtensionId}"`);
  if (extensionIds.length > MAX_EXTENSIONS_PER_LEASE) {
    return badRequest(`At most ${MAX_EXTENSIONS_PER_LEASE} --extension-id values are allowed`);
  }
  const engineLabel = typeof values["engine-label"] === "string" ? values["engine-label"].trim() : undefined;
  if (engineLabel !== undefined && !isValidEngineLabel(engineLabel)) {
    return badRequest("--engine-label must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}");
  }

  return Browse.withFileLock(lockPath, 15_000, async () => {
    const existing = Browse.readSessionCursor(runtimeDir, sessionName);
    if (existing && !(await sessionEnd(runtimeDir, existing))) {
      if (values.replace !== true) {
        return fail(
          "session_already_open",
          `Session "${sessionName}" already has a live lease (${existing.cursor.leaseId}). Run "belljar browse close --session ${sessionName}" first, or pass --replace.`,
        );
      }
      const retired = await retireCursor(runtimeDir, sessionName, existing.cursor, undefined, keyOpt);
      if (!retired.ok) return fail(retired.code, retired.message, retired.exitCode);
    }

    let ep: Awaited<ReturnType<typeof Browse.resolveOrStartBrowseEndpoint>>;
    try {
      ep = await Browse.resolveOrStartBrowseEndpoint({
        ...(explicitEndpoint ? { explicitEndpoint } : {}),
        ...keyOpt,
        runtimeDir,
      });
    } catch (err) {
      return fail(
        "endpoint_unavailable",
        err instanceof Error ? err.message : String(err),
        Browse.EXIT_UNAUTHORIZED_OR_REFUSED,
      );
    }

    const createPayload: Contracts.CreateLease = {
      ttlMs,
      egress: buildCliEgressPolicy(allowCheck.value, values["read-only"] === true ? { readOnly: true } : {}),
      ...stealthCheck.value,
      // Downloads `application/pdf` navigations instead of opening Chrome's viewer (`browse downloads` lists them).
      ...(values["no-pdf-viewer"] === true ? { enablePdfViewer: false } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(extensionIds.length > 0 ? { extensionIds } : {}),
      ...(engineLabel ? { engineLabel } : {}),
    };
    const createPayloadHash = createHash("sha256").update(canonicalWireJson(createPayload)).digest("hex");
    const nowMs = Date.now();
    const existingPending = Browse.readPendingCreateCursor(runtimeDir, sessionName);
    const pendingTtlMs = existingPending?.ttlMs ?? ttlMs;
    const canReusePending =
      existingPending !== null &&
      existingPending.endpoint === ep.endpoint &&
      existingPending.targetUrl === targetUrl &&
      (!existingPending.payloadHash || existingPending.payloadHash === createPayloadHash) &&
      nowMs - existingPending.createdAt < Math.min(pendingTtlMs, WIRE_LIMITS.SESSION_IDLE_MS);

    const pending = {
      idempotencyKey: canReusePending ? existingPending.idempotencyKey : randomUUID(),
      createdAt: canReusePending ? existingPending.createdAt : nowMs,
      endpoint: ep.endpoint,
      targetUrl,
      ttlMs,
      payloadHash: createPayloadHash,
    };
    if (!canReusePending) Browse.writePendingCreateCursor(runtimeDir, sessionName, pending);

    const createRes = await wireRequest<Contracts.CreateReply>(
      `${ep.endpoint}${HTTP_V1_ROUTES.leases}?waitMs=1000`,
      {
        method: "POST",
        bearer: ep.apiKey,
        headers: { "idempotency-key": pending.idempotencyKey },
        body: createPayload,
      },
    );
    if (!createRes.ok) {
      // Definite refusal or client error (4xx, including 429): clear pendingCreate cursor.
      // Uncertain failure (network error / timeout / 5xx): keep pendingCreate on disk so the
      // next `browse open` reuses the exact same idempotencyKey and reconciles without leaking a lease!
      if (createRes.status >= 400 && createRes.status < 500) {
        Browse.clearPendingCreateCursor(runtimeDir, sessionName);
      }
      const exitCode =
        createRes.status >= 500 && !createRes.error ? Browse.EXIT_AMBIGUOUS : wireExit(createRes);
      return fail(createRes.error?.error.code ?? "create_failed", createRes.message, exitCode);
    }

    return attachSession(command, { targetUrl, ep, pending, created: createRes.data });
  });
}
async function attachSession(
  command: BrowseRequest,
  {
    targetUrl,
    ep,
    pending,
    created,
  }: {
    targetUrl: string;
    ep: Awaited<ReturnType<typeof Browse.resolveOrStartBrowseEndpoint>>;
    pending: NonNullable<ReturnType<typeof Browse.readPendingCreateCursor>>;
    created: Contracts.CreateReply;
  },
) {
  const { fail, success, runtimeDir, sessionName } = command;
  const { handle } = created;
  const leaseUrl = `${ep.endpoint}${HTTP_V1_ROUTES.lease(handle)}`;
  let statusObj: Contracts.LeaseStatus = created.status;

  const leaseInfo = () => ({ handle, leaseId: statusObj.leaseId, generation: statusObj.generation });
  const savePending = () =>
    Browse.writePendingCreateCursor(runtimeDir, sessionName, { ...pending, ...leaseInfo() });
  savePending();

  const cleanupTimeoutCheck = parsePositiveIntOption(
    "BELLJAR_CLEANUP_TIMEOUT_MS",
    process.env.BELLJAR_CLEANUP_TIMEOUT_MS,
  );
  const cleanupTimeoutMs = cleanupTimeoutCheck.ok ? (cleanupTimeoutCheck.value ?? 5_000) : 5_000;

  const failOpen = async (code: string, message: string, exitCode: number = Browse.EXIT_ERROR) => {
    const delRes = await wireRequest(`${leaseUrl}?reason=engine_crash`, {
      method: "DELETE",
      bearer: ep.apiKey,
      headers: { "if-match": formatGenerationEtag(statusObj.generation) },
      timeoutMs: cleanupTimeoutMs,
    }).catch(() => ({ ok: false as const, status: 503, error: null, message: "delete_failed" }));
    if (delRes.ok || delRes.status === 404 || delRes.status === 410)
      Browse.clearPendingCreateCursor(runtimeDir, sessionName);
    else savePending();
    return fail(code, message, exitCode);
  };
  const wireFailure = (result: WireFailure, fallback: string) =>
    failOpen(result.error?.error.code ?? fallback, result.message, wireExit(result));

  while (!statusObj.ready || !statusObj.owner) {
    if (statusObj.failureCode || statusObj.state === "reaped" || Date.now() >= created.acquired.deadlineMs) {
      return failOpen(
        statusObj.failureCode ?? "readiness_failed",
        `Lease failed to become ready (${statusObj.failureCode ?? statusObj.state})`,
      );
    }
    const poll = await wireRequest<Contracts.LeaseStatus>(`${leaseUrl}?waitMs=2000&include=owner`, {
      method: "GET",
      bearer: ep.apiKey,
    });
    if (!poll.ok) return wireFailure(poll, "ready_failed");
    statusObj = poll.data;
  }

  const attachRes = await wireRequest<Contracts.ControlAttachReply>(
    `${ep.endpoint}${HTTP_V1_ROUTES.leaseControl(handle)}`,
    {
      method: "POST",
      bearer: statusObj.owner.token,
      headers: { "if-match": formatGenerationEtag(statusObj.generation) },
      body: { op: "attach", capability: "full" },
    },
  );
  if (!attachRes.ok) return wireFailure(attachRes, "attach_failed");
  const sessionBearer = attachRes.data.grant.token;
  const lease = leaseInfo();
  const openOp = <K extends Contracts.OpName>(op: K, args: Contracts.OpMap[K]["args"]) =>
    requestOp(ep.endpoint, lease, sessionBearer, randomUUID(), op, args);
  const gotoRes = await openOp("goto", { url: targetUrl, options: { waitUntil: "load" } });
  if (!gotoRes.ok) return wireFailure(gotoRes, "goto_failed");
  const nav = gotoRes.data.value;
  if (nav.receipt.outcome === "egress_refused") {
    return failOpen(
      "egress_refused",
      nav.receipt.detail ?? `Navigation to ${targetUrl} refused by egress policy`,
      Browse.EXIT_UNAUTHORIZED_OR_REFUSED,
    );
  }
  if (nav.receipt.outcome !== "ok") {
    return failOpen(
      "navigation_failed",
      nav.receipt.detail ?? `Navigation to ${targetUrl} failed (${nav.receipt.outcome})`,
    );
  }
  if (nav.finalUrl.startsWith("chrome-error://")) {
    return failOpen(
      "navigation_failed",
      `Navigation to ${targetUrl} failed (browser error page: ${nav.finalUrl})`,
    );
  }
  if (nav.status === 502 || nav.status === 504) {
    const bodyRes = await openOp("controlQueryText", { selector: "body" });
    const bodyText = bodyRes.ok && typeof bodyRes.data.value === "string" ? bodyRes.data.value.trim() : "";
    if (/^upstream_error:\s*\S+/i.test(bodyText)) return failOpen("navigation_failed", bodyText);
  }

  const cursor: Browse.BrowseSessionCursor = {
    sessionName,
    endpoint: ep.endpoint,
    isLocalDaemon: ep.isLocalDaemon,
    ...lease,
    deadlineMs: statusObj.deadlineMs,
    latestSnapshotId: gotoRes.data.meta.latestSnapshotId,
    humanInteractionSeq: gotoRes.data.meta.humanInteractionSeq,
    ...(gotoRes.data.meta.turn !== undefined ? { turn: gotoRes.data.meta.turn } : {}),
    ...(command.values["read-only"] === true ? { readOnly: true } : {}),
    updatedAtMs: Date.now(),
  };
  Browse.writeSessionCursor(runtimeDir, sessionName, cursor, sessionBearer);
  // Mounted workspace files, with the daemon-side paths `upload` steps take.
  const uploads = command.values.workspace
    ? await wireRequest<{ uploads: Array<{ filename: string; path: string }> }>(
        `${ep.endpoint}${HTTP_V1_ROUTES.lease(handle)}/uploads`,
        { method: "GET", bearer: sessionBearer },
      )
    : undefined;
  const workspaceFiles = uploads?.ok ? uploads.data.uploads : undefined;

  return success(
    {
      leaseId: cursor.leaseId,
      generation: cursor.generation,
      url: nav.finalUrl,
      status: nav.status,
      navMs: nav.navMs,
      readOnly: cursor.readOnly === true,
      ...(statusObj.ready.persona ? { persona: statusObj.ready.persona } : {}),
      ...(statusObj.ready.humanize !== undefined ? { humanize: statusObj.ready.humanize } : {}),
      ...(workspaceFiles ? { workspaceFiles } : {}),
    },
    `Opened ${nav.finalUrl} (session=${sessionName}, lease=${cursor.leaseId}, status=${nav.status ?? "n/a"})`,
  );
}
