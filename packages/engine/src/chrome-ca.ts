// SPDX-License-Identifier: Apache-2.0
// Corporate CA bundle helpers for Chrome launches: Linux per-launch NSS DB, SSL_CERT_FILE, and SPKI fallback.
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import tls from "node:tls";
import { debuglog } from "node:util";
import { extractSpkiPinsFromPem, parsePemCertificates } from "@belljar/contracts/proxy";

const log = debuglog("belljar");

/** Sorted union of explicit SPKI pins and the pins of every certificate in `caBundlePem`. */
export function mergeSpkiPins(
  spkiPins: readonly string[] | undefined,
  caBundlePem: string | readonly string[] | undefined,
): string[] {
  const pins = new Set((spkiPins ?? []).filter(Boolean));
  if (caBundlePem !== undefined) for (const pin of extractSpkiPinsFromPem(caBundlePem)) pins.add(pin);
  return [...pins].sort();
}

/** Writes public roots plus the validated corporate roots so `SSL_CERT_FILE` never drops public trust. */
export function writeCaBundleFile(userDataDir: string, caBundlePem: string | readonly string[]): string {
  const path = join(userDataDir, "ca-bundle.pem");
  const certs = [...tls.rootCertificates, ...parsePemCertificates(caBundlePem)];
  writeFileSync(path, `${certs.join("\n")}\n`, { mode: 0o600 });
  return path;
}

/**
 * Seeds a per-launch NSS certificate DB at `<userDataDir>/.pki/nssdb` on Linux when `certutil` is installed.
 * Chrome reads `$HOME/.pki/nssdb`, enabling full X.509 chain, expiry, and hostname checks for leaf-only
 * corporate servers without `--ignore-certificate-errors-spki-list`. Returns false on non-Linux or when
 * `certutil` is unavailable so the caller can fall back to SPKI pins.
 */
export function seedChromeNssDb(
  userDataDir: string,
  caBundlePem: string | readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== "linux") return false;
  const certs = parsePemCertificates(caBundlePem);
  const nssDir = join(userDataDir, ".pki", "nssdb");
  mkdirSync(nssDir, { recursive: true, mode: 0o700 });
  const dbSpec = `sql:${nssDir}`;
  try {
    execFileSync("certutil", ["-d", dbSpec, "-N", "--empty-password"], { stdio: "ignore", timeout: 5_000 });
    for (let i = 0; i < certs.length; i++) {
      const certPath = join(userDataDir, `ca-cert-${i}.pem`);
      writeFileSync(certPath, `${certs[i]}\n`, { mode: 0o600 });
      try {
        execFileSync("certutil", ["-d", dbSpec, "-A", "-t", "C,,", "-n", `belljar-ca-${i}`, "-i", certPath], {
          stdio: "ignore",
          timeout: 5_000,
        });
      } finally {
        rmSync(certPath, { force: true });
      }
    }
    return true;
  } catch (error) {
    log("chrome-ca: certutil NSS DB seeding unavailable, falling back to SPKI pins: %s", String(error));
    rmSync(join(userDataDir, ".pki"), { recursive: true, force: true });
    return false;
  }
}
