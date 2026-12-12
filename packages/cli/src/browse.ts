// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ActionStep,
  type ActReceipt,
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
  listSessionCursors,
  localDaemonStatus,
  readPendingCreateCursor,
  readSessionCursor,
  resolveOrStartBrowseEndpoint,
  resolveRuntimeDir,
  sessionCursorPaths,
  stopLocalDaemon,
  withFileLock,
  writePendingCreateCursor,
  writeSessionCursor,
} from "./browse-state.ts";
import {
  HUMANIZE_ACTION_CLI_OPTIONS,
  parseHumanizeActionFlags,
  parseSessionStealthFlags,
  STEALTH_SESSION_CLI_OPTIONS,
} from "./stealth-flags.ts";

const BROWSE_COMMON_OPTIONS: CliOptionSpecMap = {
  session: { type: "string" },
  endpoint: { type: "string" },
  "api-key-file": { type: "string" },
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
    "  open <url> [--allow <o>...] [--ttl-ms MS] [--replace] [--stealth] [--persona P] [--geo G] [--humanize|--no-humanize]",
    "  goto <url>                         Navigate the open session",
    "  snapshot [--diff] [--query TEXT]   Print the accessibility tree (@eN refs)",
    "  click <target>                     Click an @eN ref or CSS selector",
    "  hover <target>                     Hover a target",
    "  fill <target> [<value> | --stdin]  Fill an input (value is never echoed)",
    "  type <target> [<text> | --stdin]   Type into a target key by key",
    "  select <target> <value>            Choose a <select> option",
    "  press <key> [<target>]             Press a key such as Enter or Tab",
    "  scroll <deltaY>                    Scroll by px (use -- before negatives: scroll -- -400)",
    "  back | forward                     History navigation",
    '  act \'<json-step>\'                  Run one raw ActionStep, e.g. \'{"op":"click","target":"@e3"}\'',
    "  screenshot [--out <path>]          Save a PNG (default: a temp file) and print its path",
    "  tabs [list | new [url] | switch <targetId> | close <targetId>]",
    "  handoff [--reason manual|auth_required|interactive_challenge|security_block]",
    "  resume",
    "  export-api --out <path>            Write observed JSON endpoints as an API spec",
    "  close                              Retire the lease",
    "  ls                                 List saved sessions in the runtime dir",
    "",
    "Stealth flags on open: --stealth, --persona <preset>, --geo <code>, --seed <v>, --locale <tag>, --timezone <tz>, --color-scheme <light|dark>, --humanize, --no-humanize, --humanize-speed <n>, --humanize-seed <n>",
    "Input override flags on click/hover/fill/type/press/scroll/act: --humanize, --no-humanize, --humanize-speed <n>, --humanize-seed <n>",
    "Common options: --session NAME (default: default), --endpoint URL, --api-key-file <path>, --json",
  ].join("\n");
}

const NONE = { allowPositionals: false, options: {} } as const;
const POSITIONAL = { allowPositionals: true, options: {} } as const;
const POSITIONAL_HUMANIZE = { allowPositionals: true, options: HUMANIZE_ACTION_CLI_OPTIONS } as const;

