// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { platform } from "node:os";
import { join, resolve } from "node:path";
import {
  type ControlAttachReply,
  type ControlIssueReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
} from "@belljar/contracts";
import type {
  AdapterStartConfig,
  ArchAdapter,
  BootMode,
  DownloadEntry,
  FaultHooks,
  OwnedProcess,
  SessionCreateOptions,
  SessionHandle,
  UploadedFileReceipt,
  WireCounters,
} from "../src/adapter.ts";
import { isPidAlive } from "../src/metrics.ts";
import { type ProxyFaultMode, TcpFaultProxy } from "../src/tcp-proxy.ts";

interface SpawnedHost {
  readonly nodeId: string;
  bootId: string;
  port: number;
  adminPort: number;
  pid: number;
  proc: Bun.Subprocess;
  proxy: TcpFaultProxy;
  proxyOrigin: string;
  readonly journalDbPath: string;
  lastKnownBrowserPids: number[];
}

interface SpawnedRouter {
  port: number;
  origin: string;
  adminPort: number;
  pid: number;
  proc: Bun.Subprocess;
}

interface DiskFullState {
  readonly dmgPath: string;
  readonly mountPoint: string;
  readonly fillerPath: string;
}

const HOST_PROC_SCRIPT = resolve(import.meta.dir, "belljar-host-proc.ts");
const ROUTER_PROC_SCRIPT = resolve(import.meta.dir, "belljar-router-proc.ts");
const CLOCK_SKEW_PRELOAD = resolve(import.meta.dir, "clock-skew-preload.ts");
const enc = encodeURIComponent;

function normalizeBootMode(raw: string | undefined): BootMode {
  if (!raw) return "unknown";
  if (raw.includes("warm")) return "warm";
  if (raw.includes("cold")) return "cold";
  return "unknown";
}

async function readFirstJsonLine<T>(proc: Bun.Subprocess, label: string, timeoutMs = 15_000): Promise<T> {
  const stdout = proc.stdout;
  if (!stdout || typeof stdout === "number") {
    throw new Error(`${label}: stdout pipe unavailable`);
  }
  const stderr = proc.stderr;
  let stderrTail = "";
  if (stderr && typeof stderr !== "number") {
    void (async () => {
      const reader = stderr.getReader();
      const dec = new TextDecoder();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          stderrTail = (stderrTail + dec.decode(value)).slice(-2000);
        }
      } catch {
        // ignore
      }
    })();
  }

  const reader = stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const deadline = Date.now() + timeoutMs;

  try {
    while (Date.now() < deadline) {
      const remaining = Math.max(50, deadline - Date.now());
      const chunk = await Promise.race([
        reader.read(),
        Bun.sleep(remaining).then(() => ({ value: undefined, done: false, timedOut: true as const })),
      ]);
      if ("timedOut" in chunk) {
        throw new Error(`${label} timed out waiting for ready JSON (stderr: ${stderrTail.trim()})`);
      }
      if (chunk.done) {
        throw new Error(`${label} exited before ready (stderr: ${stderrTail.trim()})`);
      }
      if (chunk.value) {
        buf += dec.decode(chunk.value);
        let nl = buf.indexOf("\n");
        while (nl >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line.startsWith("{")) {
            return JSON.parse(line) as T;
          }
          nl = buf.indexOf("\n");
        }
      }
    }
    throw new Error(`${label} timed out waiting for ready JSON`);
  } finally {
    reader.releaseLock();
  }
}

async function stopSubprocess(proc: Bun.Subprocess | undefined, graceMs = 4_000): Promise<void> {
  if (!proc) return;
  try {
    proc.kill("SIGTERM");
  } catch {
    return;
  }
  const exited = await Promise.race([proc.exited.then(() => true), Bun.sleep(graceMs).then(() => false)]);
  if (!exited) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // ignore
    }
    await Promise.race([proc.exited, Bun.sleep(2_000)]);
  }
}

