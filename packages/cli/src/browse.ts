// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type ControlAttachReply,
  type CreateLease,
  type CreateReply,
  canonicalWireJson,
  formatGenerationEtag,
  type HandoffReason,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  type OpMap,
  type OpName,
  type OpReply,
  type RetirementReceipt,
  type WireErrorBody,
} from "@belljar/contracts";
import { isLoopbackIp, parseTargetUrl } from "@belljar/engine";
import {
  type CliOptionSpecMap,
  emitError,
  emitOutput,
  getStringList,
  getTrimmedString,
  parseCommandArgs,
  parsePositiveIntOption,
} from "./args.ts";
import {
  type BrowseSessionCursor,
  clearPendingCreateCursor,
  clearSessionCursor,
  EXIT_AMBIGUOUS,
  EXIT_ERROR,
  EXIT_OK,
  EXIT_STALE_OR_EXPIRED,
  EXIT_UNAUTHORIZED_OR_REFUSED,
  readPendingCreateCursor,
  readSessionCursor,
  resolveOrStartBrowseEndpoint,
  resolveRuntimeDir,
  sessionCursorPaths,
  withFileLock,
  writePendingCreateCursor,
  writeSessionCursor,
} from "./browse-state.ts";

const BROWSE_COMMON_OPTIONS: CliOptionSpecMap = {
  session: { type: "string" },
  endpoint: { type: "string" },
  json: { type: "boolean" },
};

function mapWireErrorToExitCode(status: number, body: WireErrorBody | null): number {
  const code = body?.error?.code;
  if (code === "action_unknown_after_dispatch" || code === "placement_unknown") {
    return EXIT_AMBIGUOUS;
  }
  if (status === 410 || code === "stale_generation" || code === "lease_expired" || code === "lease_lost") {
    return EXIT_STALE_OR_EXPIRED;
  }
  if (status === 401 || status === 403 || status === 429 || code === "capacity_refused") {
    return EXIT_UNAUTHORIZED_OR_REFUSED;
  }
  return EXIT_ERROR;
}

