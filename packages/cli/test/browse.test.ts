// SPDX-License-Identifier: Apache-2.0
// `belljar browse`: what it asks a daemon for, what it remembers in between, and how it ends when things go wrong.
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { sha256Hex } from "@belljar/contracts";
import { handmade } from "../../runtime/test/trace-fixture.ts";
import { Browse, META, type Passed, page, SITE } from "./cli-harness.ts";

const modeOf = (path: string) => statSync(path).mode & 0o777;

describe("open", () => {
  test("asks for one browser, also when the first answer got lost", async () => {
    await using browse = await Browse.start();
    const { relay, daemon } = browse;
    const answers = relay.instead;
    relay.instead = (request) => (request.path.startsWith("/v1/leases?") ? "lost" : answers(request));
    expect(await browse.open()).toMatchObject({ exit: 4, ok: false, code: "create_failed" });
    expect(modeOf(browse.saved())).toBe(0o600);
    expect(browse.kept().opening.key).toBe(relay.to("/v1/leases")[0]?.headers["idempotency-key"]);
    expect((await browse.json(["ls"])).sessions).toEqual([{ session: "default", state: "pending" }]);

    // Something between here and the server got no answer either, or a router does not know.
    relay.instead = () => new Response("bad gateway", { status: 502 });
    expect(await browse.open()).toMatchObject({ exit: 4, ok: false, code: "create_failed" });
    const unknown = { error: { code: "placement_unknown", reason: "upstream_response_dropped" } };
    relay.instead = () => Response.json(unknown, { status: 503 });
    expect(await browse.open()).toMatchObject({ exit: 4, ok: false, code: "placement_unknown" });

    relay.instead = answers;
    expect(await browse.open()).toMatchObject({ exit: 0, url: SITE, status: 200 });
    const keys = relay.to("/v1/leases").map(({ headers }) => headers["idempotency-key"]);
    expect(new Set(keys).size).toBe(1);
    expect(daemon.browsers.calls.acquire).toBe(1);
    expect(modeOf(browse.saved())).toBe(0o600);
    expect(browse.kept()).toMatchObject({ session: { isLocal: false, seen: { turn: 2 } } });
    expect(browse.kept().opening).toBeUndefined();

    // The same page in another session is another browser.
    expect((await browse.open("--session", "two")).exit).toBe(0);
    expect(daemon.browsers.calls.acquire).toBe(2);
  });

  test("a full server refuses it for good, and the next try is a new one", async () => {
    await using browse = await Browse.start();
    browse.daemon.browsers.slots = 0;
    expect(await browse.open()).toMatchObject({ exit: 3, code: "capacity_refused" });
    expect(browse.kept()).toBe(false);
    browse.daemon.browsers.slots = 1;
    expect((await browse.open()).exit).toBe(0);
    const [first, second] = browse.relay.to("/v1/leases").map(({ headers }) => headers["idempotency-key"]);
    expect(first).not.toBe(second);
  });

  test("ends the browser when the page did not come, and gets it again if even that failed", async () => {
    const failed = { finalUrl: SITE, receipt: { outcome: "engine_error", detail: "net::ERR_FAILED" } };
    await using browse = await Browse.start({ goto: failed });
    const { relay, daemon } = browse;
    expect(await browse.open()).toMatchObject({
      exit: 1,
      code: "navigation_failed",
      error: `${SITE} did not load: net::ERR_FAILED`,
    });
    expect(browse.kept()).toBe(false);
    expect(daemon.browsers.active).toBe(0);

    const refused = { finalUrl: SITE, receipt: { outcome: "egress_refused", detail: "off_site" } };
    relay.instead = page({ goto: refused });
    expect(await browse.open()).toMatchObject({ exit: 1, code: "egress_refused" });

    const down = () => new Response("bad gateway", { status: 502 });
    relay.instead = (request) => (request.method === "DELETE" ? down() : page({ goto: failed })(request));
    expect((await browse.open()).exit).toBe(1);
    const { key } = browse.kept().opening;
    relay.instead = page();
    expect((await browse.open()).exit).toBe(0);
    expect(relay.to("/v1/leases").at(-1)?.headers["idempotency-key"]).toBe(key);
    expect(daemon.browsers.calls.acquire).toBe(3);
  });

  test("asks for what its flags say, and for nothing they do not", async () => {
    await using browse = await Browse.start();
    const asked = async (...flags: string[]) => {
      browse.relay.instead = () => Response.json({ error: { code: "unauthorized" } }, { status: 403 });
      expect(await browse.open(...flags)).toMatchObject({ exit: 3, code: "unauthorized" });
      return browse.relay.passed.at(-1)?.body;
    };
    expect(await asked()).toEqual({
      ttlMs: 300_000,
      egress: { allowedOrigins: ["https://a.test"], allowLoopbackOrigins: [] },
    });
    const sites = ["--allow", "*", "--allow", "http://127.0.0.1:8080/x"];
    expect(await asked(...sites, "--ttl-ms", "60000", "--read-only", "--no-pdf-viewer")).toEqual({
      ttlMs: 60_000,
      egress: {
        allowPublicInternet: true,
        allowedOrigins: [],
        allowLoopbackOrigins: ["http://127.0.0.1:8080"],
        readOnly: true,
      },
      enablePdfViewer: false,
    });
    const extensions = ["--extension-id", "e0", "--extension-id", "e1"];
    expect(await asked("--workspace", "job-hunt", ...extensions)).toMatchObject({
      workspaceId: "job-hunt",
      extensionIds: ["e0", "e1"],
    });
    expect(await asked("--stealth", "--persona", "desktop", "--geo", "DE", "--seed", "s1")).toMatchObject({
      stealth: true,
      persona: { preset: "desktop", geo: "DE", seed: "s1" },
    });
    expect(await asked("--humanize-speed", "2.5", "--humanize-seed", "7")).toMatchObject({
      humanize: { speed: 2.5, seed: 7 },
    });
    expect(await asked("--no-humanize")).toMatchObject({ humanize: false });
  });

  test("wrong flags do not leave this machine, and wrong ids are refused by the server", async () => {
    await using browse = await Browse.start();
    for (const [flags, says] of [
      [["--allow", "not-a-url"], "Invalid --allow"],
      [["--persona", "nobody"], "persona"],
      [["--humanize-speed", "9"], "humanize"],
      [["--humanize", "--no-humanize"], "--no-humanize"],
      [["--ttl-ms", "10"], "--ttl-ms"],
      [["--colour", "red"], "--colour"],
    ] as const) {
      const { exit, error } = await browse.open(...flags);
      expect({ flags, exit, says: error.includes(says) }).toEqual({ flags, exit: 1, says: true });
    }
    expect(await browse.json(["open", "ftp://a.test/"])).toMatchObject({ exit: 1, code: "bad_request" });
    const keyless = await browse.json(["open", SITE], { BELLJAR_API_KEY_FILE: undefined });
    expect(keyless).toMatchObject({ exit: 3, code: "endpoint_unavailable" });
    expect(keyless.error).toContain("--api-key-file");
    expect(browse.relay.passed).toHaveLength(0);
    const nine = Array.from({ length: 9 }, (_, i) => ["--extension-id", `e${i}`]).flat();
    for (const [flags, says] of [
      [["--workspace", "Bad Id"], "workspaceId"],
      [["--extension-id", "../bad"], "extensionIds"],
      [nine, "extensionIds"],
    ] as const) {
      const { exit, error } = await browse.open(...flags);
      expect({ exit, says: error.includes(says) || error }).toEqual({ exit: 1, says: true });
    }
    expect(browse.daemon.browsers.calls.acquire).toBe(0);
  });

  test("a name has one session at a time, unless it is to be replaced", async () => {
    await using browse = await Browse.start();
    const { leaseId } = await browse.open();
    expect(await browse.open()).toMatchObject({ exit: 1, code: "session_already_open" });
    const { leaseId: next, exit } = await browse.open("--replace");
    expect([exit, next === leaseId]).toEqual([0, false]);
    expect(browse.daemon.browsers.active).toBe(1);
  });
});

