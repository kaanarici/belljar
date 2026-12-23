// SPDX-License-Identifier: Apache-2.0
// Files that outlive a session, on disk and on an S3 server, and the routes customers reach them through.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ArtifactStore,
  AUDIT_TABLES,
  AuditLog,
  artifactKeys,
  checkExtension,
  type HttpError,
  localArtifacts,
  openDb,
  s3Artifacts,
  serveArtifacts,
  serveLeaseArchive,
  sha256Hex,
  unzip,
  zip,
} from "../src/index.ts";

const text = (data: Uint8Array | undefined) => new TextDecoder().decode(data);
const bytes = (value: string) => new TextEncoder().encode(value);

/** S3 as far as the store uses it: ranges, conditional writes, and listings two keys at a time. */
function startS3() {
  const objects = new Map<string, Uint8Array<ArrayBuffer>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const isSigned = /AWS4-HMAC-SHA256/.test(req.headers.get("authorization") ?? url.search);
      const refuse = (status: number, code: string) =>
        new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });
      if (!isSigned) return refuse(403, "AccessDenied");
      const key = decodeURIComponent(url.pathname).replace(/^\/bucket\/?/, "");
      if (req.method === "PUT") {
        if (req.headers.get("if-none-match") === "*" && objects.has(key))
          return refuse(412, "PreconditionFailed");
        objects.set(key, new Uint8Array(await req.arrayBuffer()));
        return new Response(null, { headers: { etag: '"x"' } });
      }
      if (req.method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (key === "") {
        const after = url.searchParams.get("continuation-token") ?? "";
        const all = [...objects.keys()]
          .filter((name) => name.startsWith(url.searchParams.get("prefix") ?? "") && name > after)
          .sort();
        const contents = all.slice(0, 2).map((name) => `<Contents><Key>${name}</Key></Contents>`);
        const next = all.length > 2 ? `<NextContinuationToken>${all[1]}</NextContinuationToken>` : "";
        const page = `<IsTruncated>${all.length > 2}</IsTruncated>${next}${contents.join("")}`;
        return new Response(`<?xml version="1.0"?><ListBucketResult>${page}</ListBucketResult>`);
      }
      const found = objects.get(key);
      if (!found) return refuse(404, "NoSuchKey");
      const end = /^bytes=0-(\d+)$/.exec(req.headers.get("range") ?? "")?.[1];
      return end ? new Response(found.slice(0, Number(end) + 1), { status: 206 }) : new Response(found);
    },
  });
  return { server, objects };
}

let root: string;
let s3: ReturnType<typeof startS3>;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "belljar-artifacts-"));
  s3 = startS3();
});
afterAll(() => {
  s3.server.stop(true);
  rmSync(root, { recursive: true, force: true });
});

let runs = 0;
const stores: [string, () => ArtifactStore][] = [
  ["local", () => localArtifacts(join(root, `${++runs}`))],
  [
    "s3",
    () =>
      s3Artifacts({
        bucket: "bucket",
        endpoint: `http://127.0.0.1:${s3.server.port}`,
        prefix: `run-${++runs}/`,
        accessKeyId: "AKIDTEST",
        secretAccessKey: "secret/key+value",
      }),
  ],
];

describe.each(stores)("%s store", (kind, make) => {
  test("keeps bytes, type and notes, and lists by prefix in order", async () => {
    const store = make();
    expect(store.kind as string).toBe(kind);
    expect(await store.get("a/x")).toBeUndefined();
    expect(await store.list("a/")).toEqual([]);
    const names = ["c", "a%20b", "sub/d", "e", "f"];
    for (const name of names) await store.put(`a/${name}`, bytes(name), { about: { name } });
    await store.put("ab/x", bytes("other"));
    const listed = await store.list("a/");
    expect(listed.map((found) => found.key)).toEqual(names.map((name) => `a/${name}`).sort());
    expect(listed.map((found) => found.about)).toEqual([...names].sort().map((name) => ({ name })));
    const saved = await store.put("a/c", new Uint8Array(300_000).fill(10), { contentType: "text/plain" });
    const got = await store.get("a/c");
    expect(got).toMatchObject({ bytes: 300_000, contentType: "text/plain", sha256: saved?.sha256 });
    expect(got?.body.every((byte) => byte === 10)).toBe(true);
    expect(await store.delete("a/c")).toBe(true);
    expect(await store.delete("a/c")).toBe(false);
    expect(await store.get("a/c")).toBeUndefined();
  });

  test("a new-only write loses to whatever is there", async () => {
    const store = make();
    const race = await Promise.all(["1", "2", "3"].map((n) => store.put("v/1", bytes(n), { isNew: true })));
    const winners = race.filter((won) => won !== undefined);
    expect(winners).toHaveLength(1);
    expect((await store.get("v/1"))?.sha256).toBe(winners[0]?.sha256);
    expect(await store.list("v/")).toHaveLength(1);
  });

  test("an empty file is a file", async () => {
    const store = make();
    await store.put("v/empty", new Uint8Array());
    expect((await store.get("v/empty"))?.bytes).toBe(0);
    expect(await store.delete("v/empty")).toBe(true);
  });
});

