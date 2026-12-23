// SPDX-License-Identifier: Apache-2.0
// What a person in a terminal and an agent over MCP need from nothing to a finished job, without guessing,
// waiting, or paying for text they did not ask for.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadSecretManifest } from "@belljar/sdk/internal";
import { Browse, run, SITE, scratch, spawned } from "./cli-harness.ts";
import { type FakeControl, harness } from "./mcp-harness.ts";

const dir = scratch();
const README = readFileSync(resolve(import.meta.dir, "../../../README.md"), "utf8");
const SKILL = readFileSync(resolve(import.meta.dir, "../../../skills/belljar/SKILL.md"), "utf8");
/** The MCP part of the README. */
const README_MCP = README.slice(README.indexOf("\n### MCP\n"), README.indexOf("\n## Scope and limits"));

const PASSWORD = "correct horse 9";
const received: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method === "POST") received.push(new URLSearchParams(await req.text()).get("pw") ?? "");
    const body =
      req.method === "POST"
        ? `<p>Welcome. Your password is ${received.at(-1)}</p>`
        : `<h1>Log in</h1><form method="post"><label>Password <input name="pw" type="password"></label>
           <button>Log in</button></form>`;
    return new Response(`<!doctype html><title>Login</title>${body}`, {
      headers: { "content-type": "text/html" },
    });
  },
});
const home = `http://127.0.0.1:${site.port}/`;
afterAll(() => site.stop(true));

function secretsFile(name: string, allowedOrigins: string[]): string {
  const path = join(dir, name);
  writeFileSync(path, JSON.stringify({ secrets: [{ name: "pw", env: "APP_PASSWORD", allowedOrigins }] }));
  chmodSync(path, 0o600);
  return path;
}

describe("14. a server that died leaves nobody stuck", () => {
  const env = { BELLJAR_RUNTIME_DIR: join(dir, "dead") };
  const browse = (...args: string[]) => spawned(["browse", ...args], env);
  const kill = () => {
    const { pid } = JSON.parse(readFileSync(join(dir, "dead", "daemon.json"), "utf8")) as { pid: number };
    process.kill(pid, "SIGKILL");
  };
  const gone = 'The Belljar server is gone, so session "default" ended. Run: belljar browse open <url>\n';
  afterAll(async () => void (await spawned(["daemon", "stop"], env)), 30_000);

  test("open and --replace open a new one, and close has nothing left to do", async () => {
    expect((await browse("open", home)).code).toBe(0);
    expect((await browse("open", home)).stderr).toContain("is open already");
    for (const again of [
      ["open", home],
      ["open", home, "--replace"],
    ]) {
      kill();
      expect(await browse(...again)).toMatchObject({ code: 0, stderr: "" });
    }
    kill();
    expect(await browse("close")).toEqual({ code: 0, stdout: gone, stderr: "" });

    await browse("open", home);
    kill();
    expect(await browse("text")).toEqual({ code: 2, stdout: "", stderr: gone });
    // Also after another command has found out.
    expect(await browse("close")).toEqual({ code: 0, stdout: gone, stderr: "" });
    expect((await browse("close")).code).toBe(2);
  }, 60_000);

  test("the same for a server of one's own on this machine", async () => {
    await using browse = await Browse.start();
    await browse.open();
    browse.relay.close();
    expect(await browse.json(["close"])).toMatchObject({ exit: 0, alreadyEnded: true, code: "session_lost" });
    expect(browse.kept()).toBe(false);
  });
});

