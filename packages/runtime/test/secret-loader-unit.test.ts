// SPDX-License-Identifier: Apache-2.0
// Zero-Chrome unit tests for 1Password `op://` reference resolution and secret manifest loading.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SECRET_VALUE_BYTES, MAX_SECRETS_PER_LEASE, SecretVaultError } from "@belljar/contracts/secrets";
import { SecretVault } from "@belljar/engine";
import { CapturedTraffic } from "../src/captured-traffic.ts";
import {
  isOnePasswordRef,
  loadSecretManifest,
  ONEPASSWORD_DEFAULT_TIMEOUT_MS,
  resolveOnePasswordRef,
  resolveSecretEntries,
} from "../src/index.ts";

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

describe("isOnePasswordRef", () => {
  test("accepts valid 3-segment and 4-segment refs including spaces", () => {
    expect(isOnePasswordRef("op://Private/GitHub/token")).toBe(true);
    expect(isOnePasswordRef("op://Private Vault/Acme Login/password")).toBe(true);
    expect(isOnePasswordRef("op://Private Vault/Acme Login/API Section/api key")).toBe(true);
    expect(isOnePasswordRef(`op://${"v".repeat(128)}/${"i".repeat(128)}/${"f".repeat(128)}`)).toBe(true);
  });

  test("rejects malformed, option-injection, traversal, control-char, and overlong refs", () => {
    const invalid: unknown[] = [
      null,
      undefined,
      42,
      "",
      "https://vault/item/field",
      "Private/GitHub/token",
      "op://--flag/a/b",
      "op://v/-item/f",
      "op://v/i/-field",
      "op://./item/field",
      "op://../item/field",
      "op://vault/../field",
      "op://vault/item/./field",
      "op://vault/item\x00/field",
      "op://vault/item\r\n/field",
      "op://vault/item\x1f/field",
      "op://vault/item\x7f/field",
      "op://vault/item?foo=bar/field",
      "op://vault/item#frag/field",
      "op://vault/item\\sub/field",
      "op://vault/item",
      "op://vault/item/",
      "op://vault//field",
      "op://vault/item/section/field/extra",
      "op://   /item/field",
      "op://vault/ /field",
      `op://vault/item/${"f".repeat(129)}`,
      `op://${"a".repeat(128)}/${"b".repeat(128)}/${"c".repeat(128)}/${"d".repeat(128)}`,
    ];
    for (const ref of invalid) {
      expect(isOnePasswordRef(ref)).toBe(false);
    }
  });
});

describe("resolveOnePasswordRef", () => {
  test("passes exact read args, strips at most one trailing newline, and uses default timeout", async () => {
    const calls: Array<{ args: readonly string[]; timeoutMs: number }> = [];
    const resolved = await resolveOnePasswordRef("op://Private Vault/Acme/password", {
      execOp: async (args, options) => {
        calls.push({ args, timeoutMs: options.timeoutMs });
        return `${FAKE_SECRET}\r\n`;
      },
    });
    expect(resolved).toBe(FAKE_SECRET);
    expect(calls).toEqual([
      {
        args: ["read", "--no-newline", "op://Private Vault/Acme/password"],
        timeoutMs: ONEPASSWORD_DEFAULT_TIMEOUT_MS,
      },
    ]);

    const keepSecondNewline = await resolveOnePasswordRef("op://Private/Acme/note", {
      execOp: async () => "line1\n\n",
    });
    expect(keepSecondNewline).toBe("line1\n");
  });

  test("refuses invalid refs, invalid timeouts, empty output, and oversized output", async () => {
    await expectVaultError(
      resolveOnePasswordRef("op://--session/item/field", { execOp: async () => FAKE_SECRET }),
      "invalid_secret",
    );
    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expectVaultError(
        resolveOnePasswordRef("op://v/i/f", { timeoutMs: badTimeout, execOp: async () => FAKE_SECRET }),
        "invalid_secret",
      );
    }
    await expectVaultError(
      resolveOnePasswordRef("op://v/i/f", { execOp: async () => "\n" }),
      "invalid_secret",
    );
    await expectVaultError(
      resolveOnePasswordRef("op://v/i/f", {
        execOp: async () => "x".repeat(MAX_SECRET_VALUE_BYTES + 1),
      }),
      "invalid_secret",
    );
  });

  test("classifies ENOENT, timeout, and generic failures without leaking stderr secrets", async () => {
    const enoentErr = await expectVaultError(
      resolveOnePasswordRef("op://v/i/f", {
        execOp: async () => {
          throw Object.assign(new Error(`spawn op ENOENT ${FAKE_SECRET}`), { code: "ENOENT" });
        },
      }),
      "invalid_secret",
    );
    expect(enoentErr.message).toContain("not found");
    expect(enoentErr.message).not.toContain(FAKE_SECRET);

    const killedErr = await expectVaultError(
      resolveOnePasswordRef("op://v/i/f", {
        timeoutMs: 250,
        execOp: async () => {
          throw Object.assign(new Error(`killed ${FAKE_SECRET}`), { killed: true });
        },
      }),
      "invalid_secret",
    );
    expect(killedErr.message).toContain("timed out");
    expect(killedErr.message).not.toContain(FAKE_SECRET);

    const timedOutErr = await expectVaultError(
      resolveOnePasswordRef("op://v/i/f", {
        execOp: async () => {
          throw Object.assign(new Error(`ETIMEDOUT ${FAKE_SECRET}`), { code: "ETIMEDOUT" });
        },
      }),
      "invalid_secret",
    );
    expect(timedOutErr.message).toContain("timed out");
    expect(timedOutErr.message).not.toContain(FAKE_SECRET);

    const failErr = await expectVaultError(
      resolveOnePasswordRef("op://v/i/f", {
        execOp: async () => {
          throw Object.assign(new Error(`stderr contained ${FAKE_SECRET}`), {
            stderr: FAKE_SECRET,
            stdout: FAKE_SECRET,
          });
        },
      }),
      "invalid_secret",
    );
    expect(failErr.message).toContain("failed to resolve");
    expect(failErr.message).not.toContain(FAKE_SECRET);
  });

  test("real execFile uses shell: false and classifies missing opPath as ENOENT", async () => {
    const missing = join(tmpdir(), `belljar-missing-op-${process.pid} $(echo nope)`);
    const err = await expectVaultError(
      resolveOnePasswordRef("op://Private/Item/field", { opPath: missing, timeoutMs: 2_000 }),
      "invalid_secret",
    );
    expect(err.message).toContain("not found");
  });
});