test("local files are private, a damaged one is refused, and no name leaves the folder", async () => {
  const folder = join(root, "private");
  const store = localArtifacts(folder);
  const key = artifactKeys.in(artifactKeys.workspace("user@example.org", "ws"), "..");
  await store.put(key, bytes("x"));
  const [file] = readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) =>
    entry.isFile(),
  );
  expect(file?.name).toBe("%2E%2E");
  expect(file?.parentPath).not.toContain("user");
  const path = join(file?.parentPath ?? "", file?.name ?? "");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(folder).mode & 0o777).toBe(0o700);
  writeFileSync(path, `${JSON.stringify({ key, bytes: 1, sha256: sha256Hex("x"), updatedAtMs: 1 })}\ny`);
  expect(store.get(key)).rejects.toThrow("damaged");
});

test("an S3 endpoint must use https unless it is this machine", () => {
  const keys = { bucket: "b", accessKeyId: "a", secretAccessKey: "s" };
  expect(() => s3Artifacts({ ...keys, endpoint: "http://minio.example" })).toThrow("https");
});

const manifest = (more: object = {}) => ({
  manifest_version: 3,
  name: "Test",
  version: "1.2.3",
  permissions: ["storage"],
  content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }],
  ...more,
});
const pack = (more: object = {}, folder = "") =>
  zip([
    { path: `${folder}manifest.json`, data: bytes(JSON.stringify(manifest(more))) },
    { path: `${folder}content.js`, data: bytes("1;") },
  ]);

