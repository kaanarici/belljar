import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { type BigIntStats, existsSync, statSync } from "node:fs";
import { computeFileSha256Streaming } from "@belljar/engine/internal";
import type { FirecrackerUdsClient } from "./firecracker-client.ts";

export class ManifestVerificationError extends Error {
  readonly code = "MANIFEST_VERIFICATION_FAILED";
  readonly errors: readonly string[];

  constructor(errors: readonly string[]) {
    super(`Cohort manifest verification failed (fail-closed): ${errors.join("; ")}`);
    this.name = "ManifestVerificationError";
    this.errors = [...errors];
  }
}

export interface CohortManifestPayload {
  version: "1.0";
  cohortId: string;
  hostArch: string;
  firecrackerVersion: string;
  kernelPath: string;
  kernelSha256: string;
  rootfsPath: string;
  rootfsSha256: string;
  chromeDigest: string;
  chromeVersion?: string;
  cpuTemplate?: string;
  fontCount?: number;
  fontFamilyCount?: number;
  renderProfileDigest: string;
  guestInitProtocol: string;
  snapshotFormatVersion?: string;
  snapshotStatePath?: string;
  snapshotStateSha256?: string;
  snapshotMemPath?: string;
  snapshotMemSha256?: string;
  chromePageCachePrewarmed?: boolean;
  issuedAt: string;
}

export interface SignedCohortManifest {
  payload: CohortManifestPayload;
  payloadSha256: string;
  keyId: string;
  algorithm: "Ed25519";
  signature: string;
}

export interface VerifyCohortManifestOptions {
  verifyFilesOnDisk?: boolean;
  expectedFirecrackerVersion?: string;
  expectedChromeDigest?: string;
  expectedRenderProfileDigest?: string;
  expectedGuestInitProtocol?: string;
  expectedCpuTemplate?: string;
}

export interface CohortManifestVerificationResult {
  valid: boolean;
  errors: string[];
  manifestDigest: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function validateCohortManifestPayload(raw: unknown): {
  valid: boolean;
  errors: string[];
  payload?: CohortManifestPayload;
} {
  const errors: string[] = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { valid: false, errors: ["manifest payload must be a JSON object"] };
  }
  const obj = raw as Record<string, unknown>;
  if (obj.version !== "1.0") errors.push(`version must be "1.0"`);
  for (const field of [
    "cohortId",
    "hostArch",
    "firecrackerVersion",
    "kernelPath",
    "rootfsPath",
    "chromeDigest",
    "renderProfileDigest",
    "guestInitProtocol",
    "issuedAt",
  ]) {
    if (typeof obj[field] !== "string" || (obj[field] as string).trim().length === 0) {
      errors.push(`${field} must be a non-empty string`);
    }
  }
  for (const hexField of ["kernelSha256", "rootfsSha256"]) {
    if (typeof obj[hexField] !== "string" || !SHA256_HEX_RE.test(obj[hexField] as string)) {
      errors.push(`${hexField} must be a 64-char lowercase hex sha256`);
    }
  }
  if (
    obj.chromeVersion !== undefined &&
    (typeof obj.chromeVersion !== "string" || !obj.chromeVersion.trim())
  ) {
    errors.push("chromeVersion must be a non-empty string when provided");
  }
  if (obj.cpuTemplate !== undefined && (typeof obj.cpuTemplate !== "string" || !obj.cpuTemplate.trim())) {
    errors.push("cpuTemplate must be a non-empty string when provided");
  }
  if (
    obj.fontCount !== undefined &&
    (typeof obj.fontCount !== "number" || !Number.isInteger(obj.fontCount) || obj.fontCount < 0)
  ) {
    errors.push("fontCount must be a non-negative integer when provided");
  }
  if (
    obj.fontFamilyCount !== undefined &&
    (typeof obj.fontFamilyCount !== "number" ||
      !Number.isInteger(obj.fontFamilyCount) ||
      obj.fontFamilyCount < 0)
  ) {
    errors.push("fontFamilyCount must be a non-negative integer when provided");
  }
  if (errors.length > 0) {
    return { valid: false, errors };
  }
  return { valid: true, errors: [], payload: obj as unknown as CohortManifestPayload };
}

export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(obj[k])}`).join(",")}}`;
}

export function sha256Hex(input: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(input).digest("hex");
}

interface CachedFileHashEntry {
  readonly key: string;
  readonly sha256: string;
}

const fileHashCache = new Map<string, CachedFileHashEntry>();
let manifestHashCacheHits = 0;
let manifestHashCacheMisses = 0;

function buildFileStatKey(filePath: string, stat: BigIntStats): string {
  return `${filePath}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeNs}|${stat.ctimeNs}`;
}

export function clearManifestHashCache(): void {
  fileHashCache.clear();
  manifestHashCacheHits = 0;
  manifestHashCacheMisses = 0;
}

export function getManifestHashCacheStats(): { hits: number; misses: number; entries: number } {
  return {
    hits: manifestHashCacheHits,
    misses: manifestHashCacheMisses,
    entries: fileHashCache.size,
  };
}

