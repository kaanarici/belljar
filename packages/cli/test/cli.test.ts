// SPDX-License-Identifier: Apache-2.0
// The CLI as its users have it: help, flags, and whole sessions in real Chrome through the daemon it starts itself.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isProcessAlive, SESSION_FEATURES } from "@belljar/contracts";
import { parseDaemonOptions } from "@belljar/daemon";

import type { LiveOptions, LiveReport } from "@belljar/evals";
import { runCli } from "../src/cli.ts";
import { until } from "../src/lock.ts";
import { run, scratch, spawned } from "./cli-harness.ts";

const dir = scratch();
const EM_DASH = "\u2014";

describe("help", () => {
  test("lists user commands apart from maintainer benchmarks", async () => {
    const { code, out } = await run(["--help"]);
    expect([code, out.includes(EM_DASH)]).toEqual([0, false]);
    const benchmarks = out.indexOf("Maintainer benchmarks:");
    const at = (command: string) => out.indexOf(`\n  ${command} `);
    for (const command of ["doctor", "fetch", "open", "browse", "mcp", "view", "trace", "skill", "daemon"])
      expect([command, at(command) > 0 && at(command) < benchmarks]).toEqual([command, true]);
    for (const command of ["oracle", "eval", "bench", "bench-live"])
      expect([command, at(command) > benchmarks]).toEqual([command, true]);
  });

  test("of a command says how it is used, and runs nothing", async () => {
    for (const [command, says = `belljar ${command[0]}`] of [
      [["daemon", "--help"], "--fc-netns-allow-ip-only-domain-policy"],
      [["daemon", "-h"], "--allow-loopback-egress"],
      [["daemon", "status", "--help"]],
      [["router", "-h"], "--max-intents-per-tenant"],
      ...[["oracle"], ["eval"], ["bench"], ["bench-live"], ["open"], ["fetch"], ["doctor"], ["skill"]].map(
        (command) => [[...command, "--help"]] as const,
      ),
      ...[["browse"], ["browse", "open"], ["view"], ["trace"], ["mcp"], ["workspace"], ["audit"]].map(
        (command) => [[...command, "-h"]] as const,
      ),
      [["help", "extension"], "belljar extension"],
    ] as (readonly [string[], string?])[]) {
      const { code, out } = await run(command);
      expect({ command, code, says: out.includes(says) }).toEqual({ command, code: 0, says: true });
    }
    expect((await run(["frobnicate"])).code).toBe(1);
  });

  test("the skill is the one of the repository", async () => {
    const skill = readFileSync(resolve(import.meta.dir, "../../../skills/belljar/SKILL.md"), "utf8");
    expect(await run(["skill"])).toEqual({ code: 0, out: skill.replace(/\n$/, "") });
  });
});