describe("15. a page in one line", () => {
  const env = { BELLJAR_RUNTIME_DIR: join(dir, "one") };
  afterAll(async () => void (await spawned(["daemon", "stop"], env)), 30_000);

  test("needs an address and nothing else", async () => {
    const { code, out } = await run(["open", home]);
    expect([code, out]).toEqual([0, expect.stringContaining('textbox @e1 "Password"')]);
  }, 30_000);

  test("one without a scheme gets it back whole", async () => {
    for (const command of [["open"], ["browse", "open"]])
      expect(await run([...command, "news.ycombinator.com/newest"])).toEqual({
        code: 1,
        out: '"news.ycombinator.com/newest" is no web address. Did you mean https://news.ycombinator.com/newest?',
      });
  });

  test("one that leads elsewhere says where to go instead", async () => {
    const fetch = () => Response.redirect("https://elsewhere.example.net/");
    const elsewhere = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
    const from = `http://127.0.0.1:${elsewhere.port}/`;
    try {
      for (const command of [["open"], ["browse", "open"]]) {
        const { code, stdout, stderr } = await spawned([...command, from], env);
        const says = expect.stringContaining("It leads to another site. Open that address");
        expect([command, code, stdout, stderr]).toEqual([command, 1, "", says]);
      }
      const h = harness({ createBrowser: undefined, allowLoopbackEgress: true });
      const refused = h.err(await h.call("browser_open", { url: from, allow: [from] }));
      expect(refused.message).toContain("It leads to another site. Open that address");
      await h.handler.close();
    } finally {
      await elsewhere.stop(true);
    }
  }, 30_000);

  test("is the first thing the README has a reader run", () => {
    const commands = README.match(/^(?:bun run )?belljar .*$/gm) ?? [];
    expect(commands[0]).toBe("bun run belljar open https://news.ycombinator.com");
  });
});

/** Longer than anybody should get unasked. */
const LONG = `page "Long"\n${'  text "word"\n'.repeat(3_000)}`;
const OPEN = { url: "https://a.test/", allow: ["https://a.test"] };

describe("16. an agent gets short answers unless it asks for long ones", () => {
  const long = async (ctl: FakeControl) => {
    const h = harness({}, { ctl });
    const opened = await h.call("browser_open", OPEN);
    const { sessionId } = h.meta(opened);
    const said = (reply: { result?: { content?: { text?: string }[] } }) =>
      (reply.result?.content ?? []).map(({ text }) => text).join("\n");
    return { h, opened, sessionId, said };
  };

  test("opening a page says where it is, and not what is on it", async () => {
    const { h, opened, said } = await long({ tree: LONG });
    expect(said(opened).length).toBeLessThan(300);
    expect(h.meta(opened)).toMatchObject({ url: "https://a.test/", title: "Fake", status: 200 });
    for (const wish of [{ snapshot: true }, { interactive: true }])
      expect(said(await h.call("browser_open", { ...OPEN, ...wish }))).toContain(LONG);
    await h.handler.close();
  });

  test("a step tells what changed as far as that is short, and says when there is more", async () => {
    const ctl: FakeControl = { tree: LONG };
    const { h, sessionId, said } = await long(ctl);
    const act = async (more = {}) =>
      said(await h.call("browser_act", { sessionId, steps: [{ op: "click", target: "@e1" }], ...more }));
    expect(await act()).toContain('+ status "done"');
    ctl.changes = LONG;
    const cut = await act();
    expect(cut.length).toBeLessThan(2_500);
    expect(cut).toContain("Only the first changes are shown. browser_snapshot reads it");
    expect(await act({ snapshot: true })).toContain(LONG);
    expect(await act({ snapshot: false })).not.toContain("word");

    // What was left out must not be missing from a later "what changed" either.
    const again = async () =>
      h.meta(await h.call("browser_snapshot", { sessionId, diffOnly: true })).diffMode;
    await act();
    await h.call("browser_snapshot", { sessionId, interactive: true });
    expect([await again(), await again()]).toEqual(["full", "diff"]);
    // One endless line is cut, too.
    ctl.changes = "x".repeat(50_000);
    expect((await act()).length).toBeLessThan(2_500);
    await h.handler.close();
  });

  test("a browser that crashed is said to be gone, with what to do", async () => {
    const ctl: FakeControl = {};
    const { h, sessionId } = await long(ctl);
    // A server that does not answer may still have it.
    ctl.gone = Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" });
    const click = { sessionId, steps: [{ op: "click", target: "@e1" }] };
    expect(h.err(await h.call("browser_act", click)).message).toStartWith(
      "The Belljar server does not answer",
    );
    expect(h.handler.activeSessionCount).toBe(1);
    ctl.gone = Object.assign(new Error("CDP client is closed (cannot send Runtime.evaluate)"), {
      code: "CDP_CONNECTION_CLOSED",
    });
    const { code, message } = h.err(await h.call("browser_act", click));
    expect(code).toBe("session_lost");
    expect(message).toEndWith("Start a new one with browser_open");
    expect(h.handler.activeSessionCount).toBe(0);
    await h.handler.close();
  });
});

