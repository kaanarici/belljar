// SPDX-License-Identifier: Apache-2.0
// Custom/patched Chromium engine slot: config validation, startup + pre-launch digest pinning, and identity.
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import {
  type EngineSlotConfig,
  type EngineSlotInfo,
  isValidEngineDigest,
  isValidEngineLabel,
} from "@belljar/contracts/stealth";
import { assertSafeChromeExtraArgs } from "./chrome-args-policy.ts";
import { type ChromeBinaryInfo, ChromeBinaryProbeError, inspectChromeBinary } from "./chrome-binary.ts";

const STOCK_PRODUCT_RE = /^Google Chrome(?:\s|$)/i;
const STOCK_PATH_RE = /google[ -]chrome/i;

/** Rejects a malformed engine slot (bad label, malformed digest pin, reserved Chrome switches). */
export function validateEngineSlotConfig(slot?: EngineSlotConfig): void {
  if (!slot) return;
  if (slot.label !== undefined && !isValidEngineLabel(slot.label)) {
    throw new Error(`Invalid engine slot label: ${JSON.stringify(slot.label)}`);
  }
  if (slot.expectedDigest !== undefined && !isValidEngineDigest(slot.expectedDigest)) {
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

/**
 * Re-hashes the target executable immediately before spawning Chrome so an on-disk swap or symlink retarget
 * after startup cannot bypass `expectedDigest`. No-op when no digest pin is configured.
 */
export function reverifyEngineBinaryDigest(executablePath: string, expectedDigest?: string): void {
  if (!expectedDigest) return;
  let actualDigest: string;
  try {
    const resolvedPath = realpathSync(executablePath);
    actualDigest = `sha256:${createHash("sha256").update(readFileSync(resolvedPath)).digest("hex")}`;
  } catch (error) {
    throw new ChromeBinaryProbeError(
      "chrome_missing",
      `Failed to re-verify pinned Chrome binary at ${executablePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (actualDigest.toLowerCase() !== expectedDigest.toLowerCase()) {
    throw new ChromeBinaryProbeError(
      "chrome_digest_mismatch",
      `Chrome binary digest changed before launch at ${executablePath}: expected ${expectedDigest}, got ${actualDigest}`,
    );
  }
}

/**
 * Describes the running engine for capacity advertisements and fleet routing.
 * `kind` is advisory (`"custom_chromium"` when an explicit label, native cross-OS capability, non-Google
 * product string, or non-Google explicit executable path is configured).
 */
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
