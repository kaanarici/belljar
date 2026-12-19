import { debuglog } from "node:util";
import type { HostAdmissionController } from "@belljar/contracts";
import type { ActiveSandboxLease } from "./lease-binding.ts";
import type { MicroVmHost, MicroVmSlot } from "./microvm.ts";
import type { WarmPool } from "./warm-pool.ts";

export async function retireVm(
  record: ActiveSandboxLease,
  vms: MicroVmHost,
  admission: HostAdmissionController,
  pool: WarmPool,
): Promise<number | undefined> {
  let reapedPid: number | undefined;
  let slot = record.slot ?? record.preclaimedWarmSlot;
  if (!slot && record.bootPromise) {
    const pendingBoot = record.bootPromise;
    try {
      const booted = await pendingBoot;
      record.slot = booted;
      slot = booted;
    } catch {
      // Boot failed before producing a live VM slot; safe to release admission below.

      debuglog("belljar")("vm-retirement: Boot did not complete");
    } finally {
      if (record.bootPromise === pendingBoot) {
        record.bootPromise = undefined;
      }
    }
  }
  if (!slot && record.slot) {
    slot = record.slot;
  }
  if (slot) {
    reapedPid = await vms.destroySlot(slot);
    // Clear slot references ONLY after destroySlot succeeds so failed teardown retries retain custody.
    if (record.slot === slot) record.slot = undefined;
    if (record.preclaimedWarmSlot === slot) record.preclaimedWarmSlot = undefined;
  } else if (record.unreapedCleanup) {
    reapedPid = await vms.destroyOrphan(record.unreapedCleanup);
    record.unreapedCleanup = undefined;
  }

  if (record.activeAdmissionId) {
    admission.releaseSlot(record.activeAdmissionId);
    record.activeAdmissionId = undefined;
  }
  pool.scheduleRefill();
  return reapedPid;
}

export async function sealRevokedSlot(slot: MicroVmSlot | undefined, vms: MicroVmHost) {
  if (!slot) return;
  if (slot.egress.transport === "vsock_connect") {
    slot.egress.listener.seal();
  }
  slot.broker.revoke();
  slot.cdp?.close();
  slot.controlSession.close();
  const sealTask = vms.sealNetnsPermanently(slot);
  if (!sealTask) return;
  try {
    await sealTask;
  } finally {
    if (slot.pendingSealPromise === sealTask) {
      slot.pendingSealPromise = undefined;
    }
  }
}