describe("17. what every agent pays for on every turn", () => {
  const listed = async (options: Parameters<typeof harness>[0]) => {
    const h = harness(options);
    const tools = await h.tools();
    await h.handler.close();
    return tools;
  };

  test("the tool list stays under 10,000 characters, with everything switched on", async () => {
    const tools = await listed({ allowEval: true, allowCeiling: ["https://app.example.com"] });
    expect(JSON.stringify(tools).length).toBeLessThan(10_000);
  });

  test("it says that an agent can drag, and that a target can be a point; the rest comes with a mistake", async () => {
    const h = harness();
    const { sessionId } = h.meta(await h.call("browser_open", OPEN));
    const act = (step: object) => h.call("browser_act", { sessionId, steps: [step] });
    const steps = JSON.stringify((await h.tools()).find(({ name }) => name === "browser_act"));
    for (const word of ["drag target, to", "point { x, y }", "button?", "count?", "modifiers?", "reload"])
      expect(steps).toContain(word);
    const point = { x: 120, y: 80 };
    const good = [
      { op: "drag", target: { name: "Write" }, to: point },
      { op: "click", target: point, button: "right", count: 2, modifiers: ["Shift"] },
      { op: "select", target: "@e1", value: ["Ham", "Cheese"] },
      { op: "reload" },
    ];
    for (const step of good) h.meta(await act(step));
    expect(h.log.runs.flatMap((run) => run.steps)).toEqual(good);
    const click = { op: "click", target: "@e1" };
    expect(h.err(await act({ ...click, button: "rihgt" })).message).toEndWith(
      'is one of "left", "right", "middle"',
    );
    expect(h.err(await act({ ...click, modifiers: ["Shfit"] })).message).toContain("ControlOrMeta");
    expect(h.err(await act({ op: "drag", target: "@e1" })).message).toContain('needs "to"');
    await h.handler.close();
  });

  test("a wrong field gets the right ones, as the list says no more about them", async () => {
    const h = harness();
    const { sessionId } = h.meta(await h.call("browser_open", OPEN));
    expect(h.err(await h.call("browser_act", { sessionId, step: {} })).message).toBe(
      'Unknown argument "step". browser_act takes sessionId, steps, gotoUrl, snapshot, humanize',
    );
    expect(h.err(await h.call("browser_snapshot", { sessionId, maxNodes: 0 })).message).toBe(
      "maxNodes must be >= 1",
    );
    await h.handler.close();
  });
});

