#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// Writes down what a machine image consists of, and signs it if there is a key.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { parseArgs } from "node:util";
import { canonicalWireJson, sha256Hex } from "@belljar/contracts";
import { fileSha256 } from "@belljar/engine/internal";
import { GUEST_INIT_PROTOCOL } from "../src/guest.ts";
import {
  decodeManifestPayload,
  generateManifestSigningKeyPair,
  signCohortManifest,
} from "../src/manifest.ts";

const text = { type: "string" } as const;
const { values } = parseArgs({
  options: {
    "cohort-id": { ...text, default: "belljar-fc-ubuntu2404-x86_64" },
    "host-arch": { ...text, default: "x86_64" },
    "firecracker-version": text,
    "kernel-path": text,
    "kernel-sha256": text,
    "rootfs-path": text,
    "rootfs-sha256": text,
    "chrome-digest": text,
    "chrome-version": text,
    "cpu-template": text,
    "font-count": text,
    "font-family-count": text,
    "page-cache-warm": { type: "boolean" },
    /** An Ed25519 key in PEM. */
    "sign-key": text,
    /** Makes a key instead, as `<prefix>.priv.pem` and `<prefix>.pub.pem`. */
    "generate-key-prefix": text,
    "key-id": text,
    out: text,
  },
});

/** The look of the image's own Chrome. */
const RENDER_PROFILE = {
  mode: "headless-new",
  viewport: { width: 1280, height: 720 },
  locale: "en-US",
  acceptLanguage: null,
  timeZone: null,
};
const count = (raw: string | undefined) => (raw === undefined ? undefined : Number(raw));
const digestOf = (path: string | undefined) => path && fileSha256(path);
const payload = decodeManifestPayload({
  version: "1.0",
  cohortId: values["cohort-id"],
  hostArch: values["host-arch"],
  firecrackerVersion: values["firecracker-version"],
  kernelPath: values["kernel-path"],
  kernelSha256: values["kernel-sha256"] ?? digestOf(values["kernel-path"]),
  rootfsPath: values["rootfs-path"],
  rootfsSha256: values["rootfs-sha256"] ?? digestOf(values["rootfs-path"]),
  chromeDigest: values["chrome-digest"],
  chromeVersion: values["chrome-version"],
  cpuTemplate: values["cpu-template"],
  fontCount: count(values["font-count"]),
  fontFamilyCount: count(values["font-family-count"]),
  renderProfileDigest: sha256Hex(canonicalWireJson(RENDER_PROFILE)),
  guestInitProtocol: GUEST_INIT_PROTOCOL,
  chromePageCachePrewarmed: values["page-cache-warm"],
  issuedAt: new Date().toISOString(),
});
if (!payload.ok) throw new Error(`Invalid manifest: ${payload.reason}`);
if (!values.out) throw new Error("--out is required");

const prefix = values["generate-key-prefix"];
let key = values["sign-key"] && readFileSync(values["sign-key"], "utf8");
if (!key && prefix) {
  const { privateKeyPem, publicKeyPem } = generateManifestSigningKeyPair();
  mkdirSync(dirname(prefix), { recursive: true });
  writeFileSync(`${prefix}.priv.pem`, privateKeyPem, { mode: 0o600 });
  writeFileSync(`${prefix}.pub.pem`, publicKeyPem);
  key = privateKeyPem;
}
const manifest = key
  ? JSON.stringify(signCohortManifest(payload.value, key, values["key-id"]), null, 2)
  : canonicalWireJson(payload.value);
mkdirSync(dirname(values.out), { recursive: true });
writeFileSync(values.out, `${manifest}\n`);
