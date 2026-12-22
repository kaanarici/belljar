import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { debuglog } from "node:util";
import {
  expiryMessage,
  formatGenerationEtag,
  HTTP_V1_ROUTES,
  type LeaseStatus,
  type RetirementReceipt,
} from "@belljar/contracts";
import { emitError, emitOutput, parseCommandArgs } from "./args.ts";
import * as Browse from "./browse-state.ts";
import { wireExit, wireRequest } from "./browse-wire.ts";

type RetireResult =
  | { ok: true; receipt?: RetirementReceipt; alreadyEnded?: boolean }
  | { ok: false; code: string; message: string; exitCode: number };

/** Whether a session of the private local daemon still has its own process, which outlives the daemon. */
function hasSessionOwners(runtimeDir: string): boolean {
  const dir = join(runtimeDir, "o");
  return existsSync(dir) && readdirSync(dir).some((name) => name.endsWith(".json"));
}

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
  if (!hasSessionOwners(runtimeDir)) return cursor.endpoint;
  const ep = await Browse.resolveOrStartBrowseEndpoint({ runtimeDir, ...keyOpt, sessionOwners: true });
  return ep.endpoint;
}

/**
 * Why a saved session is over, or undefined while it is not known to be. Its server can end it long before the
 * time written here, so ask; asking is not use. A server that cannot be reached ended nothing, unless it is the
 * private one here, which stops once its last session is gone.
 */
export async function sessionEnd(
  runtimeDir: string,
  { cursor, bearer }: { cursor: Browse.BrowseSessionCursor; bearer: string },
): Promise<string | undefined> {
  if (cursor.deadlineMs <= Date.now()) return expiryMessage("deadline_expired");
  const url = `${cursor.endpoint}${HTTP_V1_ROUTES.lease(cursor.handle)}`;
  const res = await wireRequest<LeaseStatus>(url, { method: "GET", bearer, timeoutMs: 5_000 });
  if (res.ok) {
    if (res.data.state !== "revoked" && res.data.state !== "reaped") return undefined;
    return expiryMessage(res.data.retirement?.reason) ?? "This session has ended.";
  }
  if (res.status === 410) return res.message;
  const stopped = !Browse.isLocalDaemonFrontAlive(runtimeDir) && !hasSessionOwners(runtimeDir);
  return !res.error && cursor.isLocalDaemon && stopped
    ? "This session has ended, and the local server that ran it has stopped."
    : undefined;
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

export async function listSessions(runtimeDir: string, jsonOnly: boolean): Promise<number> {
  const now = Date.now();
  const row = async ({ name, cursor, hasBearer }: ReturnType<typeof Browse.listSessionCursors>[number]) => {
    const saved = hasBearer ? Browse.readSessionCursor(runtimeDir, name) : null;
    const live = saved !== null && !(await sessionEnd(runtimeDir, saved));
    return {
      session: name,
      state: live ? "live" : cursor.pendingCreate ? "pending" : "expired",
      ...(cursor.leaseId ? { leaseId: cursor.leaseId } : {}),
      ...(cursor.endpoint ? { endpoint: cursor.endpoint } : {}),
      ...(cursor.isLocalDaemon !== undefined ? { localDaemon: cursor.isLocalDaemon } : {}),
      ...(live ? { expiresInMs: (cursor.deadlineMs as number) - now } : {}),
    };
  };
  const sessions = await Promise.all(Browse.listSessionCursors(runtimeDir).map(row));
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
