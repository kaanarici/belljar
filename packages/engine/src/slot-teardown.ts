// SPDX-License-Identifier: Apache-2.0
import type { BrowserSlot, BrowserSlots } from "./browser-slots.ts";

/** Destroys every warm, principal-retained, and unreaped Chrome at shutdown; failures land in `errors`. */
export function destroyIdleSlots(
  slots: BrowserSlots,
  warmSlots: BrowserSlot[],
  errors: unknown[],
): Promise<void>[] {
  const collect = (err: unknown): void => {
    errors.push(err);
  };
  const tasks: Promise<void>[] = [];
  for (const slot of [...warmSlots]) {
    tasks.push(
      slots.destroySlot(slot).then(() => {
        const idx = warmSlots.indexOf(slot);
        if (idx !== -1) warmSlots.splice(idx, 1);
        slots.admission.releaseSlot(slot.admissionSlotId);
      }, collect),
    );
  }
  for (const [principalId, slot] of [...slots.principalReusableSlots.entries()]) {
    tasks.push(
      slots.destroySlot(slot).then(() => {
        if (slots.principalReusableSlots.get(principalId) === slot) {
          slots.principalReusableSlots.delete(principalId);
        }
        slots.admission.releaseSlot(slot.admissionSlotId);
      }, collect),
    );
  }
  for (const cleanup of [...slots.unreapedCleanups]) {
    tasks.push(slots.destroyUnreapedChrome(cleanup).then(() => {}, collect));
  }
  return tasks;
}
