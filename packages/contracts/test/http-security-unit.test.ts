// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  constantTimeEqualUtf8,
  extractBearerToken,
  findConstantTimeMatch,
  isLoopbackHost,
  readBoundedJson,
  readSecretFile,
  writeAtomicPrivateFile,
} from "../src/index.ts";

describe("isLoopbackHost", () => {
  test("accepts localhost, ::1, IPv4-mapped loopback, and all of 127.0.0.0/8", () => {
    const valid = [
      "localhost",
      "LOCALHOST",
      "localhost.",
      "127.0.0.0",
      "127.0.0.1",
      "127.0.0.2",
      "127.1.2.3",
      "127.255.255.254",
      "127.255.255.255",
      "::1",
      "[::1]",
      "0:0:0:0:0:0:0:1",
      "[0:0:0:0:0:0:0:1]",
      "::1%lo0",
      "::ffff:127.0.0.1",
      "::ffff:127.0.0.2",
      "[::ffff:127.0.0.1]",
      "::ffff:7f00:1",
      "[::ffff:7f00:2]",
      "0:0:0:0:0:ffff:127.0.0.2",
      "::127.0.0.1",
    ];
    for (const host of valid) {
      expect(isLoopbackHost(host)).toBe(true);
    }
  });

  test("rejects non-loopback IPs, malformed addresses, and spoofed hostnames", () => {
    const invalid = [
      "",
      "   ",
      "128.0.0.1",
      "126.255.255.255",
      "10.0.0.1",
      "0.0.0.0",
      "127.0.0.256",
      "127.999.0.1",
      "127.0.0.01",
      "127.0.0.1.evil.com",
      "localhost.evil.com",
      "evil.localhost",
      "::",
      "::2",
      "::ffff:128.0.0.1",
      "::ffff:10.0.0.1",
      "[::1",
      "::1]",
      "[127.0.0.1]",
      "[localhost]",
      "example.com",
    ];
    for (const host of invalid) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });
});

describe("extractBearerToken", () => {
  test("extracts trimmed Bearer tokens from strings, Fetch Requests, and Node-style headers", () => {
    expect(extractBearerToken("Bearer secret-123")).toBe("secret-123");
    expect(extractBearerToken("  bearer   spaced-token  ")).toBe("spaced-token");
    expect(extractBearerToken("Basic dXNlcjpwYXNz")).toBeUndefined();
    expect(extractBearerToken("Bearer")).toBeUndefined();
    expect(extractBearerToken("Bearer   ")).toBeUndefined();
    expect(extractBearerToken("")).toBeUndefined();
    expect(extractBearerToken(null)).toBeUndefined();
    expect(extractBearerToken(undefined)).toBeUndefined();

    const fetchReq = new Request("http://127.0.0.1/test", {
      headers: { Authorization: "Bearer fetch-tok" },
    });
    expect(extractBearerToken(fetchReq)).toBe("fetch-tok");
    expect(extractBearerToken(new Request("http://127.0.0.1/test"))).toBeUndefined();

    expect(extractBearerToken({ headers: { authorization: "Bearer node-tok" } })).toBe("node-tok");
    expect(extractBearerToken({ headers: { Authorization: "Bearer mixed-case" } })).toBe("mixed-case");
    expect(extractBearerToken({ headers: { authorization: ["Bearer single-arr"] } })).toBe("single-arr");
    expect(extractBearerToken({ headers: { authorization: ["Bearer a", "Bearer b"] } })).toBeUndefined();
  });
});

