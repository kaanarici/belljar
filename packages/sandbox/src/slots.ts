// SPDX-License-Identifier: Apache-2.0
// Names and addresses of a machine with a network card. All of them follow from its slot, so no two clash.

/** 10.200.0.0/16 and 10.201.0.0/16, four addresses at a time. */
const MAX_SLOTS = 16_384;

/**
 * Two short links: from the machine (`guestIp`) to its network namespace (`gatewayIp`) over `tap`, and from there
 * (`innerIp` on `inner`) to the host (`hostIp` on `outer`).
 */
export function slotAt(slot: number) {
  const ip = (net: number, last: number) => `10.${net}.${slot % 256}.${Math.floor(slot / 256) * 4 + last}`;
  const hex = slot.toString(16).padStart(4, "0");
  return {
    slot,
    netns: `belljar-vm-${slot}`,
    machineTable: `belljar_vm_${slot}`,
    hostTable: `belljar_host_${slot}`,
    // At most 15 characters, or Linux refuses them.
    tap: `ptap${slot}`,
    outer: `pvh${slot}`,
    inner: `pvn${slot}`,
    gatewayIp: ip(200, 1),
    guestIp: ip(200, 2),
    hostIp: ip(201, 1),
    innerIp: ip(201, 2),
    guestMac: `02:50:45:4c:${hex.slice(0, 2)}:${hex.slice(2)}`,
  };
}
export type Slot = ReturnType<typeof slotAt>;

export class Slots {
  readonly #taken = new Set<number>();
  #next = 0;

  /** Goes round, so that nothing the kernel still remembers of the last machine meets the next one. */
  take(): Slot {
    if (this.#taken.size === MAX_SLOTS) throw new Error(`All ${MAX_SLOTS} network slots are taken`);
    while (this.#taken.has(this.#next)) this.#next = (this.#next + 1) % MAX_SLOTS;
    const slot = this.#next;
    this.#taken.add(slot);
    this.#next = (slot + 1) % MAX_SLOTS;
    return slotAt(slot);
  }
  give({ slot }: Slot): void {
    this.#taken.delete(slot);
  }
}
