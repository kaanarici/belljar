import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface EphemeralTlsCert {
  key: string;
  cert: string;
  pin: string;
}

let cachedCert: EphemeralTlsCert | null = null;

export function generateLoopbackTlsCert(): EphemeralTlsCert {
  if (cachedCert) return cachedCert;

  const dir = mkdtempSync(join(tmpdir(), "belljar-oracle-cert-"));
  const keyPath = join(dir, "key.pem");
  const certPath = join(dir, "cert.pem");

  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "2",
        "-nodes",
        "-subj",
        "/CN=127.0.0.1",
        "-addext",
        "subjectAltName=IP:127.0.0.1,DNS:localhost",
      ],
      { stdio: "pipe", timeout: 10_000 },
    );

    const key = readFileSync(keyPath, "utf8");
    const cert = readFileSync(certPath, "utf8");
    const x509 = new X509Certificate(cert);
    const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
    const pin = createHash("sha256").update(spkiDer).digest("base64");

    cachedCert = { key, cert, pin };
    return cachedCert;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
