// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactConflictError,
  type ArtifactStore,
  ArtifactStoreError,
  createArtifactStore,
  decodeCreateLease,
  HTTP_V1_ROUTES,
  isValidWorkspaceId,
  LocalArtifactStore,
  leaseDownloadFileKey,
  leaseDownloadIndexKey,
  MemoryArtifactStore,
  normalizeArtifactKey,
  parseS3ListObjectsV2Xml,
  profileArtifactKey,
  S3ArtifactStore,
  type S3ArtifactStoreOptions,
  sha256Hex,
  signS3Request,
  tenantArtifactPrefix,
  workspaceFileKey,
  workspaceFilesPrefix,
} from "../src/index.ts";
import {
  canonicalS3Query,
  canonicalS3Request,
  canonicalS3Uri,
  parseS3Authorization,
  s3Signature,
} from "../src/s3-sigv4.ts";

const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const AWS_SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
const EMPTY = sha256Hex("");
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);
const signatureOf = (headers: Record<string, string>) =>
  /Signature=([0-9a-f]+)/.exec(headers.authorization ?? "")?.[1];

describe("AWS SigV4 reference vectors (S3 sig-v4-header-based-auth examples)", () => {
  const now = new Date("2013-05-24T00:00:00Z");
  const credentials = { accessKeyId: AWS_KEY, secretAccessKey: AWS_SECRET };

  test("GET object with Range", () => {
    const headers = signS3Request({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"),
      region: "us-east-1",
      credentials,
      headers: { Range: "bytes=0-9" },
      payloadHash: EMPTY,
      now,
    });
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, " +
        "SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, " +
        "Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
  });

  test("GET bucket lifecycle signs a bare subresource as `lifecycle=`", () => {
    const headers = signS3Request({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?lifecycle"),
      region: "us-east-1",
      credentials,
      payloadHash: EMPTY,
      now,
    });
    expect(signatureOf(headers)).toBe("fea454ca298b7da1c68078a5d1bdbfbbe0d65c699e0f91ac7a200a0136783543");
  });

  test("ListObjects sorts the query string", () => {
    const headers = signS3Request({
      method: "GET",
      url: new URL("https://examplebucket.s3.amazonaws.com/?max-keys=2&prefix=J"),
      region: "us-east-1",
      credentials,
      payloadHash: EMPTY,
      now,
    });
    expect(signatureOf(headers)).toBe("34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7");
  });

  test("canonical URI and query follow RFC 3986 and sort by key then value", () => {
    expect(canonicalS3Uri("/a%20b/c~d/%25x/(y)")).toBe("/a%20b/c~d/%25x/%28y%29");
    expect(canonicalS3Query("?b=2&a=1&a=0&uploads&k=a%20b*")).toBe("a=0&a=1&b=2&k=a%20b%2A&uploads=");
  });

  test("session token is sent and signed", () => {
    const headers = signS3Request({
      method: "HEAD",
      url: new URL("https://b.s3.amazonaws.com/a%20b"),
      region: "eu-west-1",
      credentials: { ...credentials, sessionToken: "tok en" },
      payloadHash: EMPTY,
      now,
    });
    expect(headers["x-amz-security-token"]).toBe("tok en");
    expect(headers.authorization).toContain(
      "SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token",
    );
  });
});

describe("S3 ListObjectsV2 XML", () => {
  test("decodes entities, numeric references, quoted ETags and pagination", () => {
    const xml = `<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b</NextContinuationToken>
      <Contents><Key>x/a&amp;b &lt;c&gt; &#233;&#x1F600;&quot;&apos;</Key><LastModified>2024-01-02T03:04:05.000Z</LastModified>
      <ETag>&quot;abc&quot;</ETag><Size>12</Size></Contents></ListBucketResult>`;
    expect(parseS3ListObjectsV2Xml(xml)).toEqual({
      items: [
        {
          key: `x/a&b <c> \u00e9\u{1F600}"'`,
          bytes: 12,
          etag: "abc",
          updatedAtMs: Date.UTC(2024, 0, 2, 3, 4, 5),
        },
      ],
      nextCursor: "a&b",
    });
  });
  test("rejects malformed documents", () => {
    expect(() => parseS3ListObjectsV2Xml("<Error/>")).toThrow(TypeError);
    expect(() =>
      parseS3ListObjectsV2Xml(
        "<ListBucketResult><Contents><Key>k</Key><Size>-1</Size></Contents></ListBucketResult>",
      ),
    ).toThrow(TypeError);
    expect(() =>
      parseS3ListObjectsV2Xml("<ListBucketResult><IsTruncated>true</IsTruncated></ListBucketResult>"),
    ).toThrow(TypeError);
    expect(() =>
      parseS3ListObjectsV2Xml("<ListBucketResult><Contents><Key>&bogus;</Key></Contents></ListBucketResult>"),
    ).toThrow(TypeError);
  });
});

