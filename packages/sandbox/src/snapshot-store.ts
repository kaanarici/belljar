import { createHmac, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { EgressPolicy, RenderProfile } from "@belljar/contracts";
import { isProcessAlive } from "@belljar/engine";
import { type FirecrackerUdsClient, supportsSnapshotFileSyncFlag } from "./firecracker-client.ts";
import { canonicalizeJson } from "./manifest.ts";
import type { HibernatedVmSnapshot, RestoredPage } from "./provider-types.ts";
import { allocatedBytes, compactZeroPages } from "./sparse-snapshot.ts";

const SNAPSHOT_DIR_PREFIXES = ["base-", "fork-", "hib-"];
/** Per-provider fork snapshot dirs on Linux shared memory: `<shm>/belljar-fork-<pid>-XXXXXX`. */
const SHM_FORK_DIR_PREFIX = "belljar-fork-";
const SHM_FORK_DIR_RE = /^belljar-fork-(\d+)-/;

/** One snapshot on disk (`vmstate.bin` + `mem.bin`); unlinked when its last holder lets go. */
export interface SnapshotFiles {
  readonly dir: string;
  readonly statePath: string;
  readonly memPath: string;
  /** Holders: the provider (base / hibernation entry) plus every live VM restored from these files. */
  refs: number;
  /** Background zero-page compaction of `mem.bin`; restore waits for it (Firecracker maps the file). */
  compaction?: Promise<void>;
}

/** HMAC-authenticated hibernation manifest persisted next to `vmstate.bin` / `mem.bin`. */
export interface HibernationManifest extends Omit<HibernatedVmSnapshot, "memAllocatedBytes"> {
  readonly version: 1;
  readonly egressPolicy: EgressPolicy;
  readonly renderProfile: RenderProfile;
  readonly engineDigest: string;
  readonly page: RestoredPage;
  readonly stateBytes: number;
  readonly memBytes: number;
  /** SHA-256 of `vmstate.bin`; catches a swapped file of the same size. */
  readonly vmstateSha256: string;
}

export interface HibernatedEntry {
  readonly files: SnapshotFiles;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly snapshot: HibernatedVmSnapshot;
}

/** The VMM a snapshot is taken from. */
interface SnapshotSource {
  readonly fcClient: FirecrackerUdsClient;
  readonly firecrackerVersion: string;
}

/**
 * Default parent for fork snapshots: Linux `/dev/shm` (tmpfs: no disk write, no fsync) when it has room
 * for one more `mem.bin` plus headroom; otherwise `undefined` (use `snapshotDir`).
 */
export function sharedMemoryForkParent(
  neededBytes: number,
  platform: NodeJS.Platform = process.platform,
  shmDir = "/dev/shm",
): string | undefined {
  if (platform !== "linux") return undefined;
  try {
    const fs = statfsSync(shmDir);
    return fs.bavail * fs.bsize >= neededBytes ? shmDir : undefined;
  } catch {
    return undefined;
  }
}

export function listDir(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

/**
 * Owns every snapshot file set of one provider: private 0700 dirs (files 0600), reference counts, the
 * `/dev/shm` fork root, and the HMAC-authenticated hibernation registry with its TTL timers.
 */
export class SnapshotStore {
  private readonly live = new Set<SnapshotFiles>();
  private readonly hibernated = new Map<string, HibernatedEntry>();
  private readonly compactions = new Set<Promise<void>>();
  private shmForkRoot?: string;
  /** The shared pre-Chrome base snapshot, cleared when its last reference is released. */
  base: SnapshotFiles | null = null;

  constructor(
    private readonly root: string,
    private readonly forkDir: string | undefined,
    /** Free shared memory a fork needs: one `mem.bin` plus headroom. */
    private readonly forkBytes: number,
    private readonly key: Uint8Array,
  ) {}

  /** Snapshot directories still on disk (base, in-flight fork, hibernated, or held by a restored VM). */
  get liveDirs(): string[] {
    return [...this.live].map((files) => files.dir);
  }

  ensureRoot(root = this.root): string {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    return root;
  }

  /** Where the next fork snapshot goes: `forkSnapshotDir`, else Linux shared memory with room, else disk. */
  forkRoot(): string {
    if (this.forkDir) return this.ensureRoot(this.forkDir);
    const shm = sharedMemoryForkParent(this.forkBytes);
    if (!shm) return this.ensureRoot();
    if (!this.shmForkRoot || !existsSync(this.shmForkRoot)) {
      this.shmForkRoot = mkdtempSync(join(shm, `${SHM_FORK_DIR_PREFIX}${process.pid}-`));
    }
    return this.shmForkRoot;
  }

  /**
   * Pauses the VM and writes a Full snapshot into a private 0700 dir (files 0600). On failure the VM is
   * resumed; on success it is resumed unless `keepPaused` (the caller is about to destroy it).
   * The returned files carry one reference owned by the caller.
   */
  async capture(vm: SnapshotSource, dir: string, keepPaused: boolean): Promise<SnapshotFiles> {
    const files: SnapshotFiles = {
      dir,
      statePath: join(dir, "vmstate.bin"),
      memPath: join(dir, "mem.bin"),
      refs: 1,
    };
    this.live.add(files);
    let paused = false;
    try {
      mkdirSync(dir, { mode: 0o700 });
      await vm.fcClient.pauseVm();
      paused = true;
      // Snapshot files never outlive this provider (in-memory refs, per-provider HMAC key): skip the fsync.
      await vm.fcClient.createSnapshot({
        snapshot_type: "Full",
        snapshot_path: files.statePath,
        mem_file_path: files.memPath,
        ...(supportsSnapshotFileSyncFlag(vm.firecrackerVersion) ? { sync_snapshot_files: false } : {}),
      });
      chmodSync(files.statePath, 0o600);
      chmodSync(files.memPath, 0o600);
      if (!keepPaused) {
        paused = false;
        await vm.fcClient.resumeVm();
      }
      return files;
    } catch (error) {
      if (paused) await vm.fcClient.resumeVm().catch(() => {});
      this.release(files);
      throw error;
    }
  }

  release(files: SnapshotFiles): void {
    files.refs -= 1;
    if (files.refs > 0) return;
    if (this.base === files) this.base = null;
    this.live.delete(files);
    // An in-flight compaction only punches holes through its own fd; unlinking under it is safe.
    rmSync(files.dir, { recursive: true, force: true });
  }

  private mac(manifest: unknown): string {
    return createHmac("sha256", this.key).update(canonicalizeJson(manifest)).digest("hex");
  }

  writeManifest(files: SnapshotFiles, manifest: HibernationManifest): void {
    writeFileSync(join(files.dir, "manifest.json"), JSON.stringify({ mac: this.mac(manifest), manifest }), {
      mode: 0o600,
    });
  }

  readManifest(files: SnapshotFiles): HibernationManifest | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(files.dir, "manifest.json"), "utf8"));
      if (typeof parsed !== "object" || parsed === null || !("mac" in parsed) || !("manifest" in parsed)) {
        return undefined;
      }
      const { mac, manifest } = parsed;
      if (typeof mac !== "string" || typeof manifest !== "object" || manifest === null) return undefined;
      const expected = Buffer.from(this.mac(manifest));
      const actual = Buffer.from(mac);
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
      // The HMAC proves this provider wrote exactly this manifest.
      return manifest as HibernationManifest;
    } catch {
      return undefined;
    }
  }

  /** Registers hibernated files (VMM already reaped): compacts `mem.bin` off the critical path, expires at TTL. */
  hibernate(files: SnapshotFiles, snapshot: HibernatedVmSnapshot, ttlMs: number): void {
    const compaction = compactZeroPages(files.memPath).then(
      () => {},
      () => {},
    );
    files.compaction = compaction;
    this.compactions.add(compaction);
    compaction.finally(() => this.compactions.delete(compaction));
    const timer = setTimeout(() => this.deleteHibernated(snapshot.snapshotId), ttlMs);
    timer.unref?.();
    this.hibernated.set(snapshot.snapshotId, { files, timer, snapshot });
  }

  getHibernated(snapshotId: string): HibernatedEntry | undefined {
    return this.hibernated.get(snapshotId);
  }

  /** A hibernated snapshot once its background compaction settled, with the allocated size after it. */
  async compactedSnapshot(snapshotId: string): Promise<HibernatedVmSnapshot | undefined> {
    const entry = this.hibernated.get(snapshotId);
    await entry?.files.compaction;
    if (!entry || this.hibernated.get(snapshotId) !== entry) return undefined;
    return { ...entry.snapshot, memAllocatedBytes: allocatedBytes(entry.files.memPath) };
  }

  deleteHibernated(snapshotId: string): boolean {
    const entry = this.hibernated.get(snapshotId);
    if (!entry) return false;
    clearTimeout(entry.timer);
    this.hibernated.delete(snapshotId);
    this.release(entry.files);
    return true;
  }

  /**
   * Deletes `base-` / `fork-` / `hib-` dirs this store does not hold, and (with the shm default) dead-PID
   * `/dev/shm` fork dirs owned by this uid. Returns the snapshot-root entries it removed.
   */
  reconcile(): string[] {
    const held = new Set(this.liveDirs);
    const roots = new Set(
      [this.root, this.forkDir, this.shmForkRoot].filter((root): root is string => root !== undefined),
    );
    const reaped: string[] = [];
    for (const root of roots) {
      for (const entry of listDir(root)) {
        const fullPath = join(root, entry);
        if (!SNAPSHOT_DIR_PREFIXES.some((p) => entry.startsWith(p)) || held.has(fullPath)) continue;
        try {
          rmSync(fullPath, { recursive: true, force: true });
          reaped.push(fullPath);
        } catch {
          // ignore
        }
      }
    }
    if (process.platform === "linux" && !this.forkDir) {
      const uid = process.getuid?.();
      for (const entry of listDir("/dev/shm")) {
        const pid = Number(SHM_FORK_DIR_RE.exec(entry)?.[1] ?? 0);
        if (pid <= 0 || pid === process.pid || isProcessAlive(pid)) continue;
        const fullPath = join("/dev/shm", entry);
        if (held.has(fullPath)) continue;
        try {
          if (uid !== undefined && statSync(fullPath).uid !== uid) continue;
          if (listDir(fullPath).some((c) => !c.startsWith("fork-"))) continue;
          rmSync(fullPath, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
    return reaped;
  }

  /** Drops every hibernated snapshot and the base snapshot, then waits for in-flight compactions. */
  async releaseAll(): Promise<void> {
    for (const snapshotId of [...this.hibernated.keys()]) this.deleteHibernated(snapshotId);
    if (this.base) this.release(this.base);
    await Promise.all(this.compactions);
  }

  /** Removes this provider's `/dev/shm` fork root once no snapshot lives in it. */
  removeIdleForkRoot(): void {
    if (!this.shmForkRoot || this.live.size > 0) return;
    try {
      rmSync(this.shmForkRoot, { recursive: true, force: true });
    } catch {
      // ignore
    }
    this.shmForkRoot = undefined;
  }
}
