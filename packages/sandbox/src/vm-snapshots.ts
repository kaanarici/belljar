// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { debuglog } from "node:util";
import { supportsSnapshotFileSyncFlag } from "./firecracker-client.ts";
import type {
  BootOptions,
  MicroVmHostContext,
  MicroVmSlot,
  OrphanedVmCleanup,
  SnapshotFiles,
} from "./microvm-types.ts";
import type { FirecrackerBootStrategy } from "./provider-types.ts";

export function listDir(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir) : [];
}

interface TemplateHost {
  boot(strategy: FirecrackerBootStrategy, deadlineMs: number, options: BootOptions): Promise<MicroVmSlot>;
  destroySlot(slot: MicroVmSlot): Promise<number | undefined>;
  retainSlot(slot: MicroVmSlot, admissionSlotId?: string): OrphanedVmCleanup;
  unreapedCleanups: Set<OrphanedVmCleanup>;
}
export class VmSnapshots {
  constructor(
    private readonly ctx: MicroVmHostContext,
    private readonly host: TemplateHost,
  ) {}

  private baseSnapshotPromise: Promise<SnapshotFiles> | null = null;
  private baseSnapshot: SnapshotFiles | null = null;

  get pendingBaseSnapshot(): Promise<SnapshotFiles> | null {
    return this.baseSnapshotPromise;
  }

  /** Snapshot directories still on disk (the base snapshot while it lives). */
  get liveSnapshotDirs(): string[] {
    return this.baseSnapshot ? [this.baseSnapshot.dir] : [];
  }

  /**
   * Builds (once) the shared pre-Chrome base snapshot. Every `base_snapshot` lease restores a private CoW
   * clone of it and launches a brand-new Chrome inside.
   */
  ensureBaseSnapshot(): Promise<SnapshotFiles> {
    if (!this.baseSnapshotPromise) {
      const run = this.createBaseSnapshot();
      this.baseSnapshotPromise = run;
      run.catch(() => {
        if (this.baseSnapshotPromise === run) this.baseSnapshotPromise = null;
      });
    }
    return this.baseSnapshotPromise;
  }

  private async createBaseSnapshot(): Promise<SnapshotFiles> {
    this.ctx.verifyCohort();
    const { admission } = this.ctx;
    const admissionId = `base-template-${randomUUID()}`;
    // A Chrome-less template costs a refill slot, not an active lease slot.
    const adm = admission.tryAdmitWarmRefill(admissionId);
    if (!adm.admitted) {
      throw new Error(`base snapshot template refused by host admission (${adm.reason ?? "unknown"})`);
    }
    let custodyRetained = false;
    try {
      const template = await this.host.boot("cold_vm", Date.now() + 30_000, {
        admissionSlotId: admissionId,
        extraBootArgs: "belljar.snapshot_capable=1",
        onUnreaped: (cleanup) => {
          custodyRetained = true;
          this.host.unreapedCleanups.add(cleanup);
        },
      });
      // Base snapshots must capture a Chrome-less guest so every tenant starts fresh Chrome after CRNG reseed.
      if (template.controlSession.ready.chromePrewarmed) {
        template.controlSession.close();
        await this.host.destroySlot(template);
        throw new Error("base_template_chrome_prewarmed: refusing base snapshot with pre-launched Chrome");
      }
      // GUEST_READY proved PID 1 is listening; disconnect so the snapshot captures it idle in accept().
      template.controlSession.close();
      let files: SnapshotFiles | undefined;
      let snapshotError: unknown;
      try {
        files = await this.captureBaseSnapshot(template);
      } catch (error) {
        snapshotError = error;
      }
      try {
        await this.host.destroySlot(template);
      } catch (destroyError) {
        custodyRetained = true;
        this.host.retainSlot(template, admissionId);
        if (files) this.releaseSnapshot(files);
        throw destroyError;
      }
      if (!files) throw snapshotError;
      if (this.ctx.isClosing()) {
        this.releaseSnapshot(files);
        throw new Error("FirecrackerLeaseProvider closed while building the base snapshot");
      }
      this.baseSnapshot = files;
      return files;
    } finally {
      if (!custodyRetained) admission.releaseSlot(admissionId);
    }
  }

  /** Pauses the template and writes a Full snapshot into a private 0700 dir (files 0600); the VM stays paused. */
  private async captureBaseSnapshot(vm: MicroVmSlot): Promise<SnapshotFiles> {
    const root = this.ctx.snapshotDir;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    chmodSync(root, 0o700);
    const dir = join(root, `base-${vm.id}`);
    const files: SnapshotFiles = {
      dir,
      statePath: join(dir, "vmstate.bin"),
      memPath: join(dir, "mem.bin"),
      refs: 1,
    };
    try {
      mkdirSync(dir, { mode: 0o700 });
      await vm.fcClient.pauseVm();
      // The base snapshot never outlives this provider: skip the fsync.
      await vm.fcClient.createSnapshot({
        snapshot_type: "Full",
        snapshot_path: files.statePath,
        mem_file_path: files.memPath,
        ...(supportsSnapshotFileSyncFlag(vm.firecrackerVersion) ? { sync_snapshot_files: false } : {}),
      });
      chmodSync(files.statePath, 0o600);
      chmodSync(files.memPath, 0o600);
      return files;
    } catch (error) {
      this.releaseSnapshot(files);
      throw error;
    }
  }

  releaseSnapshot(files: SnapshotFiles): void {
    files.refs -= 1;
    if (files.refs > 0) return;
    if (this.baseSnapshot === files) this.baseSnapshot = null;
    rmSync(files.dir, { recursive: true, force: true });
  }

  /** Drops the host's reference to the base snapshot; restored VMs keep it until they are destroyed. */
  releaseBaseSnapshot(): void {
    if (this.baseSnapshot) this.releaseSnapshot(this.baseSnapshot);
  }

  /** Deletes `base-*` snapshot dirs this host does not hold; returns what it removed. */
  reconcileSnapshotDirs(): string[] {
    const held = this.baseSnapshot?.dir;
    return reapDirs(this.ctx.snapshotDir, "base-", (path) => path === held);
  }
}
export function reapDirs(root: string, prefix: string, held: (path: string) => boolean): string[] {
  const reaped: string[] = [];
  for (const entry of listDir(root)) {
    const path = join(root, entry);
    if (!entry.startsWith(prefix) || held(path)) continue;
    try {
      rmSync(path, { recursive: true, force: true });
      reaped.push(path);
    } catch {
      debuglog("belljar")("Could not reap unused VM directory");
    }
  }
  return reaped;
}