describe("keys and workspace ids", () => {
  test.each([
    "",
    "/abs",
    "trail/",
    "a//b",
    "a/../b",
    "..",
    "./a",
    "a\\b",
    "a\u0000b",
    "a\nb",
    "a?b",
    "a#b",
    "x".repeat(513),
    "a.belljar-meta.json",
  ])("rejects %p", (raw) => {
    expect(() => normalizeArtifactKey(raw)).toThrow(ArtifactStoreError);
  });
  test("accepts nested keys", () => {
    expect(normalizeArtifactKey("a/b..c/d e%20.txt")).toBe("a/b..c/d e%20.txt");
  });
  test.each(["", "Upper", "has space", "-lead", "a/b", "x".repeat(65), 7, null])(
    "workspaceId %p is invalid",
    (raw) => {
      expect(isValidWorkspaceId(raw)).toBe(false);
    },
  );
  test("tenant key builders hash principals and encode names", () => {
    const tenant = tenantArtifactPrefix("user@example.org");
    expect(tenant).toBe(createHash("sha256").update("user@example.org").digest("hex").slice(0, 32));
    expect(profileArtifactKey("user@example.org", "my/profile")).toBe(`profiles/${tenant}/my%2Fprofile.json`);
    expect(leaseDownloadIndexKey("p", "l 1")).toBe(
      `leases/${tenantArtifactPrefix("p")}/l%201/downloads-index.json`,
    );
    expect(leaseDownloadFileKey("p", "l", "../x.pdf")).toBe(
      `leases/${tenantArtifactPrefix("p")}/l/downloads/..%2Fx.pdf`,
    );
    expect(workspaceFilesPrefix("p", "ws-1")).toBe(`workspaces/${tenantArtifactPrefix("p")}/ws-1/files/`);
    expect(workspaceFileKey("p", "ws-1", "a b.txt")).toBe(`${workspaceFilesPrefix("p", "ws-1")}a%20b.txt`);
    expect(() => workspaceFileKey("p", "../x", "a")).toThrow(ArtifactStoreError);
    expect(profileArtifactKey("p", "x")).not.toContain("p/");
  });
  test("workspace and download routes", () => {
    expect(HTTP_V1_ROUTES.workspaceFile("ws.1", "a b")).toBe("/v1/workspaces/ws.1/files/a%20b");
    expect(HTTP_V1_ROUTES.leaseDownload("l/1", "f.pdf")).toBe("/v1/leases/l%2F1/downloads/f.pdf");
    expect(HTTP_V1_ROUTES.workspaces).toBe("/v1/workspaces");
  });
});

describe("decodeCreateLease workspaceId", () => {
  test("accepts a valid id", () => {
    expect(decodeCreateLease({ ttlMs: 60_000, workspaceId: "team.ws_1-a" })).toEqual({
      ok: true,
      value: { ttlMs: 60_000, workspaceId: "team.ws_1-a" },
    });
  });
  test.each(["Bad", "a b", "", "../x", 5])("rejects %p", (workspaceId) => {
    expect(decodeCreateLease({ ttlMs: 60_000, workspaceId })).toEqual({
      ok: false,
      reason: "invalid_workspaceId",
    });
  });
});

interface StoredObject {
  body: Uint8Array<ArrayBuffer>;
  etag: string;
  headers: Record<string, string>;
  modified: Date;
}

