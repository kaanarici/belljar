// SPDX-License-Identifier: Apache-2.0
// The `belljar` command from the installed tarball: README quickstart, SKILL.md and STEALTH.md.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { belljar, eq, fakeModel, has, hasNot, type Json, job, ok, runJobs, sleep, until } from "./lib.ts";

/** A private runtime dir (short, for sockets) and a `browse` that shares one session. */
const shell = (tmp: string) => {
  const run = mkdtempSync("/tmp/bjc-");
  const env = {
    BELLJAR_RUNTIME_DIR: run,
    BELLJAR_HOME: join(tmp, "home"),
    BELLJAR_DAEMON_IDLE_MS: "4000",
    TMPDIR: tmp,
  };
  const browse = (args: string[], stdin?: string) =>
    belljar(["browse", ...args], { env, ...(stdin !== undefined ? { stdin } : {}) });
  const good = async (...args: string[]) => {
    const r = await browse(args);
    if (r.code !== 0)
      throw new Error(`browse ${args.join(" ")} -> ${r.code}: ${r.err || r.out}`.slice(0, 500));
    return r.out;
  };
  return {
    env,
    browse,
    good,
    json: async (...a: string[]) => JSON.parse(await good(...a, "--json")),
    done: async () => {
      await browse(["close"]);
      await belljar(["daemon", "stop"], { env });
      rmSync(run, { recursive: true, force: true });
    },
  };
};
job("cli: open, snapshot, click, diff, fill from stdin, submit, close", async ({ origin, tmp, site }) => {
  const c = shell(tmp);
  try {
    await c.good("open", `${origin}/form`, "--allow", origin);
    const t = await c.good("snapshot");
    const ref = (n: string) =>
      t
        .split("\n")
        .find((l) => l.includes(`"${n}"`) && l.includes("@e"))!
        .match(/@e\d+/)![0];
    const f = await c.browse(["fill", ref("Name"), "--stdin"], "Ada Lovelace");
    eq(f.code, 0, f.err);
    hasNot(f.out + f.err, "Ada Lovelace", "value echoed");
    has(await c.good("snapshot", "--diff"), "Ada Lovelace");
    await c.good("select", "select", "blue");
    has(await c.good("click", ref("Send")), "effect=confirmed");
    await until(() => site.posts("/submit").length, "post");
    has(site.posts("/submit")[0]!.body, "name=Ada+Lovelace");
    await c.good("back");
    has(await c.good("status"), "tabs=1");
    has(await c.good("capabilities"), "dialogs");
    await c.good("goto", `${origin}/long`);
    await c.good("scroll", "400");
    has(await c.good("snapshot", "--interactive"), "Bottom button");
    has(await c.good("ls"), "default");
    has(await c.good("close"), "Closed");
    const again = await c.browse(["snapshot"]);
    ok(again.code !== 0 && /No active session/.test(again.err + again.out), "no session");
  } finally {
    await c.done();
  }
});
job("cli: refuses what is not allowed and stale refs", async ({ origin, other, tmp }) => {
  const c = shell(tmp);
  try {
    await c.good("open", `${origin}/`, "--allow", origin);
    const r = await c.browse(["goto", `${other.origin}/`]);
    ok(r.code !== 0 && /egress|allow/i.test(r.err + r.out), `refused ${r.err}`);
    const t = await c.good("snapshot");
    const ref = t.match(/@e\d+/)![0];
    await c.good("goto", `${origin}/about`);
    const s = await c.browse(["click", ref]);
    ok(s.code !== 0, "stale ref refused");
  } finally {
    await c.done();
  }
});
job(
  "cli: read-only sessions, dialogs, tabs, press, hover, screenshot, pdf",
  async ({ origin, tmp, site }) => {
    const c = shell(tmp);
    try {
      await c.good("open", `${origin}/dialogs`, "--allow", origin, "--read-only");
      await c.good("dialog", "accept", "--text", "Ada");
      has(await c.good("click", "#p"), "Dialog prompt");
      has(await c.good("snapshot"), "prompt:Ada");
      has(await c.good("dialogs"), "prompt");
      await c.good("tabs", "new", `${origin}/about`);
      eq((await c.json("tabs")).tabs.length, 2, "tabs");
      await c.good("goto", `${origin}/`);
      await c.good("snapshot");
      await c.good("hover", "#hov");
      has(await c.good("snapshot"), "hovered");
      await c.good("press", "Tab");
      const png = (await c.good("screenshot")).trim();
      eq(readFileSync(png).subarray(1, 4).toString(), "PNG", "png");
      const pdf = join(tmp, "p.pdf");
      await c.good("pdf", "--out", pdf);
      eq(readFileSync(pdf).subarray(0, 4).toString(), "%PDF", "pdf");
      await c.good("goto", `${origin}/form`);
      await c.good("snapshot");
      await c.browse(["click", "button"]);
      await sleep(400);
      eq(site.posts().length, 0, "read-only wrote nothing");
    } finally {
      await c.done();
    }
  },
);
job("cli: upload, download, record a run and replay it without a model", async ({ origin, tmp, site }) => {
  const c = shell(tmp);
  try {
    await c.good("open", `${origin}/form`, "--allow", origin);
    writeFileSync(join(tmp, "cv.txt"), "cli resume");
    await c.good("trace", "start", "--id", "run1");
    await c.good("goto", `${origin}/form`);
    const t = await c.good("snapshot");
    const ref = (n: string) =>
      t
        .split("\n")
        .find((l) => l.includes(`"${n}"`) && l.includes("@e"))!
        .match(/@e\d+/)![0];
    await c.good("fill", ref("Name"), "Bo");
    await c.good("click", ref("Send"));
    await until(() => site.posts("/submit").length, "post");
    const out = join(tmp, "r.belljartrace");
    const stop = await c.json("trace", "stop", "--out", out);
    writeFileSync(join(tmp, "k.pem"), stop.publicKeyPem ?? stop.trace?.publicKeyPem);
    ok(existsSync(out), "trace file");
    const up = await c.json("upload", join(tmp, "cv.txt"));
    await c.good("goto", `${origin}/upload`);
    await c.good("snapshot");
    await c.good(
      "act",
      JSON.stringify({
        op: "upload",
        target: "input[type=file]",
        files: [up.path ?? up.upload?.path ?? up.receipt?.path],
      }),
    );
    await c.good("click", "button");
    await until(() => site.posts("/uploaded").length, "uploaded");
    has(site.posts("/uploaded")[0]!.body, "cli resume");
    await c.good("goto", `${origin}/download`);
    await c.good("snapshot");
    await c.good("click", "a");
    await until(async () => (await c.good("downloads")).includes("report.csv"), "download");
    const csv = join(tmp, "x.csv");
    await c.good("download", "report.csv", "--out", csv);
    eq(readFileSync(csv, "utf8"), "a,b\n1,2\n", "csv");
    const ts = await belljar(["trace", "compile", out, "--public-key", join(tmp, "k.pem")], { env: c.env });
    eq(ts.code, 0, ts.err);
    has(ts.out, "export");
    const n = site.posts("/submit").length;
    const rp = await belljar(
      [
        "trace",
        "replay",
        out,
        "--public-key",
        join(tmp, "k.pem"),
        "--allow",
        origin,
        "--allow-loopback-egress",
      ],
      { env: c.env },
    );
    eq(rp.code, 0, `replay ${rp.err}${rp.out}`.slice(0, 400));
    eq(site.posts("/submit").length, n + 1, "replayed once");
    const noKey = await belljar(["trace", "replay", out, "--allow", origin, "--allow-loopback-egress"], {
      env: c.env,
    });
    ok(noKey.code !== 0, "unpinned replay refused");
    const v = await belljar(["view", out, "--out", join(tmp, "v.html")], { env: c.env });
    eq(v.code, 0, v.err);
    has(readFileSync(join(tmp, "v.html"), "utf8"), "<html");
  } finally {
    await c.done();
  }
});
job("cli: handoff holds, resume gives fresh refs, stop halts", async ({ origin, tmp }) => {
  const c = shell(tmp);
  try {
    await c.good("open", `${origin}/`, "--allow", origin);
    await c.good("handoff");
    const r = await c.browse(["click", "#go"]);
    ok(r.code !== 0 && /controller_busy|paused/.test(r.err + r.out), `held ${r.err}`);
    has(await c.good("resume"), "Press me");
    has(await c.good("click", "#go"), "confirmed");
    await c.good("stop");
    ok((await c.browse(["click", "#go"])).code !== 0, "stopped");
    ok((await c.browse(["resume"])).code !== 0, "a stop needs a reviewed resume");
    await c.good("resume", "--reviewed");
    has(await c.good("click", "#go"), "confirmed");
  } finally {
    await c.done();
  }
});
job("cli: a keyed action is sent once, ever", async ({ origin, tmp, site }) => {
  const c = shell(tmp);
  try {
    await c.good("open", `${origin}/form`, "--allow", origin);
    await c.good("click", "button", "--key", "order-1", "--run", "r1", "--expect-text", "Received");
    await c.good("goto", `${origin}/form`);
    await c.good("snapshot");
    await c.browse(["click", "button", "--key", "order-1", "--run", "r1", "--expect-text", "Received"]);
    await sleep(300);
    eq(site.posts("/submit").length, 1, "one order");
    has(await c.good("effect", "order-1", "--run", "r1"), "confirmed");
  } finally {
    await c.done();
  }
});
job("cli: a task and natural language with your own model", async ({ origin, tmp }) => {
  const c = shell(tmp);
  const m = await fakeModel();
  try {
    await c.good("open", `${origin}/`, "--allow", origin);
    const model = ["--model-url", m.url, "--model", "fake"];
    has(await c.good("do", "press the button", ...model), "confirmed");
    has(await c.good("observe", "the button", ...model), "click");
    writeFileSync(
      join(tmp, "s.json"),
      JSON.stringify({ type: "object", properties: { heading: { type: "string" } }, required: ["heading"] }),
    );
    has(await c.good("extract", "heading", "--schema", join(tmp, "s.json"), ...model), "Home");
    const t = await c.good("task", "Open the about page", ...model);
    has(t, "opened");
    has(await c.good("snapshot", "--query", "lamps"), "lamps");
    const none = await c.browse(["do", "x"]);
    ok(none.code !== 0 && /model/i.test(none.err + none.out), "no model is ever implied");
  } finally {
    m.close();
    await c.done();
  }
});
job("cli: discovered API export and screen recording", async ({ origin, tmp }) => {
  const c = shell(tmp);
  try {
    await c.good("open", `${origin}/api`, "--allow", origin);
    await sleep(500);
    await c.good("snapshot");
    const f = join(tmp, "api.json");
    await c.good("export-api", "--out", f);
    has(readFileSync(f, "utf8"), "/api/items");
    await c.good("goto", `${origin}/live`);
    await c.good("recording", "start");
    await sleep(1000);
    await c.good("recording", "stop");
    if (Bun.which("ffmpeg")) {
      const v = join(tmp, "v.mp4");
      await c.good("recording", "export", "--out", v);
      ok(existsSync(v), "mp4");
    }
  } finally {
    await c.done();
  }
});
job("cli: one-shot open, fetch, stealth flags, skill, help", async ({ origin, tmp }) => {
  const env = { TMPDIR: tmp, BELLJAR_HOME: join(tmp, "home") };
  const o = await belljar(["open", `${origin}/env`, "--allow", origin, "--stealth", "--geo", "DE"], { env });
  eq(o.code, 0, o.err);
  has(o.out, "Europe/Berlin");
  const alone = await belljar(["open", `${origin}/about`], { env });
  eq(alone.code, 0, alone.err);
  has(alone.out, "/about");
  const f = await belljar(["fetch", "https://example.com/", "--allow", "https://example.com"], { env });
  eq(f.code, 0, f.err);
  has(f.out, "documentation examples");
  const bad = await belljar(["fetch", "http://169.254.169.254/", "--allow", "*"], { env });
  ok(bad.code !== 0, "metadata refused");
  has((await belljar(["skill"], { env })).out, "name: belljar");
  has((await belljar(["--help"], { env })).out, "browse");
  has((await belljar(["browse", "--help"], { env })).out, "snapshot");
  ok((await belljar(["nonsense"], { env })).code !== 0, "unknown command");
});
job("cli: doctor passes and says so in JSON", async ({ tmp }) => {
  const r = await belljar(["doctor", "--json"], { env: { TMPDIR: tmp, BELLJAR_HOME: join(tmp, "home") } });
  const j = JSON.parse(r.out);
  eq([r.code, j.ok, j.leakedPids], [0, true, []], JSON.stringify(j.checks?.filter((x: Json) => !x.ok)));
  has(j.chrome.digest, "sha256:");
});
job("cli: workspaces and extensions against a daemon", async ({ origin, tmp }) => {
  const { daemon, KEY, keyFile } = await import("./lib.ts");
  await using d = await daemon(tmp, ["--artifact-store-dir", join(tmp, "art")]);
  const env = {
    BELLJAR_ENDPOINT: d.url,
    BELLJAR_API_KEY_FILE: keyFile(tmp, "k", KEY),
    BELLJAR_HOME: join(tmp, "h2"),
    TMPDIR: tmp,
  };
  writeFileSync(join(tmp, "a.txt"), "hello");
  const w = async (...a: string[]) => {
    const r = await belljar(a, { env });
    eq(r.code, 0, `${a.join(" ")}: ${r.err}`);
    return r.out;
  };
  await w("workspace", "put", "team", join(tmp, "a.txt"));
  has(await w("workspace", "ls", "team"), "a.txt");
  await w("workspace", "get", "team", "a.txt", "--out", join(tmp, "b.txt"));
  eq(readFileSync(join(tmp, "b.txt"), "utf8"), "hello", "round trip");
  await w("workspace", "delete", "team");
  const e = join(tmp, "ext");
  mkdirSync(e);
  writeFileSync(join(e, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "x", version: "1.0" }));
  await w("extension", "upload", "x", e);
  has(await w("extension", "ls"), "x");
  has(await w("extension", "inspect", "x"), "1.0");
  await w("extension", "rm", "x");
  void origin;
});
if (import.meta.main) await runJobs();
