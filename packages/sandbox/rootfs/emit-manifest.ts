#!/usr/bin/env bun
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { RenderProfile } from "@belljar/contracts";
import {
  type CohortManifestPayload,
  canonicalizeJson,
  generateManifestSigningKeyPair,
  sha256File,
  signCohortManifest,
  validateCohortManifestPayload,
} from "../src/manifest.ts";
import { computeRenderProfileDigest } from "../src/provider.ts";
import { GUEST_INIT_PROTOCOL } from "../src/vsock-protocol.ts";

interface CliArgs {
  cohortId: string;
  hostArch: string;
  firecrackerVersion: string;
  kernelPath: string;
  kernelSha256?: string;
  rootfsPath: string;
  rootfsSha256?: string;
  chromeDigest: string;
  chromeVersion?: string;
  cpuTemplate?: string;
  fontCount?: number;
  fontFamilyCount?: number;
  renderProfileDigest?: string;
  snapshotStatePath?: string;
  snapshotMemPath?: string;
  chromePageCachePrewarmed?: boolean;
  signKeyPath?: string;
  generateKeyPrefix?: string;
  keyId: string;
  outPath: string;
}

function parseArgs(argv: readonly string[]): CliArgs {
  const map = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg?.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    const nextArg = argv[i + 1];
    if (eq !== -1) {
      map.set(arg.slice(2, eq), arg.slice(eq + 1));
    } else if (nextArg !== undefined && !nextArg.startsWith("--")) {
      map.set(arg.slice(2), nextArg);
      i += 1;
    } else {
      map.set(arg.slice(2), "true");
    }
  }

  const req = (k: string): string => {
    const v = map.get(k)?.trim();
    if (!v) throw new Error(`Missing required argument --${k}`);
    return v;
  };
  const optInt = (k: string): number | undefined => {
    const raw = map.get(k);
    if (raw === undefined) return undefined;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new Error(`Invalid integer for --${k}: ${raw}`);
    }
    return parsed;
  };

  return {
    cohortId: map.get("cohort-id") ?? "belljar-fc-ubuntu2404-x86_64",
    hostArch: map.get("host-arch") ?? "x86_64",
    firecrackerVersion: req("firecracker-version"),
    kernelPath: req("kernel-path"),
    kernelSha256: map.get("kernel-sha256"),
    rootfsPath: req("rootfs-path"),
    rootfsSha256: map.get("rootfs-sha256"),
    chromeDigest: req("chrome-digest"),
    chromeVersion: map.get("chrome-version"),
    cpuTemplate: map.get("cpu-template"),
    fontCount: optInt("font-count"),
    fontFamilyCount: optInt("font-family-count"),
    renderProfileDigest: map.get("render-profile-digest"),
    snapshotStatePath: map.get("snapshot-state-path"),
    snapshotMemPath: map.get("snapshot-mem-path"),
    chromePageCachePrewarmed: map.get("page-cache-warm") === "true" ? true : undefined,
    signKeyPath: map.get("sign-key"),
    generateKeyPrefix: map.get("generate-key-prefix"),
    keyId: map.get("key-id") ?? "belljar-cohort-key-1",
    outPath: req("out"),
  };
}

export function buildManifestPayloadFromArgs(args: CliArgs): CohortManifestPayload {
  const defaultProfile: RenderProfile = {
    mode: "headless-new",
    viewport: { width: 1280, height: 720 },
    locale: "en-US",
  };
  const payload: CohortManifestPayload = {
    version: "1.0",
    cohortId: args.cohortId,
    hostArch: args.hostArch,
    firecrackerVersion: args.firecrackerVersion,
    kernelPath: args.kernelPath,
    kernelSha256: args.kernelSha256 ?? sha256File(args.kernelPath),
    rootfsPath: args.rootfsPath,
    rootfsSha256: args.rootfsSha256 ?? sha256File(args.rootfsPath),
    chromeDigest: args.chromeDigest,
    ...(args.chromeVersion ? { chromeVersion: args.chromeVersion } : {}),
    ...(args.cpuTemplate ? { cpuTemplate: args.cpuTemplate } : {}),
    ...(args.fontCount !== undefined ? { fontCount: args.fontCount } : {}),
    ...(args.fontFamilyCount !== undefined ? { fontFamilyCount: args.fontFamilyCount } : {}),
    renderProfileDigest: args.renderProfileDigest ?? computeRenderProfileDigest(defaultProfile),
    guestInitProtocol: GUEST_INIT_PROTOCOL,
    ...(args.snapshotStatePath
      ? {
          snapshotFormatVersion: "fc-snap-v1",
          snapshotStatePath: args.snapshotStatePath,
          snapshotStateSha256: sha256File(args.snapshotStatePath),
        }
      : {}),
    ...(args.snapshotMemPath
      ? {
          snapshotMemPath: args.snapshotMemPath,
          snapshotMemSha256: sha256File(args.snapshotMemPath),
        }
      : {}),
    ...(args.chromePageCachePrewarmed !== undefined
      ? { chromePageCachePrewarmed: args.chromePageCachePrewarmed }
      : {}),
    issuedAt: new Date().toISOString(),
  };

  const check = validateCohortManifestPayload(payload);
  if (!check.valid) {
    throw new Error(`Invalid CohortManifestPayload: ${check.errors.join("; ")}`);
  }
  return payload;
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  const payload = buildManifestPayloadFromArgs(args);

  let privateKeyPem: string | undefined;
  if (args.signKeyPath) {
    privateKeyPem = readFileSync(args.signKeyPath, "utf8");
  } else if (args.generateKeyPrefix) {
    const pair = generateManifestSigningKeyPair();
    mkdirSync(dirname(args.generateKeyPrefix), { recursive: true });
    writeFileSync(`${args.generateKeyPrefix}.priv.pem`, pair.privateKeyPem, { mode: 0o600 });
    writeFileSync(`${args.generateKeyPrefix}.pub.pem`, pair.publicKeyPem, { mode: 0o644 });
    privateKeyPem = pair.privateKeyPem;
  }

  mkdirSync(dirname(args.outPath), { recursive: true });
  if (privateKeyPem) {
    const signed = signCohortManifest(payload, privateKeyPem, args.keyId);
    writeFileSync(args.outPath, `${JSON.stringify(signed, null, 2)}\n`, "utf8");
  } else {
    writeFileSync(args.outPath, `${canonicalizeJson(payload)}\n`, "utf8");
  }
}