export function sha256File(filePath: string): string {
  const currentStat = statSync(filePath, { bigint: true });
  const currentKey = buildFileStatKey(filePath, currentStat);
  const cached = fileHashCache.get(filePath);
  if (cached && cached.key === currentKey) {
    manifestHashCacheHits += 1;
    return cached.sha256;
  }
  fileHashCache.delete(filePath);
  manifestHashCacheMisses += 1;

  for (let attempt = 0; attempt < 2; attempt++) {
    const hashed = computeFileSha256Streaming(filePath);
    if (hashed.beforeKey === hashed.afterFdKey && hashed.beforeKey === hashed.afterPathKey) {
      fileHashCache.set(filePath, { key: hashed.beforeKey, sha256: hashed.digestHex });
      return hashed.digestHex;
    }
  }
  const fallback = computeFileSha256Streaming(filePath);
  return fallback.digestHex;
}

export function generateManifestSigningKeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function signCohortManifest(
  payload: CohortManifestPayload,
  privateKeyPem: string,
  keyId = "belljar-cohort-key-1",
): SignedCohortManifest {
  const canonical = canonicalizeJson(payload);
  const payloadSha256 = sha256Hex(canonical);
  const sig = sign(null, Buffer.from(canonical, "utf8"), privateKeyPem).toString("base64");
  return {
    payload,
    payloadSha256,
    keyId,
    algorithm: "Ed25519",
    signature: sig,
  };
}

function checkArtifactHash(label: string, filePath: string, expectedSha256: string, errors: string[]): void {
  if (!existsSync(filePath)) {
    errors.push(`${label} missing at ${filePath}`);
    return;
  }
  const actual = sha256File(filePath);
  if (actual !== expectedSha256) {
    errors.push(`${label} sha256 mismatch (expected ${expectedSha256}, actual ${actual})`);
  }
}

export function verifyCohortManifest(
  manifest: SignedCohortManifest,
  publicKeyPem: string,
  options: VerifyCohortManifestOptions = {},
): CohortManifestVerificationResult {
  const errors: string[] = [];
  const canonical = canonicalizeJson(manifest.payload);
  const computedSha = sha256Hex(canonical);

  if (manifest.algorithm !== "Ed25519") {
    errors.push(`unsupported signature algorithm: ${String(manifest.algorithm)}`);
  }

  if (computedSha !== manifest.payloadSha256) {
    errors.push(`payloadSha256 mismatch (expected ${manifest.payloadSha256}, computed ${computedSha})`);
  }

  let sigOk = false;
  try {
    sigOk = verify(
      null,
      Buffer.from(canonical, "utf8"),
      publicKeyPem,
      Buffer.from(manifest.signature, "base64"),
    );
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    errors.push("invalid Ed25519 signature");
  }

  const p = manifest.payload;
  if (options.expectedFirecrackerVersion && p.firecrackerVersion !== options.expectedFirecrackerVersion) {
    errors.push(
      `firecrackerVersion mismatch (expected ${options.expectedFirecrackerVersion}, got ${p.firecrackerVersion})`,
    );
  }
  if (options.expectedChromeDigest && p.chromeDigest !== options.expectedChromeDigest) {
    errors.push(`chromeDigest mismatch (expected ${options.expectedChromeDigest}, got ${p.chromeDigest})`);
  }
  if (options.expectedRenderProfileDigest && p.renderProfileDigest !== options.expectedRenderProfileDigest) {
    errors.push(
      `renderProfileDigest mismatch (expected ${options.expectedRenderProfileDigest}, got ${p.renderProfileDigest})`,
    );
  }
  if (options.expectedGuestInitProtocol && p.guestInitProtocol !== options.expectedGuestInitProtocol) {
    errors.push(
      `guestInitProtocol mismatch (expected ${options.expectedGuestInitProtocol}, got ${p.guestInitProtocol})`,
    );
  }
  if (options.expectedCpuTemplate && p.cpuTemplate !== options.expectedCpuTemplate) {
    errors.push(
      `cpuTemplate mismatch (expected ${options.expectedCpuTemplate}, got ${p.cpuTemplate ?? "none"})`,
    );
  }

  if (options.verifyFilesOnDisk) {
    checkArtifactHash("kernel", p.kernelPath, p.kernelSha256, errors);
    checkArtifactHash("rootfs", p.rootfsPath, p.rootfsSha256, errors);
    if (p.snapshotStatePath && p.snapshotStateSha256) {
      checkArtifactHash("snapshotState", p.snapshotStatePath, p.snapshotStateSha256, errors);
    }
    if (p.snapshotMemPath && p.snapshotMemSha256) {
      checkArtifactHash("snapshotMem", p.snapshotMemPath, p.snapshotMemSha256, errors);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    manifestDigest: computedSha,
  };
}

export async function verifyVersion(manifest: SignedCohortManifest, fcClient: FirecrackerUdsClient) {
  const versionInfo = await fcClient.getVersion();
  const expectedVersion = manifest.payload.firecrackerVersion;
  if (
    expectedVersion &&
    versionInfo.firecracker_version !== expectedVersion &&
    `v${versionInfo.firecracker_version}` !== expectedVersion
  ) {
    throw new ManifestVerificationError([
      `live VMM firecracker_version mismatch (expected ${expectedVersion}, got ${versionInfo.firecracker_version})`,
    ]);
  }
  return versionInfo;
}