describe("a session between commands", () => {
  test("an action whose answer got lost is asked for again under the same key; another one is not", async () => {
    await using browse = await Browse.start();
    await browse.open();
    const answers = browse.relay.instead;
    browse.relay.instead = (request) => (request.body.op === "act" ? "lost" : answers(request));
    const unknown = { exit: 4, code: "action_unknown_after_dispatch" };
    expect(await browse.json(["click", "@e1"])).toMatchObject(unknown);
    browse.relay.instead = answers;
    expect(await browse.json(["click", "@e1"])).toMatchObject({ exit: 0, receipt: { ok: true } });
    expect((await browse.json(["click", "@e1"])).exit).toBe(0);
    const [lost, again, next] = browse.relay.op("act").map(({ headers }) => headers["idempotency-key"]);
    expect(again).toBe(lost);
    expect(next).not.toBe(lost);
  });

  test("ends each command with the code that the help gives it", async () => {
    await using browse = await Browse.start();
    const help = (await browse.text(["--help"])).out.replaceAll("\n", " ");
    const step = { ok: false, op: "click", url: SITE, evidence: {} };
    const dialogs = [{ type: "confirm", message: "Sure?", handledAction: "dismissed" }];
    const asked = { ...step, effect: "unverifiable", outcome: "action_unknown_after_dispatch", dialogs };
    const refused = { ...step, effect: "refused", outcome: "action_failed" };
    const refusal = (status: number, code: string) => () => Response.json({ error: { code } }, { status });
    const lost = () => "lost" as const;
    const lostAnswer = "4 nobody can say whether it was done: no answer came";
    const keyed = ["click", "@e1", "--key", "order-1", "--expect-text", "Received"];
    for (const [says, instead, command = ["click", "@e1"]] of [
      ["0 done", page()],
      [
        "0, also when nothing shows that it worked, or when a question it raised was answered no",
        page({ act: asked }),
      ],
      ["1 failed or refused", page({ act: refused })],
      ["2 there is no session or it is over", refusal(410, "lease_expired")],
      ["3 the server refused", refusal(403, "unauthorized")],
      [lostAnswer, lost],
      [lostAnswer, () => new Response("bad gateway", { status: 502 })],
      [
        `${lostAnswer}, or a step with --key did not show what it was to show`,
        refusal(409, "action_unknown_after_dispatch"),
        keyed,
      ],
      // Only what may have changed something is unknown. A read has failed.
      ["1 failed", lost, ["snapshot"]],
    ] as const) {
      browse.relay.instead = page();
      await browse.open("--replace");
      browse.relay.instead = instead;
      const { exit } = await browse.json(command);
      expect({ says, exit, isInHelp: help.includes(says) }).toEqual({
        ...{ says, exit: Number(says[0]), isInHelp: true },
      });
    }
  });

  test("an action says what page it was meant for, so that one somebody else has changed is left alone", async () => {
    await using browse = await Browse.start();
    await browse.open();
    await browse.json(["click", "@e1", "--humanize-speed", "2"]);
    expect(browse.relay.op("act")[0]?.body.args).toEqual({
      step: { op: "click", target: "@e1" },
      options: {
        snapshotId: META.latestSnapshotId,
        expectedHumanInteractionSeq: META.humanInteractionSeq,
        expectedTurn: META.turn,
        humanize: { speed: 2 },
      },
    });
    const { error } = { error: { code: "refused", reason: "human_interacted" } };
    browse.relay.instead = page({ act: Response.json({ error }, { status: 409 }) });
    expect(await browse.json(["click", "@e1"])).toMatchObject({ exit: 1, code: "refused" });
  });

  test("a refused step says why, and an old reference that it is old", async () => {
    const refused = (reason: string, error?: string) => (args: { step: { op: string } }) => ({
      ...{ ok: false, op: args.step.op, effect: "refused", error, url: SITE, evidence: { reason } },
    });
    await using browse = await Browse.start({ act: refused("not_visible", "it is hidden") });
    await browse.open();
    expect(await browse.json(["click", "@e1"])).toMatchObject({
      ...{ exit: 1, code: "not_visible", error: "it is hidden" },
    });
    // What was typed may be in the error of a field.
    browse.relay.instead = page({ act: refused("node_detached", 'name "Pin" became "hunter2"') });
    const { error } = await browse.json(["fill", "@e1", "hunter2"]);
    expect(error).toStartWith('name "Pin" became "[what was typed]". A ref is good until the page changes.');
    browse.relay.instead = page({ act: refused("stale_snapshot", "There is no @e1") });
    expect(await browse.json(["click", "@e1"])).toMatchObject({ exit: 1, code: "stale_snapshot" });
  });

  test("what was typed is not repeated", async () => {
    const typed = {
      ok: true,
      op: "fill",
      effect: "confirmed",
      url: SITE,
      evidence: { valueReadback: "hunter2" },
    };
    await using browse = await Browse.start({ act: typed });
    await browse.open();
    for (const flags of [["--json"], []]) {
      const { code, out } = await browse.text(["fill", "@e1", "hunter2", ...flags]);
      expect([code, out.includes("hunter2")]).toEqual([0, false]);
    }
    expect(browse.relay.op("act")[0]?.body.args.step).toEqual({
      op: "fill",
      target: "@e1",
      value: "hunter2",
    });
    expect(await browse.json(["fill", "@e1"])).toMatchObject({ exit: 1, code: "bad_request" });
  });

  test("one that is over is forgotten, and closing it is no error", async () => {
    await using browse = await Browse.start();
    expect(await browse.json(["snapshot"])).toMatchObject({ exit: 2, code: "no_active_session" });
    await browse.open();
    for (const lease of browse.daemon.browsers.leases.values()) await lease.end("completed");
    expect((await browse.json(["snapshot"])).exit).toBe(2);
    expect(browse.kept()).toBe(false);

    await browse.open();
    for (const lease of browse.daemon.browsers.leases.values()) await lease.end("completed");
    expect(await browse.json(["close"])).toMatchObject({ exit: 0, ok: true });
    expect(browse.kept()).toBe(false);

    // A daemon that started anew does not know it any more.
    await browse.open();
    const answers = browse.relay.instead;
    browse.relay.instead = (request) =>
      request.method === "DELETE"
        ? Response.json({ error: { code: "not_found" } }, { status: 404 })
        : answers(request);
    expect(await browse.json(["close"])).toMatchObject({ exit: 0, alreadyEnded: true });
    expect(browse.kept()).toBe(false);
    browse.relay.instead = answers;

    await browse.open();
    expect(await browse.json(["close"])).toMatchObject({ exit: 0, retirement: { reason: "completed" } });
    expect(browse.kept()).toBe(false);
  });

  test("a name cannot lead out of the folder", async () => {
    await using browse = await Browse.start();
    expect((await browse.open("--session", "../../evil")).exit).toBe(0);
    expect(readdirSync(dirname(browse.saved()))).toEqual([".._.._evil.json"]);
    expect(await browse.open("--session", "..")).toMatchObject({ exit: 1, code: "bad_request" });
  });
});

