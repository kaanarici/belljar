// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { HTTP_V1_ROUTES } from "@belljar/contracts";
import { isProcessAlive, isProcessGroupAlive, signalProcessGroup } from "@belljar/engine";
import { validateRemoteEndpointUrl } from "@belljar/sdk";
import {
  buildLocalDaemonStartArgs,
  cleanLocalDaemonEnv,
  LOCAL_DAEMON_SPEC,
  resolveLocalDaemonIdleShutdownMs,
  resolveLocalDaemonRuntimeDir,
} from "./local-daemon-gen.ts";
import { resolveSelfInvocation } from "./self-exec.ts";

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_STALE_OR_EXPIRED = 2;
export const EXIT_UNAUTHORIZED_OR_REFUSED = 3;
export const EXIT_AMBIGUOUS = 4;

export interface LocalDaemonLocator {
  url: string;
  pid: number;
  nodeId: string;
  bootId: string;
  startedAtMs: number;
}

export interface PendingCreateCursor {
  idempotencyKey: string;
  createdAt: number;
  endpoint: string;
  targetUrl: string;
  ttlMs?: number;
  payloadHash?: string;
  handle?: string;
  leaseId?: string;
  generation?: number;
}

export interface BrowseSessionCursor {
  sessionName: string;
  endpoint: string;
  isLocalDaemon: boolean;
  handle: string;
  leaseId: string;
  generation: number;
  deadlineMs: number;
  latestSnapshotId: number;
  humanInteractionSeq: number;
  /** Writer turn last observed; acts carry it so a turn someone else took refuses before input. */
  turn?: number;
  /** Opened with `--read-only` egress: only GET/HEAD/OPTIONS leave the browser. */
  readOnly?: boolean;
  pendingOp?: {
    key: string;
    hash: string;
  };
  pendingCreate?: PendingCreateCursor;
  updatedAtMs: number;
}

export interface ResolvedBrowseEndpoint {
  endpoint: string;
  apiKey: string;
  isLocalDaemon: boolean;
  daemonPid?: number;
}

export function resolveRuntimeDir(): string {
  return resolveLocalDaemonRuntimeDir();
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms without posix chmod
  }
}

function removeIfPresent(path: string): void {
  try {
    rmSync(path, { force: true });
  } catch {
    // Cleanup is best effort, including on platforms that lock open files.
  }
}

function writeAtomicPrivateFile(filePath: string, content: string): void {
  ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
}

function sanitizeSessionName(name: string): string {
  const clean = name.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!clean || clean === "." || clean === "..") {
    throw new Error(`Invalid session name: "${name}"`);
  }
  return clean.slice(0, 64);
}

