// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SECRETS_PER_LEASE, SecretVaultError } from "@belljar/contracts";
import { SecretVault } from "@belljar/engine";
import { FakeChrome } from "../../engine/test/fake-chrome.ts";
import { loadSecretManifest } from "../src/index.ts";
import { Traffic } from "../src/traffic.ts";

const FAKE_SECRET = "s3cr3t-v4lu3-NEVER-LEAK-987654";

async function expectVaultError(
  promise: Promise<unknown>,
  code: SecretVaultError["code"],
): Promise<SecretVaultError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(SecretVaultError);
    const vaultErr = error as SecretVaultError;
    expect(vaultErr.code).toBe(code);
    return vaultErr;
  }
  throw new Error(`expected SecretVaultError(${code})`);
}

describe("loadSecretManifest", () => {
  test("loads a 0600 manifest and rejects 0644, malformed JSON, and unknown top-level keys", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-secret-manifest-"));
    try {
      const validPath = join(dir, "secrets.json");
      writeFileSync(
        validPath,
        JSON.stringify({
          secrets: [
            { name: "pw", allowedOrigins: ["https://example.com"], value: "inline-0600-secret" },
            { name: "tok", allowedOrigins: ["https://example.com"], env: "TOK" },
          ],
        }),
        { mode: 0o600 },
      );
      chmodSync(validPath, 0o600);
      const loaded = await loadSecretManifest(validPath, { env: { TOK: "env-tok-value" } });
      expect(loaded).toHaveLength(2);
      expect(loaded[0]?.value).toBe("inline-0600-secret");
      expect(loaded[1]?.value).toBe("env-tok-value");

      if (process.platform !== "win32") {
        const openPath = join(dir, "open.json");
        writeFileSync(openPath, JSON.stringify({ secrets: [] }), { mode: 0o644 });
        chmodSync(openPath, 0o644);
        const permErr = await expectVaultError(loadSecretManifest(openPath), "invalid_secret");
        expect(permErr.message).toContain("0600");
      }

      const badJsonPath = join(dir, "bad.json");
      writeFileSync(badJsonPath, "{not valid json", { mode: 0o600 });
      chmodSync(badJsonPath, 0o600);
      await expectVaultError(loadSecretManifest(badJsonPath), "invalid_secret");

      const extraKeyPath = join(dir, "extra.json");
      writeFileSync(extraKeyPath, JSON.stringify({ secrets: [], extra: 1 }), { mode: 0o600 });
      chmodSync(extraKeyPath, 0o600);
      await expectVaultError(loadSecretManifest(extraKeyPath), "invalid_secret");

      // Symlink refusal (O_NOFOLLOW) prevents TOCTOU swap attacks.
      if (process.platform !== "win32") {
        const linkPath = join(dir, "link.json");
        symlinkSync(validPath, linkPath);
        await expectVaultError(loadSecretManifest(linkPath), "invalid_secret");
      }

      // Oversized manifests (> 1 MiB) are refused before JSON parsing.
      const hugePath = join(dir, "huge.json");
      writeFileSync(hugePath, `{"secrets":[{"pad":"${"a".repeat(1_050_000)}"}]}`, { mode: 0o600 });
      chmodSync(hugePath, 0o600);
      const hugeErr = await expectVaultError(loadSecretManifest(hugePath), "invalid_secret");
      expect(hugeErr.message).toContain("exceeds");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("names the bad entry without quoting its value", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-secret-manifest-"));
    const path = join(dir, "secrets.json");
    const allowedOrigins = ["https://example.com"];
    const good = { name: "pw", allowedOrigins, value: FAKE_SECRET };
    const refused: Array<[object[], string]> = [
      [[good, good], "duplicate secret name"],
      [[{ ...good, env: "PW" }], "either value or env"],
      [[{ name: "pw", allowedOrigins }], "either value or env"],
      [[{ name: "pw", allowedOrigins, env: "MISSING" }], "missing or empty"],
      [[{ name: "pw", allowedOrigins, env: "constructor" }], "missing or empty"],
      [[{ ...good, extra: 1 }], "unknown_field:extra"],
      [[{ ...good, allowedOrigins: ["https://*.example.com"] }], "invalid_allowedOrigins"],
      [Array.from({ length: MAX_SECRETS_PER_LEASE + 1 }, (_, i) => ({ ...good, name: `S${i}` })), "secrets"],
    ];
    try {
      for (const [secrets, why] of refused) {
        writeFileSync(path, JSON.stringify({ secrets }), { mode: 0o600 });
        const error = await expectVaultError(loadSecretManifest(path, { env: {} }), "invalid_secret");
        expect(error.message).toContain(why);
        expect(error.message).not.toContain(FAKE_SECRET);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("what the page sends and gets is kept without the secrets of the vault", async () => {
    const vault = new SecretVault();
    const value = "custom-hdr-secret-778899";
    vault.register("CUSTOM", value, { allowedOrigins: ["https://api.example.test"] });
    const body = JSON.stringify({ echoed: value });
    const chrome = new FakeChrome({ "Network.getResponseBody": { body, base64Encoded: false } });
    const traffic = new Traffic(await chrome.control(), vault);
    await traffic.watch();
    const headers = { "content-type": "application/json", "x-echo-back": value };
    chrome.request("r1", `https://api.example.test/echo?v=${value}`, { headers }).all();
    await traffic.settleReads();
    const { exchanges } = traffic.exchangesSince();
    expect(exchanges).toMatchObject([
      {
        responseBody: { echoed: "[REDACTED:CUSTOM]" },
        responseHeaders: { "x-echo-back": "[REDACTED:CUSTOM]" },
      },
    ]);
    expect(JSON.stringify(exchanges)).not.toContain(value);
  });
});
