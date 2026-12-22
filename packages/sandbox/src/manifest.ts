// SPDX-License-Identifier: Apache-2.0
// What a microVM image consists of, signed by whoever built it.
import { generateKeyPairSync, sign, verify } from "node:crypto";
import { existsSync } from "node:fs";
import {
  bool,
  canonicalWireJson,
  type DecodeResult,
  decode,
  int,
  object,
  oneOf,
  sha256Hex,
  text,
} from "@belljar/contracts";
import { fileSha256 } from "@belljar/engine/internal";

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
  /** Of the profile the image was built with. Each lease brings its own. */
  renderProfileDigest: string;
  guestInitProtocol: string;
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

export class ManifestVerificationError extends Error {
  readonly code = "MANIFEST_VERIFICATION_FAILED";
  constructor(readonly errors: readonly string[]) {
    super(`Cohort manifest verification failed (fail-closed): ${errors.join("; ")}`);
    this.name = "ManifestVerificationError";
  }
}

const words = text(4_096, /\S/);
const sha256 = text(64, /^[0-9a-f]{64}$/);
const count = int(0, Number.MAX_SAFE_INTEGER);
const payload = object<CohortManifestPayload>(
  {
    version: oneOf("1.0"),
    cohortId: words,
    hostArch: words,
    firecrackerVersion: words,
    kernelPath: words,
    kernelSha256: sha256,
    rootfsPath: words,
    rootfsSha256: sha256,
    chromeDigest: words,
    chromeVersion: words,
    cpuTemplate: words,
    fontCount: count,
    fontFamilyCount: count,
    renderProfileDigest: words,
    guestInitProtocol: words,
    chromePageCachePrewarmed: bool,
    issuedAt: words,
  },
  {
    required: [
      "version",
      "cohortId",
      "hostArch",
      "firecrackerVersion",
      "kernelPath",
      "kernelSha256",
      "rootfsPath",
      "rootfsSha256",
      "chromeDigest",
      "renderProfileDigest",
      "guestInitProtocol",
      "issuedAt",
    ],
  },
);
export const decodeManifestPayload = (raw: unknown): DecodeResult<CohortManifestPayload> =>
  decode(payload, raw);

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
  const canonical = canonicalWireJson(payload);
  const signature = sign(null, Buffer.from(canonical), privateKeyPem).toString("base64");
  return { payload, payloadSha256: sha256Hex(canonical), keyId, algorithm: "Ed25519", signature };
}

/** The digest of the manifest. Throws unless it is signed with the key and, with `areFilesChecked`, the image is the one it names. */
export function verifyCohortManifest(
  { payload: raw, payloadSha256, algorithm, signature }: SignedCohortManifest,
  publicKeyPem: string,
  { guestInitProtocol, areFilesChecked }: { guestInitProtocol: string; areFilesChecked: boolean },
): string {
  const canonical = canonicalWireJson(raw);
  const digest = sha256Hex(canonical);
  const decoded = decodeManifestPayload(raw);
  const errors: string[] = decoded.ok ? [] : [decoded.reason];
  const expect = (isTrue: boolean, error: string) => {
    if (!isTrue) errors.push(error);
  };
  const isSigned = () => {
    try {
      return verify(null, Buffer.from(canonical), publicKeyPem, Buffer.from(signature, "base64"));
    } catch {
      return false;
    }
  };
  expect(algorithm === "Ed25519", `unsupported signature algorithm: ${algorithm}`);
  expect(digest === payloadSha256, `payloadSha256 mismatch (expected ${payloadSha256}, computed ${digest})`);
  expect(isSigned(), "invalid Ed25519 signature");
  if (decoded.ok) {
    const { kernelPath, kernelSha256, rootfsPath, rootfsSha256, guestInitProtocol: spoken } = decoded.value;
    expect(
      spoken === guestInitProtocol,
      `guestInitProtocol mismatch (expected ${guestInitProtocol}, got ${spoken})`,
    );
    const files = { kernel: [kernelPath, kernelSha256], rootfs: [rootfsPath, rootfsSha256] } as const;
    if (areFilesChecked)
      for (const [name, [path, wanted]] of Object.entries(files)) {
        const actual = existsSync(path) ? fileSha256(path) : "nothing there";
        expect(
          actual === wanted,
          `${name} sha256 mismatch at ${path} (expected ${wanted}, actual ${actual})`,
        );
      }
  }
  if (errors.length) throw new ManifestVerificationError(errors);
  return digest;
}
