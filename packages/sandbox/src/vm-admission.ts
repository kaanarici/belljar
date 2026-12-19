import type * as Contracts from "@belljar/contracts";
import { HostAdmissionController } from "@belljar/contracts";
import { detectHostCapacity, type FirecrackerLeaseProviderOptions } from "./provider-types.ts";

/** Measured idle PSS of a warm Chrome 159 microVM (768 MiB guest); a base-snapshot pool VM measures ~510 MiB. */
const MEASURED_WARM_VM_PSS_MIB = 625;

/** Host RAM / CPU come from `detectHostCapacity()`; per-lease memory from `memSizeMib` (see constructor). */
const FIRECRACKER_HOST_ADMISSION_DEFAULTS = {
  ramReserveFraction: 0.2,
  cpuReserveFraction: 0.3,
  maxConcurrentRefills: 2,
  perLeaseActiveCores: 0.45,
  perLeaseWarmCores: 0.01,
} satisfies Contracts.HostAdmissionOptions;

export function vmAdmission(
  options: FirecrackerLeaseProviderOptions,
  memSizeMib: number,
  maxConcurrent: number,
) {
  if (options.admission instanceof HostAdmissionController) {
    return options.admission;
  } else {
    // An active guest may dirty all of its RAM; an idle warm / pool VM is charged its measured PSS.
    return new HostAdmissionController({
      ...FIRECRACKER_HOST_ADMISSION_DEFAULTS,
      ...detectHostCapacity(),
      perLeaseActiveMemoryMiB: memSizeMib,
      perLeaseWarmMemoryMiB: Math.min(memSizeMib, MEASURED_WARM_VM_PSS_MIB),
      maxActiveSlots: maxConcurrent,
      ...options.admission,
    });
  }
}