describe("extensions", () => {
  test("accepts a Manifest V3 extension, zipped as contents or as a folder", () => {
    expect(checkExtension(pack())).toMatchObject({
      name: "Test",
      version: "1.2.3",
      permissions: ["storage"],
    });
    const wrapped = checkExtension(pack({ background: { service_worker: "/content.js" } }, "my-ext/"));
    expect(wrapped.files.map((file) => file.path)).toEqual(["manifest.json", "content.js"]);
    const hosts = { host_permissions: ["https://*/*"], optional_host_permissions: ["*://*.example.com/*"] };
    expect(checkExtension(pack(hosts))).toMatchObject({ hostPermissions: ["https://*/*"] });
    const safe = "script-src 'self' 'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='; object-src 'none'";
    expect(checkExtension(pack({ content_security_policy: { extension_pages: safe } }))).toBeDefined();
  });

  test.each<[string, object, string]>([
    ["Manifest V2", { manifest_version: 2 }, "unsupported_manifest_version"],
    ["a proxy", { permissions: ["proxy"] }, "blocked_permission:proxy"],
    ["a debugger", { optional_permissions: ["debugger"] }, "blocked_permission:debugger"],
    ["native messaging", { permissions: ["nativeMessaging"] }, "blocked_permission:nativeMessaging"],
    ["its own updates", { update_url: "https://x.example" }, "forbidden_manifest_field:update_url"],
    [
      "other pages' messages",
      { externally_connectable: {} },
      "forbidden_manifest_field:externally_connectable",
    ],
    ["every URL", { host_permissions: ["<all_urls>"] }, "forbidden_match_pattern:<all_urls>"],
    ["local files", { host_permissions: ["file:///*"] }, "forbidden_match_pattern:file:///*"],
    [
      "browser pages in a script",
      { content_scripts: [{ matches: ["chrome://*/*"], js: ["content.js"] }] },
      "forbidden_match_pattern:chrome://*/*",
    ],
    [
      "browser pages in a resource",
      { web_accessible_resources: [{ matches: ["devtools://*/*"], resources: ["content.js"] }] },
      "forbidden_match_pattern:devtools://*/*",
    ],
    ["incognito access", { incognito: "split" }, "unsupported_incognito_mode"],
    ...["'unsafe-eval'", "'wasm-unsafe-eval'", "https://evil.example", "*", "data:"].map(
      (source): [string, object, string] => [
        `scripts from ${source}`,
        { content_security_policy: { extension_pages: `script-src 'self' ${source}` } },
        "unsafe_content_security_policy",
      ],
    ),
    ["a missing file", { background: { service_worker: "sw.js" } }, "missing_file:sw.js"],
  ])("refuses %s", (_what, more, reason) => {
    expect(() => checkExtension(pack(more))).toThrow(reason);
  });

  test("Chrome gets the manifest that was checked, not a second reading of it", () => {
    const twice = '"permissions":["proxy"],"\\u0070ermissions":["storage"]';
    const raw = JSON.stringify(manifest({ permissions: undefined })).replace("{", `{${twice},`);
    const { files, permissions } = checkExtension(
      zip([
        { path: "manifest.json", data: bytes(raw) },
        { path: "content.js", data: bytes("1;") },
      ]),
    );
    expect(permissions).toEqual(["storage"]);
    expect(text(files[0]?.data)).not.toContain("proxy");
  });

  test("a ZIP cannot escape its folder, hide a file or unpack without limit", () => {
    const limits = { maxFiles: 8, maxBytes: 64 * 1024 };
    const clean = pack();
    const directory = clean.indexOf("PK\x01\x02");
    const changed = (at: number, ...values: number[]) => {
      const copy = Buffer.from(clean);
      copy.set(values, at);
      return copy;
    };
    expect(unzip(clean, limits)).toHaveLength(2);
    expect(() => unzip(changed(45, 1), limits)).toThrow(/crc_mismatch|corrupt_archive/);
    expect(() => unzip(changed(directory + 8, 1), limits)).toThrow("encrypted_entry_unsupported");
    expect(() => unzip(changed(directory + 40, 0xff, 0xa1), limits)).toThrow("symlink_not_allowed");
    const last = clean.lastIndexOf("content.js");
    expect(() => unzip(changed(last, ...bytes("../evil.js")), limits)).toThrow("path_traversal");
    expect(() => unzip(changed(last, ...bytes("/evil/x.js")), limits)).toThrow("path_traversal");
    expect(() => unzip(clean.subarray(0, 60), limits)).toThrow("missing_eocd");
    const file = (path: string, data = bytes("1")) => ({ path, data });
    expect(() => unzip(zip([file("A.js"), file("a.js")]), limits)).toThrow("duplicate_entry");
    expect(() => unzip(zip([file("big", new Uint8Array(200_000))]), limits)).toThrow(
      "uncompressed_size_exceeded",
    );
    expect(() => unzip(zip(Array.from({ length: 9 }, (_, i) => file(`${i}`))), limits)).toThrow(
      "too_many_entries",
    );
  });
});