describe("constantTimeEqualUtf8 & findConstantTimeMatch", () => {
  test("compares UTF-8 strings of arbitrary lengths safely", () => {
    expect(constantTimeEqualUtf8("abc", "abc")).toBe(true);
    expect(constantTimeEqualUtf8("🔐token", "🔐token")).toBe(true);
    expect(constantTimeEqualUtf8("", "")).toBe(true);
    expect(constantTimeEqualUtf8("abc", "abd")).toBe(false);
    expect(constantTimeEqualUtf8("short", "much-longer-secret")).toBe(false);
    expect(constantTimeEqualUtf8("", "a")).toBe(false);
  });

  test("scans every item without early-return timing leak", () => {
    const items = [
      { id: "first", secret: "s-1" },
      { id: "second", secret: "s-2" },
      { id: "third", secret: "s-3" },
      { id: "fourth", secret: "s-4" },
    ];
    let visited = 0;
    const matched = findConstantTimeMatch("s-1", items, (item) => {
      visited += 1;
      return item.secret;
    });
    expect(matched?.id).toBe("first");
    expect(visited).toBe(items.length);

    visited = 0;
    const missing = findConstantTimeMatch("nope", items, (item) => {
      visited += 1;
      return item.secret;
    });
    expect(missing).toBeUndefined();
    expect(visited).toBe(items.length);
  });
});

describe("readBoundedJson", () => {
  test("parses JSON up to exact maxBytes boundary and rejects invalid JSON", async () => {
    const payload = JSON.stringify({ ok: true, n: 42 });
    const bytes = new TextEncoder().encode(payload).byteLength;
    const okReq = new Request("http://127.0.0.1/", { method: "POST", body: payload });
    expect(await readBoundedJson(okReq, bytes)).toEqual({ ok: true, value: { ok: true, n: 42 } });

    const invalidReq = new Request("http://127.0.0.1/", { method: "POST", body: "{not-json" });
    expect(await readBoundedJson(invalidReq, 1024)).toEqual({ ok: false, reason: "invalid_json" });

    const emptyReq = new Request("http://127.0.0.1/", { method: "POST" });
    expect(await readBoundedJson(emptyReq, 1024)).toEqual({ ok: false, reason: "invalid_json" });
  });

  test("enforces maxBytes on chunked streams without Content-Length and with forged Content-Length", async () => {
    const streamNoLen = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"a":"12345'));
        controller.enqueue(new TextEncoder().encode('67890"}'));
        controller.close();
      },
    });
    const reqNoLen = new Request("http://127.0.0.1/", { method: "POST", body: streamNoLen });
    expect(reqNoLen.headers.get("content-length")).toBeNull();
    expect(await readBoundedJson(reqNoLen, 12)).toEqual({ ok: false, reason: "payload_too_large" });

    const streamForged = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"big":"abcdefghijklmnop"}'));
        controller.close();
      },
    });
    const reqForged = new Request("http://127.0.0.1/", {
      method: "POST",
      headers: { "content-length": "2" },
      body: streamForged,
    });
    expect(await readBoundedJson(reqForged, 10)).toEqual({ ok: false, reason: "payload_too_large" });

    // Multi-byte UTF-8: string length is 5, UTF-8 byte length is 8.
    const utf8Req = new Request("http://127.0.0.1/", { method: "POST", body: '"🔥🔥"' });
    expect(await readBoundedJson(utf8Req, 6)).toEqual({ ok: false, reason: "payload_too_large" });
  });
});

describe("readSecretFile & writeAtomicPrivateFile", () => {
  test("reads trimmed secrets, rejects empty files unless allowEmpty, and writes atomic 0o600 files", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-http-sec-"));
    try {
      const secretPath = join(dir, "nested", "api.key");
      writeAtomicPrivateFile(secretPath, "my-secret-value\r\n\n");
      expect(statSync(secretPath).mode & 0o777).toBe(0o600);
      expect(readSecretFile(secretPath)).toBe("my-secret-value");
      expect(readdirSync(join(dir, "nested"))).toEqual(["api.key"]);

      // Atomic overwrite with Uint8Array and custom mode
      writeAtomicPrivateFile(secretPath, new TextEncoder().encode("rotated-secret\n"), 0o600);
      expect(readFileSync(secretPath, "utf8")).toBe("rotated-secret\n");
      expect(readSecretFile(secretPath)).toBe("rotated-secret");
      expect(statSync(secretPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(dir, "nested"))).toEqual(["api.key"]);

      const emptyPath = join(dir, "empty.key");
      writeFileSync(emptyPath, "\n\r\n", { mode: 0o600 });
      expect(() => readSecretFile(emptyPath, { label: "API key" })).toThrow(/API key file .* is empty/);
      expect(readSecretFile(emptyPath, { allowEmpty: true })).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
