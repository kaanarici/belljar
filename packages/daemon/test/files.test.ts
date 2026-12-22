// SPDX-License-Identifier: Apache-2.0
// What goes into a session and what is kept of it: uploads, workspaces, extensions, secrets, traces, profiles.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { artifactKeys, localArtifacts, MAX_TRACES_PER_LEASE, sha256Hex, zip } from "@belljar/contracts";
import { type Answer, Daemon, KEY, OTHER_KEY, refusal, until } from "./harness.ts";

const root = mkdtempSync(join(tmpdir(), "belljar-files-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
let stores = 0;
const store = () => localArtifacts(join(root, `${++stores}`));
const MIB = 1024 * 1024;
type Session = Awaited<ReturnType<Daemon["open"]>>;
const upload = (session: Session, name: string, body: string | Uint8Array, token = session.token) =>
  session.ask(`/uploads?filename=${encodeURIComponent(name)}`, "POST", { token, body });
/** Temporary folders this process made for sessions. */
const sessionFolders = (kind: string) =>
  readdirSync(tmpdir()).filter(
    (name) => name.startsWith(`belljar-${kind}-`) && name.includes(`-${process.pid}-`),
  );

describe("uploads", () => {
  test("arrive whole, private and where steps can read them, and go with the session", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    const body = new Uint8Array(12 * MIB).map((_, i) => i % 251);
    const { status, body: receipt } = await upload(session, "a b é.bin", body);
    expect(status).toBe(201);
    expect(receipt).toMatchObject({ filename: "a b é.bin", bytes: body.byteLength, sha256: sha256Hex(body) });
    expect(Buffer.compare(readFileSync(receipt.path), body)).toBe(0);
    expect(statSync(receipt.path).mode & 0o777).toBe(0o600);
    expect(statSync(dirname(receipt.path)).mode & 0o777).toBe(0o700);
    expect((await session.ask("/uploads")).body.uploads).toMatchObject([
      { filename: "a b é.bin", bytes: body.byteLength },
    ]);
    expect((await session.ask("/downloads")).body.downloads).toEqual([]);
    await session.end();
    expect(() => statSync(dirname(dirname(receipt.path)))).toThrow();
  });

  test("bad names, a file over the limit and one file too many are refused, and leave nothing", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    for (const name of ["../x", "a/b", "..", "", "x".repeat(256), "a\u0000b"])
      expect(refusal(await upload(session, name, "x"))).toEqual([400, "bad_request", "invalid_filename"]);
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += MIB;
        controller.enqueue(new Uint8Array(MIB));
      },
    });
    const at = `http://127.0.0.1:${daemon.server.port}/v1/leases/${session.leaseId}/uploads?filename=big`;
    const init = { method: "POST", body: endless, headers: { authorization: `Bearer ${session.token}` } };
    const answer = await fetch(at, init).then(
      (reply) => reply.status,
      () => "cut off",
    );
    expect([413, "cut off"]).toContain(answer);
    expect(sent).toBeLessThan(200 * MIB);
    expect((await session.ask("/uploads")).body.uploads).toEqual([]);
    for (let i = 0; i < 16; i++) expect((await upload(session, `${i}.partial`, "x")).status).toBe(201);
    expect(refusal(await upload(session, "17", "x"))).toEqual([
      413,
      "payload_too_large",
      "lease_upload_quota_exceeded",
    ]);
    expect((await upload(session, "3.partial", "replaced")).status).toBe(201);
  });

  test("uploads at the same time share one quota", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    const body = new Uint8Array(90 * MIB);
    const statuses = await Promise.all(
      ["1", "2", "3"].map(async (name) => (await upload(session, name, body)).status),
    );
    expect(statuses.sort()).toEqual([201, 201, 413]);
  });
});

test("a workspace's files are there when a session with it starts", async () => {
  await using daemon = new Daemon({ artifacts: store() });
  expect((await daemon.ask("/v1/workspaces/w/files/plan.txt", "PUT", { body: "the plan" })).status).toBe(201);
  expect((await daemon.ask("/v1/workspaces/w/files", "GET", { token: OTHER_KEY })).body.files).toEqual([]);
  const session = await daemon.open({ workspaceId: "w" });
  const [file] = (await session.ask("/uploads")).body.uploads;
  expect(readFileSync(file.path, "utf8")).toBe("the plan");
  expect(
    (await daemon.ask("/v1/workspaces/w/files/plan.txt", "PUT", { token: "nobody", body: "x" })).status,
  ).toBe(401);
});