async function wireRequest<T>(
  url: string,
  init: {
    method: string;
    bearer: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  },
): Promise<
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: WireErrorBody | null; message: string }
> {
  let res: Response;
  let ac: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (init.timeoutMs !== undefined && init.timeoutMs > 0) {
    ac = new AbortController();
    timer = setTimeout(() => ac?.abort(), init.timeoutMs);
    timer.unref?.();
  }
  try {
    res = await fetch(url, {
      method: init.method,
      headers: {
        authorization: `Bearer ${init.bearer}`,
        ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
      redirect: "error",
      ...(ac ? { signal: ac.signal } : {}),
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: null,
      message: err instanceof Error ? err.message : "network_error",
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  if (res.status === 204) {
    return { ok: true, status: 204, data: undefined as T };
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text.length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const errBody = parsed as WireErrorBody | null;
    const msg = errBody?.error
      ? `${errBody.error.code}${errBody.error.reason ? `: ${errBody.error.reason}` : ""}`
      : `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: errBody, message: msg };
  }
  return { ok: true, status: res.status, data: parsed as T };
}

function buildBrowseEgress(targetUrl: string, allowArgs: readonly string[]): CreateLease["egress"] {
  const entries = allowArgs.length > 0 ? [...allowArgs] : [targetUrl];
  const allowedOrigins = new Set<string>();
  const allowLoopbackOrigins = new Set<string>();
  let allowPublicInternet = false;

  for (const raw of entries) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === "*") {
      allowPublicInternet = true;
      continue;
    }
    const parsed = parseTargetUrl(entry);
    if (!parsed) continue;
    if (parsed.hostname === "localhost" || isLoopbackIp(parsed.hostname)) {
      allowLoopbackOrigins.add(parsed.origin);
    } else {
      allowedOrigins.add(parsed.origin);
    }
  }

  return {
    ...(allowPublicInternet ? { allowPublicInternet: true } : {}),
    ...(allowedOrigins.size > 0 ? { allowedOrigins: [...allowedOrigins] } : {}),
    ...(allowLoopbackOrigins.size > 0 ? { allowLoopbackOrigins: [...allowLoopbackOrigins] } : {}),
  };
}

function readAllStdin(): string {
  return readFileSync(0, "utf8").replace(/\r?\n$/, "");
}

function browseUsage(): string {
  return [
    "belljar browse <subcommand> [options]",
    "",
    "Subcommands:",
    "  open <url> [--allow <origin>...] [--session NAME] [--endpoint URL] [--ttl-ms MS] [--json]",
    "  snapshot [--diff] [--query TEXT] [--session NAME] [--endpoint URL] [--json]",
    "  click <target> [--session NAME] [--endpoint URL] [--json]",
    "  fill <target> [<value> | --stdin] [--session NAME] [--endpoint URL] [--json]",
    "  handoff [--reason manual|auth_required|interactive_challenge|security_block] [--session NAME] [--json]",
    "  export-api --out <path> [--session NAME] [--endpoint URL] [--json]",
    "  close [--session NAME] [--endpoint URL] [--json]",
  ].join("\n");
}

const BROWSE_SUBCOMMAND_SPECS = {
  open: {
    allowPositionals: true,
    options: {
      allow: { type: "string" as const, multiple: true },
      "ttl-ms": { type: "string" as const },
    },
  },
  snapshot: {
    allowPositionals: false,
    options: {
      diff: { type: "boolean" as const },
      query: { type: "string" as const },
    },
  },
  click: {
    allowPositionals: true,
    options: {},
  },
  fill: {
    allowPositionals: true,
    options: {
      stdin: { type: "boolean" as const },
    },
  },
  handoff: {
    allowPositionals: false,
    options: {
      reason: { type: "string" as const },
    },
  },
  "export-api": {
    allowPositionals: false,
    options: {
      out: { type: "string" as const },
    },
  },
  close: {
    allowPositionals: false,
    options: {},
  },
} as const;

type BrowseSubcommand = keyof typeof BROWSE_SUBCOMMAND_SPECS;

export async function runBrowseCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  if (!sub || sub === "-h" || sub === "--help") {
    console.log(browseUsage());
    return EXIT_OK;
  }

  const rawJsonOnly = rest.includes("--json");
  if (!(sub in BROWSE_SUBCOMMAND_SPECS)) {
    return emitError(
      rawJsonOnly,
      "bad_request",
      `Unknown browse subcommand: ${sub}\n\n${browseUsage()}`,
      EXIT_ERROR,
    );
  }

  const spec = BROWSE_SUBCOMMAND_SPECS[sub as BrowseSubcommand];
  const parsed = parseCommandArgs(rest, { ...BROWSE_COMMON_OPTIONS, ...spec.options }, spec.allowPositionals);
  if (parsed.kind === "help") {
    console.log(browseUsage());
    return EXIT_OK;
  }
  if (parsed.kind === "error") {
    return emitError(rawJsonOnly, "bad_request", `${parsed.message}\n\n${browseUsage()}`, EXIT_ERROR);
  }

  const jsonOnly = parsed.values.json === true;
  const sessionName = getTrimmedString(parsed.values.session) ?? "default";
  const explicitEndpoint = getTrimmedString(parsed.values.endpoint);
  const runtimeDir = resolveRuntimeDir();
  const { lockPath } = sessionCursorPaths(runtimeDir, sessionName);

  if (sub === "open") {
    const targetUrl = parsed.positionals[0];
    if (!targetUrl || parsed.positionals.length > 1) {
      return emitError(jsonOnly, "bad_request", "Usage: belljar browse open <url> [options]", EXIT_ERROR);
    }
    const allowArgs = getStringList(parsed.values.allow);
    const ttlCheck = parsePositiveIntOption(
      "--ttl-ms",
      typeof parsed.values["ttl-ms"] === "string" ? parsed.values["ttl-ms"] : undefined,
      1_000,
    );
    if (!ttlCheck.ok) {
      return emitError(jsonOnly, "bad_request", ttlCheck.error, EXIT_ERROR);
    }
    const ttlMs = ttlCheck.value ?? 5 * 60_000;

    return withFileLock(lockPath, 15_000, async () => {
      const existing = readSessionCursor(runtimeDir, sessionName);
      if (existing && existing.cursor.deadlineMs > Date.now()) {
        return emitError(
          jsonOnly,
          "session_already_open",
          `Session "${sessionName}" already has a live lease (${existing.cursor.leaseId}). Run "belljar browse close --session ${sessionName}" first.`,
          EXIT_ERROR,
        );
      }

      let ep: Awaited<ReturnType<typeof resolveOrStartBrowseEndpoint>>;
      try {
        ep = await resolveOrStartBrowseEndpoint({
          ...(explicitEndpoint ? { explicitEndpoint } : {}),
          runtimeDir,
        });
      } catch (err) {
        return emitError(
          jsonOnly,
          "endpoint_unavailable",
          err instanceof Error ? err.message : String(err),
          EXIT_UNAUTHORIZED_OR_REFUSED,
        );
      }

      const createPayload: CreateLease = {
        ttlMs,
        egress: buildBrowseEgress(targetUrl, allowArgs),
      };
      const createPayloadHash = createHash("sha256").update(canonicalWireJson(createPayload)).digest("hex");
      const nowMs = Date.now();
      const existingPending = readPendingCreateCursor(runtimeDir, sessionName);
      const pendingTtlMs = existingPending?.ttlMs ?? ttlMs;
      const canReusePending =
        existingPending !== null &&
        existingPending.endpoint === ep.endpoint &&
        existingPending.targetUrl === targetUrl &&
        (!existingPending.payloadHash || existingPending.payloadHash === createPayloadHash) &&
        nowMs - existingPending.createdAt < pendingTtlMs;

      const createIdempotencyKey = canReusePending ? existingPending.idempotencyKey : randomUUID();
      if (!canReusePending) {
        writePendingCreateCursor(runtimeDir, sessionName, {
          idempotencyKey: createIdempotencyKey,
          createdAt: nowMs,
          endpoint: ep.endpoint,
          targetUrl,
          ttlMs,
          payloadHash: createPayloadHash,
        });
      }

      const createRes = await wireRequest<CreateReply>(`${ep.endpoint}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        bearer: ep.apiKey,
        headers: { "idempotency-key": createIdempotencyKey },
        body: createPayload,
      });
      if (!createRes.ok) {
        // Definite refusal or client error (4xx, including 429): clear pendingCreate cursor.
        // Uncertain failure (network error / timeout / 5xx): keep pendingCreate on disk so the
        // next `browse open` reuses the exact same idempotencyKey and reconciles without leaking a lease!
        if (createRes.status >= 400 && createRes.status < 500) {
          clearPendingCreateCursor(runtimeDir, sessionName);
        }
        const exitCode =
          createRes.status >= 500 && !createRes.error
            ? EXIT_AMBIGUOUS
            : mapWireErrorToExitCode(createRes.status, createRes.error);
        return emitError(
          jsonOnly,
          createRes.error?.error.code ?? "create_failed",
          createRes.message,
          exitCode,
        );
      }

      const handle = createRes.data.handle;
      let statusObj: LeaseStatus = createRes.data.status;
      let currentGen = statusObj.generation;

      // Persist handle/generation onto pendingCreate so if cleanup DELETE fails/times out,
      // the pending create remains recoverable on disk without leaking the lease!
      writePendingCreateCursor(runtimeDir, sessionName, {
        idempotencyKey: createIdempotencyKey,
        createdAt: canReusePending ? existingPending.createdAt : nowMs,
        endpoint: ep.endpoint,
        targetUrl,
        ttlMs,
        payloadHash: createPayloadHash,
        handle,
        leaseId: statusObj.leaseId,
        generation: currentGen,
      });

      const cleanupTimeoutCheck = parsePositiveIntOption(
        "BELLJAR_CLEANUP_TIMEOUT_MS",
        process.env.BELLJAR_CLEANUP_TIMEOUT_MS,
      );
      const cleanupTimeoutMs =
        cleanupTimeoutCheck.ok && cleanupTimeoutCheck.value !== undefined ? cleanupTimeoutCheck.value : 5_000;

      const cleanupNewLease = async (): Promise<boolean> => {
        const delRes = await wireRequest(
          `${ep.endpoint}${HTTP_V1_ROUTES.lease(handle)}?reason=engine_crash`,
          {
            method: "DELETE",
            bearer: ep.apiKey,
            headers: { "if-match": formatGenerationEtag(currentGen) },
            timeoutMs: cleanupTimeoutMs,
          },
        ).catch(() => ({ ok: false as const, status: 503, error: null, message: "delete_failed" }));
        const confirmedRetired = delRes.ok || delRes.status === 404 || delRes.status === 410;
        if (confirmedRetired) {
          clearPendingCreateCursor(runtimeDir, sessionName);
        } else {
          // Keep recoverable pendingCreate (updated with latest generation) for next retry.
          writePendingCreateCursor(runtimeDir, sessionName, {
            idempotencyKey: createIdempotencyKey,
            createdAt: canReusePending ? existingPending.createdAt : nowMs,
            endpoint: ep.endpoint,
            targetUrl,
            ttlMs,
            payloadHash: createPayloadHash,
            handle,
            leaseId: statusObj.leaseId,
            generation: currentGen,
          });
        }
        return confirmedRetired;
      };

      while (!statusObj.ready || !statusObj.owner) {
        if (
          statusObj.failureCode ||
          statusObj.state === "reaped" ||
          Date.now() >= createRes.data.acquired.deadlineMs
        ) {
          await cleanupNewLease();
          return emitError(
            jsonOnly,
            statusObj.failureCode ?? "readiness_failed",
            `Lease failed to become ready (${statusObj.failureCode ?? statusObj.state})`,
            EXIT_ERROR,
          );
        }
        const poll = await wireRequest<LeaseStatus>(
          `${ep.endpoint}${HTTP_V1_ROUTES.lease(handle)}?waitMs=2000&include=owner`,
          { method: "GET", bearer: ep.apiKey },
        );
        if (!poll.ok) {
          await cleanupNewLease();
          return emitError(
            jsonOnly,
            poll.error?.error.code ?? "ready_failed",
            poll.message,
            mapWireErrorToExitCode(poll.status, poll.error),
          );
        }
        statusObj = poll.data;
        currentGen = statusObj.generation;
      }

      const attachRes = await wireRequest<ControlAttachReply>(
        `${ep.endpoint}${HTTP_V1_ROUTES.leaseControl(handle)}`,
        {
          method: "POST",
          bearer: statusObj.owner.token,
          headers: { "if-match": formatGenerationEtag(currentGen) },
          body: { op: "attach", capability: "full" },
        },
      );
      if (!attachRes.ok) {
        await cleanupNewLease();
        return emitError(
          jsonOnly,
          attachRes.error?.error.code ?? "attach_failed",
          attachRes.message,
          mapWireErrorToExitCode(attachRes.status, attachRes.error),
        );
      }

      const sessionBearer = attachRes.data.grant.token;
      const gotoRes = await wireRequest<OpReply<"goto">>(`${ep.endpoint}${HTTP_V1_ROUTES.leaseOps(handle)}`, {
        method: "POST",
        bearer: sessionBearer,
        headers: {
          "if-match": formatGenerationEtag(currentGen),
          "idempotency-key": randomUUID(),
        },
        body: { op: "goto", args: { url: targetUrl, options: { waitUntil: "load" } } },
      });
      if (!gotoRes.ok) {
        await cleanupNewLease();
        return emitError(
          jsonOnly,
          gotoRes.error?.error.code ?? "goto_failed",
          gotoRes.message,
          mapWireErrorToExitCode(gotoRes.status, gotoRes.error),
        );
      }
      if (gotoRes.data.value.receipt.outcome === "egress_refused") {
        await cleanupNewLease();
        return emitError(
          jsonOnly,
          "egress_refused",
          gotoRes.data.value.receipt.detail ?? `Navigation to ${targetUrl} refused by egress policy`,
          EXIT_UNAUTHORIZED_OR_REFUSED,
        );
      }
      if (gotoRes.data.value.receipt.outcome !== "ok") {
        await cleanupNewLease();
        return emitError(
          jsonOnly,
          "navigation_failed",
          gotoRes.data.value.receipt.detail ??
            `Navigation to ${targetUrl} failed (${gotoRes.data.value.receipt.outcome})`,
          EXIT_ERROR,
        );
      }
      if (gotoRes.data.value.finalUrl.startsWith("chrome-error://")) {
        await cleanupNewLease();
        return emitError(
          jsonOnly,
          "navigation_failed",
          `Navigation to ${targetUrl} failed (browser error page: ${gotoRes.data.value.finalUrl})`,
          EXIT_ERROR,
        );
      }
      if (gotoRes.data.value.status === 502 || gotoRes.data.value.status === 504) {
        const bodyRes = await wireRequest<OpReply<"controlQueryText">>(
          `${ep.endpoint}${HTTP_V1_ROUTES.leaseOps(handle)}`,
          {
            method: "POST",
            bearer: sessionBearer,
            headers: {
              "if-match": formatGenerationEtag(currentGen),
              "idempotency-key": randomUUID(),
            },
            body: { op: "controlQueryText", args: { selector: "body" } },
          },
        );
        const bodyText =
          bodyRes.ok && typeof bodyRes.data.value === "string" ? bodyRes.data.value.trim() : "";
        if (/^upstream_error:\s*\S+/i.test(bodyText)) {
          await cleanupNewLease();
          return emitError(jsonOnly, "navigation_failed", bodyText, EXIT_ERROR);
        }
      }

      const cursor: BrowseSessionCursor = {
        sessionName,
        endpoint: ep.endpoint,
        isLocalDaemon: ep.isLocalDaemon,
        handle,
        leaseId: statusObj.leaseId,
        generation: currentGen,
        deadlineMs: statusObj.deadlineMs,
        latestSnapshotId: gotoRes.data.meta.latestSnapshotId,
        humanInteractionSeq: gotoRes.data.meta.humanInteractionSeq,
        updatedAtMs: Date.now(),
      };
      writeSessionCursor(runtimeDir, sessionName, cursor, sessionBearer);

      emitOutput(
        jsonOnly,
        {
          ok: true,
          session: sessionName,
          leaseId: cursor.leaseId,
          generation: cursor.generation,
          url: gotoRes.data.value.finalUrl,
          status: gotoRes.data.value.status,
          navMs: gotoRes.data.value.navMs,
        },
        `Opened ${gotoRes.data.value.finalUrl} (session=${sessionName}, lease=${cursor.leaseId}, status=${gotoRes.data.value.status ?? "n/a"})`,
      );
      return EXIT_OK;
    });
  }

  return withFileLock(lockPath, 15_000, async () => {
    const loaded = readSessionCursor(runtimeDir, sessionName);
    if (!loaded) {
      return emitError(
        jsonOnly,
        "no_active_session",
        `No active session "${sessionName}". Run "belljar browse open <url>" first.`,
        EXIT_STALE_OR_EXPIRED,
      );
    }
    const { cursor, bearer } = loaded;
    const effectiveEndpoint = explicitEndpoint?.trim()
      ? new URL(explicitEndpoint.trim()).origin
      : cursor.endpoint;

    if (sub === "close") {
      const ep = await resolveOrStartBrowseEndpoint({
        ...(cursor.isLocalDaemon ? {} : { explicitEndpoint: effectiveEndpoint }),
        runtimeDir,
      }).catch(() => null);
      if (!ep) {
        clearSessionCursor(runtimeDir, sessionName);
        return emitError(
          jsonOnly,
          "endpoint_unavailable",
          "Unable to reach endpoint to close lease",
          EXIT_ERROR,
        );
      }
      const delRes = await wireRequest<RetirementReceipt>(
        `${effectiveEndpoint}${HTTP_V1_ROUTES.lease(cursor.handle)}?reason=completed`,
        {
          method: "DELETE",
          bearer: ep.apiKey,
          headers: { "if-match": formatGenerationEtag(cursor.generation) },
        },
      );
      if (delRes.ok) {
        clearSessionCursor(runtimeDir, sessionName);
        emitOutput(
          jsonOnly,
          { ok: true, session: sessionName, retirement: delRes.data },
          `Closed session "${sessionName}" (lease=${cursor.leaseId})`,
        );
        return EXIT_OK;
      }
      if (delRes.status === 404 || delRes.status === 410) {
        clearSessionCursor(runtimeDir, sessionName);
        emitOutput(
          jsonOnly,
          { ok: true, session: sessionName, alreadyEnded: true },
          `Session "${sessionName}" was already retired or expired; cleared local cursor.`,
        );
        return EXIT_OK;
      }
      return emitError(
        jsonOnly,
        delRes.error?.error.code ?? "close_failed",
        delRes.message,
        mapWireErrorToExitCode(delRes.status, delRes.error),
      );
    }

    const runOp = async <K extends OpName>(
      op: K,
      args: OpMap[K]["args"],
      isMutation: boolean,
    ): Promise<{ ok: true; reply: OpReply<K> } | { ok: false; exitCode: number }> => {
      const payloadHash = createHash("sha256").update(canonicalWireJson({ op, args })).digest("hex");
      let opKey: string = randomUUID();
      if (isMutation) {
        if (cursor.pendingOp && cursor.pendingOp.hash === payloadHash) {
          opKey = cursor.pendingOp.key;
        } else {
          cursor.pendingOp = { key: opKey, hash: payloadHash };
          writeSessionCursor(runtimeDir, sessionName, cursor);
        }
      }

      const res = await wireRequest<OpReply<K>>(
        `${effectiveEndpoint}${HTTP_V1_ROUTES.leaseOps(cursor.handle)}`,
        {
          method: "POST",
          bearer,
          headers: {
            "if-match": formatGenerationEtag(cursor.generation),
            "idempotency-key": opKey,
          },
          body: { op, args },
        },
      );

      if (!res.ok) {
        if (
          res.status === 410 ||
          res.error?.error.code === "lease_expired" ||
          res.error?.error.code === "lease_lost"
        ) {
          clearSessionCursor(runtimeDir, sessionName);
        }
        const exitCode = mapWireErrorToExitCode(res.status, res.error);
        emitError(jsonOnly, res.error?.error.code ?? "op_failed", res.message, exitCode);
        return { ok: false, exitCode };
      }

      cursor.latestSnapshotId = res.data.meta.latestSnapshotId;
      cursor.humanInteractionSeq = res.data.meta.humanInteractionSeq;
      cursor.pendingOp = undefined;
      cursor.updatedAtMs = Date.now();
      writeSessionCursor(runtimeDir, sessionName, cursor);
      return { ok: true, reply: res.data };
    };

    if (sub === "snapshot") {
      const diff = parsed.values.diff === true;
      const query = getTrimmedString(parsed.values.query);
      const res = await runOp(
        "snapshot",
        {
          diff,
          ...(query ? { query } : {}),
        },
        false,
      );
      if (!res.ok) return res.exitCode;
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, snapshot: res.reply.value },
        res.reply.value.tree,
      );
      return EXIT_OK;
    }

    if (sub === "click") {
      const target = parsed.positionals[0];
      if (!target || parsed.positionals.length > 1) {
        return emitError(jsonOnly, "bad_request", "Usage: belljar browse click <target>", EXIT_ERROR);
      }
      const res = await runOp(
        "act",
        {
          step: { op: "click", target },
          options: {
            ...(cursor.latestSnapshotId > 0 ? { snapshotId: cursor.latestSnapshotId } : {}),
            expectedHumanInteractionSeq: cursor.humanInteractionSeq,
            throwOnRefusal: false,
          },
        },
        true,
      );
      if (!res.ok) return res.exitCode;
      const receipt = res.reply.value;
      if (receipt.effect === "refused" && receipt.evidence.reason === "stale_snapshot") {
        return emitError(
          jsonOnly,
          "stale_snapshot",
          `Target ref is stale (snapshotId=${cursor.latestSnapshotId}). Run "belljar browse snapshot" and retry with the fresh ref.`,
          EXIT_STALE_OR_EXPIRED,
        );
      }
      if (!receipt.ok) {
        return emitError(
          jsonOnly,
          receipt.evidence.reason ?? "action_failed",
          receipt.error ?? `Click failed (${receipt.effect})`,
          EXIT_ERROR,
        );
      }
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, receipt },
        `Clicked ${target} (effect=${receipt.effect}, url=${receipt.url})`,
      );
      return EXIT_OK;
    }

    if (sub === "fill") {
      const useStdin = parsed.values.stdin === true;
      const target = parsed.positionals[0];
      const value = useStdin ? readAllStdin() : parsed.positionals[1];
      if (!target || value === undefined || parsed.positionals.length > (useStdin ? 1 : 2)) {
        return emitError(
          jsonOnly,
          "bad_request",
          "Usage: belljar browse fill <target> [<value> | --stdin]",
          EXIT_ERROR,
        );
      }
      const res = await runOp(
        "act",
        {
          step: { op: "fill", target, value },
          options: {
            ...(cursor.latestSnapshotId > 0 ? { snapshotId: cursor.latestSnapshotId } : {}),
            expectedHumanInteractionSeq: cursor.humanInteractionSeq,
            throwOnRefusal: false,
          },
        },
        true,
      );
      if (!res.ok) return res.exitCode;
      const receipt = res.reply.value;
      if (receipt.effect === "refused" && receipt.evidence.reason === "stale_snapshot") {
        return emitError(
          jsonOnly,
          "stale_snapshot",
          `Target ref is stale. Run "belljar browse snapshot" and retry.`,
          EXIT_STALE_OR_EXPIRED,
        );
      }
      // Never echo filled secret/value!
      const safeReceipt = {
        ...receipt,
        evidence: {
          ...receipt.evidence,
          valueReadback: receipt.evidence.valueReadback !== undefined ? "[REDACTED]" : undefined,
        },
      };
      if (!receipt.ok) {
        return emitError(
          jsonOnly,
          receipt.evidence.reason ?? "action_failed",
          `Fill failed (${receipt.effect})`,
          EXIT_ERROR,
        );
      }
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, receipt: safeReceipt },
        `Filled ${target} (effect=${receipt.effect})`,
      );
      return EXIT_OK;
    }

    if (sub === "handoff") {
      const reasonRaw = getTrimmedString(parsed.values.reason) ?? "manual";
      if (
        reasonRaw !== "manual" &&
        reasonRaw !== "interactive_challenge" &&
        reasonRaw !== "auth_required" &&
        reasonRaw !== "security_block"
      ) {
        return emitError(
          jsonOnly,
          "bad_request",
          `Invalid --reason: "${reasonRaw}" (expected manual|auth_required|interactive_challenge|security_block)`,
          EXIT_ERROR,
        );
      }
      const reason: HandoffReason = reasonRaw;
      const res = await runOp("handoffPause", { reason }, true);
      if (!res.ok) return res.exitCode;
      emitOutput(
        jsonOnly,
        {
          ok: true,
          session: sessionName,
          state: res.reply.value.state,
          url: res.reply.value.sessionState.url,
          cookieCount: res.reply.value.sessionState.cookies.length,
        },
        `Handoff paused (state=${res.reply.value.state}, url=${res.reply.value.sessionState.url})`,
      );
      return EXIT_OK;
    }

    if (sub === "export-api") {
      const outPath = getTrimmedString(parsed.values.out);
      if (!outPath) {
        return emitError(
          jsonOnly,
          "bad_request",
          "Usage: belljar browse export-api --out <path>",
          EXIT_ERROR,
        );
      }
      const res = await runOp("exportApiSpec", {}, false);
      if (!res.ok) return res.exitCode;
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(res.reply.value, null, 2)}\n`, "utf8");
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, outPath, endpointCount: res.reply.value.endpoints.length },
        `Exported ${res.reply.value.endpoints.length} API endpoint(s) to ${outPath}`,
      );
      return EXIT_OK;
    }

    return emitError(
      jsonOnly,
      "bad_request",
      `Unknown browse subcommand: ${sub}\n\n${browseUsage()}`,
      EXIT_ERROR,
    );
  });
}