describe("a keyed action", () => {
  test("names its key and run, and nobody knows what became of it when the answer is lost", async () => {
    await using browse = await Browse.start();
    await browse.open();
    const answers = browse.relay.instead;
    browse.relay.instead = (request) => (request.body.op === "act" ? "lost" : answers(request));
    const order = ["click", "@e1", "--key", "order-1", "--run", "r1", "--expect-text", "Received"];
    expect(await browse.json(order)).toMatchObject({ exit: 4, code: "action_unknown_after_dispatch" });
    const [sent] = browse.relay.op("act") as [Passed];
    expect(sent.headers).toMatchObject({ "idempotency-key": "order-1", "x-belljar-effect-run": "r1" });
    expect(sent.body.args.options.expect).toEqual({ textContains: "Received" });
    // What the page will show is what proves it.
    for (const flags of [
      ["--key", "k"],
      ["--expect-url", "/done"],
    ])
      expect((await browse.json(["click", "@e1", ...flags])).exit).toBe(1);
    expect(browse.relay.op("act")).toHaveLength(1);
  });

  test("is looked up and settled with the API key", async () => {
    await using browse = await Browse.start();
    const record = { step: "order 1", state: "settled" };
    browse.relay.instead = () => Response.json(record);
    expect(await browse.json(["effect", "order 1", "--run", "r1"])).toMatchObject({ exit: 0 });
    await browse.json(["settle", "order 1", "--not-applied", "--proof", "no order in the shop"]);
    const [read, settled] = browse.relay.passed as [Passed, Passed];
    expect([read.method, read.path]).toEqual(["GET", "/v1/effects/r1/order%201"]);
    expect([settled.method, settled.path]).toEqual(["POST", "/v1/effects/default/order%201/settle"]);
    expect(settled.body).toEqual({ applied: false, proof: "no order in the shop" });
    for (const flags of [["--applied"], ["--proof", "x"], ["--applied", "--not-applied", "--proof", "x"]])
      expect((await browse.json(["settle", "k", ...flags])).exit).toBe(1);
    expect(browse.relay.passed).toHaveLength(2);
  });
});

