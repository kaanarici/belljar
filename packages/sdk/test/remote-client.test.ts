// SPDX-License-Identifier: Apache-2.0
// The SDK as a client: of a real daemon whose browsers are made up, over a network that fails on cue.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WIRE_LIMITS } from "@belljar/contracts";
import { Daemon, until } from "../../daemon/test/harness.ts";
import { untilAnswered } from "../src/held-session.ts";
import {
  createBrowser,
  generateReceiptSigningKeyPair,
  LeaseRefusedError,
  RemoteHttpError,
} from "../src/index.ts";
import { type Between, connect, refuse } from "./connect.ts";

const dir = mkdtempSync(join(tmpdir(), "belljar-sdk-client-"));
const daemon = new Daemon();
const client = (between?: Between) => connect(daemon, between);
afterAll(async () => {
  await daemon.server.close();
  rmSync(dir, { recursive: true, force: true });
});

const CREATE = "POST /v1/leases";
const unknown = () => refuse(503, "placement_unknown", "node_create_uncertain");
const dropped = () => Promise.reject(Object.assign(new Error("reset"), { code: "ECONNRESET" }));

describe("opening a session", () => {
  test("a create whose answer was lost is asked again and ends in the browser already made", async () => {
    const made = daemon.browsers.calls.acquire;
    let lost = 0;
    const { browser, asked } = client(async ({ route }, send) => {
      if (route !== CREATE || lost > 2) return send();
      lost += 1;
      if (lost === 1) await send();
      return lost === 1 ? unknown() : lost === 2 ? refuse(502, "node_unavailable") : dropped();
    });
    const session = await browser.open({ allow: [] });
    expect(daemon.browsers.calls.acquire).toBe(made + 1);
    const creates = asked.filter(({ route }) => route === CREATE);
    expect(creates).toHaveLength(4);
    expect(new Set(creates.map(({ key, body }) => key + body)).size).toBe(1);
    await session.close();
  });

  test("a clear answer is final, also after an unclear one", async () => {
    for (const [status, code] of [
      [503, "service_unavailable"],
      [401, "unauthorized"],
      [409, "idempotency_conflict"],
    ] as const) {
      const { browser, asked } = client(() => refuse(status, code));
      await expect(browser.open({ allow: [] })).rejects.toMatchObject({ code, status });
      expect(asked).toHaveLength(1);
    }
    const answers = [unknown(), refuse(410, "lease_lost")];
    const { browser, asked } = client(() => answers.shift() ?? unknown());
    await expect(browser.open({ allow: [] })).rejects.toMatchObject({ code: "lease_lost" });
    expect(asked).toHaveLength(2);
  });

  test("it stops asking in time, also when an answer never comes", async () => {
    const hangs = (signal?: AbortSignal) =>
      new Promise<never>((_, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    const refusal = new RemoteHttpError({ status: 503, code: "placement_unknown" });
    for (const next of [hangs, () => Promise.reject(refusal)]) {
      const startedAtMs = performance.now();
      let calls = 0;
      const pending = untilAnswered((signal) => (calls++ ? next(signal) : Promise.reject(refusal)), 500);
      await expect(pending).rejects.toMatchObject({ cause: refusal });
      expect(calls).toBeGreaterThan(1);
      expect(performance.now() - startedAtMs).toBeLessThan(1_500);
    }
  });

  test("closing the client meanwhile ends the browser that was made", async () => {
    const active = daemon.browsers.active;
    const isMade = Promise.withResolvers<void>();
    let creates = 0;
    const { browser } = client(async ({ route }, send) => {
      const res = await send();
      if (route !== CREATE || creates++) return res;
      isMade.resolve();
      return unknown();
    });
    const opening = browser.open({ allow: [] }).catch((error: Error) => error.name);
    await isMade.promise;
    expect(daemon.browsers.active).toBe(active + 1);
    await browser.close();
    expect(await opening).toBe("SessionClosedError");
    await until(() => daemon.browsers.active === active);
  });

  test("a full host refuses at once, or after waitMs, or when the client closes", async () => {
    const { browsers } = daemon;
    Object.assign(browsers, { slots: browsers.active, retryAfterMs: 20 });
    try {
      const { browser, asked } = client();
      const refused = await browser.open({ allow: [] }).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(LeaseRefusedError);
      expect(refused).toMatchObject({ reason: "max_active_slots_reached", retryAfterMs: 1_000 });
      expect(asked).toHaveLength(1);
      const startedAtMs = performance.now();
      await expect(browser.open({ allow: [], waitMs: 120 })).rejects.toBeInstanceOf(LeaseRefusedError);
      expect(performance.now() - startedAtMs).toBeLessThan(1_000);
      expect(new Set(asked.map(({ key }) => key)).size).toBe(asked.length);
      expect(asked.length).toBeGreaterThan(2);
      const waiting = browser.open({ allow: [], waitMs: 30_000 }).then(
        () => "opened",
        (error: Error) => error.name,
      );
      await Bun.sleep(50);
      await browser.close();
      expect(["LeaseRefusedError", "SessionClosedError"]).toContain(await waiting);
    } finally {
      Object.assign(browsers, { slots: 8, retryAfterMs: 2_000 });
    }
  });

  test("everyone who waits gets a turn and a full lifetime, unless they fixed the end", async () => {
    const { browsers } = daemon;
    Object.assign(browsers, { slots: browsers.active + 2, retryAfterMs: 20 });
    try {
      const { browser, asked } = client();
      const use = async (options: object) => {
        const session = await browser.open({ allow: [], waitMs: 20_000, ...options });
        await Bun.sleep(100);
        await session.close();
      };
      await Promise.all(Array.from({ length: 6 }, () => use({ ttlMs: 30_000 })));
      const lifetimes = () =>
        asked.splice(0).flatMap(({ route, body }) => (route === CREATE ? [JSON.parse(body).ttlMs] : []));
      expect(Math.min(...lifetimes())).toBeGreaterThan(29_900);
      const deadlineMs = Date.now() + 30_000;
      await Promise.all(Array.from({ length: 4 }, () => use({ deadlineMs })));
      expect(Math.min(...lifetimes())).toBeLessThan(29_900);
    } finally {
      Object.assign(browsers, { slots: 8, retryAfterMs: 2_000 });
    }
  });
});

describe("what a session saw", () => {
  test("each answer brings only what is new, and answers out of order lose and repeat nothing", async () => {
    const network: { requestId: string }[] = [];
    const held: (() => void)[] = [];
    let isHolding = false;
    const { browser } = client(async ({ route, body }, send) => {
      if (!route.endsWith("/ops")) return send();
      const { since } = JSON.parse(body);
      const news = network.slice(since.network);
      const evidence = {
        next: { actions: 0, network: network.length, exchanges: 0 },
        actions: [],
        network: news,
        exchanges: [],
        egressMeteringStats: { totalBilledBytes: network.length },
      };
      expect(isHolding || news.length === 1).toBe(true);
      if (isHolding) await new Promise<void>((resolve) => held.push(resolve));
      return Response.json({ value: { ok: true }, meta: { seq: network.length }, evidence });
    });
    await using session = await browser.open({ allow: [] });
    const act = () => session.act({ op: "press", key: "Enter" });
    const isAllThere = () => {
      expect(session.receipts() as object[]).toEqual(network);
      expect(session.egressMeteringStats()?.totalBilledBytes).toBe(network.length);
    };
    for (let index = 1; index <= 30; index++) {
      network.push({ requestId: `r${index}` });
      await act();
    }
    isAllThere();
    isHolding = true;
    const answers: Promise<unknown>[] = [];
    for (let index = 31; index <= 33; index++) {
      network.push({ requestId: `r${index}` });
      answers.push(act());
      await until(() => held.length === answers.length);
    }
    for (const index of [2, 0, 1]) {
      held[index]?.();
      await answers[index];
      isAllThere();
    }
  });

  test("a recording is on before anything else runs; one that did not start is said once", async () => {
    let refusals = 1;
    const { browser, asked } = client(async ({ route }, send) => {
      if (route.endsWith("/traces/start")) {
        await Bun.sleep(30);
        if (refusals-- > 0) return refuse(409, "conflict", "trace_recording_active");
      }
      return send();
    });
    await using session = await browser.open({ allow: [] });
    session.startTraceRecording();
    await expect(session.dialogs()).rejects.toMatchObject({ reason: "trace_recording_active" });
    expect(asked.some(({ route }) => route.endsWith("/ops"))).toBe(false);
    expect(await session.dialogs()).toEqual([]);
    asked.length = 0;
    const trace = session.startTraceRecording({ traceId: "mine" });
    await Promise.all([session.dialogs(), session.dialogs()]);
    expect(asked.map(({ route }) => route.split("/").at(-1))).toEqual(["start", "ops", "ops"]);
    const { privateKeyPem } = generateReceiptSigningKeyPair();
    await expect(trace.stop(privateKeyPem)).rejects.toThrow("do not send it a private key");
    expect(asked.map(({ body }) => body).join()).not.toContain("PRIVATE KEY");
    expect(await trace.stop()).toMatchObject({ traceId: "mine", entryCount: expect.any(Number) });
  });
});

describe("files from a server that misbehaves", () => {
  const files = (between: Between) => client(between).browser;

  test("a download that will not fit in memory is cut off; on disk it is whole and private", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    let sent = 0;
    const endless = (chunks: number) => () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (sent++ < chunks) controller.enqueue(chunk);
            else controller.close();
          },
        }),
      );
    const limit = WIRE_LIMITS.MAX_UPLOAD_BYTES / chunk.byteLength;
    const tooLarge = files(endless(limit * 4)).downloadLeaseArtifact("l", "a.bin");
    await expect(tooLarge).rejects.toMatchObject({ code: "payload_too_large" });
    expect(sent).toBeLessThan(limit * 2);
    sent = 0;
    expect(await files(endless(limit)).downloadLeaseArtifact("l", "a.bin")).toMatchObject({
      bytes: WIRE_LIMITS.MAX_UPLOAD_BYTES,
    });
    sent = 0;
    const path = join(dir, "a.bin");
    writeFileSync(path, "old", { mode: 0o644 });
    const saved = await files(endless(limit + 1)).downloadLeaseArtifact("l", "a.bin", path, {
      replace: true,
    });
    expect(saved).toMatchObject({ path, bytes: (limit + 1) * chunk.byteLength });
    expect(statSync(path)).toMatchObject({ size: saved.bytes });
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("one that breaks off leaves the old file and nothing half done", async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("half"));
            setTimeout(() => controller.error(new Error("connection lost")), 5);
          },
        }),
        {
          headers: {
            "content-type": "video/mp4",
            "x-belljar-recording": JSON.stringify({ recordingId: "r" }),
          },
        },
      );
    const folder = mkdtempSync(join(dir, "broken-"));
    const path = join(folder, "a.bin");
    writeFileSync(path, "old");
    const saving = files(broken).downloadLeaseArtifact("l", "a.bin", path, { replace: true });
    await expect(saving).rejects.toThrow("connection lost");
    const { browser } = client(({ route }, send) => (route.endsWith("/export") ? broken() : send()));
    await using session = await browser.open({ allow: [] });
    await expect(session.exportRecordingVideo(path)).rejects.toThrow("connection lost");
    expect(readFileSync(path, "utf8")).toBe("old");
    expect(readdirSync(folder)).toEqual(["a.bin"]);
  });

  test("a video that is none, and a server that is busy, say so and write nothing", async () => {
    const about = { "x-belljar-recording": "{}" };
    let answer = () => new Response("x");
    const { browser } = client(({ route }, send) => (route.endsWith("/export") ? answer() : send()));
    await using session = await browser.open({ allow: [] });
    const path = join(dir, "video.mp4");
    for (const headers of [{ "content-type": "video/mp4" }, { "content-type": "text/html", ...about }]) {
      answer = () => new Response("not a video", { headers });
      await expect(session.exportRecordingVideo(path)).rejects.toMatchObject({
        code: "recording_export_invalid",
      });
    }
    answer = () => refuse(422, "bad_request", "recording_too_long");
    await expect(session.exportRecordingVideo(path)).rejects.toMatchObject({ code: "recording_too_long" });
    answer = () => refuse(429, "capacity_refused", "recording_export_busy", { "retry-after": "1" });
    await expect(session.exportRecordingVideo(path)).rejects.toMatchObject({
      status: 429,
      retryAfterMs: 1_000,
    });
    expect(existsSync(path)).toBe(false);
  });

  test("stopping a recording takes only the file its server signed", async () => {
    let other = "";
    const { browser } = client(({ route }, send) =>
      other && route === "GET /v1/leases/:id/traces/same" ? new Response(other) : send(),
    );
    await using first = await browser.open({ allow: [] });
    other = (await first.startTraceRecording({ traceId: "same" }).stop()).ndjson;
    await using second = await browser.open({ allow: [] });
    await expect(second.startTraceRecording({ traceId: "same" }).stop()).rejects.toMatchObject({
      name: "TraceVerificationError",
    });
  });

  test("a trace that was changed, swapped or signed by someone else is refused", async () => {
    const { browser } = client();
    await using session = await browser.open({ allow: [] });
    const recording = session.startTraceRecording({ traceId: "one" });
    await session.dialogs();
    const { ndjson, publicKeyPem } = await recording.stop();
    const path = join(dir, "trace.ndjson");
    const get = (text: string, id: string, pinned?: string) =>
      files(() => new Response(text)).downloadLeaseTrace("l", id, path, { publicKeyPem: pinned });
    const stranger = generateReceiptSigningKeyPair().publicKeyPem;
    for (const [text, id, key] of [
      [ndjson.replace('"one"', '"two"'), "two", undefined],
      [ndjson, "two", undefined],
      [ndjson, "one", stranger],
      [ndjson.split("\n").slice(1).join("\n"), "one", undefined],
    ] as const)
      await expect(get(text, id, key)).rejects.toMatchObject({ name: "TraceVerificationError" });
    expect(existsSync(path)).toBe(false);
    expect(await get(ndjson, "one", publicKeyPem)).toMatchObject({ keyPinned: true, path });
    expect(await get(ndjson, "one")).toMatchObject({ keyPinned: false });
    expect(readFileSync(path, "utf8")).toBe(ndjson);
  });
});