describe("flags", () => {
  test("that do not exist or make no sense are refused", async () => {
    const firecracker = ["daemon", "--backend", "firecracker"];
    for (const args of [
      ["open", "https://a.test", "--alow", "https://a.test"],
      ["open", "https://a.test", "--timeout-ms", "abc"],
      ["doctor", "--bogus-flag"],
      ["oracle", "--bogus-flag"],
      ["eval", "--bogus-flag"],
      ["bench", "--iterations", "notanumber"],
      ["browse", "snapshot", "--dif"],
      ["daemon", "--unknown-flag"],
      ["daemon", "--allow-loopback"],
      [...firecracker, "--fc-warm-pool", "foo"],
      [...firecracker, "--fc-vcpu", "2abc"],
      [...firecracker, "--fc-mem-mib", "2048abc"],
      [...firecracker, "--fc-egress-transport", "raw_tun"],
      ["router", "--unknown-flag"],
      ["router", "--port", "8780x", "--nodes", "http://127.0.0.1:8790"],
    ])
      expect({ args, code: (await run(args)).code }).toEqual({ args, code: 1 });
    for (const args of [["open"], ["open", "a", "b"], ["browse", "goto"], ["view"]]) {
      const { code, out } = await run(args);
      expect({ args, code, says: out.startsWith("Usage: belljar ") }).toEqual({ args, code: 1, says: true });
    }
  });

  test("of a server win over the environment, and a secret file over a secret in it", () => {
    const env = {
      BELLJAR_DAEMON_BACKEND: "firecracker",
      BELLJAR_FC_EGRESS_TRANSPORT: "netns_tap",
      BELLJAR_FC_NETNS_ALLOW_IP_ONLY_DOMAIN_POLICY: "1",
    };
    const flags = ["--backend", "firecracker", "--fc-egress-transport", "netns_tap"];
    for (const [args, vars] of [
      [[], env],
      [[...flags, "--fc-netns-allow-ip-only-domain-policy"], {}],
      [flags, { ...env, BELLJAR_FC_EGRESS_TRANSPORT: "vsock_connect" }],
    ] as const)
      expect(parseDaemonOptions([...args], vars)).toMatchObject({
        "fc-egress-transport": "netns_tap",
        "fc-netns-allow-ip-only-domain-policy": true,
      });
    const file = join(dir, "key");
    writeFileSync(file, "from-file\n", { mode: 0o600 });
    const both = { BELLJAR_DAEMON_API_KEY: "from-env" };
    expect(parseDaemonOptions(["--api-key-file", file], both)["api-key"]).toBe("from-file");
    expect(parseDaemonOptions([], both)["api-key"]).toBe("from-env");
  });

  test("of bench-live reach the live run", async () => {
    const received: LiveOptions[] = [];
    const runLive = async (options: LiveOptions = {}) => {
      received.push(options);
      return { attempts: [], usableRate: {}, flows: [], leakedPids: [] } as unknown as LiveReport;
    };
    const live = (...flags: string[]) => runCli(["bench-live", "--json", ...flags], { runLive });
    expect(await live("--cohort", "isp", "--sites", "2", "--flows", "--no-strip-compare")).toBe(0);
    expect(await live()).toBe(0);
    expect(received).toMatchObject([
      { cohort: "isp", maxSites: 2, includeFlows: true, compareAssetStrip: false },
      { cohort: "direct", includeFlows: false, compareAssetStrip: true },
    ]);
    expect((await run(["bench-live", "--cohort", "mobile"])).code).toBe(1);
  });
});

/** Two pages with everything a command can do something to. */
let posts = 0;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    if (req.method === "POST") {
      posts += 1;
      return new Response("ok");
    }
    const page = req.url.endsWith("/two") ? "Two" : "One";
    const html = `<!doctype html><title>Page ${page} @e1</title><body style="height:3000px"><h1>${page}</h1>
      <button id="b" type="button" onclick="this.textContent = 'clicked'">Press me</button>
      <input id="q" aria-label="Query"><div id="out">idle</div>
      <script>
        const does = {
          Confirm: () => confirm("Sure?") ? "confirmed" : "cancelled",
          Prompt: () => "name:" + prompt("Name?", "def"),
          Twice: () => "twice:" + confirm("First?") + ":" + confirm("Second?"),
          Write: () => fetch("/w", { method: "POST" }).then((r) => r.ok ? "posted" : "blocked", () => "blocked"),
        };
        for (const [name, run] of Object.entries(does)) {
          const button = Object.assign(document.createElement("button"), { type: "button", id: name, textContent: name });
          button.onclick = async () => { out.textContent = await run(); };
          document.body.append(button);
        }
      </script></body>`;
    return new Response(html, { headers: { "content-type": "text/html", "cache-control": "no-store" } });
  },
});
const home = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));

describe("a page in one go", () => {
  test("says when nobody is there", async () => {
    const closed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const url = `http://127.0.0.1:${closed.port}/`;
    await closed.stop(true);
    const { code, out } = await run(["open", url, "--allow", url, "--json"]);
    expect([code, JSON.parse(out)]).toMatchObject([1, { ok: false, error: expect.any(String) }]);
  }, 30_000);

  test("is shown as the persona that was asked for", async () => {
    const { code, out } = await run(["open", home, "--allow", home, "--stealth", "--geo", "GB", "--json"]);
    expect([code, JSON.parse(out)]).toMatchObject([
      0,
      { ok: true, persona: { geo: "GB", renderProfile: { locale: "en-GB" } } },
    ]);
  }, 30_000);
});