/** In-process S3: path-style, verifies every SigV4 signature, enforces conditional writes, paginates. */
function startS3Emulator(bucket: string, secret: string) {
  const objects = new Map<string, StoredObject>();
  const state = { requests: 0, failNext: 0, sse: [] as Record<string, string>[] };
  const xmlError = (status: number, code: string) =>
    new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });
  const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      state.requests++;
      const url = new URL(req.url);
      const body = new Uint8Array(await req.arrayBuffer());
      const auth = parseS3Authorization(req.headers.get("authorization"));
      if (!auth) return xmlError(403, "AccessDenied");
      const signed: Record<string, string> = {};
      for (const name of auth.signedHeaders) signed[name] = req.headers.get(name) ?? "";
      for (const [name] of req.headers) {
        if (name.startsWith("x-amz-") && !(name in signed)) return xmlError(403, "UnsignedHeader");
      }
      const payloadHash = req.headers.get("x-amz-content-sha256") ?? "";
      if (payloadHash !== sha256Hex(body)) return xmlError(400, "XAmzContentSHA256Mismatch");
      const { canonicalRequest } = canonicalS3Request(req.method, url, signed, payloadHash);
      const expected = s3Signature(
        canonicalRequest,
        secret,
        auth.region,
        req.headers.get("x-amz-date") ?? "",
      );
      if (expected !== auth.signature) return xmlError(403, "SignatureDoesNotMatch");
      if (state.failNext > 0) {
        state.failNext--;
        return xmlError(503, "SlowDown");
      }
      const [, b, ...rest] = url.pathname.split("/");
      if (b !== bucket) return xmlError(404, "NoSuchBucket");
      const key = rest.map((s) => decodeURIComponent(s)).join("/");
      if (req.method === "GET" && key === "") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const max = Number(url.searchParams.get("max-keys") ?? 1000);
        const token = url.searchParams.get("continuation-token");
        const after = token ? Buffer.from(token, "base64url").toString("utf8") : "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = keys.slice(0, max);
        const truncated = keys.length > max;
        const contents = page
          .map((k) => {
            const o = objects.get(k) as StoredObject;
            return `<Contents><Key>${xmlEscape(k)}</Key><LastModified>${o.modified.toISOString()}</LastModified><ETag>&quot;${o.etag}&quot;</ETag><Size>${o.body.byteLength}</Size></Contents>`;
          })
          .join("");
        const next = truncated
          ? `<NextContinuationToken>${Buffer.from(page.at(-1) ?? "").toString("base64url")}</NextContinuationToken>`
          : "";
        return new Response(
          `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${next}${contents}</ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }
      const existing = objects.get(key);
      if (req.method === "PUT") {
        if (req.headers.get("if-none-match") === "*" && existing) return xmlError(412, "PreconditionFailed");
        const ifMatch = req.headers.get("if-match");
        if (ifMatch !== null && !existing) return xmlError(404, "NoSuchKey");
        if (ifMatch !== null && ifMatch !== `"${existing?.etag}"`) return xmlError(412, "PreconditionFailed");
        const headers: Record<string, string> = {};
        for (const [name, value] of req.headers) {
          if (name.startsWith("x-amz-meta-") || name === "content-type") headers[name] = value;
        }
        const sse: Record<string, string> = {};
        for (const [name, value] of req.headers)
          if (name.startsWith("x-amz-server-side-encryption")) sse[name] = value;
        state.sse.push(sse);
        const etag = createHash("md5").update(body).digest("hex");
        objects.set(key, { body, etag, headers, modified: new Date() });
        return new Response(null, { status: 200, headers: { etag: `"${etag}"` } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!existing) return xmlError(404, "NoSuchKey");
      const headers = {
        ...existing.headers,
        etag: `"${existing.etag}"`,
        "last-modified": existing.modified.toUTCString(),
        "content-length": String(existing.body.byteLength),
      };
      return new Response(req.method === "HEAD" ? null : existing.body, { headers });
    },
  });
  return { server, objects, state, endpoint: `http://127.0.0.1:${server.port}` };
}

const BUCKET = "belljar-test";
const SECRET = "test-secret/key+value";
let emulator: ReturnType<typeof startS3Emulator>;
let tmpRoot: string;

beforeAll(() => {
  emulator = startS3Emulator(BUCKET, SECRET);
  tmpRoot = mkdtempSync(join(tmpdir(), "artifact-store-unit-"));
});
afterAll(() => {
  emulator.server.stop(true);
  rmSync(tmpRoot, { recursive: true, force: true });
});