describe("18. a login without the password", () => {
  const env = { BELLJAR_RUNTIME_DIR: join(dir, "secret"), APP_PASSWORD: PASSWORD };
  afterAll(async () => void (await spawned(["daemon", "stop"], env)), 30_000);

  test("in the shell: filled by name, sent to its site, and never printed", async () => {
    const said: string[] = [];
    const browse = async (...args: string[]) => {
      const { code, stdout, stderr } = await spawned(["browse", ...args], env);
      said.push(stdout, stderr);
      return { code, text: stdout + stderr };
    };
    const file = secretsFile("mine.json", [new URL(home).origin]);
    expect((await browse("open", home, "--secrets-file", file)).text).toContain("secrets=pw");
    const unknown = await browse("fill", "--name", "Password", "--secret", "nope");
    expect(unknown.code).toBe(1);
    expect((await browse("fill", "--name", "Password", "--secret", "pw")).code).toBe(0);
    expect((await browse("click", "--role", "button", "--name", "Log in")).code).toBe(0);
    expect(received).toEqual([PASSWORD]);
    expect((await browse("text")).text).toBe("Welcome. Your password is [REDACTED:pw]\n");
    expect((await browse("status")).text).toContain("secrets=pw");
    await browse("close");
    expect(said.join("")).not.toContain(PASSWORD);
  }, 60_000);

  test("a file with nothing for this site says so before any browser starts", async () => {
    await using browse = await Browse.start();
    const file = secretsFile("other.json", ["https://b.test"]);
    const { exit, error } = await browse.json(["open", SITE, "--secrets-file", file], { APP_PASSWORD: "x" });
    expect([exit, error]).toEqual([
      1,
      `No secret in ${file} is for https://a.test: pw is for https://b.test`,
    ]);
    expect(browse.relay.passed).toHaveLength(0);
  });

  test("the README and the skill show the file, the flag and the tool, and the file is a good one", async () => {
    for (const [name, text] of Object.entries({ "README.md": README, "SKILL.md": SKILL })) {
      const [shown = ""] = /^\{ "secrets": .*$/m.exec(text) ?? [];
      const path = join(dir, name);
      writeFileSync(path, shown, { mode: 0o600 });
      const secrets = await loadSecretManifest(path, { env: { APP_PASSWORD: "x", APP_PW: "x" } });
      expect(secrets).toHaveLength(1);
      expect(text).toContain("fill --name Password --secret");
    }
    for (const text of [README_MCP, SKILL])
      for (const word of ["--secrets-file", "browser_fill_secret"]) expect(text).toContain(word);
  });
});

describe("19. an agent is connected with one line", () => {
  test("which the README and the skill have, and the server answers to it", async () => {
    const line = 'claude mcp add belljar -- bun "$PWD/packages/cli/src/cli.ts" mcp';
    for (const text of [README_MCP, SKILL]) expect(text).toContain(line);
    const root = resolve(import.meta.dir, "../../..");
    const command = line.split(" -- ")[1] ?? "";
    const request = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const child = Bun.spawn(["sh", "-c", command], { cwd: root, stdin: new Blob([`${request}\n`]) });
    expect(JSON.parse(await new Response(child.stdout).text())).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {},
    });
  }, 20_000);

  test("the printed configuration works from the folder a client starts it in", async () => {
    const child = Bun.spawn(
      [process.execPath, resolve(import.meta.dir, "../src/cli.ts"), "mcp", "--print-config"].concat([
        ...["--secrets-file", "secrets.json", "--output-dir=out", "--allow", "https://a.test"],
      ]),
      { cwd: dir, env: { ...process.env, PWD: dir } },
    );
    const { args } = JSON.parse(await new Response(child.stdout).text()).mcpServers.belljar;
    const [, secrets, output] = args.slice(args.indexOf("mcp") + 1) as string[];
    expect(secrets).toMatch(/^\/.*\/secrets\.json$/);
    expect(output).toMatch(/^--output-dir=\/.*\/out$/);
  });

  test("the skill names every tool", async () => {
    const model = { id: "m", complete: async () => ({ text: "" }) };
    const h = harness({ model: model as never, env: {} });
    const unnamed = h.handler.toolNames.filter((name) => !SKILL.includes(`\`${name}\``));
    expect(unnamed).toEqual([]);
    // And none that is not there.
    const named = new Set(SKILL.match(/\bbrowser_[a-z_]+/g));
    expect([...named].filter((name) => !h.handler.toolNames.includes(name))).toEqual([]);
    await h.handler.close();
  });
});

describe("a shell command explains itself", () => {
  test("in its own words, and shortly", async () => {
    const { out: all } = await run(["browse", "--help"]);
    expect(all.length).toBeLessThan(3_500);
    const verbs = [...all.matchAll(/^ {2}([a-z-]+) +[A-Z]/gm)].map(([, verb]) => verb ?? "");
    expect(verbs.length).toBeGreaterThan(35);
    for (const verb of verbs) {
      const { code, out } = await run(["browse", verb, "--help"]);
      expect([verb, code, out.startsWith(`belljar browse ${verb}`)]).toEqual([verb, 0, true]);
    }
    expect((await run(["browse", "get"])).out).toStartWith(
      'belljar browse has no command "get". It has open,',
    );
    const { out } = await run(["browse", "fill", "--nmae", "x"]);
    expect(out).toBe(`Unknown option '--nmae'. "belljar browse fill --help" lists its options`);
  });
});