const BROWSE_SUBCOMMAND_SPECS = {
  open: {
    allowPositionals: true,
    options: {
      allow: { type: "string" as const, multiple: true },
      "ttl-ms": { type: "string" as const },
      replace: { type: "boolean" as const },
      ...STEALTH_SESSION_CLI_OPTIONS,
    },
  },
  snapshot: {
    allowPositionals: false,
    options: {
      diff: { type: "boolean" as const },
      query: { type: "string" as const },
    },
  },
  goto: POSITIONAL,
  click: POSITIONAL_HUMANIZE,
  hover: POSITIONAL_HUMANIZE,
  fill: {
    allowPositionals: true,
    options: { stdin: { type: "boolean" as const }, ...HUMANIZE_ACTION_CLI_OPTIONS },
  },
  type: {
    allowPositionals: true,
    options: { stdin: { type: "boolean" as const }, ...HUMANIZE_ACTION_CLI_OPTIONS },
  },
  select: POSITIONAL,
  press: POSITIONAL_HUMANIZE,
  scroll: POSITIONAL_HUMANIZE,
  back: NONE,
  forward: NONE,
  act: POSITIONAL_HUMANIZE,
  screenshot: { allowPositionals: false, options: { out: { type: "string" as const } } },
  tabs: POSITIONAL,
  resume: NONE,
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
  close: NONE,
  ls: NONE,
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
  const parsed = parseCommandArgs(
    sub === "scroll" ? numbersAsPositionals(rest) : rest,
    { ...BROWSE_COMMON_OPTIONS, ...spec.options },
    spec.allowPositionals,
  );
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

  if (sub === "ls") return listSessions(runtimeDir, jsonOnly);

  let apiKey: string | undefined;
  const apiKeyFile =
    getTrimmedString(parsed.values["api-key-file"]) ?? getTrimmedString(process.env.BELLJAR_API_KEY_FILE);
  if (apiKeyFile !== undefined) {
    try {
      apiKey = readFileSync(apiKeyFile, "utf8").trim();
    } catch (err) {
      return emitError(
        jsonOnly,
        "bad_request",
        `Cannot read --api-key-file: ${err instanceof Error ? err.message : String(err)}`,
        EXIT_ERROR,
      );
    }
    if (!apiKey) return emitError(jsonOnly, "bad_request", `API key file ${apiKeyFile} is empty`, EXIT_ERROR);
  }
  const keyOpt = apiKey ? { apiKey } : {};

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
    const stealthCheck = parseSessionStealthFlags(parsed.values);
    if (!stealthCheck.ok) {
      return emitError(jsonOnly, "bad_request", stealthCheck.error, EXIT_ERROR);
    }

    return withFileLock(lockPath, 15_000, async () => {
      const existing = readSessionCursor(runtimeDir, sessionName);
      if (existing && existing.cursor.deadlineMs > Date.now()) {
        if (parsed.values.replace !== true) {
          return emitError(
            jsonOnly,
            "session_already_open",
            `Session "${sessionName}" already has a live lease (${existing.cursor.leaseId}). Run "belljar browse close --session ${sessionName}" first, or pass --replace.`,
            EXIT_ERROR,
          );
        }
        const retired = await retireCursor(runtimeDir, sessionName, existing.cursor, undefined, keyOpt);
        if (!retired.ok) return emitError(jsonOnly, retired.code, retired.message, retired.exitCode);
      }

      let ep: Awaited<ReturnType<typeof resolveOrStartBrowseEndpoint>>;
      try {
        ep = await resolveOrStartBrowseEndpoint({
          ...(explicitEndpoint ? { explicitEndpoint } : {}),
          ...keyOpt,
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
        ...stealthCheck.value,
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
          ...(statusObj.ready.persona ? { persona: statusObj.ready.persona } : {}),
          ...(statusObj.ready.humanize !== undefined ? { humanize: statusObj.ready.humanize } : {}),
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
      const retired = await retireCursor(runtimeDir, sessionName, cursor, effectiveEndpoint, keyOpt);
      if (!retired.ok) return emitError(jsonOnly, retired.code, retired.message, retired.exitCode);
      if (retired.alreadyEnded) {
        emitOutput(
          jsonOnly,
          { ok: true, session: sessionName, alreadyEnded: true },
          `Session "${sessionName}" was already retired or expired; cleared local cursor.`,
        );
      } else {
        emitOutput(
          jsonOnly,
          { ok: true, session: sessionName, retirement: retired.receipt },
          `Closed session "${sessionName}" (lease=${cursor.leaseId})`,
        );
      }
      return EXIT_OK;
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

    const humanizeCheck = parseHumanizeActionFlags(parsed.values);
    if (!humanizeCheck.ok) {
      return emitError(jsonOnly, "bad_request", humanizeCheck.error, EXIT_ERROR);
    }
    const humanizeOverride = humanizeCheck.value;
    const actOptions = () => ({
      ...(cursor.latestSnapshotId > 0 ? { snapshotId: cursor.latestSnapshotId } : {}),
      expectedHumanInteractionSeq: cursor.humanInteractionSeq,
      throwOnRefusal: false,
      ...(humanizeOverride !== undefined ? { humanize: humanizeOverride } : {}),
    });
    /** Runs one ActionStep; fill/type values (and their readback) never reach stdout or stderr. */
    const runStep = async (step: ActionStep, describe: (r: ActReceipt) => string): Promise<number> => {
      const sensitive = step.op === "fill" || step.op === "type";
      const res = await runOp("act", { step, options: actOptions() }, true);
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
          (!sensitive && receipt.error) || `${step.op} failed (${receipt.effect})`,
          EXIT_ERROR,
        );
      }
      const shown =
        sensitive && receipt.evidence.valueReadback !== undefined
          ? { ...receipt, evidence: { ...receipt.evidence, valueReadback: "[REDACTED]" } }
          : receipt;
      emitOutput(jsonOnly, { ok: true, session: sessionName, receipt: shown }, describe(receipt));
      return EXIT_OK;
    };
    const pos = parsed.positionals;
    const usage = (line: string): number =>
      emitError(jsonOnly, "bad_request", `Usage: belljar browse ${line}`, EXIT_ERROR);
    const effect = (r: ActReceipt): string => `effect=${r.effect}, url=${r.url}`;

    if (sub === "click" || sub === "hover") {
      const [target] = pos;
      if (!target || pos.length > 1) return usage(`${sub} <target>`);
      return runStep(
        { op: sub, target },
        (r) => `${sub === "click" ? "Clicked" : "Hovered"} ${target} (${effect(r)})`,
      );
    }

    if (sub === "fill" || sub === "type") {
      const useStdin = parsed.values.stdin === true;
      const target = pos[0];
      const value = useStdin ? readAllStdin() : pos[1];
      if (!target || value === undefined || pos.length > (useStdin ? 1 : 2)) {
        return usage(`${sub} <target> [<${sub === "fill" ? "value" : "text"}> | --stdin]`);
      }
      const step: ActionStep =
        sub === "fill" ? { op: "fill", target, value } : { op: "type", target, text: value };
      return runStep(
        step,
        (r) => `${sub === "fill" ? "Filled" : "Typed into"} ${target} (effect=${r.effect})`,
      );
    }

    if (sub === "select") {
      const [target, value] = pos;
      if (!target || value === undefined || pos.length > 2) return usage("select <target> <value>");
      return runStep(
        { op: "select", target, value },
        (r) => `Selected "${value}" in ${target} (${effect(r)})`,
      );
    }

    if (sub === "press") {
      const [key, target] = pos;
      if (!key || pos.length > 2) return usage("press <key> [<target>]");
      return runStep(
        { op: "press", key, ...(target ? { target } : {}) },
        (r) => `Pressed ${key} (${effect(r)})`,
      );
    }

    if (sub === "scroll") {
      const deltaY = Number(pos[0]);
      if (pos.length !== 1 || !Number.isFinite(deltaY)) return usage("scroll <deltaY>");
      return runStep({ op: "scroll", deltaY }, (r) => `Scrolled ${deltaY}px (${effect(r)})`);
    }

    if (sub === "back" || sub === "forward") {
      return runStep({ op: sub }, (r) => `Went ${sub} (url=${r.url})`);
    }

    if (sub === "act") {
      if (pos.length !== 1) return usage("act '<json-step>'");
      let step: unknown;
      try {
        step = JSON.parse(pos[0] as string);
      } catch {
        return emitError(jsonOnly, "bad_request", "act expects one JSON ActionStep object", EXIT_ERROR);
      }
      if (
        typeof step !== "object" ||
        step === null ||
        Array.isArray(step) ||
        typeof (step as { op?: unknown }).op !== "string"
      ) {
        return emitError(
          jsonOnly,
          "bad_request",
          'act step must be an object with a string "op"',
          EXIT_ERROR,
        );
      }
      const op = (step as { op: string }).op;
      return runStep(step as ActionStep, (r) => `Ran ${op} (${effect(r)})`);
    }

    if (sub === "goto") {
      const [url] = pos;
      if (!url || pos.length > 1) return usage("goto <url>");
      const res = await runOp("goto", { url, options: { waitUntil: "load" } }, true);
      if (!res.ok) return res.exitCode;
      const nav = res.reply.value;
      if (nav.receipt.outcome !== "ok" || nav.finalUrl.startsWith("chrome-error://")) {
        const refused = nav.receipt.outcome === "egress_refused";
        return emitError(
          jsonOnly,
          refused ? "egress_refused" : "navigation_failed",
          nav.receipt.detail ?? `Navigation to ${url} failed (${nav.receipt.outcome})`,
          refused ? EXIT_UNAUTHORIZED_OR_REFUSED : EXIT_ERROR,
        );
      }
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, url: nav.finalUrl, status: nav.status, navMs: nav.navMs },
        `Navigated to ${nav.finalUrl} (status=${nav.status ?? "n/a"})`,
      );
      return EXIT_OK;
    }

    if (sub === "screenshot") {
      const res = await runOp("controlScreenshot", {}, false);
      if (!res.ok) return res.exitCode;
      const outPath =
        getTrimmedString(parsed.values.out) ??
        join(mkdtempSync(join(tmpdir(), "belljar-screenshot-")), `${sessionName}.png`);
      mkdirSync(dirname(outPath), { recursive: true });
      const png = Buffer.from(res.reply.value.base64, "base64");
      writeFileSync(outPath, png, { mode: 0o600 });
      emitOutput(jsonOnly, { ok: true, session: sessionName, outPath, bytes: png.length }, outPath);
      return EXIT_OK;
    }

    if (sub === "tabs") {
      const [action = "list", arg] = pos;
      if (pos.length > 2) return usage("tabs [list | new [url] | switch <targetId> | close <targetId>]");
      if (action === "new") {
        const res = await runOp("tabOpen", arg ? { url: arg } : {}, true);
        if (!res.ok) return res.exitCode;
      } else if (action === "switch" || action === "close") {
        if (!arg) return usage(`tabs ${action} <targetId>`);
        const res = await runOp(action === "switch" ? "tabSwitch" : "tabClose", { targetId: arg }, true);
        if (!res.ok) return res.exitCode;
      } else if (action !== "list") {
        return usage("tabs [list | new [url] | switch <targetId> | close <targetId>]");
      }
      const list = await runOp("tabList", {}, false);
      if (!list.ok) return list.exitCode;
      const tabs = list.reply.value;
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, tabs },
        tabs.map((t) => `${t.active ? "*" : " "} ${t.targetId}  ${t.url}  ${t.title}`).join("\n"),
      );
      return EXIT_OK;
    }

    if (sub === "resume") {
      const res = await runOp("handoffResume", {}, true);
      if (!res.ok) return res.exitCode;
      emitOutput(
        jsonOnly,
        { ok: true, session: sessionName, state: res.reply.meta.handoffState },
        "Automation resumed",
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
        },
        `Automation paused. Run belljar browse resume --session ${sessionName} to continue.`,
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

/** parseArgs treats "-400" as a flag; move bare negative numbers after "--" so they stay positional. */
function numbersAsPositionals(argv: readonly string[]): string[] {
  if (argv.includes("--")) return [...argv];
  const numeric = argv.filter((a) => /^-\d+(\.\d+)?$/.test(a));
  return numeric.length === 0 ? [...argv] : [...argv.filter((a) => !numeric.includes(a)), "--", ...numeric];
}

type RetireResult =
  | { ok: true; receipt?: RetirementReceipt; alreadyEnded?: boolean }
  | { ok: false; code: string; message: string; exitCode: number };

/** Retires a session's lease and clears its cursor; shared by `close` and `open --replace`. */
async function retireCursor(
  runtimeDir: string,
  sessionName: string,
  cursor: BrowseSessionCursor,
  endpointOverride: string | undefined,
  keyOpt: { apiKey?: string },
): Promise<RetireResult> {
  const endpoint = endpointOverride ?? cursor.endpoint;
  const ep = await resolveOrStartBrowseEndpoint({
    ...(cursor.isLocalDaemon ? {} : { explicitEndpoint: endpoint }),
    ...keyOpt,
    runtimeDir,
  }).catch(() => null);
  if (!ep) {
    clearSessionCursor(runtimeDir, sessionName);
    return {
      ok: false,
      code: "endpoint_unavailable",
      message: "Unable to reach endpoint to close lease",
      exitCode: EXIT_ERROR,
    };
  }
  const delRes = await wireRequest<RetirementReceipt>(
    `${endpoint}${HTTP_V1_ROUTES.lease(cursor.handle)}?reason=completed`,
    { method: "DELETE", bearer: ep.apiKey, headers: { "if-match": formatGenerationEtag(cursor.generation) } },
  );
  if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
    clearSessionCursor(runtimeDir, sessionName);
    return delRes.ok ? { ok: true, receipt: delRes.data } : { ok: true, alreadyEnded: true };
  }
  return {
    ok: false,
    code: delRes.error?.error.code ?? "close_failed",
    message: delRes.message,
    exitCode: mapWireErrorToExitCode(delRes.status, delRes.error),
  };
}