describe("sessions on the CLI's own daemon", () => {
  const runtime = join(dir, "run");
  // A shell may name a proxy that knows nothing of this machine.
  const env = {
    BELLJAR_RUNTIME_DIR: runtime,
    BELLJAR_DAEMON_IDLE_MS: "1200",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: undefined,
  };
  const browse = (args: string[], input?: string) => spawned(["browse", ...args], env, input);
  async function json(session: string, args: string[], input?: string) {
    const { code, stdout, stderr } = await browse([...args, "--session", session, "--json"], input);
    expect({ args, code, stderr }).toEqual({ args, code: 0, stderr: "" });
    return JSON.parse(stdout);
  }
  const v = (...args: string[]) => json("v", args);
  const daemon = () => JSON.parse(readFileSync(join(runtime, "daemon.json"), "utf8")) as { pid: number };
  const modeOf = (...path: string[]) => statSync(join(runtime, ...path)).mode & 0o777;
  let first: { leaseId: string };
  beforeAll(async () => {
    first = await v("open", home);
  }, 30_000);
  afterAll(async () => {
    await spawned(["daemon", "stop"], env);
  }, 30_000);

  test("what is on disk is for this user only", () => {
    expect([modeOf(), modeOf("daemon.json"), modeOf("daemon.key"), modeOf("sessions", "v.json")]).toEqual([
      ...[0o700, 0o600, 0o600, 0o600],
    ]);
  });

  test("a page is read, used and read again", async () => {
    const { snapshot: full } = await v("snapshot");
    const [bump] = Object.values<{ ref: string; name: string }>(full.nodes).filter(
      ({ name }) => name === "Press me",
    );
    const ref = bump?.ref ?? "";
    const { snapshot: controls } = await v("snapshot", "--interactive");
    expect(controls.nodes).toEqual(full.nodes);
    expect(controls.tree).toContain(`button ${ref} "Press me"`);
    expect(controls.tree).not.toContain("idle");
    const { snapshot: found } = await v("snapshot", "--query", "Press me");
    expect(Object.keys(found.nodes)).toEqual([ref]);
    expect(found.tree).not.toContain("Query");

    const piped = await browse(["fill", "#q", "--stdin", "--session", "v", "--json"], "TOP_SECRET\n");
    expect([piped.code, `${piped.stdout}${piped.stderr}`.includes("TOP_SECRET")]).toEqual([0, false]);
    expect((await v("act", '{"op":"extract","selector":"#q"}')).receipt.ok).toBe(true);
    expect((await v("click", ref)).receipt).toMatchObject({ ok: true, op: "click", effect: "confirmed" });
    const { snapshot: diff } = await v("snapshot", "--diff");
    expect(diff.diffMode).toBe("diff");
    expect(diff.tree).toContain("clicked");
    for (const step of [
      ["hover", "#b"],
      ["type", "#q", "abc"],
      ["press", "Enter", "#q"],
      ["scroll", "400"],
      ["scroll", "-100"],
    ])
      expect({ step, ok: (await v(...step)).receipt.ok }).toEqual({ step, ok: true });
    expect(await v("goto", `${home}two`)).toMatchObject({ url: `${home}two`, status: 200 });
    expect((await v("back")).receipt.ok).toBe(true);
    expect((await v("snapshot")).snapshot.url).toBe(home);
    expect((await browse(["act", "{not json", "--session", "v"])).code).toBe(1);

    const shot = join(dir, "shot.png");
    expect(await v("screenshot", "--out", shot)).toMatchObject({ outPath: shot });
    expect(readFileSync(shot).subarray(1, 4).toString()).toBe("PNG");
  }, 60_000);

  test("it says what it is and what works in it", async () => {
    expect((await v("ls")).sessions).toEqual([
      expect.objectContaining({ session: "v", state: "live", leaseId: first.leaseId, localDaemon: true }),
    ]);
    const { tabs } = await v("tabs");
    expect(await v("status")).toMatchObject({
      ...{ leaseId: first.leaseId, handoffState: "active", readOnly: false, tabs: tabs.length },
      capabilities: {
        ...{ transport: "remote", role: "owner", unsupported: { rawCdp: "not_exposed_on_surface" } },
      },
    });
    const { capabilities } = await v("capabilities");
    // Only what some command can do.
    expect(SESSION_FEATURES.filter((name) => capabilities.features[name].supported)).toEqual([
      ...([
        "watch",
        "traceRecording",
        "screencastRecording",
        "downloads",
        "uploads",
        "pdf",
        "dialogs",
      ] as const),
      ...(["handoff", "tabs", "humanize"] as const),
    ]);
  }, 30_000);

  test("a dialog is dismissed, unless the next one or all are to be accepted", async () => {
    const fired = async (button: string) =>
      ((await v("click", `#${button}`)).receipt.dialogs ?? []).map(
        (one: { message: string; handledAction: string }) => `${one.message} ${one.handledAction}`,
      );
    expect(await fired("Confirm")).toEqual(["Sure? dismissed"]);
    expect((await v("dialog", "accept")).policy).toEqual({ accept: true, once: true });
    const { stdout } = await browse(["click", "#Twice", "--session", "v"]);
    expect(stdout).toContain('Dialog confirm "First?" accepted\nDialog confirm "Second?" dismissed');
    await v("dialog", "accept", "--text", "Ada");
    expect(await fired("Prompt")).toEqual(["Name? accepted"]);
    expect((await v("snapshot")).snapshot.tree).toContain("name:Ada");
    await v("dialog", "accept", "--persist");
    expect(await fired("Twice")).toEqual(["First? accepted", "Second? accepted"]);
    expect((await v("dialogs")).dialogs).toHaveLength(6);
    for (const flag of [["--text", "x"], ["--persist"]])
      expect((await browse(["dialog", "dismiss", ...flag, "--session", "v"])).code).toBe(1);
    expect((await v("dialog", "dismiss")).policy).toBe("dismiss");
    expect(await fired("Confirm")).toEqual(["Sure? dismissed"]);
  }, 60_000);

  test("a session given to a person takes no steps until it is taken back", async () => {
    expect(await v("handoff", "--reason", "auth_required")).toMatchObject({ state: "paused_for_human" });
    const { code, stdout } = await browse(["click", "#b", "--session", "v", "--json"]);
    expect([code, JSON.parse(stdout).ok]).toEqual([1, false]);
    const { state, snapshot } = await v("resume");
    expect([state, snapshot.url]).toEqual(["active", home]);
    expect((await v("click", "#b")).receipt.ok).toBe(true);
    expect((await v("stop")).state).toBe("paused_for_human");
    await v("resume", "--reviewed");
  }, 30_000);

  test("a read-only one says so, and lets no write out", async () => {
    const ro = (...args: string[]) => json("ro", args);
    expect(await ro("open", home, "--read-only")).toMatchObject({ readOnly: true });
    expect(await ro("status")).toMatchObject({ readOnly: true, capabilities: { readOnly: true } });
    const { stdout } = await browse(["capabilities", "--session", "ro"]);
    expect(stdout).toMatch(/^readOnly\s+true$/m);
    const before = posts;
    const write = await browse(["click", "#Write", "--session", "ro"]);
    expect([write.code, write.stderr]).toEqual([1, expect.stringContaining("The session may only read")]);
    await ro("act", '{"op":"waitFor","text":"blocked","timeoutMs":5000}');
    expect(posts).toBe(before);
    await ro("close");
  }, 30_000);

  test("another can take its place, looking and moving as it is told", async () => {
    const looks = ["--stealth", "--persona", "desktop", "--geo", "DE", "--humanize-speed", "2.5"];
    const replaced = await v("open", home, "--replace", ...looks);
    expect(replaced.leaseId).not.toBe(first.leaseId);
    expect(replaced).toMatchObject({
      persona: { geo: "DE", renderProfile: { locale: "de-DE" } },
      humanize: { speed: 2.5 },
    });
    expect((await v("click", "#b", "--no-humanize")).receipt.ok).toBe(true);
  }, 30_000);

  test("the daemon says that it runs, ends with its sessions, and ends itself when it has none", async () => {
    const own = (...args: string[]) => spawned(["daemon", ...args, "--json"], env);
    const { pid } = daemon();
    const status = await own("status");
    expect([status.code, JSON.parse(status.stdout)]).toMatchObject([
      0,
      { running: true, pid, liveSessions: 1 },
    ]);
    expect(JSON.parse((await own("stop")).stdout)).toMatchObject({
      stopped: true,
      pid,
      endedSessions: ["v"],
    });
    expect(isProcessAlive(pid)).toBe(false);
    expect(JSON.parse((await browse(["ls", "--json"])).stdout).sessions).toEqual([]);
    expect((await own("status")).code).toBe(1);
    expect(JSON.parse((await own("stop")).stdout)).toMatchObject({ stopped: false });

    const why = [
      2,
      expect.stringContaining('Session "v" ended because its server stopped. Open a new one with'),
    ];
    const stopped = await browse(["snapshot", "--session", "v"]);
    expect([stopped.code, stopped.stderr]).toEqual(why);
    await v("open", home);
    process.kill(daemon().pid, "SIGKILL");
    const killed = await browse(["snapshot", "--session", "v"]);
    expect([killed.code, killed.stderr]).toEqual(why);

    await v("open", home);
    const { pid: next } = daemon();
    expect(next).not.toBe(pid);
    await v("close");
    expect(await until(() => !isProcessAlive(next), 8_000)).toBe(true);
  }, 60_000);
});