describe("files", () => {
  const about = {
    recordingId: "r1",
    codec: "h264",
    startOffsetMs: 0,
    endOffsetMs: 40,
    durationMs: 40,
    frameCount: 1,
  };
  const video = (type: string, meta?: object) =>
    new Response("mp4-bytes", {
      headers: { "content-type": type, ...(meta && { "x-belljar-recording": JSON.stringify(meta) }) },
    });

  test("a video gets a name that cannot lead anywhere, in a private folder", async () => {
    await using browse = await Browse.start();
    const answers = browse.relay.instead;
    browse.relay.instead = (request) =>
      request.path.includes("/live/recording") ? video("video/mp4", about) : answers(request);
    const name = ["--session", "../evil name"];
    await browse.open(...name);
    const { exit, video: saved } = await browse.json([
      "recording",
      "export",
      "--tab",
      "../../etc/x",
      ...name,
    ]);
    expect(exit).toBe(0);
    expect(basename(saved.path)).toBe(".._evil_name-.._.._etc_x.mp4");
    expect(dirname(saved.path)).toStartWith(join(tmpdir(), "belljar-recording-"));
    expect(readFileSync(saved.path, "utf8")).toBe("mp4-bytes");
    expect(modeOf(saved.path)).toBe(0o600);
    expect(readdirSync(dirname(saved.path))).toEqual([basename(saved.path)]);
    rmSync(dirname(saved.path), { recursive: true });
  });

  test("something that is not the video is not saved as one", async () => {
    await using browse = await Browse.start();
    await browse.open();
    const answers = browse.relay.instead;
    const out = join(browse.dir, "bad", "x.mp4");
    for (const reply of [() => video("video/mp4"), () => video("text/html", about)]) {
      browse.relay.instead = (request) =>
        request.path.includes("/live/recording") ? reply() : answers(request);
      const { exit, code } = await browse.json(["recording", "export", "--out", out]);
      expect([exit, code]).toEqual([1, "recording_export_invalid"]);
      expect(existsSync(dirname(out))).toBe(false);
    }
  });

  test("a trace is saved privately, and only if it is the one that was asked for, unchanged", async () => {
    await using browse = await Browse.start();
    await browse.open();
    expect(await browse.json(["trace", "start", "--id", "bt-1"])).toMatchObject({
      ...{ exit: 0, trace: { traceId: "bt-1", active: true } },
    });
    expect((await browse.text(["trace", "status"])).out).toContain("active bt-1");
    const [first, second] = ["one", "two"].map((name) => join(browse.dir, `${name}.belljartrace`)) as [
      string,
      string,
    ];
    const { trace } = await browse.json(["trace", "stop", "--out", first]);
    expect(modeOf(first)).toBe(0o600);
    expect(sha256Hex(readFileSync(first))).toBe(trace.sha256);
    expect((await browse.text(["trace", "list"])).out).toStartWith("bt-1");
    expect((await browse.json(["trace", "download", "bt-1", "--out", second])).exit).toBe(0);
    expect(readFileSync(second)).toEqual(readFileSync(first));
    const { trace: anywhere } = await browse.json(["trace", "download", "bt-1"]);
    expect(readFileSync(anywhere.path)).toEqual(readFileSync(first));
    rmSync(dirname(anywhere.path), { recursive: true });

    const never = join(browse.dir, "never.belljartrace");
    const answers = browse.relay.instead;
    const served = (ndjson: string, publicKeyPem: string) =>
      new Response(ndjson, {
        headers: {
          "content-type": "application/x-ndjson; charset=utf-8",
          "x-belljar-trace-sha256": sha256Hex(ndjson),
          "x-belljar-trace-pubkey": Buffer.from(publicKeyPem).toString("base64url"),
        },
      });
    const changed = readFileSync(first, "utf8").replace("bt-1", "bt-2");
    browse.relay.instead = (request) =>
      request.path.endsWith("/traces/bt-1") ? served(changed, trace.publicKeyPem) : answers(request);
    expect(await browse.json(["trace", "download", "bt-1", "--out", never])).toMatchObject({
      ...{ exit: 1, code: "signature_invalid" },
    });
    // Well signed, but by somebody else.
    const other = await handmade({ traceId: "bt-2", startUrl: SITE }).sign();
    browse.relay.instead = (request) =>
      request.path.endsWith("/traces/bt-2") ? served(other.ndjson, other.publicKeyPem) : answers(request);
    await browse.json(["trace", "start", "--id", "bt-2"]);
    expect(await browse.json(["trace", "stop", "--out", never])).toMatchObject({
      ...{ exit: 1, code: "signature_invalid" },
    });
    expect(existsSync(never)).toBe(false);
    for (const args of [["start", "--id", "stop"], ["download"], ["dance"]])
      expect((await browse.json(["trace", ...args])).exit).toBe(1);
  });
});
