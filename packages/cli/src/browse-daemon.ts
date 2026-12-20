import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { debuglog } from "node:util";
import { formatGenerationEtag, HTTP_V1_ROUTES, type RetirementReceipt } from "@belljar/contracts";
import { emitError, emitOutput, parseCommandArgs } from "./args.ts";
import * as Browse from "./browse-state.ts";
import { wireExit, wireRequest } from "./browse-wire.ts";

type RetireResult =
  | { ok: true; receipt?: RetirementReceipt; alreadyEnded?: boolean }
  | { ok: false; code: string; message: string; exitCode: number };

/**
 * If a local split-owner daemon front died while detached owners still hold the listener fd,
 * spawn a replacement front so subsequent browse commands adopt the live session instead of hanging.
 */
export async function recoverLocalBrowseEndpoint(
  runtimeDir: string,
  cursor: Browse.BrowseSessionCursor,
  keyOpt: { apiKey?: string },
): Promise<string> {
  if (!cursor.isLocalDaemon || Browse.isLocalDaemonFrontAlive(runtimeDir)) return cursor.endpoint;
  const ownerDir = join(runtimeDir, "o");
  if (!existsSync(ownerDir) || !readdirSync(ownerDir).some((name) => name.endsWith(".json"))) {
    return cursor.endpoint;
  }
  const ep = await Browse.resolveOrStartBrowseEndpoint({ runtimeDir, ...keyOpt, sessionOwners: true });
  return ep.endpoint;
}

/** Retires a session's lease and clears its cursor; shared by `close` and `open --replace`. */
export async function retireCursor(
  runtimeDir: string,
  sessionName: string,
  cursor: Browse.BrowseSessionCursor,
  endpointOverride: string | undefined,
  keyOpt: { apiKey?: string },
): Promise<RetireResult> {
  const endpoint = endpointOverride ?? cursor.endpoint;
  const ep = await Browse.resolveOrStartBrowseEndpoint({
    ...(cursor.isLocalDaemon ? {} : { explicitEndpoint: endpoint }),
    ...keyOpt,
    runtimeDir,
  }).catch(() => {
    debuglog("belljar")("browse-daemon: Could not read retirement response");
    return null;
  });
  if (!ep) {
    Browse.clearSessionCursor(runtimeDir, sessionName);
    return {
      ok: false,
      code: "endpoint_unavailable",
      message: "Unable to reach endpoint to close lease",
      exitCode: Browse.EXIT_ERROR,
    };
  }
  const delRes = await wireRequest<RetirementReceipt>(
    `${endpoint}${HTTP_V1_ROUTES.lease(cursor.handle)}?reason=completed`,
    { method: "DELETE", bearer: ep.apiKey, headers: { "if-match": formatGenerationEtag(cursor.generation) } },
  );
  if (delRes.ok || delRes.status === 404 || delRes.status === 410) {
    Browse.clearSessionCursor(runtimeDir, sessionName);
    return delRes.ok ? { ok: true, receipt: delRes.data } : { ok: true, alreadyEnded: true };
  }
  return {
    ok: false,
    code: delRes.error?.error.code ?? "close_failed",
    message: delRes.message,
    exitCode: wireExit(delRes),
  };
}

export function listSessions(runtimeDir: string, jsonOnly: boolean): number {
  const now = Date.now();
  const sessions = Browse.listSessionCursors(runtimeDir).map(({ name, cursor, hasBearer }) => {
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
  return Browse.EXIT_OK;
}

/** `belljar daemon status|stop` for the private daemon that `belljar browse` auto-spawns. */
export async function runLocalDaemonCommand(argv: readonly string[]): Promise<number> {
  const [sub, ...rest] = argv;
  const usageText =
    "Usage: belljar daemon <status|stop> [--json]\n\nInspect or stop the private local daemon auto-started by `belljar browse`.";
  const parsed = parseCommandArgs(rest, { json: { type: "boolean" } }, false, usageText);
  if (parsed.kind === "help") {
    console.log(usageText);
    return Browse.EXIT_OK;
  }
  const jsonOnly = parsed.kind === "ok" && parsed.values.json === true;
  if (parsed.kind === "error") return emitError(jsonOnly, "bad_request", parsed.message, Browse.EXIT_ERROR);
  const runtimeDir = Browse.resolveRuntimeDir();
  if (sub === "status") {
    const status = await Browse.localDaemonStatus(runtimeDir);
    const live = Browse.listSessionCursors(runtimeDir).filter(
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
    return status.running ? Browse.EXIT_OK : Browse.EXIT_ERROR;
  }
  if (sub !== "stop") return emitError(jsonOnly, "bad_request", usageText, Browse.EXIT_ERROR);
  const result = await Browse.stopLocalDaemon(runtimeDir);
  emitOutput(
    jsonOnly,
    { ok: true, ...result },
    result.stopped
      ? `Stopped local daemon (pid=${result.pid}${result.forced ? ", forced" : ""})`
      : result.stale
        ? "Local daemon was not running; removed stale locator"
        : "Local daemon was not running",
  );
  return Browse.EXIT_OK;
}