describe("extensions", () => {
  const pack = (permissions: string[]) => {
    const manifest = { manifest_version: 3, name: "Test", version: "1", permissions };
    return zip([{ path: "manifest.json", data: Buffer.from(JSON.stringify(manifest)) }]);
  };
  test("are checked again before a session gets them, and unpacked only for as long as it runs", async () => {
    const artifacts = store();
    await using daemon = new Daemon({ artifacts });
    expect((await daemon.ask("/v1/extensions/good", "PUT", { body: pack(["storage"]) })).status).toBe(201);
    expect(refusal(await daemon.create("x", { extensionIds: ["none"] }))).toEqual([
      404,
      "not_found",
      "extension_not_found",
    ]);
    expect((await daemon.create("theirs", { extensionIds: ["good"] }, { token: OTHER_KEY })).status).toBe(
      404,
    );
    const before = sessionFolders("extension").length;
    const session = await daemon.open({ extensionIds: ["good"] });
    expect(sessionFolders("extension")).toHaveLength(before + 1);
    await session.end();
    expect(sessionFolders("extension")).toHaveLength(before);
    // Someone changed what was stored.
    await artifacts.put(artifactKeys.in(artifactKeys.extensions("tenant-a"), "good"), pack(["proxy"]), {
      about: { extensionId: "good" },
    });
    expect(refusal(await daemon.create("y", { extensionIds: ["good"] }))).toEqual([
      403,
      "forbidden",
      "blocked_permission:proxy",
    ]);
    daemon.browsers.slots = 0;
    await daemon.ask("/v1/extensions/good", "PUT", { body: pack(["storage"]) });
    expect((await daemon.create("z", { extensionIds: ["good"] })).status).toBe(429);
    expect(sessionFolders("extension")).toHaveLength(before);
    const { events } = (await daemon.ask("/v1/audit?event=extension.loaded")).body;
    expect(events).toHaveLength(1);
  });
});

describe("secrets", () => {
  const value = "correct horse battery";
  const register = (session: Session, more: object = {}, token = session.token) =>
    session.ask("/secrets", "POST", {
      token,
      body: { name: "pw", value, allowedOrigins: ["https://x.example"], ...more },
    });
  test("only their names and origins ever come back", async () => {
    await using daemon = new Daemon();
    const session = await daemon.open();
    const answers: Answer[] = [
      await register(session),
      await session.ask("/secrets"),
      await register(session, { allowedOrigins: "all" }),
      await register(session, { name: "no spaces allowed" }),
    ];
    expect(answers.map(({ status }) => status)).toEqual([201, 200, 400, 400]);
    expect(answers[1]?.body.secrets).toMatchObject([{ name: "pw", allowedOrigins: ["https://x.example"] }]);
    expect(JSON.stringify(answers)).not.toContain(value);
    expect((await session.ask("/secrets/pw", "DELETE")).body).toEqual({ deleted: true, name: "pw" });
    expect((await session.ask("/secrets/pw", "DELETE")).body.deleted).toBe(false);
    const { body } = await daemon.ask("/v1/audit?limit=100");
    expect(body.events.map(({ event }: { event: string }) => event)).toContain("secret.registered");
    expect(JSON.stringify(body)).not.toContain(value);
  });

  test("need a full token and guards that work, and go with the session", async () => {
    await using daemon = new Daemon();
    const reader = await daemon.open({}, "interact");
    expect(refusal(await register(reader))).toEqual([403, "forbidden", "capability_requires_full"]);
    const session = await daemon.open();
    expect(refusal(await register(session, {}, KEY))).toEqual([401, "unauthorized", "invalid_bearer_format"]);
    daemon.browsers.before.guards = () => Promise.reject(new Error("no guards"));
    expect(refusal(await register(session))).toEqual([
      503,
      "service_unavailable",
      "secret_guards_unavailable",
    ]);
    expect((await session.ask("/secrets")).body.secrets).toEqual([]);
    daemon.browsers.before.guards = async () => {};
    await register(session);
    const vault = daemon.browsers.leases.get(session.leaseId)?.vault;
    expect(vault?.redact(`it is ${value}`)).not.toContain(value);
    const gate = Promise.withResolvers<void>();
    daemon.browsers.before.end = () => gate.promise;
    const ending = session.end();
    await until(() => daemon.browsers.calls.end === 1);
    // Whatever is still under way gets no secret any more.
    expect(() => vault?.resolveForOrigin("pw", "https://x.example", "tenant-a")).toThrow();
    gate.resolve();
    await ending;
    expect(vault?.list()).toEqual([]);
  });

  test("a backend that cannot guard them takes none, and says so", async () => {
    await using daemon = new Daemon();
    daemon.browsers.isGuarded = false;
    const session = await daemon.open();
    expect(refusal(await register(session))).toEqual([400, "bad_request", "tripwire_unavailable"]);
    const attached = await session.control({ op: "attach", capability: "full" }, {}, session.owner);
    expect(attached.body.secretsSupported).toBe(false);
  });
});

