// SPDX-License-Identifier: Apache-2.0
// Custom/patched Chromium engine slot: config validation, digest pinning, and advertised identity.
import { type EngineSlotConfig, type EngineSlotInfo, isValidEngineLabel } from "@belljar/contracts/stealth";
import { assertSafeChromeExtraArgs } from "./chrome.ts";
import { type ChromeBinaryInfo, ChromeBinaryProbeError, inspectChromeBinary } from "./chrome-binary.ts";

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/i;
const STOCK_PRODUCT_RE = /^Google Chrome(?:\s|$)/i;
const STOCK_PATH_RE = /google[ -]chrome/i;

/** Rejects a malformed engine slot (bad label, malformed digest pin, reserved Chrome switches). */
export function validateEngineSlotConfig(slot?: EngineSlotConfig): void {
  if (!slot) return;
  if (slot.label !== undefined && !isValidEngineLabel(slot.label)) {
    throw new Error(`Invalid engine slot label: ${JSON.stringify(slot.label)}`);
  }
  if (slot.expectedDigest !== undefined && !DIGEST_RE.test(slot.expectedDigest)) {
    throw new Error("Invalid engine slot expectedDigest: expected sha256:<64 hex>");
  }
  if (slot.extraArgs?.length) assertSafeChromeExtraArgs(slot.extraArgs);
}

/** Fails closed when a pinned engine digest does not match the inspected binary. */
export function verifyEngineBinaryDigest(binary: ChromeBinaryInfo, expectedDigest?: string): void {
  if (!expectedDigest) return;
  if (binary.digest.toLowerCase() !== expectedDigest.toLowerCase()) {
    throw new ChromeBinaryProbeError(
      "chrome_digest_mismatch",
      `Chrome binary digest mismatch at ${binary.executablePath}: expected ${expectedDigest}, got ${binary.digest}`,
    );
  }
}

/** Describes the running engine for capacity advertisements and fleet routing. */
export function buildEngineSlotInfo(binary: ChromeBinaryInfo, slot?: EngineSlotConfig): EngineSlotInfo {
  const custom =
    Boolean(slot?.label) ||
    slot?.capabilities?.nativeCrossOsPersona === true ||
    (slot?.executablePath !== undefined && !STOCK_PATH_RE.test(slot.executablePath)) ||
    !STOCK_PRODUCT_RE.test(binary.productName ?? "");
  const capabilities = slot?.capabilities ? { ...slot.capabilities } : undefined;
  return {
    kind: custom ? "custom_chromium" : "stock_chrome",
    productName: binary.productName ?? "Chrome",
    version: binary.version,
    major: binary.major,
    digest: binary.digest,
    ...(slot?.label ? { label: slot.label } : {}),
    ...(capabilities ? { capabilities } : {}),
  };
}

/** Resolves the effective binary + switches for a provider and fails closed on an invalid slot or digest mismatch. */
export function resolveEngineSlot(options: {
  readonly executablePath?: string;
  readonly extraChromeArgs?: readonly string[];
  readonly engineSlot?: EngineSlotConfig;
}): { binaryInfo: ChromeBinaryInfo; engineSlotInfo: EngineSlotInfo; extraChromeArgs: readonly string[] } {
  const slot = options.engineSlot;
  validateEngineSlotConfig(slot);
  const extraChromeArgs = [...(options.extraChromeArgs ?? []), ...(slot?.extraArgs ?? [])];
  if (extraChromeArgs.length > 0) assertSafeChromeExtraArgs(extraChromeArgs);
  const binaryInfo = inspectChromeBinary(slot?.executablePath ?? options.executablePath);
  verifyEngineBinaryDigest(binaryInfo, slot?.expectedDigest);
  return { binaryInfo, engineSlotInfo: buildEngineSlotInfo(binaryInfo, slot), extraChromeArgs };
}