function listSessions(runtimeDir: string, jsonOnly: boolean): number {
  const now = Date.now();
  const sessions = listSessionCursors(runtimeDir).map(({ name, cursor, hasBearer }) => {
    const live = hasBearer && typeof cursor.deadlineMs === "number" && cursor.deadlineMs > now;
    return {
      session: name,
      state: live ? "live" : cursor.pendingCreate ? "pending" : "expired",
      ...(cursor.leaseId ? { leaseId: cursor.leaseId } : {}),
      ...(cursor.endpoint ? { endpoint: cursor.endpoint } : {}),
      ...(cursor.isLocalDaemon !== undefined ? { localDaemon: cursor.isLocalDaemon } : {}),
      ...(live ? { expiresInMs: (cursor.deadlineMs as number) - now } : {}),
    };
  });
  emitOutput(
    jsonOnly,
    { ok: true, runtimeDir, sessions },
    sessions.length === 0
      ? `No saved sessions in ${runtimeDir}`
      : sessions
          .map(
            (s) =>
              `${s.session}\t${s.state}${s.expiresInMs !== undefined ? ` (${Math.round(s.expiresInMs / 1000)}s left)` : ""}${s.leaseId ? `\tlease=${s.leaseId}` : ""}${s.endpoint ? `\t${s.endpoint}` : ""}`,
          )
          .join("\n"),
  );
  return EXIT_OK;
}