describe("routes", () => {
  const audit = new AuditLog(openDb(":memory:", AUDIT_TABLES), "test");
  const send = async (
    store: ArtifactStore | undefined,
    principalId: string,
    path: string,
    init?: RequestInit,
  ) => {
    const url = `http://127.0.0.1${path}`;
    const reply = async () => {
      const answer = await serveArtifacts(new Request(url, init), {
        store,
        principalId,
        requestId: "r",
        audit,
      });
      if (!answer) return { status: 0 };
      const isJson = answer.headers.get("content-type")?.startsWith("application/json");
      return { status: answer.status, body: isJson ? await answer.json() : await answer.text() };
    };
    return reply().catch(({ status, reason }: HttpError) => ({ status, body: reason }));
  };
  const put = (body: BodyInit) => ({ method: "PUT", body });

  test("workspace files belong to one tenant and fit its quota", async () => {
    const store = localArtifacts(join(root, "workspaces"));
    const file = "/v1/workspaces/ws/files/a%20b.txt";
    expect(await send(store, "a", file, put("hello"))).toMatchObject({
      status: 201,
      body: { filename: "a b.txt", bytes: 5 },
    });
    expect(await send(store, "a", file)).toEqual({ status: 200, body: "hello" });
    expect(await send(store, "b", file)).toEqual({ status: 404, body: "workspace_file_not_found" });
    expect(await send(store, "b", "/v1/workspaces/ws/files")).toMatchObject({ body: { files: [] } });
    for (let i = 1; i < 16; i++) await send(store, "a", `/v1/workspaces/ws/files/${i}`, put("x"));
    expect(await send(store, "a", "/v1/workspaces/ws/files/17", put("x"))).toEqual({
      status: 413,
      body: "workspace_quota_exceeded",
    });
    expect(await send(store, "a", file, put("again"))).toMatchObject({ status: 201 });
    expect(await send(store, "a", "/v1/workspaces/ws/files")).toMatchObject({ body: { workspaceId: "ws" } });
    expect(await send(store, "a", file, { method: "DELETE" })).toMatchObject({ body: { deleted: true } });
    expect(await send(store, "a", "/v1/workspaces/ws", { method: "DELETE" })).toMatchObject({
      body: { deletedFiles: 15 },
    });
    for (const [path, reason] of [
      ["/v1/workspaces/UP/files", "invalid_workspace_id"],
      ["/v1/workspaces/ws/files/..%2Fx", "invalid_filename"],
      ["/v1/workspaces/ws/files/%zz", "invalid_filename"],
    ] as const)
      expect(await send(store, "a", path)).toEqual({ status: 400, body: reason });
    expect(await send(undefined, "a", file)).toEqual({ status: 400, body: "artifact_store_unavailable" });
    expect(await send(store, "a", "/v1/leases")).toEqual({ status: 0 });
  });

  test("extensions are checked, listed and deleted per tenant", async () => {
    const store = localArtifacts(join(root, "extensions"));
    const path = "/v1/extensions/ad-block";
    expect(await send(store, "a", path, put(pack()))).toMatchObject({
      status: 201,
      body: { extensionId: "ad-block", name: "Test", manifestVersion: 3 },
    });
    expect(await send(store, "a", path, put(pack({ permissions: ["proxy"] })))).toEqual({
      status: 403,
      body: "blocked_permission:proxy",
    });
    expect(await send(store, "a", path, put("not a zip"))).toEqual({
      status: 400,
      body: "invalid_zip:missing_eocd",
    });
    expect(await send(store, "a", "/v1/extensions")).toMatchObject({
      body: { extensions: [{ name: "Test" }] },
    });
    expect(await send(store, "b", "/v1/extensions")).toMatchObject({ body: { extensions: [] } });
    expect(await send(store, "b", path)).toEqual({ status: 404, body: "extension_not_found" });
    expect(await send(store, "b", path, { method: "DELETE" })).toMatchObject({ body: { deleted: false } });
    expect(await send(store, "a", path)).toMatchObject({ status: 200, body: { version: "1.2.3" } });
    expect(await send(store, "a", path, { method: "DELETE" })).toMatchObject({ body: { deleted: true } });
  });

  test("a closed lease's downloads answer only its owner", async () => {
    const store = localArtifacts(join(root, "archive"));
    const archive = artifactKeys.archive("a", "lease", "downloads");
    // The first was stored before files had an id.
    for (const [key, about] of [
      ["1.pdf", { filename: "1.pdf", bytes: 5 }],
      ["some-id", { id: "some-id", filename: "2.pdf", bytes: 5 }],
    ] as const)
      await store.put(artifactKeys.in(archive, key), bytes(about.filename), { about });
    const get = (principalId: string, name?: string) =>
      serveLeaseArchive({ store, principalId, requestId: "r", audit }, "lease", "downloads", name);
    expect(await (await get("a")).json()).toMatchObject({
      archived: true,
      downloads: [{ filename: "1.pdf" }, {}],
    });
    for (const name of ["1.pdf", "2.pdf"]) expect(await (await get("a", name)).text()).toBe(name);
    expect(get("a", "3.pdf")).rejects.toMatchObject({ status: 404, reason: "download_not_found" });
    expect(get("b")).rejects.toMatchObject({ status: 404, reason: "lease_not_found" });
  });

  test("the audit log names who changed what", async () => {
    const { events } = await audit.query({ principalId: "a" });
    expect(new Set(events.map(({ event }) => event))).toEqual(
      new Set(["workspace.put", "workspace.deleted", "extension.uploaded", "extension.deleted"]),
    );
    expect(events.some(({ outcome }) => outcome === "denied")).toBe(true);
  });
});