describe("resolveSecretEntries", () => {
  test("resolves literal, env, valueRef, totp, and blind inject entries", async () => {
    const entries = await resolveSecretEntries(
      [
        {
          name: "api_key",
          allowedOrigins: ["https://api.example.com/"],
          value: "lit-api-secret-value",
          inject: {
            target: { kind: "header", name: "Authorization", prefix: "Bearer " },
            pathPrefixes: ["/v1/"],
            methods: ["get", "post"],
          },
          allowDomFill: false,
        },
        {
          name: "session_tok",
          allowedOrigins: ["https://app.example.com"],
          env: "APP_SESSION_TOKEN",
          inject: { target: { kind: "cookie", name: "sid" } },
        },
        {
          name: "op_pass",
          allowedOrigins: ["https://login.example.com"],
          valueRef: "op://Work/Acme/password",
          minLength: 8,
        },
        {
          name: "mfa_seed",
          allowedOrigins: ["https://login.example.com"],
          env: "MFA_TOTP_SEED",
          type: "totp",
        },
      ],
      {
        env: { APP_SESSION_TOKEN: "tok-123456", MFA_TOTP_SEED: "JBSWY3DPEHPK3PXP" },
        execOp: async () => "from-1password\n",
      },
    );
    expect(entries).toEqual([
      {
        name: "api_key",
        value: "lit-api-secret-value",
        allowedOrigins: ["https://api.example.com"],
        inject: {
          target: { kind: "header", name: "Authorization", prefix: "Bearer " },
          pathPrefixes: ["/v1"],
          methods: ["GET", "POST"],
        },
        allowDomFill: false,
      },
      {
        name: "session_tok",
        value: "tok-123456",
        allowedOrigins: ["https://app.example.com"],
        inject: { target: { kind: "cookie", name: "sid" } },
      },
      {
        name: "op_pass",
        value: "from-1password",
        allowedOrigins: ["https://login.example.com"],
        minLength: 8,
      },
      {
        name: "mfa_seed",
        value: "JBSWY3DPEHPK3PXP",
        allowedOrigins: ["https://login.example.com"],
        type: "totp",
      },
    ]);
  });

  test("rejects source count errors, duplicates, limits, unknown keys, missing env, and invalid decode rules without leaking values", async () => {
    await expectVaultError(
      resolveSecretEntries([{ name: "a", allowedOrigins: ["https://a.example"] }]),
      "invalid_secret",
    );
    await expectVaultError(
      resolveSecretEntries([{ name: "a", allowedOrigins: ["https://a.example"], value: "x", env: "A" }]),
      "invalid_secret",
    );
    await expectVaultError(
      resolveSecretEntries([
        { name: "dup", allowedOrigins: ["https://a.example"], value: "first-secret" },
        { name: "dup", allowedOrigins: ["https://a.example"], value: "second-secret" },
      ]),
      "invalid_secret",
    );
    const tooMany = Array.from({ length: MAX_SECRETS_PER_LEASE + 1 }, (_, i) => ({
      name: `s${i}`,
      allowedOrigins: ["https://a.example"],
      value: `val-${i}`,
    }));
    await expectVaultError(resolveSecretEntries(tooMany), "secret_limit_exceeded");
    await expectVaultError(
      resolveSecretEntries([
        { name: "a", allowedOrigins: ["https://a.example"], value: "secret", extra: true },
      ]),
      "invalid_secret",
    );
    const missingEnvErr = await expectVaultError(
      resolveSecretEntries([{ name: "a", allowedOrigins: ["https://a.example"], env: "NO_SUCH_VAR" }], {
        env: {},
      }),
      "invalid_secret",
    );
    expect(missingEnvErr.message).toContain("NO_SUCH_VAR");

    const wildcardErr = await expectVaultError(
      resolveSecretEntries([{ name: "a", allowedOrigins: ["https://*.example.com"], value: FAKE_SECRET }]),
      "invalid_secret",
    );
    expect(wildcardErr.message).not.toContain(FAKE_SECRET);

    const forbiddenHeaderErr = await expectVaultError(
      resolveSecretEntries([
        {
          name: "a",
          allowedOrigins: ["https://a.example"],
          value: FAKE_SECRET,
          inject: { target: { kind: "header", name: "Host" } },
        },
      ]),
      "invalid_secret",
    );
    expect(forbiddenHeaderErr.message).not.toContain(FAKE_SECRET);

    const totpInjectErr = await expectVaultError(
      resolveSecretEntries([
        {
          name: "a",
          allowedOrigins: ["https://a.example"],
          value: FAKE_SECRET,
          type: "totp",
          inject: { target: { kind: "header", name: "X-Auth" } },
        },
      ]),
      "invalid_secret",
    );
    expect(totpInjectErr.message).toContain("totp_cannot_blind_inject");
    expect(totpInjectErr.message).not.toContain(FAKE_SECRET);

    const badCookieValErr = await expectVaultError(
      resolveSecretEntries([
        {
          name: "a",
          allowedOrigins: ["https://a.example"],
          value: `${FAKE_SECRET};bad`,
          inject: { target: { kind: "cookie", name: "sid" } },
        },
      ]),
      "invalid_secret",
    );
    expect(badCookieValErr.message).not.toContain(FAKE_SECRET);
  });
});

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

  test("manifest env map stays separate from op subprocess opEnv", async () => {
    const seenOpEnvs: Array<Readonly<Record<string, string | undefined>> | undefined> = [];
    const entries = await resolveSecretEntries(
      [
        { name: "env_sec", allowedOrigins: ["https://a.example"], env: "ONLY_FOR_MANIFEST" },
        { name: "op_sec", allowedOrigins: ["https://a.example"], valueRef: "op://Vault/Item/field" },
      ],
      {
        env: { ONLY_FOR_MANIFEST: "manifest-val-123" },
        opEnv: { PATH: "/usr/bin", OP_SERVICE_ACCOUNT_TOKEN: "ops_token" },
        execOp: async (_args, opts) => {
          seenOpEnvs.push(opts.env);
          return "op-resolved-123";
        },
      },
    );
    expect(entries.map((e) => e.value)).toEqual(["manifest-val-123", "op-resolved-123"]);
    expect(seenOpEnvs).toEqual([{ PATH: "/usr/bin", OP_SERVICE_ACCOUNT_TOKEN: "ops_token" }]);
  });

  test("CapturedTraffic scrubs vault secrets from stored exchanges and custom headers", () => {
    const api = "https://api.example.test";
    const vault = new SecretVault();
    const secretVal = "custom-hdr-secret-778899";
    vault.register("CUSTOM", secretVal, {
      allowedOrigins: [api],
      inject: { target: { kind: "header", name: "X-Custom-Auth", prefix: "Token " } },
    });
    const traffic = new CapturedTraffic({ secretVault: vault });
    traffic.pushExchange(
      {
        requestId: "r1",
        method: "GET",
        url: `${api}/echo?v=${secretVal}`,
        origin: api,
        pathname: "/echo",
        queryParams: { v: secretVal },
        status: 200,
        contentType: "application/json",
        requestHeaders: { "x-custom-auth": `Token ${secretVal}` },
        responseHeaders: { "x-echo-back": secretVal },
        responseBody: { echoed: secretVal },
        responseBytes: 32,
        durationMs: 5,
        authRequired: false,
        capturedAtMs: Date.now(),
      },
      { seq: 1, resourceType: "fetch", startedAtMs: Date.now() },
    );
    const dumped = JSON.stringify(traffic.sliceExchanges(0));
    expect(dumped).not.toContain(secretVal);
    expect(dumped).toContain("[REDACTED:CUSTOM]");
  });
});