/** `belljar daemon status|stop` for the private daemon that `belljar browse` auto-spawns. */
export async function runLocalDaemonCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const usageText =
    "Usage: belljar daemon <status|stop> [--json]\n\nInspect or stop the private local daemon auto-started by `belljar browse`.";
  const parsed = parseCommandArgs(rest, { json: { type: "boolean" } }, false, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return EXIT_OK;
  }
  const jsonOnly = parsed.kind === "ok" && parsed.values.json === true;
  if (parsed.kind === "error") return emitError(jsonOnly, "bad_request", parsed.message, EXIT_ERROR);
  const runtimeDir = resolveRuntimeDir();
  if (sub === "status") {
    const status = await localDaemonStatus(runtimeDir);
    const live = listSessionCursors(runtimeDir).filter(
      (s) => s.hasBearer && s.cursor.isLocalDaemon && (s.cursor.deadlineMs ?? 0) > Date.now(),
    ).length;
    const loc = status.locator;
    emitOutput(
      jsonOnly,
      {
        ok: true,
        running: status.running,
        stale: status.stale,
        runtimeDir,
        ...(loc ? { pid: loc.pid, url: loc.url, startedAtMs: loc.startedAtMs } : {}),
        liveSessions: live,
      },
      status.running && loc
        ? `Local daemon running (pid=${loc.pid}, url=${loc.url}, up ${Math.round((Date.now() - loc.startedAtMs) / 1000)}s, ${live} live session(s))`
        : status.stale
          ? `Local daemon not running (stale locator in ${runtimeDir})`
          : "Local daemon not running",
    );
    return status.running ? EXIT_OK : EXIT_ERROR;
  }
  if (sub !== "stop") return emitError(jsonOnly, "bad_request", usageText, EXIT_ERROR);
  const result = await stopLocalDaemon(runtimeDir);
  emitOutput(
    jsonOnly,
    { ok: true, ...result },
    result.stopped
      ? `Stopped local daemon (pid=${result.pid}${result.forced ? ", forced" : ""})`
      : result.stale
        ? "Local daemon was not running; removed stale locator"
        : "Local daemon was not running",
  );
  return EXIT_OK;
}