export async function withFileLock<T>(lockPath: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
  ensurePrivateDir(dirname(lockPath));
  const deadline = Date.now() + timeoutMs;
  let fd: number | null = null;

  while (Date.now() < deadline) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`, "utf8");
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;
      // Check if existing lock owner PID is dead (stale lock recovery)
      try {
        const raw = readFileSync(lockPath, "utf8").trim();
        const ownerPid = Number.parseInt(raw, 10);
        if (Number.isInteger(ownerPid) && ownerPid > 0 && !isProcessAlive(ownerPid)) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, LOCAL_DAEMON_SPEC.lockRetryMs));
    }
  }

  if (fd === null) {
    throw new Error(`Timed out waiting for lock ${lockPath}`);
  }

  try {
    return await fn();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    removeIfPresent(lockPath);
  }
}

export function sessionCursorPaths(
  runtimeDir: string,
  sessionName: string,
): {
  cursorPath: string;
  bearerPath: string;
  lockPath: string;
} {
  const safe = sanitizeSessionName(sessionName);
  const sessionsDir = join(runtimeDir, "sessions");
  return {
    cursorPath: join(sessionsDir, `${safe}.json`),
    bearerPath: join(sessionsDir, `${safe}.bearer`),
    lockPath: join(sessionsDir, `${safe}.lock`),
  };
}

export function readSessionCursor(
  runtimeDir: string,
  sessionName: string,
): { cursor: BrowseSessionCursor; bearer: string } | null {
  const { cursorPath, bearerPath } = sessionCursorPaths(runtimeDir, sessionName);
  if (!existsSync(cursorPath) || !existsSync(bearerPath)) {
    return null;
  }
  try {
    const cursor = JSON.parse(readFileSync(cursorPath, "utf8")) as BrowseSessionCursor;
    const bearer = readFileSync(bearerPath, "utf8").trim();
    if (!cursor.handle || !bearer) return null;
    return { cursor, bearer };
  } catch {
    return null;
  }
}

export function readPendingCreateCursor(runtimeDir: string, sessionName: string): PendingCreateCursor | null {
  const { cursorPath } = sessionCursorPaths(runtimeDir, sessionName);
  if (!existsSync(cursorPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(cursorPath, "utf8")) as {
      pendingCreate?: PendingCreateCursor;
    };
    const pending = parsed?.pendingCreate;
    if (
      !pending ||
      typeof pending.idempotencyKey !== "string" ||
      pending.idempotencyKey.length === 0 ||
      typeof pending.createdAt !== "number" ||
      !Number.isFinite(pending.createdAt) ||
      typeof pending.endpoint !== "string" ||
      typeof pending.targetUrl !== "string"
    ) {
      return null;
    }
    return pending;
  } catch {
    return null;
  }
}

export function writePendingCreateCursor(
  runtimeDir: string,
  sessionName: string,
  pendingCreate: PendingCreateCursor,
): void {
  const { cursorPath, bearerPath } = sessionCursorPaths(runtimeDir, sessionName);
  // Clear any stale bearer left over from an expired session before persisting a new pending create.
  if (existsSync(bearerPath)) {
    const live = readSessionCursor(runtimeDir, sessionName);
    if (!live || live.cursor.deadlineMs <= Date.now()) {
      removeIfPresent(bearerPath);
    }
  }
  writeAtomicPrivateFile(cursorPath, `${JSON.stringify({ pendingCreate }, null, 2)}\n`);
}

export function clearPendingCreateCursor(runtimeDir: string, sessionName: string): void {
  const { cursorPath, bearerPath } = sessionCursorPaths(runtimeDir, sessionName);
  if (existsSync(cursorPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cursorPath, "utf8")) as Partial<BrowseSessionCursor>;
      const hasLiveSession =
        typeof parsed.handle === "string" &&
        parsed.handle.length > 0 &&
        typeof parsed.deadlineMs === "number" &&
        parsed.deadlineMs > Date.now() &&
        existsSync(bearerPath);
      if (hasLiveSession) {
        return;
      }
    } catch {
      // corrupt cursor file, safe to remove
    }
  }
  removeIfPresent(cursorPath);
  if (existsSync(bearerPath)) {
    removeIfPresent(bearerPath);
  }
}

export function writeSessionCursor(
  runtimeDir: string,
  sessionName: string,
  cursor: BrowseSessionCursor,
  bearer?: string,
): void {
  const { cursorPath, bearerPath } = sessionCursorPaths(runtimeDir, sessionName);
  if (bearer !== undefined) {
    writeAtomicPrivateFile(bearerPath, `${bearer}\n`);
  }
  writeAtomicPrivateFile(cursorPath, `${JSON.stringify(cursor, null, 2)}\n`);
}

export function clearSessionCursor(runtimeDir: string, sessionName: string): void {
  const { cursorPath, bearerPath } = sessionCursorPaths(runtimeDir, sessionName);
  removeIfPresent(cursorPath);
  removeIfPresent(bearerPath);
}

/** Every saved session under the runtime dir, live or not; never reads bearer contents. */
export function listSessionCursors(runtimeDir: string): Array<{
  name: string;
  cursor: Partial<BrowseSessionCursor>;
  hasBearer: boolean;
}> {
  const dir = join(runtimeDir, "sessions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => {
      const name = f.slice(0, -5);
      try {
        const cursor = JSON.parse(readFileSync(join(dir, f), "utf8")) as Partial<BrowseSessionCursor>;
        return [{ name, cursor, hasBearer: existsSync(join(dir, `${name}.bearer`)) }];
      } catch {
        return [];
      }
    });
}

export interface LocalDaemonStatus {
  running: boolean;
  /** Locator exists but its process is gone or not answering health checks. */
  stale: boolean;
  locator: LocalDaemonLocator | null;
}

export function isLocalDaemonFrontAlive(runtimeDir: string): boolean {
  const locatorPath = join(runtimeDir, LOCAL_DAEMON_SPEC.locatorFile);
  if (!existsSync(locatorPath)) return false;
  try {
    const loc = JSON.parse(readFileSync(locatorPath, "utf8")) as LocalDaemonLocator;
    return Boolean(loc.url) && isProcessAlive(loc.pid);
  } catch {
    return false;
  }
}

export async function localDaemonStatus(runtimeDir: string): Promise<LocalDaemonStatus> {
  const locatorPath = join(runtimeDir, LOCAL_DAEMON_SPEC.locatorFile);
  if (!existsSync(locatorPath)) return { running: false, stale: false, locator: null };
  let locator: LocalDaemonLocator;
  try {
    locator = JSON.parse(readFileSync(locatorPath, "utf8")) as LocalDaemonLocator;
  } catch {
    return { running: false, stale: true, locator: null };
  }
  const running = Boolean(locator.url) && isProcessAlive(locator.pid) && (await isDaemonHealthy(locator.url));
  return { running, stale: !running, locator };
}

/**
 * Stops the auto-spawned local daemon under the same lock that starts it. Only signals a PID that still
 * answers the daemon health check, so a recycled PID is never killed; stale locators are just removed.
 */
export async function stopLocalDaemon(
  runtimeDir: string,
  graceMs: number = LOCAL_DAEMON_SPEC.stopGraceMs,
): Promise<{ stopped: boolean; pid?: number; forced?: boolean; stale: boolean }> {
  ensurePrivateDir(runtimeDir);
  return withFileLock(
    join(runtimeDir, LOCAL_DAEMON_SPEC.lockFile),
    LOCAL_DAEMON_SPEC.lockTimeoutMs,
    async () => {
      const status = await localDaemonStatus(runtimeDir);
      const clear = (): void => {
        rmSync(join(runtimeDir, LOCAL_DAEMON_SPEC.locatorFile), { force: true });
        for (const { name, cursor } of listSessionCursors(runtimeDir)) {
          if (cursor.isLocalDaemon) clearSessionCursor(runtimeDir, name);
        }
      };
      if (!status.running || !status.locator) {
        if (status.stale) clear();
        return { stopped: false, stale: status.stale };
      }
      const { pid } = status.locator;
      process.kill(pid, "SIGTERM");
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && (isProcessAlive(pid) || isProcessGroupAlive(pid))) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const forced = isProcessAlive(pid) || isProcessGroupAlive(pid);
      if (forced) {
        signalProcessGroup(pid, "SIGKILL");
        // SIGKILL is delivered asynchronously: wait until the process group is gone so callers never observe it alive.
        const killDeadline = Date.now() + 2_000;
        while (Date.now() < killDeadline && (isProcessAlive(pid) || isProcessGroupAlive(pid))) {
          await new Promise((r) => setTimeout(r, 25));
        }
      }
      clear();
      return { stopped: true, pid, forced, stale: false };
    },
  );
}

async function isDaemonHealthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}${HTTP_V1_ROUTES.health}`, { redirect: "error" });
    return res.ok;
  } catch {
    return false;
  }
}