function killPidBestEffort(pid: number): void {
  if (!isPidAlive(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // ignore
  }
}

/**
 * Current Belljar baseline adapter:
 * - 1 Fleet Router process (control plane + SQLite intents DB)
 * - 2 Host Daemon processes (`node-a`, `node-b`) with LocalLeaseProvider + FileProfileStorage
 * - 2 Transparent local TCP proxies between router and hosts for wire metering + partition injection
 */
export class BelljarBaselineAdapter implements ArchAdapter {
  readonly name = "belljar-baseline";
  readonly description =
    "Current Belljar (FleetRouter + SQLite intents + 2 local daemons + fenced CDP gateway)";

  private config: AdapterStartConfig | undefined;
  private readonly apiKey = `belljar_sk_suite_${randomBytes(16).toString("hex")}`;
  private readonly capacityKey = `belljar_cap_suite_${randomBytes(16).toString("hex")}`;
  private readonly routerServiceToken = `belljar_rsvc_suite_${randomBytes(16).toString("hex")}`;
  private readonly routeSecret = randomBytes(32).toString("hex");
  private readonly profileMasterKeyHex = randomBytes(32).toString("hex");

  private hosts = new Map<string, SpawnedHost>();
  private router: SpawnedRouter | undefined;
  private intentsDbPath = "";
  private defaultProfileDir = "";
  private currentProfileDir = "";
  private currentTmpDir = "";
  private currentClockSkewSec = 0;
  private diskFullState: DiskFullState | undefined;
  private httpApiTxBytes = 0;
  private httpApiRxBytes = 0;

  readonly faults: FaultHooks = {
    killChrome: async (session) => {
      const pids = await this.collectBrowserPidsForHost(session.hostId);
      const targets =
        session.browserPid && isPidAlive(session.browserPid) ? [session.browserPid] : pids.filter(isPidAlive);
      for (const pid of targets) killPidBestEffort(pid);
      return { killedPids: targets, detail: `SIGKILL sent to ${targets.join(",")}` };
    },

    killHostProcess: async (session) => {
      const targetHost =
        (session.hostId ? this.hosts.get(session.hostId) : undefined) ?? [...this.hosts.values()][0];
      if (!targetHost) throw new Error("No running Belljar host to kill");
      const browserPidsBefore = await this.queryHostBrowserPids(targetHost);
      targetHost.lastKnownBrowserPids = browserPidsBefore;
      const killedPid = targetHost.pid;
      targetHost.proc.kill("SIGKILL");
      await Promise.race([targetHost.proc.exited, Bun.sleep(3_000)]);

      return {
        killedPid,
        hostId: targetHost.nodeId,
        restart: async () => {
          // Reap any orphaned Chrome processes left behind by SIGKILLing the daemon before restarting.
          for (const bpid of targetHost.lastKnownBrowserPids) killPidBestEffort(bpid);
          await this.respawnHostOnExistingProxy(targetHost);
          await this.pollRouterNow();
        },
      };
    },

    restartControlPlane: async () => {
      if (!this.router) throw new Error("Router not running");
      const port = this.router.port;
      const t0 = performance.now();
      await stopSubprocess(this.router.proc);
      this.router = undefined;
      await this.spawnRouter(port);
      const downtimeMs = performance.now() - t0;
      return {
        downtimeMs,
        detail: `Restarted FleetRouter on port ${port} with shared SQLite intents & route keyring`,
      };
    },

    setDbUnavailable: async (unavailable) => {
      if (!this.router) throw new Error("Router not running");
      const res = await fetch(`http://127.0.0.1:${this.router.adminPort}/admin/db-fault`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ unavailable }),
      });
      if (!res.ok) throw new Error(`db-fault toggle failed: ${res.status}`);
      return {
        mechanism: "Router-process fault proxy injecting SQLITE_BUSY on SqliteCreateIntentStore calls",
      };
    },

    setDiskFull: async (enabled) => {
      if (enabled) {
        if (platform() !== "darwin") {
          return {
            supported: false,
            mechanism: "hdiutil-tiny-volume",
            reason: "hdiutil tiny volume mount is macOS-specific; on Linux use tmpfs/quota mount",
          };
        }
        if (!this.config) throw new Error("Adapter not started");
        const dmgDir = join(this.config.workDir, "diskfull");
        mkdirSync(dmgDir, { recursive: true, mode: 0o700 });
        const dmgPath = join(dmgDir, "tiny.dmg");
        const mountPoint = join(dmgDir, "mnt");
        mkdirSync(mountPoint, { recursive: true, mode: 0o700 });

        try {
          execFileSync(
            "hdiutil",
            ["create", "-size", "2m", "-fs", "HFS+", "-volname", "bj_enospc", dmgPath],
            { stdio: "ignore", timeout: 15_000 },
          );
          execFileSync("hdiutil", ["attach", "-nobrowse", "-mountpoint", mountPoint, dmgPath], {
            stdio: "ignore",
            timeout: 15_000,
          });
        } catch (err) {
          return {
            supported: false,
            mechanism: "hdiutil-tiny-volume",
            reason: `hdiutil attach failed: ${err instanceof Error ? err.message : String(err)}`,
          };
        }

        // Fill mounted volume until the kernel returns ENOSPC.
        const fillerPath = join(mountPoint, "filler.bin");
        const fd = openSync(fillerPath, "w");
        const chunk = Buffer.alloc(32 * 1024, 0x5a);
        try {
          for (let i = 0; i < 200; i++) {
            writeSync(fd, chunk);
          }
        } catch {
          // Expected ENOSPC once full
        } finally {
          closeSync(fd);
        }

        this.diskFullState = { dmgPath, mountPoint, fillerPath };
        this.currentTmpDir = mountPoint;
        this.currentProfileDir = mountPoint;
        await this.restartAllHosts();
        return {
          supported: true,
          mechanism:
            "macOS 2 MiB HFS+ hdiutil volume filled to kernel ENOSPC, bound to host TMPDIR & profileDir",
          targetDir: mountPoint,
        };
      }

      // Restore normal directories and detach tiny volume cleanly.
      this.currentTmpDir = join(this.config?.workDir ?? "/tmp", "tmp");
      this.currentProfileDir = this.defaultProfileDir;
      mkdirSync(this.currentTmpDir, { recursive: true, mode: 0o700 });
      await this.restartAllHosts();
      this.detachDiskFullVolume();
      return {
        supported: true,
        mechanism: "Detached hdiutil volume and restored host TMPDIR & profileDir",
      };
    },

    setClockSkew: async (offsetSec) => {
      this.currentClockSkewSec = offsetSec;
      await this.restartAllHosts();
      return {
        supported: true,
        mechanism: `Host daemon child processes started with Bun --preload clock-skew-preload.ts (${offsetSec >= 0 ? "+" : ""}${offsetSec}s) while router & client use real wall clock`,
      };
    },

    setNetworkPartition: async (hostId, mode) => {
      const target = (hostId ? this.hosts.get(hostId) : undefined) ?? [...this.hosts.values()][0];
      if (!target) throw new Error("No host available for network partition");
      target.proxy.setMode(mode as ProxyFaultMode);
      if (mode === "pass") {
        await this.pollRouterNow();
      }
      return {
        mechanism: `TcpFaultProxy(${target.nodeId}) mode=${mode}`,
        hostId: target.nodeId,
      };
    },
  };

  async start(config: AdapterStartConfig): Promise<void> {
    this.config = config;
    this.intentsDbPath = join(config.workDir, "router-intents.sqlite");
    this.defaultProfileDir = join(config.workDir, "profiles");
    this.currentProfileDir = this.defaultProfileDir;
    this.currentTmpDir = join(config.workDir, "tmp");
    this.currentClockSkewSec = config.clockSkewSec ?? 0;

    mkdirSync(this.defaultProfileDir, { recursive: true, mode: 0o700 });
    mkdirSync(this.currentTmpDir, { recursive: true, mode: 0o700 });

    const hostCount = Math.max(1, config.hostCount ?? 2);
    for (let i = 0; i < hostCount; i++) {
      const nodeId = `node-${String.fromCharCode(97 + i)}`;
      await this.spawnFreshHostAndProxy(nodeId);
    }
    await this.spawnRouter(0);
  }

  async reconfigure(patch: Partial<AdapterStartConfig>): Promise<void> {
    if (!this.config) throw new Error("Adapter not started");
    const next: AdapterStartConfig = { ...this.config, ...patch };
    const unchanged =
      next.warmPoolSize === this.config.warmPoolSize &&
      next.maxConcurrent === this.config.maxConcurrent &&
      (next.hostCount ?? 2) === (this.config.hostCount ?? 2);
    if (unchanged) return;
    this.config = next;
    await this.restartAllHosts();
  }

  private async trackedFetch(url: string, init: RequestInit = {}): Promise<Response> {
    if (typeof init.body === "string") {
      this.httpApiTxBytes += Buffer.byteLength(init.body, "utf8");
    } else if (init.body instanceof Uint8Array) {
      this.httpApiTxBytes += init.body.byteLength;
    }
    const res = await fetch(url, init);
    const cl = Number.parseInt(res.headers.get("content-length") ?? "0", 10);
    if (cl > 0) this.httpApiRxBytes += cl;
    return res;
  }

  async createSession(options: SessionCreateOptions): Promise<SessionHandle> {
    if (!this.router) throw new Error("Belljar router is not running");
    const routerOrigin = this.router.origin;
    const idem = options.idempotencyKey ?? `suite-${randomUUID()}`;
    const bodyObj: Record<string, unknown> = {
      ttlMs: options.ttlMs ?? 120_000,
      egress: { allowLoopbackOrigins: [...options.allowOrigins] },
    };
    if (options.profileId) bodyObj.profileId = options.profileId;
    if (options.profileAllowedOrigins) bodyObj.profileAllowedOrigins = [...options.profileAllowedOrigins];

    const createRes = await this.trackedFetch(`${routerOrigin}/v1/leases?waitMs=15000`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
        "idempotency-key": idem,
      },
      body: JSON.stringify(bodyObj),
    });

    if (createRes.status !== 201 && createRes.status !== 202) {
      const txt = await createRes.text();
      throw new Error(`createSession failed (${createRes.status}): ${txt}`);
    }

    const created = (await createRes.json()) as CreateReply;
    let status: LeaseStatus = created.status;
    for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
      const stRes = await this.trackedFetch(
        `${routerOrigin}/v1/leases/${enc(created.handle)}?waitMs=2000&include=owner`,
        { headers: { authorization: `Bearer ${this.apiKey}` } },
      );
      if (!stRes.ok) throw new Error(`lease status poll failed (${stRes.status}): ${await stRes.text()}`);
      status = (await stRes.json()) as LeaseStatus;
    }
    const ownerToken = status.owner?.token;
    if (!status.ready || !ownerToken) {
      throw new Error(`lease not ready: state=${status.state}`);
    }

    const handle = created.handle;
    const generation = status.generation;
    const etag = formatGenerationEtag(generation);

    // Attach full session grant, then issue cdp_owner grant.
    const attachRes = await this.trackedFetch(`${routerOrigin}/v1/leases/${enc(handle)}/control`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "if-match": etag,
        "content-type": "application/json",
      },
      body: JSON.stringify({ op: "attach", capability: "full" }),
    });
    if (!attachRes.ok) {
      throw new Error(`control attach failed (${attachRes.status}): ${await attachRes.text()}`);
    }
    const attached = (await attachRes.json()) as ControlAttachReply;
    const sessionToken = attached.grant.token;

    const issueCdp = async (): Promise<{ cdpUrl: string; cdpHeaders: Record<string, string> }> => {
      const curOrigin = this.router?.origin ?? routerOrigin;
      const issueRes = await this.trackedFetch(`${curOrigin}/v1/leases/${enc(handle)}/control`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${sessionToken}`,
          "if-match": etag,
          "content-type": "application/json",
        },
        body: JSON.stringify({ op: "issue", scope: "cdp_owner" }),
      });
      if (!issueRes.ok) {
        throw new Error(`control issue cdp_owner failed (${issueRes.status}): ${await issueRes.text()}`);
      }
      const issued = (await issueRes.json()) as ControlIssueReply;
      const cdpUrl = `${curOrigin.replace(/^http/, "ws")}/v1/leases/${enc(handle)}/cdp/ws`;
      return { cdpUrl, cdpHeaders: { authorization: `Bearer ${issued.grant.token}` } };
    };

    const cdpCreds = await issueCdp();
    const ownerHost = [...this.hosts.values()].find((h) => h.bootId === created.bootId);
    const hostBrowserPids = ownerHost ? await this.queryHostBrowserPids(ownerHost) : [];

    return {
      id: handle,
      cdpUrl: cdpCreds.cdpUrl,
      cdpHeaders: cdpCreds.cdpHeaders,
      bootMode: normalizeBootMode(status.ready.receipt.bootMode),
      ...(ownerHost ? { hostId: ownerHost.nodeId, hostPid: ownerHost.pid } : {}),
      ...(hostBrowserPids.length > 0 ? { browserPid: hostBrowserPids[hostBrowserPids.length - 1] } : {}),

      refreshCdp: issueCdp,

      uploadFile: async (filename: string, content: Uint8Array): Promise<UploadedFileReceipt> => {
        const curOrigin = this.router?.origin ?? routerOrigin;
        const res = await this.trackedFetch(`${curOrigin}/v1/leases/${enc(handle)}/uploads`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${sessionToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ filename, contentBase64: Buffer.from(content).toString("base64") }),
        });
        if (!res.ok) throw new Error(`uploadFile failed (${res.status}): ${await res.text()}`);
        const json = (await res.json()) as { path: string; bytes: number; sha256?: string };
        return { path: json.path, bytes: json.bytes, ...(json.sha256 ? { sha256: json.sha256 } : {}) };
      },

      listDownloads: async (): Promise<readonly DownloadEntry[]> => {
        const curOrigin = this.router?.origin ?? routerOrigin;
        const res = await this.trackedFetch(`${curOrigin}/v1/leases/${enc(handle)}/downloads`, {
          headers: { authorization: `Bearer ${sessionToken}` },
        });
        if (!res.ok) throw new Error(`listDownloads failed (${res.status}): ${await res.text()}`);
        const json = (await res.json()) as { downloads: Array<{ filename: string; bytes: number }> };
        return json.downloads;
      },

      fetchDownload: async (filename: string): Promise<Uint8Array> => {
        const curOrigin = this.router?.origin ?? routerOrigin;
        const res = await this.trackedFetch(
          `${curOrigin}/v1/leases/${enc(handle)}/downloads/${enc(filename)}`,
          { headers: { authorization: `Bearer ${sessionToken}` } },
        );
        if (!res.ok) throw new Error(`fetchDownload failed (${res.status}): ${await res.text()}`);
        return new Uint8Array(await res.arrayBuffer());
      },

      saveProfile: async (profileId: string, allowedOrigins: readonly string[]) => {
        const curOrigin = this.router?.origin ?? routerOrigin;
        const res = await this.trackedFetch(`${curOrigin}/v1/leases/${enc(handle)}/profile/save`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${sessionToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ profileId, allowedOrigins: [...allowedOrigins] }),
        });
        if (!res.ok) throw new Error(`saveProfile failed (${res.status}): ${await res.text()}`);
        const json = (await res.json()) as { version?: number };
        return { ...(json.version !== undefined ? { version: json.version } : {}) };
      },

      close: async () => {
        const curOrigin = this.router?.origin ?? routerOrigin;
        const res = await this.trackedFetch(`${curOrigin}/v1/leases/${enc(handle)}?sync=1`, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${this.apiKey}`,
            "if-match": etag,
          },
        });
        if (!res.ok && res.status !== 404 && res.status !== 410) {
          throw new Error(`delete lease failed (${res.status}): ${await res.text()}`);
        }
      },
    };
  }

  async healthCheck(): Promise<{ ok: boolean; status: number; detail?: string }> {
    if (!this.router) return { ok: false, status: 0, detail: "router_not_running" };
    try {
      const res = await fetch(`${this.router.origin}/readyz`);
      const text = await res.text();
      return { ok: res.ok, status: res.status, detail: text.slice(0, 200) };
    } catch (err) {
      return { ok: false, status: 0, detail: err instanceof Error ? err.message : String(err) };
    }
  }

  async listProcesses(): Promise<readonly OwnedProcess[]> {
    const out: OwnedProcess[] = [];
    if (this.router && isPidAlive(this.router.pid)) {
      out.push({ role: "control_plane", pid: this.router.pid, label: "fleet-router" });
    }
    for (const host of this.hosts.values()) {
      if (isPidAlive(host.pid)) {
        out.push({ role: "host", pid: host.pid, label: host.nodeId });
        const bpids = await this.queryHostBrowserPids(host);
        host.lastKnownBrowserPids = bpids;
        for (const bpid of bpids) {
          if (isPidAlive(bpid)) out.push({ role: "browser", pid: bpid, label: `${host.nodeId}-chrome` });
        }
      }
    }
    return out;
  }

  getWireCounters(): WireCounters {
    let tx = 0;
    let rx = 0;
    for (const host of this.hosts.values()) {
      const st = host.proxy.getStats();
      tx += st.txBytes;
      rx += st.rxBytes;
    }
    return {
      controlPlaneToHostTxBytes: tx,
      controlPlaneToHostRxBytes: rx,
      httpApiTxBytes: this.httpApiTxBytes,
      httpApiRxBytes: this.httpApiRxBytes,
    };
  }

  async stop(): Promise<void> {
    await stopSubprocess(this.router?.proc);
    this.router = undefined;

    for (const host of this.hosts.values()) {
      await stopSubprocess(host.proc);
      for (const bpid of host.lastKnownBrowserPids) killPidBestEffort(bpid);
      await host.proxy.close().catch(() => {});
    }
    this.hosts.clear();
    this.detachDiskFullVolume();
  }

  private detachDiskFullVolume(): void {
    const st = this.diskFullState;
    if (!st) return;
    this.diskFullState = undefined;
    try {
      execFileSync("hdiutil", ["detach", "-force", st.mountPoint], { stdio: "ignore", timeout: 10_000 });
    } catch {
      // ignore if already detached
    }
    try {
      if (existsSync(st.dmgPath)) rmSync(st.dmgPath, { force: true });
    } catch {
      // ignore
    }
  }

  private async queryHostBrowserPids(host: SpawnedHost): Promise<number[]> {
    try {
      const res = await fetch(`http://127.0.0.1:${host.adminPort}/admin/pids`, {
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) return [];
      const json = (await res.json()) as { browserPids?: number[] };
      return Array.isArray(json.browserPids) ? json.browserPids : [];
    } catch {
      return [];
    }
  }

  private async collectBrowserPidsForHost(hostId: string | undefined): Promise<number[]> {
    if (hostId) {
      const h = this.hosts.get(hostId);
      if (h) return this.queryHostBrowserPids(h);
    }
    const all: number[] = [];
    for (const h of this.hosts.values()) {
      all.push(...(await this.queryHostBrowserPids(h)));
    }
    return all;
  }

  private async pollRouterNow(): Promise<void> {
    if (!this.router) return;
    try {
      await fetch(`http://127.0.0.1:${this.router.adminPort}/admin/poll-now`, {
        method: "POST",
        signal: AbortSignal.timeout(2_500),
      });
    } catch {
      // ignore
    }
  }

  private async spawnHostProcess(
    nodeId: string,
    port: number,
    journalDbPath: string,
  ): Promise<{
    bootId: string;
    port: number;
    adminPort: number;
    pid: number;
    proc: Bun.Subprocess;
  }> {
    if (!this.config) throw new Error("Adapter not started");
    const hostCount = Math.max(1, this.hosts.size || this.config.hostCount || 2);
    const perHostWarm = Math.max(0, Math.ceil(this.config.warmPoolSize / hostCount));
    const perHostMax = Math.max(1, Math.ceil(this.config.maxConcurrent / hostCount));
    const bootId = `boot-${nodeId}-${randomUUID().slice(0, 8)}`;

    const hostCfg = {
      nodeId,
      bootId,
      port,
      warmPoolSize: perHostWarm,
      maxConcurrent: perHostMax,
      allowOrigins: this.config.allowOrigins,
      apiKey: this.apiKey,
      capacityKey: this.capacityKey,
      routerServiceToken: this.routerServiceToken,
      journalDbPath,
      profileDir: this.currentProfileDir,
      profileMasterKeyHex: this.profileMasterKeyHex,
    };

    const cmd =
      this.currentClockSkewSec !== 0
        ? [process.execPath, "--preload", CLOCK_SKEW_PRELOAD, HOST_PROC_SCRIPT]
        : [process.execPath, HOST_PROC_SCRIPT];

    const proc = Bun.spawn(cmd, {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: this.config.tempHomeDir,
        TMPDIR: this.currentTmpDir,
        ARCH_SUITE_CLOCK_SKEW_MS: String(this.currentClockSkewSec * 1000),
        BELLJAR_SUITE_HOST_CONFIG: JSON.stringify(hostCfg),
      },
    });

    const ready = await readFirstJsonLine<{
      bootId: string;
      port: number;
      adminPort: number;
      pid: number;
    }>(proc, `host:${nodeId}`);

    return { bootId: ready.bootId, port: ready.port, adminPort: ready.adminPort, pid: ready.pid, proc };
  }

  private async spawnFreshHostAndProxy(nodeId: string): Promise<void> {
    if (!this.config) throw new Error("Adapter not started");
    const journalDbPath = join(this.config.workDir, `journal-${nodeId}.sqlite`);
    const started = await this.spawnHostProcess(nodeId, 0, journalDbPath);
    const proxy = new TcpFaultProxy("127.0.0.1", started.port);
    const bound = await proxy.start();
    this.hosts.set(nodeId, {
      nodeId,
      bootId: started.bootId,
      port: started.port,
      adminPort: started.adminPort,
      pid: started.pid,
      proc: started.proc,
      proxy,
      proxyOrigin: bound.origin,
      journalDbPath,
      lastKnownBrowserPids: [],
    });
  }

  private async respawnHostOnExistingProxy(host: SpawnedHost): Promise<void> {
    await stopSubprocess(host.proc);
    for (const bpid of host.lastKnownBrowserPids) killPidBestEffort(bpid);
    host.lastKnownBrowserPids = [];
    const started = await this.spawnHostProcess(host.nodeId, host.port, host.journalDbPath);
    host.bootId = started.bootId;
    host.adminPort = started.adminPort;
    host.pid = started.pid;
    host.proc = started.proc;
  }

  private async restartAllHosts(): Promise<void> {
    for (const host of this.hosts.values()) {
      await this.respawnHostOnExistingProxy(host);
    }
    await this.pollRouterNow();
  }

  private async spawnRouter(port: number): Promise<void> {
    if (!this.config) throw new Error("Adapter not started");
    const routerCfg = {
      port,
      routeSecret: this.routeSecret,
      intentsDbPath: this.intentsDbPath,
      apiKey: this.apiKey,
      nodeServiceToken: this.routerServiceToken,
      nodes: [...this.hosts.values()].map((h) => ({
        nodeId: h.nodeId,
        origin: h.proxyOrigin,
        capacityKey: this.capacityKey,
      })),
    };

    const proc = Bun.spawn([process.execPath, ROUTER_PROC_SCRIPT], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: this.config.tempHomeDir,
        BELLJAR_SUITE_ROUTER_CONFIG: JSON.stringify(routerCfg),
      },
    });

    const ready = await readFirstJsonLine<{
      port: number;
      origin: string;
      adminPort: number;
      pid: number;
    }>(proc, "fleet-router");

    this.router = {
      port: ready.port,
      origin: ready.origin,
      adminPort: ready.adminPort,
      pid: ready.pid,
      proc,
    };
  }
}

export function createAdapter(): ArchAdapter {
  return new BelljarBaselineAdapter();
}