describe("traces", () => {
  test("start, stop and download, then from the archive with the API key", async () => {
    await using daemon = new Daemon({ artifacts: store() });
    const session = await daemon.open();
    expect(refusal(await session.ask("/traces/stop", "POST"))).toEqual([
      404,
      "not_found",
      "trace_not_active",
    ]);
    expect((await session.ask("/traces/start", "POST", { body: { traceId: "t1" } })).body).toMatchObject({
      traceId: "t1",
      active: true,
    });
    expect(refusal(await session.ask("/traces/start", "POST"))[2]).toBe("trace_already_active");
    expect((await session.ask("/traces")).body.active.traceId).toBe("t1");
    const stopped = (await session.ask("/traces/stop", "POST")).body;
    expect(stopped).toMatchObject({ traceId: "t1", archived: true });
    const file = await session.ask("/traces/t1");
    expect(sha256Hex(file.body)).toBe(stopped.sha256);
    expect(file.headers.get("x-belljar-trace-sha256")).toBe(stopped.sha256);
    // Still recording when the session ends: it is finished and kept all the same.
    await session.ask("/traces/start", "POST", { body: { traceId: "t2" } });
    await session.end();
    const at = `/v1/leases/${session.leaseId}/traces`;
    const kept = (await daemon.ask(at)).body;
    expect(kept.archived).toBe(true);
    expect(kept.traces.map(({ traceId }: { traceId: string }) => traceId)).toEqual(["t1", "t2"]);
    expect((await daemon.ask(`${at}/t1`)).body).toBe(file.body);
    expect(refusal(await daemon.ask(`${at}/t1`, "GET", { token: OTHER_KEY }))).toEqual([
      404,
      "not_found",
      "lease_not_found",
    ]);
  });

  test("of a session whose time runs out are kept too", async () => {
    await using daemon = new Daemon({ artifacts: store() });
    const session = await daemon.open({ ttlMs: 1_000 });
    await session.ask("/traces/start", "POST", { body: { traceId: "t1" } });
    await until(async () => (await session.status()).body.state === "reaped");
    const { body } = await daemon.ask(`/v1/leases/${session.leaseId}/traces`);
    expect(body.traces.map(({ traceId }: { traceId: string }) => traceId)).toEqual(["t1"]);
  });

  test("have a limit per session and need a full token", async () => {
    await using daemon = new Daemon();
    const actor = await daemon.open({}, "interact");
    expect(refusal(await actor.ask("/traces/start", "POST"))).toEqual([
      403,
      "forbidden",
      "capability_requires_full",
    ]);
    const session = await daemon.open();
    expect(refusal(await session.ask("/traces/start", "POST", { body: { traceId: "start" } }))[2]).toBe(
      "invalid_trace_id",
    );
    for (let i = 0; i < MAX_TRACES_PER_LEASE; i++) {
      expect((await session.ask("/traces/start", "POST")).status).toBe(201);
      expect((await session.ask("/traces/stop", "POST")).body.archived).toBe(false);
    }
    expect(refusal(await session.ask("/traces/start", "POST"))[2]).toBe("trace_limit_exceeded");
  }, 20_000);
});