export async function resolveOrStartBrowseEndpoint(options: {
  explicitEndpoint?: string;
  /** Remote API key (from --api-key-file); falls back to BELLJAR_API_KEY. */
  apiKey?: string;
  runtimeDir?: string;
  idleShutdownMs?: number;
  sessionOwners?: boolean;
}): Promise<ResolvedBrowseEndpoint> {
  const remoteEndpoint =
    options.explicitEndpoint?.trim() || process.env.BELLJAR_ENDPOINT?.trim() || undefined;

  if (remoteEndpoint) {
    const parsed = validateRemoteEndpointUrl(remoteEndpoint, true);
    const apiKey = options.apiKey?.trim() || process.env.BELLJAR_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        "Remote --endpoint requires --api-key-file, BELLJAR_API_KEY_FILE, or BELLJAR_API_KEY (never pass API keys in argv)",
      );
    }
    return {
      endpoint: parsed.origin,
      apiKey,
      isLocalDaemon: false,
    };
  }

  const runtimeDir = options.runtimeDir ?? resolveRuntimeDir();
  ensurePrivateDir(runtimeDir);
  const locatorPath = join(runtimeDir, LOCAL_DAEMON_SPEC.locatorFile);
  const keyPath = join(runtimeDir, LOCAL_DAEMON_SPEC.keyFile);
  const journalPath = join(runtimeDir, LOCAL_DAEMON_SPEC.journalFile);
  const lockPath = join(runtimeDir, LOCAL_DAEMON_SPEC.lockFile);
  const idleShutdownMs = resolveLocalDaemonIdleShutdownMs(options.idleShutdownMs);

  return withFileLock(lockPath, LOCAL_DAEMON_SPEC.lockTimeoutMs, async () => {
    // Check if an existing private local daemon is alive and healthy
    if (existsSync(locatorPath) && existsSync(keyPath)) {
      try {
        const locator = JSON.parse(readFileSync(locatorPath, "utf8")) as LocalDaemonLocator;
        const apiKey = readFileSync(keyPath, "utf8").trim();
        if (locator.url && apiKey && isProcessAlive(locator.pid) && (await isDaemonHealthy(locator.url))) {
          return {
            endpoint: locator.url,
            apiKey,
            isLocalDaemon: true,
            daemonPid: locator.pid,
          };
        }
      } catch {
        // fall through and start fresh
      }
    }

    // Private bootstrap credential (0600 on disk, never on argv). Reused across restarts: session owners that
    // outlived the previous daemon still authenticate with it.
    let apiKey = existsSync(keyPath) ? readFileSync(keyPath, "utf8").trim() : "";
    if (!apiKey) {
      apiKey = `belljar_local_${randomBytes(24).toString("base64url")}`;
      writeAtomicPrivateFile(keyPath, `${apiKey}\n`);
    }
    removeIfPresent(locatorPath);

    const { command, args } = resolveSelfInvocation(
      buildLocalDaemonStartArgs({
        idleShutdownMs,
        keyPath,
        locatorPath,
        journalPath,
        allowLoopbackEgress: true,
        ...(options.sessionOwners !== undefined ? { sessionOwners: options.sessionOwners } : {}),
      }),
    );
    const child = spawn(command, args, {
      detached: true,
      stdio: "ignore",
      env: cleanLocalDaemonEnv(),
    });
    child.unref();

    const deadline = Date.now() + LOCAL_DAEMON_SPEC.startupTimeoutMs;
    while (Date.now() < deadline) {
      if (existsSync(locatorPath)) {
        try {
          const locator = JSON.parse(readFileSync(locatorPath, "utf8")) as LocalDaemonLocator;
          if (locator.url && (await isDaemonHealthy(locator.url))) {
            return {
              endpoint: locator.url,
              apiKey,
              isLocalDaemon: true,
              daemonPid: locator.pid,
            };
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, LOCAL_DAEMON_SPEC.startupPollMs));
    }

    try {
      if (child.pid) process.kill(child.pid, "SIGKILL");
    } catch {
      // ignore
    }
    throw new Error("Timed out starting private local belljar daemon");
  });
}