let s3Seq = 0;
const s3Options = (overrides: Partial<S3ArtifactStoreOptions> = {}): S3ArtifactStoreOptions => ({
  bucket: BUCKET,
  region: "auto",
  accessKeyId: "AKIDTEST",
  secretAccessKey: SECRET,
  endpoint: emulator.endpoint,
  allowLoopbackHttp: true,
  prefix: `run-${++s3Seq}/`,
  ...overrides,
});

const backends: Array<[string, () => ArtifactStore]> = [
  ["memory", () => new MemoryArtifactStore()],
  ["local", () => new LocalArtifactStore(mkdtempSync(join(tmpRoot, "local-")))],
  ["s3", () => new S3ArtifactStore(s3Options())],
];

describe.each(backends)("ArtifactStore conformance: %s", (_name, make) => {
  test("put, get, head round-trip with content type, metadata and copies", async () => {
    const store = make();
    const input = enc("hello artifact");
    const meta = await store.put("a/b/hello.txt", input, {
      contentType: "text/plain",
      metadata: { owner: "ws-1" },
    });
    input[0] = 0;
    expect(meta).toMatchObject({ key: "a/b/hello.txt", bytes: 14, sha256: sha256Hex("hello artifact") });
    const got = await store.get("a/b/hello.txt");
    expect(got && dec(got.body)).toBe("hello artifact");
    expect(got).toMatchObject({ etag: meta.etag, contentType: "text/plain", metadata: { owner: "ws-1" } });
    if (got) got.body[0] = 0;
    const head = await store.head("a/b/hello.txt");
    expect(head).toMatchObject({ key: "a/b/hello.txt", bytes: 14, etag: meta.etag, sha256: meta.sha256 });
    expect(head && "body" in head).toBe(false);
    expect(dec((await store.get("a/b/hello.txt"))?.body ?? new Uint8Array())).toBe("hello artifact");
  });

  test("absent keys return null", async () => {
    const store = make();
    expect(await store.get("missing/key")).toBeNull();
    expect(await store.head("missing/key")).toBeNull();
  });

  test("ifNoneMatch and ifMatch compare-and-swap", async () => {
    const store = make();
    const first = await store.put("cas/obj", enc("v1"), { ifNoneMatch: "*" });
    await expect(store.put("cas/obj", enc("v2"), { ifNoneMatch: "*" })).rejects.toMatchObject({
      code: "ARTIFACT_CONFLICT",
      reason: "already_exists",
      key: "cas/obj",
    });
    const second = await store.put("cas/obj", enc("v2"), { ifMatch: `"${first.etag}"` });
    expect(second.etag).not.toBe(first.etag);
    await expect(store.put("cas/obj", enc("v3"), { ifMatch: first.etag })).rejects.toBeInstanceOf(
      ArtifactConflictError,
    );
    await expect(store.put("cas/absent", enc("x"), { ifMatch: first.etag })).rejects.toMatchObject({
      reason: "etag_mismatch",
    });
    expect(dec((await store.get("cas/obj"))?.body ?? new Uint8Array())).toBe("v2");
  });

  test("delete removes the object", async () => {
    const store = make();
    await store.put("del/x", enc("x"));
    expect(await store.delete("del/x")).toBe(true);
    expect(await store.get("del/x")).toBeNull();
    expect(await store.head("del/x")).toBeNull();
    expect((await store.list("del/")).items).toEqual([]);
  });

  test("list filters by prefix and paginates in key order", async () => {
    const store = make();
    const names = ["p/e", "p/a&b c.txt", "p/sub/d", `p/${encodeURIComponent("my file.pdf")}`, "p/\u00e9"];
    for (const name of names) await store.put(name, enc(name));
    await store.put("q/other", enc("q"));
    await store.put("pp", enc("pp"));
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = await store.list("p/", { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(page.items.length).toBeLessThanOrEqual(2);
      for (const item of page.items) expect(item.bytes).toBe(enc(item.key).byteLength);
      seen.push(...page.items.map((i) => i.key));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([...names].sort());
    expect((await store.list("")).items.map((i) => i.key)).toEqual([...names, "pp", "q/other"].sort());
    expect((await store.list("p")).items.map((i) => i.key)).toContain("pp");
  });

  test("rejects unsafe keys and bad options before touching the backend", async () => {
    const store = make();
    await expect(store.put("../escape", enc("x"))).rejects.toBeInstanceOf(ArtifactStoreError);
    await expect(store.get("/abs")).rejects.toBeInstanceOf(ArtifactStoreError);
    await expect(store.put("ok", enc("x"), { metadata: { "Bad Key": "v" } })).rejects.toBeInstanceOf(
      ArtifactStoreError,
    );
    await expect(store.put("ok", enc("x"), { metadata: { "belljar-sha256": "v" } })).rejects.toBeInstanceOf(
      ArtifactStoreError,
    );
    await expect(store.list("x", { limit: 0 })).rejects.toBeInstanceOf(ArtifactStoreError);
  });
});

describe("S3ArtifactStore security and transport", () => {
  test("refuses plain http unless loopback and opted in", () => {
    expect(() => new S3ArtifactStore(s3Options({ endpoint: "http://s3.example.org" }))).toThrow(
      "insecure_endpoint",
    );
    expect(() => new S3ArtifactStore(s3Options({ allowLoopbackHttp: false }))).toThrow("insecure_endpoint");
    expect(() => new S3ArtifactStore(s3Options({ endpoint: "https://r2.example.org/sub" }))).toThrow(
      "invalid_endpoint",
    );
    expect(new S3ArtifactStore(s3Options({ endpoint: "https://acct.r2.cloudflarestorage.com" })).kind).toBe(
      "s3",
    );
  });

  test("validates bucket, region, credentials and KMS configuration", () => {
    expect(() => new S3ArtifactStore(s3Options({ bucket: "Bad_Bucket" }))).toThrow("invalid_bucket");
    expect(() => new S3ArtifactStore(s3Options({ bucket: "192.168.1.1" }))).toThrow("invalid_bucket");
    expect(() => new S3ArtifactStore(s3Options({ region: "" }))).toThrow("invalid_region");
    expect(() => new S3ArtifactStore(s3Options({ secretAccessKey: "" }))).toThrow("missing_credentials");
    expect(() => new S3ArtifactStore(s3Options({ kmsKeyId: "alias/k" }))).toThrow("kms_key_requires_aws_kms");
    expect(() => new S3ArtifactStore(s3Options({ serverSideEncryption: "AES256", kmsKeyId: "k" }))).toThrow(
      "kms_key_requires_aws_kms",
    );
  });

  test("sends SSE-KMS headers on every write", async () => {
    const store = new S3ArtifactStore(
      s3Options({ serverSideEncryption: "aws:kms", kmsKeyId: "alias/belljar" }),
    );
    const before = emulator.state.sse.length;
    await store.put("kms/a", enc("secret"));
    expect(emulator.state.sse.slice(before)).toEqual([
      {
        "x-amz-server-side-encryption": "aws:kms",
        "x-amz-server-side-encryption-aws-kms-key-id": "alias/belljar",
      },
    ]);
  });

  test("a wrong secret is refused by signature verification", async () => {
    const store = new S3ArtifactStore(s3Options({ secretAccessKey: "wrong" }));
    await expect(store.get("x")).rejects.toMatchObject({
      code: "ARTIFACT_STORE_ERROR",
      status: 403,
      reason: "s3_get_failed:SignatureDoesNotMatch",
    });
  });

  test("session tokens are signed", async () => {
    const store = new S3ArtifactStore(s3Options({ sessionToken: "sts-token" }));
    await store.put("sts/a", enc("ok"));
    expect(dec((await store.get("sts/a"))?.body ?? new Uint8Array())).toBe("ok");
  });

  test("retries 503 up to maxRetries", async () => {
    const store = new S3ArtifactStore(s3Options({ maxRetries: 2 }));
    await store.put("retry/a", enc("ok"));
    emulator.state.failNext = 2;
    expect(dec((await store.get("retry/a"))?.body ?? new Uint8Array())).toBe("ok");
    const noRetry = new S3ArtifactStore(s3Options({ maxRetries: 0 }));
    emulator.state.failNext = 1;
    await expect(noRetry.head("retry/a")).rejects.toMatchObject({ status: 503, retryable: true });
  });

  test("conditional PUT does not retry 503 into a false 412 conflict", async () => {
    const store = new S3ArtifactStore(s3Options({ maxRetries: 2 }));
    const before = emulator.state.requests;
    emulator.state.failNext = 1;
    await expect(store.put("cas/no-retry", enc("v1"), { ifNoneMatch: "*" })).rejects.toMatchObject({
      status: 503,
      retryable: true,
    });
    expect(emulator.state.requests - before).toBe(1);
  });

  test("S3 get verifies belljar sha256 metadata and rejects tampered bodies", async () => {
    const opts = s3Options();
    const store = new S3ArtifactStore(opts);
    await store.put("tamper/k", enc("good-bytes"));
    const stored = emulator.objects.get(`${opts.prefix}tamper/k`);
    expect(stored).toBeDefined();
    if (stored) stored.body = enc("evil-bytes");
    await expect(store.get("tamper/k")).rejects.toMatchObject({ reason: "integrity_mismatch" });
  });

  test("bucket prefix scopes keys and is stripped from listings", async () => {
    const store = new S3ArtifactStore(s3Options({ prefix: "/tenant-x/" }));
    await store.put("w/f", enc("f"));
    expect(emulator.objects.has("tenant-x/w/f")).toBe(true);
    expect((await store.list("w/")).items.map((i) => i.key)).toEqual(["w/f"]);
  });

  test("createArtifactStore builds each backend", () => {
    expect(createArtifactStore({ kind: "memory" }).kind).toBe("memory");
    expect(createArtifactStore({ kind: "local", rootDir: join(tmpRoot, "factory") }).kind).toBe("local");
    expect(createArtifactStore({ kind: "s3", ...s3Options() }).kind).toBe("s3");
  });
});

describe("LocalArtifactStore security", () => {
  test("uses 0700 directories and 0600 files and leaves no temp or lock files", async () => {
    const root = join(tmpRoot, "perms");
    const store = new LocalArtifactStore(root);
    await store.put("d/e/f.bin", enc("x"));
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(root, "d", "e")).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(root, "d", "e", "f.bin")).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(root, "d", "e", "f.bin.belljar-meta.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(root, "d", "e")).sort()).toEqual(["f.bin", "f.bin.belljar-meta.json"]);
  });

  test("concurrent ifNoneMatch writers: exactly one wins", async () => {
    const root = mkdtempSync(join(tmpRoot, "race-"));
    const stores = [new LocalArtifactStore(root), new LocalArtifactStore(root)];
    const results = await Promise.allSettled(
      Array.from({ length: 12 }, (_, i) =>
        (stores[i % 2] as LocalArtifactStore).put("race/key", enc(`w${i}`), { ifNoneMatch: "*" }),
      ),
    );
    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(11);
    for (const r of lost) expect(r.reason).toBeInstanceOf(ArtifactConflictError);
  });

  test("symlinks cannot carry keys outside the root", async () => {
    const root = mkdtempSync(join(tmpRoot, "escape-"));
    const outside = mkdtempSync(join(tmpRoot, "outside-"));
    const store = new LocalArtifactStore(root);
    symlinkSync(outside, join(root, "link"));
    await expect(store.put("link/x", enc("x"))).rejects.toMatchObject({ reason: "key_escapes_root" });
    expect(readdirSync(outside)).toEqual([]);
    mkdirSync(join(root, "real"));
    symlinkSync(join(outside, "target"), join(root, "real", "file"));
    expect(await store.get("real/file")).toBeNull();
  });

  test("a body changed behind the sidecar fails integrity instead of returning bad bytes", async () => {
    const root = mkdtempSync(join(tmpRoot, "integrity-"));
    const store = new LocalArtifactStore(root);
    await store.put("k", enc("good"));
    await Bun.write(join(root, "k"), "evil");
    await expect(store.get("k")).rejects.toMatchObject({ reason: "integrity_mismatch" });
  });

  test("concurrent readers and writers on the same key never observe torn metadata", async () => {
    const root = mkdtempSync(join(tmpRoot, "rw-race-"));
    const store = new LocalArtifactStore(root);
    await store.put("hot/key", enc("init"));
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 20; i++) {
      ops.push(store.put("hot/key", enc(`val-${i}-${"x".repeat(i * 17)}`)));
      ops.push(
        store.get("hot/key").then((obj) => {
          expect(obj).not.toBeNull();
          expect(obj?.sha256).toBe(sha256Hex(obj?.body ?? new Uint8Array()));
        }),
      );
    }
    await Promise.all(ops);
  });
});