test("what only a local browser can do says so before anything is sent", async () => {
  const { browser, asked } = client();
  await expect(browser.open({ allow: [], extensions: ["/tmp/x"] })).rejects.toThrow("extensionIds");
  await expect(browser.fetch("https://a.example", { caBundlePem: "x" })).rejects.toThrow("caBundlePem");
  expect(asked).toEqual([]);
  expect(() => createBrowser({ endpoint: "http://a.example", apiKey: "k" })).toThrow("HTTPS");
  expect(() => createBrowser({ endpoint: "https://a.example" })).toThrow("BELLJAR_API_KEY");
  expect(() => createBrowser({ endpoint: "https://a.example", apiKey: "k", warmPoolSize: 1 })).toThrow(
    "cannot be combined",
  );
  const local = createBrowser();
  await expect(local.listWebhooks()).rejects.toThrow("requires a remote endpoint");
  await local.close();
});

test("a server named by the environment is used, unless the code says where", async () => {
  const names = ["BELLJAR_ENDPOINT", "BELLJAR_API_KEY"] as const;
  const before = names.map((name) => process.env[name]);
  process.env.BELLJAR_ENDPOINT = "https://belljar.example";
  delete process.env.BELLJAR_API_KEY;
  try {
    expect(() => createBrowser()).toThrow("https://belljar.example needs a key: set BELLJAR_API_KEY");
    process.env.BELLJAR_API_KEY = "k";
    expect(() => createBrowser({ warmPoolSize: 1 })).toThrow(
      "BELLJAR_ENDPOINT is set, so the browser runs on",
    );
    const asked: [string, string | null][] = [];
    const fetch = (async (url: string, init: RequestInit) => {
      asked.push([new URL(url).origin, new Headers(init.headers).get("authorization")]);
      return Response.json({ leases: [] });
    }) as unknown as typeof globalThis.fetch;
    await createBrowser({ fetch }).listSessions();
    await createBrowser({ fetch, endpoint: "https://other.example", apiKey: "mine" }).listSessions();
    expect(asked).toEqual([
      ["https://belljar.example", "Bearer k"],
      ["https://other.example", "Bearer mine"],
    ]);
    await using here = createBrowser({ endpoint: "", warmPoolSize: 0 });
    expect(here.engineInfo).not.toBeNull();
  } finally {
    for (const [index, name] of names.entries())
      if (before[index] === undefined) delete process.env[name];
      else process.env[name] = before[index];
  }
});
