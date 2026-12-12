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

function wireExit({ status, error }: WireFailure): number {
  const code = error?.error?.code;
  if (code === "action_unknown_after_dispatch" || code === "placement_unknown") return EXIT_AMBIGUOUS;
  if (status === 410 || code === "stale_generation" || code === "lease_expired" || code === "lease_lost")
    return EXIT_STALE_OR_EXPIRED;
  if (status === 401 || status === 403 || status === 429 || code === "capacity_refused")
    return EXIT_UNAUTHORIZED_OR_REFUSED;
  return EXIT_ERROR;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type WireFailure = { ok: false; status: number; error: WireErrorBody | null; message: string };
async function wireRequest<T>(
  url: string,
  init: {
    method: string;
    bearer: string;
    headers?: Record<string, string>;
    body?: unknown;
    timeoutMs?: number;
  },
): Promise<{ ok: true; status: number; data: T } | WireFailure> {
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

  if (res.status === 204) return { ok: true, status: 204, data: undefined as T };
  const text = await res.text();
  const parsed = parseJson(text) ?? null;
  if (!res.ok) {
    const errBody = parsed as WireErrorBody | null;
    const msg = errBody?.error
      ? `${errBody.error.code}${errBody.error.reason ? `: ${errBody.error.reason}` : ""}`
      : `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: errBody, message: msg };
  }
  return { ok: true, status: res.status, data: parsed as T };
}

function requestOp<K extends OpName>(
  endpoint: string,
  { handle, generation }: Pick<BrowseSessionCursor, "handle" | "generation">,
  bearer: string,
  key: string,
  op: K,
  args: OpMap[K]["args"],
) {
  return wireRequest<OpReply<K>>(`${endpoint}${HTTP_V1_ROUTES.leaseOps(handle)}`, {
    method: "POST",
    bearer,
    headers: { "if-match": formatGenerationEtag(generation), "idempotency-key": key },
    body: { op, args },
  });
}

function buildBrowseEgress(targetUrl: string, allowArgs: readonly string[]): CreateLease["egress"] {
  const entries = allowArgs.length ? allowArgs : [targetUrl];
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

const stringFlag = { type: "string" } as const;
const booleanFlag = { type: "boolean" } as const;
const command = (allowPositionals: boolean, options: CliOptionSpecMap = {}) => ({
  allowPositionals,
  options,
});
const positional = command(true);
const action = command(true, HUMANIZE_ACTION_CLI_OPTIONS);
const input = command(true, { stdin: booleanFlag, ...HUMANIZE_ACTION_CLI_OPTIONS });
const outputFile = command(false, { out: stringFlag });
const BROWSE_SUBCOMMAND_SPECS = {
  open: command(true, {
    allow: { ...stringFlag, multiple: true },
    "ttl-ms": stringFlag,
    replace: booleanFlag,
    ...STEALTH_SESSION_CLI_OPTIONS,
  }),
  snapshot: command(false, { diff: booleanFlag, query: stringFlag }),
  goto: positional,
  click: action,
  hover: action,
  fill: input,
  type: input,
  select: positional,
  press: action,
  scroll: action,
  back: command(false),
  forward: command(false),
  act: action,
  screenshot: outputFile,
  tabs: positional,
  resume: command(false),
  handoff: command(false, { reason: stringFlag }),
  "export-api": outputFile,
  close: command(false),
  ls: command(false),
};

type BrowseSubcommand = keyof typeof BROWSE_SUBCOMMAND_SPECS;

export async function runBrowseCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const help = () => {
    console.log(browseUsage());
    return EXIT_OK;
  };
  if (!sub || sub === "-h" || sub === "--help") return help();
  const parseError = (message: string) =>
    emitError(rest.includes("--json"), "bad_request", `${message}\n\n${browseUsage()}`, EXIT_ERROR);
  if (!(sub in BROWSE_SUBCOMMAND_SPECS)) return parseError(`Unknown browse subcommand: ${sub}`);
  const spec = BROWSE_SUBCOMMAND_SPECS[sub as BrowseSubcommand];
  const parsed = parseCommandArgs(
    sub === "scroll" ? numbersAsPositionals(rest) : rest,
    {
      session: stringFlag,
      endpoint: stringFlag,
      "api-key-file": stringFlag,
      json: booleanFlag,
      ...spec.options,
    },
    spec.allowPositionals,
  );
  if (parsed.kind === "help") return help();
  if (parsed.kind === "error") return parseError(parsed.message);
  const { values, positionals: pos } = parsed;
  const jsonOnly = values.json === true;
  const sessionName = getTrimmedString(values.session) ?? "default";
  const fail = (code: string, message: string, exitCode: number = EXIT_ERROR) =>
    emitError(jsonOnly, code, message, exitCode);
  const badRequest = (message: string) => fail("bad_request", message);
  const success = (payload: object, plainText: string) => {
    emitOutput(jsonOnly, { ok: true, session: sessionName, ...payload }, plainText);
    return EXIT_OK;
  };
  const explicitEndpoint = getTrimmedString(values.endpoint);
  const runtimeDir = resolveRuntimeDir();
  const { lockPath } = sessionCursorPaths(runtimeDir, sessionName);

  if (sub === "ls") return listSessions(runtimeDir, jsonOnly);

  let apiKey: string | undefined;
  const apiKeyFile =
    getTrimmedString(values["api-key-file"]) ?? getTrimmedString(process.env.BELLJAR_API_KEY_FILE);
  if (apiKeyFile !== undefined) {
    try {
      apiKey = readFileSync(apiKeyFile, "utf8").trim();
    } catch (err) {
      return badRequest(`Cannot read --api-key-file: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!apiKey) return badRequest(`API key file ${apiKeyFile} is empty`);
  }
  const keyOpt = apiKey ? { apiKey } : {};

  if (sub === "open") {
    const targetUrl = pos[0];
    if (!targetUrl || pos.length > 1) return badRequest("Usage: belljar browse open <url> [options]");
    const allowArgs = getStringList(values.allow);
    const ttlCheck = parsePositiveIntOption(
      "--ttl-ms",
      typeof values["ttl-ms"] === "string" ? values["ttl-ms"] : undefined,
      1_000,
    );
    if (!ttlCheck.ok) return badRequest(ttlCheck.error);
    const ttlMs = ttlCheck.value ?? 5 * 60_000;
    const stealthCheck = parseSessionStealthFlags(values);
    if (!stealthCheck.ok) return badRequest(stealthCheck.error);

    return withFileLock(lockPath, 15_000, async () => {
      const existing = readSessionCursor(runtimeDir, sessionName);
      if (existing && existing.cursor.deadlineMs > Date.now()) {
        if (values.replace !== true) {
          return fail(
            "session_already_open",
            `Session "${sessionName}" already has a live lease (${existing.cursor.leaseId}). Run "belljar browse close --session ${sessionName}" first, or pass --replace.`,
          );
        }
        const retired = await retireCursor(runtimeDir, sessionName, existing.cursor, undefined, keyOpt);
        if (!retired.ok) return fail(retired.code, retired.message, retired.exitCode);
      }

      let ep: Awaited<ReturnType<typeof resolveOrStartBrowseEndpoint>>;
      try {
        ep = await resolveOrStartBrowseEndpoint({
          ...(explicitEndpoint ? { explicitEndpoint } : {}),
          ...keyOpt,
          runtimeDir,
        });
      } catch (err) {
        return fail(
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

      const pending = {
        idempotencyKey: canReusePending ? existingPending.idempotencyKey : randomUUID(),
        createdAt: canReusePending ? existingPending.createdAt : nowMs,
        endpoint: ep.endpoint,
        targetUrl,
        ttlMs,
        payloadHash: createPayloadHash,
      };
      if (!canReusePending) writePendingCreateCursor(runtimeDir, sessionName, pending);

      const createRes = await wireRequest<CreateReply>(`${ep.endpoint}${HTTP_V1_ROUTES.leases}?waitMs=1000`, {
        method: "POST",
        bearer: ep.apiKey,
        headers: { "idempotency-key": pending.idempotencyKey },
        body: createPayload,
      });
      if (!createRes.ok) {
        // Definite refusal or client error (4xx, including 429): clear pendingCreate cursor.
        // Uncertain failure (network error / timeout / 5xx): keep pendingCreate on disk so the
        // next `browse open` reuses the exact same idempotencyKey and reconciles without leaking a lease!
        if (createRes.status >= 400 && createRes.status < 500) {
          clearPendingCreateCursor(runtimeDir, sessionName);
        }
        const exitCode = createRes.status >= 500 && !createRes.error ? EXIT_AMBIGUOUS : wireExit(createRes);
        return fail(createRes.error?.error.code ?? "create_failed", createRes.message, exitCode);
      }

      const { handle } = createRes.data;
      const leaseUrl = `${ep.endpoint}${HTTP_V1_ROUTES.lease(handle)}`;
      let statusObj: LeaseStatus = createRes.data.status;

      const leaseInfo = () => ({ handle, leaseId: statusObj.leaseId, generation: statusObj.generation });
      const savePending = () =>
        writePendingCreateCursor(runtimeDir, sessionName, { ...pending, ...leaseInfo() });
      savePending();

      const cleanupTimeoutCheck = parsePositiveIntOption(
        "BELLJAR_CLEANUP_TIMEOUT_MS",
        process.env.BELLJAR_CLEANUP_TIMEOUT_MS,
      );
      const cleanupTimeoutMs = cleanupTimeoutCheck.ok ? (cleanupTimeoutCheck.value ?? 5_000) : 5_000;

      const failOpen = async (code: string, message: string, exitCode: number = EXIT_ERROR) => {
        const delRes = await wireRequest(`${leaseUrl}?reason=engine_crash`, {
          method: "DELETE",
          bearer: ep.apiKey,
          headers: { "if-match": formatGenerationEtag(statusObj.generation) },
          timeoutMs: cleanupTimeoutMs,
        }).catch(() => ({ ok: false as const, status: 503, error: null, message: "delete_failed" }));
        if (delRes.ok || delRes.status === 404 || delRes.status === 410)
          clearPendingCreateCursor(runtimeDir, sessionName);
        else savePending();
        return fail(code, message, exitCode);
      };
      const wireFailure = (result: WireFailure, fallback: string) =>
        failOpen(result.error?.error.code ?? fallback, result.message, wireExit(result));

      while (!statusObj.ready || !statusObj.owner) {
        if (
          statusObj.failureCode ||
          statusObj.state === "reaped" ||
          Date.now() >= createRes.data.acquired.deadlineMs
        ) {
          return failOpen(
            statusObj.failureCode ?? "readiness_failed",
            `Lease failed to become ready (${statusObj.failureCode ?? statusObj.state})`,
          );
        }
        const poll = await wireRequest<LeaseStatus>(`${leaseUrl}?waitMs=2000&include=owner`, {
          method: "GET",
          bearer: ep.apiKey,
        });
        if (!poll.ok) return wireFailure(poll, "ready_failed");
        statusObj = poll.data;
      }

      const attachRes = await wireRequest<ControlAttachReply>(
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
      const openOp = <K extends OpName>(op: K, args: OpMap[K]["args"]) =>
        requestOp(ep.endpoint, lease, sessionBearer, randomUUID(), op, args);
      const gotoRes = await openOp("goto", { url: targetUrl, options: { waitUntil: "load" } });
      if (!gotoRes.ok) return wireFailure(gotoRes, "goto_failed");
      const nav = gotoRes.data.value;
      if (nav.receipt.outcome === "egress_refused") {
        return failOpen(
          "egress_refused",
          nav.receipt.detail ?? `Navigation to ${targetUrl} refused by egress policy`,
          EXIT_UNAUTHORIZED_OR_REFUSED,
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
        const bodyText =
          bodyRes.ok && typeof bodyRes.data.value === "string" ? bodyRes.data.value.trim() : "";
        if (/^upstream_error:\s*\S+/i.test(bodyText)) return failOpen("navigation_failed", bodyText);
      }

      const cursor: BrowseSessionCursor = {
        sessionName,
        endpoint: ep.endpoint,
        isLocalDaemon: ep.isLocalDaemon,
        ...lease,
        deadlineMs: statusObj.deadlineMs,
        latestSnapshotId: gotoRes.data.meta.latestSnapshotId,
        humanInteractionSeq: gotoRes.data.meta.humanInteractionSeq,
        updatedAtMs: Date.now(),
      };
      writeSessionCursor(runtimeDir, sessionName, cursor, sessionBearer);

      return success(
        {
          leaseId: cursor.leaseId,
          generation: cursor.generation,
          url: nav.finalUrl,
          status: nav.status,
          navMs: nav.navMs,
          ...(statusObj.ready.persona ? { persona: statusObj.ready.persona } : {}),
          ...(statusObj.ready.humanize !== undefined ? { humanize: statusObj.ready.humanize } : {}),
        },
        `Opened ${nav.finalUrl} (session=${sessionName}, lease=${cursor.leaseId}, status=${nav.status ?? "n/a"})`,
      );
    });
  }

  return withFileLock(lockPath, 15_000, async () => {
    const loaded = readSessionCursor(runtimeDir, sessionName);
    if (!loaded) {
      return fail(
        "no_active_session",
        `No active session "${sessionName}". Run "belljar browse open <url>" first.`,
        EXIT_STALE_OR_EXPIRED,
      );
    }
    const { cursor, bearer } = loaded;
    const effectiveEndpoint = explicitEndpoint ? new URL(explicitEndpoint).origin : cursor.endpoint;

    if (sub === "close") {
      const retired = await retireCursor(runtimeDir, sessionName, cursor, effectiveEndpoint, keyOpt);
      if (!retired.ok) return fail(retired.code, retired.message, retired.exitCode);
      if (retired.alreadyEnded)
        return success(
          { alreadyEnded: true },
          `Session "${sessionName}" was already retired or expired; cleared local cursor.`,
        );
      return success(
        { retirement: retired.receipt },
        `Closed session "${sessionName}" (lease=${cursor.leaseId})`,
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

      const res = await requestOp(effectiveEndpoint, cursor, bearer, opKey, op, args);
      if (!res.ok) {
        const code = res.error?.error.code;
        if (res.status === 410 || code === "lease_expired" || code === "lease_lost")
          clearSessionCursor(runtimeDir, sessionName);
        const exitCode = wireExit(res);
        fail(code ?? "op_failed", res.message, exitCode);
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
      const diff = values.diff === true;
      const query = getTrimmedString(values.query);
      const res = await runOp("snapshot", { diff, ...(query ? { query } : {}) }, false);
      if (!res.ok) return res.exitCode;
      return success({ snapshot: res.reply.value }, res.reply.value.tree);
    }

    const humanizeCheck = parseHumanizeActionFlags(values);
    if (!humanizeCheck.ok) return badRequest(humanizeCheck.error);
    const humanizeOverride = humanizeCheck.value;
    const actOptions = {
      ...(cursor.latestSnapshotId > 0 ? { snapshotId: cursor.latestSnapshotId } : {}),
      expectedHumanInteractionSeq: cursor.humanInteractionSeq,
      throwOnRefusal: false,
      ...(humanizeOverride !== undefined ? { humanize: humanizeOverride } : {}),
    };
    /** Runs one ActionStep; fill/type values (and their readback) never reach stdout or stderr. */
    const runStep = async (step: ActionStep, describe: (r: ActReceipt) => string): Promise<number> => {
      const sensitive = step.op === "fill" || step.op === "type";
      const res = await runOp("act", { step, options: actOptions }, true);
      if (!res.ok) return res.exitCode;
      const receipt = res.reply.value;
      if (receipt.effect === "refused" && receipt.evidence.reason === "stale_snapshot") {
        return fail(
          "stale_snapshot",
          `Target ref is stale (snapshotId=${cursor.latestSnapshotId}). Run "belljar browse snapshot" and retry with the fresh ref.`,
          EXIT_STALE_OR_EXPIRED,
        );
      }
      if (!receipt.ok) {
        return fail(
          receipt.evidence.reason ?? "action_failed",
          (!sensitive && receipt.error) || `${step.op} failed (${receipt.effect})`,
        );
      }
      const shown =
        sensitive && receipt.evidence.valueReadback !== undefined
          ? { ...receipt, evidence: { ...receipt.evidence, valueReadback: "[REDACTED]" } }
          : receipt;
      return success({ receipt: shown }, describe(receipt));
    };
    const usage = (line: string): number => badRequest(`Usage: belljar browse ${line}`);
    const describe = (label: string) => (receipt: ActReceipt) =>
      `${label} (effect=${receipt.effect}, url=${receipt.url})`;

    if (sub === "click" || sub === "hover") {
      const [target] = pos;
      if (!target || pos.length > 1) return usage(`${sub} <target>`);
      return runStep({ op: sub, target }, describe(`${sub === "click" ? "Clicked" : "Hovered"} ${target}`));
    }

    if (sub === "fill" || sub === "type") {
      const useStdin = values.stdin === true;
      const target = pos[0];
      const value = useStdin ? readAllStdin() : pos[1];
      if (!target || value === undefined || pos.length > (useStdin ? 1 : 2))
        return usage(`${sub} <target> [<${sub === "fill" ? "value" : "text"}> | --stdin]`);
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
      return runStep({ op: "select", target, value }, describe(`Selected "${value}" in ${target}`));
    }

    if (sub === "press") {
      const [key, target] = pos;
      if (!key || pos.length > 2) return usage("press <key> [<target>]");
      return runStep({ op: "press", key, ...(target ? { target } : {}) }, describe(`Pressed ${key}`));
    }

    if (sub === "scroll") {
      const deltaY = Number(pos[0]);
      if (pos.length !== 1 || !Number.isFinite(deltaY)) return usage("scroll <deltaY>");
      return runStep({ op: "scroll", deltaY }, describe(`Scrolled ${deltaY}px`));
    }

    if (sub === "back" || sub === "forward") return runStep({ op: sub }, (r) => `Went ${sub} (url=${r.url})`);

    if (sub === "act") {
      if (pos.length !== 1) return usage("act '<json-step>'");
      const step = parseJson(pos[0] as string);
      if (step === undefined) return badRequest("act expects one JSON ActionStep object");
      if (
        !step ||
        typeof step !== "object" ||
        Array.isArray(step) ||
        !("op" in step) ||
        typeof step.op !== "string"
      )
        return badRequest('act step must be an object with a string "op"');
      const { op } = step;
      return runStep(step as ActionStep, describe(`Ran ${op}`));
    }

    if (sub === "goto") {
      const [url] = pos;
      if (!url || pos.length > 1) return usage("goto <url>");
      const res = await runOp("goto", { url, options: { waitUntil: "load" } }, true);
      if (!res.ok) return res.exitCode;
      const nav = res.reply.value;
      if (nav.receipt.outcome !== "ok" || nav.finalUrl.startsWith("chrome-error://")) {
        const refused = nav.receipt.outcome === "egress_refused";
        return fail(
          refused ? "egress_refused" : "navigation_failed",
          nav.receipt.detail ?? `Navigation to ${url} failed (${nav.receipt.outcome})`,
          refused ? EXIT_UNAUTHORIZED_OR_REFUSED : EXIT_ERROR,
        );
      }
      return success(
        { url: nav.finalUrl, status: nav.status, navMs: nav.navMs },
        `Navigated to ${nav.finalUrl} (status=${nav.status ?? "n/a"})`,
      );
    }

    if (sub === "screenshot") {
      const res = await runOp("controlScreenshot", {}, false);
      if (!res.ok) return res.exitCode;
      const outPath =
        getTrimmedString(values.out) ??
        join(mkdtempSync(join(tmpdir(), "belljar-screenshot-")), `${sessionName}.png`);
      mkdirSync(dirname(outPath), { recursive: true });
      const png = Buffer.from(res.reply.value.base64, "base64");
      writeFileSync(outPath, png, { mode: 0o600 });
      return success({ outPath, bytes: png.length }, outPath);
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
      return success(
        { tabs },
        tabs.map((t) => `${t.active ? "*" : " "} ${t.targetId}  ${t.url}  ${t.title}`).join("\n"),
      );
    }

    if (sub === "resume") {
      const res = await runOp("handoffResume", {}, true);
      if (!res.ok) return res.exitCode;
      return success({ state: res.reply.meta.handoffState }, "Automation resumed");
    }

    if (sub === "handoff") {
      const raw = getTrimmedString(values.reason) ?? "manual";
      const reasons: HandoffReason[] = ["manual", "auth_required", "interactive_challenge", "security_block"];
      const reason = reasons.find((value) => value === raw);
      if (!reason) return badRequest(`Invalid --reason: "${raw}" (expected ${reasons.join("|")})`);
      const res = await runOp("handoffPause", { reason }, true);
      if (!res.ok) return res.exitCode;
      return success(
        { state: res.reply.value.state },
        `Automation paused. Run belljar browse resume --session ${sessionName} to continue.`,
      );
    }

    if (sub === "export-api") {
      const outPath = getTrimmedString(values.out);
      if (!outPath) return badRequest("Usage: belljar browse export-api --out <path>");
      const res = await runOp("exportApiSpec", {}, false);
      if (!res.ok) return res.exitCode;
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, `${JSON.stringify(res.reply.value, null, 2)}\n`, "utf8");
      return success(
        { outPath, endpointCount: res.reply.value.endpoints.length },
        `Exported ${res.reply.value.endpoints.length} API endpoint(s) to ${outPath}`,
      );
    }

    return badRequest(`Unknown browse subcommand: ${sub}\n\n${browseUsage()}`);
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
    exitCode: wireExit(delRes),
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
