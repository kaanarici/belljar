// SPDX-License-Identifier: Apache-2.0
// What a developer gets wrong in the first hour, made in every client on the same page: each says what happened and
// what to do next in its own language, and none goes on as if it had worked.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createMcpHandler } from "@belljar/cli";
import { startDaemon } from "@belljar/daemon";
import { type ActionStep, type BelljarBrowser, createBrowser, EgressRefusedError } from "@belljar/sdk";

const ROOT = resolve(import.meta.dir, "../..");
const KEY = "belljar_sk_mistakes_0123456789abcdef";
const PAGE = (other: string) => `<!doctype html><meta charset="utf-8"><title>Order</title>
<form action="/sent"><label>Name <input name="n"></label><button>Send</button></form>
<button>Twin</button><button>Twin</button>
<a href="${other}/x">Elsewhere</a>
<a href="/terms" target="_blank">Terms</a>
<button onclick="window.open('/help')">Help</button>
<button onclick="sessionStorage.quiet = 1">Quiet</button>
<button onclick="this.after('booked')">Book now</button>
<button onclick="this.after('off')">İPTAL</button><button onclick="this.after('in')">Café</button>
<button onclick="for(;;){}">Stuck</button>`;

/** One step for each mistake, as JSON, which is how all clients take steps. */
const STEPS = {
  missing: { op: "click", target: { role: "button", name: "Sent" }, timeoutMs: 100 },
  twins: { op: "click", target: { name: "Twin" } },
  word: { op: "click", target: "Send", timeoutMs: 100 },
  blocked: { op: "click", target: { name: "Elsewhere" } },
  field: { op: "eval", expression: "1" },
  quiet: { op: "click", target: { name: "Quiet" } },
  terms: { op: "click", target: { name: "Terms" } },
  help: { op: "click", target: { name: "Help" } },
  // "Book now" has these letters, but not this word.
  part: { op: "click", target: { name: "OK" }, timeoutMs: 100 },
  dotted: { op: "click", target: { name: "iptal" } },
  accented: { op: "click", target: { name: "Cafe\u0301" } },
  button: { op: "fill", target: { name: "Send" }, value: "Ada" },
  alias: { op: "press", key: "Return", target: { name: "Name" } },
  key: { op: "press", key: "Retrun" },
  bare: { op: "goto", url: "example.org" },
  // An image that never comes, and a page that never does.
  get half() {
    return { op: "goto", url: `${site.url.origin}/half`, timeoutMs: 1_500 };
  },
  get never() {
    return { op: "goto", url: `${site.url.origin}/never`, timeoutMs: 1_500 };
  },
  // Whatever comes next has to work again.
  stuck: { op: "click", target: { name: "Stuck" }, timeoutMs: 3_000 },
  paused: { op: "click", target: { name: "Send" } },
} as const;
type Mistake = keyof typeof STEPS;

/** What a client told about one step: its error, or the receipt it returned. */
interface Told {
  readonly error?: string;
  readonly reason?: string;
  /** The error brought the receipt along. */
  readonly hasReceipt?: boolean;
  readonly effect?: string;
  readonly openedUrl?: string;
}
type Answers = Record<Mistake | "elsewhere" | "gone" | "nowhere" | "tolerated", Told>;
/** Mistyped. DNS never knows a name that ends so. */
const NOWHERE = "https://examplle.invalid";

let site: ReturnType<typeof Bun.serve>;
let other: ReturnType<typeof Bun.serve>;
let daemon: ReturnType<typeof startDaemon>;
let tmp: string;
/** Where no server is any more. */
let gone: string;
const sent: string[] = [];

beforeAll(async () => {
  const stopped = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  gone = stopped.url.origin;
  await stopped.stop(true);
  tmp = mkdtempSync(join(tmpdir(), "bj-mistakes-"));
  const html = (body: string) => new Response(body, { headers: { "content-type": "text/html" } });
  other = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => html("<h1>other</h1>") });
  site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (pathname === "/never") return new Promise<Response>(() => {});
      if (pathname === "/half") return html('<title>Half</title><h1>Half</h1><img src="/never">');
      if (pathname === "/sent") sent.push(search);
      return html(
        pathname === "/" ? PAGE(other.url.origin) : `<title>${pathname}</title><h1>${pathname}</h1>`,
      );
    },
  });
  daemon = startDaemon({
    nodeId: "mistakes",
    hostname: "127.0.0.1",
    port: 0,
    apiKeys: [
      {
        keyId: "k",
        principalId: "p",
        key: KEY,
        capabilityCeiling: "full",
        maxTtlMs: 600_000,
        allowAnyLoopback: true,
      },
    ],
    local: { warmPoolSize: 0, maxConcurrent: 1 },
  });
});
afterAll(async () => {
  await daemon?.close();
  await Promise.all([site?.stop(true), other?.stop(true)]);
  rmSync(tmp, { recursive: true, force: true });
});

const env = () => {
  const own = Object.entries(process.env).filter(([name]) => !name.startsWith("BELLJAR_"));
  return {
    ...(Object.fromEntries(own) as Record<string, string>),
    BELLJAR_ENDPOINT: daemon.origin,
    BELLJAR_API_KEY: KEY,
    BELLJAR_RUNTIME_DIR: join(tmp, "run"),
    SITE: site.url.origin,
    GONE: gone,
    NOWHERE,
    OTHER: `${other.url.origin}/x`,
    STEPS: JSON.stringify(STEPS),
  };
};
async function run(cmd: string[], cwd: string) {
  const child = Bun.spawn(cmd, { cwd, env: env(), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code };
}
async function runScript(cmd: string[], cwd: string): Promise<Answers> {
  const { out, err, code } = await run(cmd, cwd);
  if (code !== 0) throw new Error(`${cmd[0]} ended with ${code}: ${err || out}`);
  return JSON.parse(out);
}

/** What every client has to say about each mistake, and how it words what to do. */
function check(
  told: Answers,
  say: { name: string; look: string; allow: string; takeBack: string; hasReceipts?: boolean },
) {
  const { hasReceipts = true } = say;
  const mistakes: [keyof Answers, string, string[]][] = [
    [
      "missing",
      "target_not_found",
      ['There is no button "Sent" on the page; there is button "Send"', say.look],
    ],
    ["twins", "ambiguous_ref", ['2 controls fit "Twin": button "Twin" @e', ', button "Twin" @e', say.look]],
    ["part", "target_not_found", ['There is no control named "OK"', say.look]],
    ["button", "not_a_text_field", ["That is a button, not a text field"]],
    ["key", "unknown_key", ['Unknown key "Retrun"', "Escape", "Enter"]],
    ["bare", "invalid_url", ['"example.org" is not a full address. Did you mean https://example.org?']],
    ["never", "timed_out", ["/never did not load: navigation timed out after 1.5 s"]],
    [
      "stuck",
      "page_not_responding",
      ["The page is not responding", "The click was sent, so it may have worked"],
    ],
    ["word", "target_not_found", ["Nothing on the page matches the CSS selector Send", say.name]],
    ["blocked", "ssrf_private_ip_blocked", ["not in this session's allow list", say.allow]],
    ["elsewhere", "ssrf_private_ip_blocked", ["not in this session's allow list", say.allow]],
    ["gone", "navigation_failed", [`${gone} did not load`]],
    [
      "nowhere",
      "navigation_failed",
      ["did not load: DNS found no address for examplle.invalid", "Check the spelling"],
    ],
    ["field", "invalid_step", ['eval has no field "expression"; it takes "fn"']],
    ["paused", "controller_busy", [say.takeBack]],
  ];
  expect(told.nowhere.error).not.toContain("refused");
  for (const [mistake, reason, words] of mistakes) {
    const { error, ...rest } = told[mistake];
    for (const part of words) expect(`${mistake}: ${error}`).toContain(part);
    expect([mistake, rest]).toEqual([mistake, hasReceipts ? { reason, hasReceipt: true } : { reason }]);
  }
  // It was sent, and may have worked: no error, but nobody can take it for a success either.
  expect(told.quiet).toEqual({ effect: "unverifiable" });
  for (const right of ["dotted", "accented", "alias", "half"] as const)
    expect([right, told[right]]).toEqual([right, { effect: "confirmed" }]);
  expect(told.terms).toEqual({ effect: "confirmed", openedUrl: `${site.url.origin}/terms` });
  expect(told.help).toEqual({ effect: "confirmed", openedUrl: `${site.url.origin}/help` });
}

async function inTypeScript(browser: BelljarBrowser): Promise<Answers> {
  await using _browser = browser;
  await using session = await browser.open({ allow: [site.url.origin, gone, NOWHERE], ttlMs: 60_000 });
  const told: Partial<Answers> = {};
  const tell = async (
    name: keyof Answers,
    work: () => Promise<{ effect?: string; openedTab?: { url: string } }>,
  ) => {
    try {
      const { effect, openedTab } = await work();
      told[name] = { effect, openedUrl: openedTab?.url };
    } catch (error) {
      const { message, reason, receipt } = error as { message: string; reason: string; receipt?: object };
      told[name] = { error: message, reason, hasReceipt: receipt !== undefined };
    }
  };
  for (const [name, step] of Object.entries(STEPS)) {
    await session.goto(site.url.href);
    if (name === "paused") await session.handoff().pause();
    await tell(name as Mistake, () => session.act(step as unknown as ActionStep));
  }
  await session.handoff().resume();
  await tell("elsewhere", async () => void (await session.goto(`${other.url.origin}/x`)) as never);
  await tell("gone", async () => void (await session.goto(gone)) as never);
  await tell("nowhere", async () => void (await session.goto(NOWHERE)) as never);
  await tell("tolerated", () => session.act(STEPS.missing, { throwOnRefusal: false }));
  return told as Answers;
}
const TYPESCRIPT = {
  name: 'target: { name: "Send" }',
  look: "session.snapshot() shows",
  get allow() {
    return `allow: ["${other.url.origin}", ...]`;
  },
  takeBack: "session.handoff().resume()",
};

test("TypeScript, with a browser of its own", async () => {
  const told = await inTypeScript(createBrowser({ warmPoolSize: 0, maxConcurrent: 1 }));
  check(told, TYPESCRIPT);
  expect(told.tolerated).toEqual({ effect: "refused" });
}, 60_000);

test("TypeScript, on a server", async () => {
  const told = await inTypeScript(createBrowser({ endpoint: daemon.origin, apiKey: KEY }));
  check(told, TYPESCRIPT);
  expect(told.tolerated).toEqual({ effect: "refused" });
}, 60_000);

test("a name that DNS does not know, behind a link, in a new tab and without a browser", async () => {
  const servers = { local: {}, remote: { endpoint: daemon.origin, apiKey: KEY } };
  for (const [where, server] of Object.entries(servers)) {
    await using browser = createBrowser(server);
    await using session = await browser.open({ allow: [site.url.origin, NOWHERE] });
    await session.goto(site.url.href);
    const link = `Object.assign(document.createElement("a"), { href: "${NOWHERE}/x", textContent: "Nowhere" })`;
    await session.act({ op: "eval", fn: `() => void document.body.append(${link})` });
    const ways = {
      link: () => session.act({ op: "click", target: { name: "Nowhere" } }),
      tab: () => session.newTab(NOWHERE),
      fetch: () => browser.fetch(NOWHERE, { allowedOrigins: [NOWHERE] }),
    };
    for (const [way, go] of Object.entries(ways)) {
      const error: Error = await go().then(
        () => new Error("it went there"),
        (error) => error,
      );
      expect([where, way, error instanceof EgressRefusedError]).toEqual([where, way, false]);
      expect(`${where} ${way}: ${error.message}`).toContain("DNS found no address for examplle.invalid");
      expect(`${where} ${way}: ${error.message}`).not.toContain("refused");
    }
    expect(await session.tabs()).toHaveLength(1);
  }
}, 60_000);

const PYTHON = `
import json, os
from belljar import ActionRefusalError, EgressRefusedError, create_browser
told = {}
def tell(name, work):
    try:
        receipt = work()
        told[name] = {"effect": receipt.get("effect")}
        if receipt.get("openedTab"): told[name]["openedUrl"] = receipt["openedTab"]["url"]
    except ActionRefusalError as error:
        assert isinstance(error, EgressRefusedError) == (name in ("blocked", "elsewhere")), (name, error)
        told[name] = {"error": str(error), "reason": error.reason, "hasReceipt": bool(error.receipt)}
with create_browser() as browser, browser.open(allow=[os.environ[one] for one in ("SITE", "GONE", "NOWHERE")]) as session:
    for name, step in json.loads(os.environ["STEPS"]).items():
        session.goto(os.environ["SITE"])
        if name == "paused": session.pause_handoff()
        tell(name, lambda: session.act(step))
    session.resume_handoff()
    tell("elsewhere", lambda: session.goto(os.environ["OTHER"]))
    tell("gone", lambda: session.goto(os.environ["GONE"]))
    tell("nowhere", lambda: session.goto(os.environ["NOWHERE"]))
    tell("tolerated", lambda: session.act(json.loads(os.environ["STEPS"])["missing"], options={"throwOnRefusal": False}))
print(json.dumps(told))
`;
test("Python", async () => {
  writeFileSync(
    join(tmp, "mistakes.py"),
    `import sys; sys.path.insert(0, ${JSON.stringify(join(ROOT, "sdks/python/src"))})\n${PYTHON}`,
  );
  const told = await runScript(["python3", "-B", "mistakes.py"], tmp);
  check(told, {
    name: '"target": {"name": "Send"}',
    look: "session.snapshot() shows",
    allow: `allow=["${other.url.origin}", ...]`,
    takeBack: "session.resume_handoff()",
  });
  expect(told.tolerated).toEqual({ effect: "refused" });
}, 60_000);

const GO = `package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func must(err error) {
	if err != nil {
		log.Fatal(err)
	}
}

func main() {
	ctx, site := context.Background(), os.Getenv("SITE")
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()
	session, err := browser.Open(ctx, belljar.OpenOptions{Allow: []string{site, os.Getenv("GONE"), os.Getenv("NOWHERE")}})
	must(err)
	defer session.Close(ctx, "")
	told := map[string]map[string]any{}
	tell := func(name string, receipt map[string]any, err error) {
		var refused *belljar.ActionRefusalError
		if errors.As(err, &refused) {
			told[name] = map[string]any{"error": err.Error(), "reason": refused.Reason, "hasReceipt": refused.Receipt != nil}
			return
		}
		must(err)
		told[name] = map[string]any{"effect": receipt["effect"]}
		if tab, ok := receipt["openedTab"].(map[string]any); ok {
			told[name]["openedUrl"] = tab["url"]
		}
	}
	var steps map[string]map[string]any
	must(json.Unmarshal([]byte(os.Getenv("STEPS")), &steps))
	for name, step := range steps {
		_, err := session.Goto(ctx, site, nil)
		must(err)
		if name == "paused" {
			_, err = session.PauseHandoff(ctx, "")
			must(err)
		}
		receipt, err := session.Act(ctx, step, nil)
		tell(name, receipt, err)
		if name == "paused" {
			_, err = session.ResumeHandoff(ctx, belljar.HandoffResumeOptions{})
			must(err)
		}
	}
	_, err = session.Goto(ctx, os.Getenv("OTHER"), nil)
	tell("elsewhere", nil, err)
	_, err = session.Goto(ctx, os.Getenv("GONE"), nil)
	tell("gone", nil, err)
	_, err = session.Goto(ctx, os.Getenv("NOWHERE"), nil)
	tell("nowhere", nil, err)
	receipt, err := session.Act(ctx, steps["missing"], map[string]any{"throwOnRefusal": false})
	tell("tolerated", receipt, err)
	out, err := json.Marshal(told)
	must(err)
	fmt.Println(string(out))
}
`;
test.skipIf(!Bun.which("go"))(
  "Go",
  async () => {
    const dir = join(tmp, "go");
    mkdirSync(dir);
    cpSync(join(ROOT, "sdks/go"), join(tmp, "go-sdk"), { recursive: true });
    const path = "github.com/kaanarici/belljar/sdks/go";
    writeFileSync(join(dir, "main.go"), GO);
    writeFileSync(
      join(dir, "go.mod"),
      `module t\n\ngo 1.22\n\nrequire ${path} v0.0.0\nreplace ${path} => ../go-sdk\n`,
    );
    const built = await run(["go", "build", "-o", "t", "."], dir);
    expect(built.err).toBe("");
    const told = await runScript([join(dir, "t")], dir);
    check(told, {
      name: '"target": map[string]any{"name": "Send"}',
      look: "Snapshot shows",
      allow: `Allow: []string{"${other.url.origin}", ...}`,
      takeBack: "ResumeHandoff",
    });
    expect(told.tolerated).toEqual({ effect: "refused" });
  },
  90_000,
);

const CLI = join(ROOT, "packages/cli/src/cli.ts");
const browse = (...args: string[]) => run([process.execPath, CLI, "browse", ...args], ROOT);

test("the command line", async () => {
  const { origin } = site.url;
  const open = await browse("open", origin, "--allow", origin, "--allow", gone, "--allow", NOWHERE);
  expect([open.err, open.code]).toEqual(["", 0]);
  try {
    // Straight after opening, without a snapshot, by what the page calls them.
    expect((await browse("fill", "--name", "Name", "Ada")).out).toStartWith(
      'Filled "Name" (effect=confirmed',
    );
    const click = await browse("click", "--role", "button", "--name", "Send");
    expect([click.out.split(" (")[0], click.code]).toEqual(['Clicked button "Send"', 0]);
    expect(sent.at(-1)).toBe("?n=Ada");

    const asJson = Object.entries(STEPS).map(([name, step]) => [name, ["act", JSON.stringify(step)]]);
    const args: Record<Mistake, string[]> = {
      ...(Object.fromEntries(asJson) as Record<Mistake, string[]>),
      twins: ["click", "--name", "Twin"],
      blocked: ["click", "--name", "Elsewhere"],
      quiet: ["click", "--name", "Quiet"],
      terms: ["click", "--name", "Terms"],
      help: ["click", "--name", "Help"],
      paused: ["click", "--name", "Send"],
    };
    const told: Partial<Answers> = {};
    const tell = async (name: keyof Answers, ...args: string[]) => {
      const { out, code } = await browse(...args, "--json");
      const { error, code: reason, receipt = {} } = JSON.parse(out);
      expect([name, code]).toEqual([name, error ? 1 : 0]);
      told[name] = error ? { error, reason } : { effect: receipt.effect, openedUrl: receipt.openedTab?.url };
    };
    for (const [name, given] of Object.entries(args)) {
      expect((await browse("goto", origin)).code).toBe(0);
      if (name === "paused") await browse("handoff");
      await tell(name as Mistake, ...given);
    }
    await browse("resume");
    await tell("elsewhere", "goto", `${other.url.origin}/x`);
    await tell("gone", "goto", gone);
    await tell("nowhere", "goto", NOWHERE);
    check(told as Answers, {
      name: '--name "Send"',
      look: '"belljar browse snapshot" shows',
      allow: `--allow ${other.url.origin} --replace`,
      takeBack: '"belljar browse resume"',
      hasReceipts: false,
    });

    await browse("goto", origin);
    expect((await browse("click", "--name", "Quiet")).out).toContain("Nobody can say whether it worked");
    expect((await browse("click", "--name", "Terms")).out).toMatch(
      /Opened a tab: \S+\/terms \(belljar browse tabs switch \w+\)/,
    );
    // What was asked for is what is printed.
    expect((await browse("act", '{"op":"extract","selector":"form button"}')).out).toBe("Send\n");
    expect((await browse("act", '{"op":"eval","fn":"() => document.title"}')).out).toBe("Order\n");
    expect((await browse("act", '{"op":"eval","fn":"() => ({ a: [1] })"}')).out).toBe(
      '{\n  "a": [\n    1\n  ]\n}\n',
    );
  } finally {
    await browse("close");
  }
}, 120_000);

test("MCP", async () => {
  const mcp = createMcpHandler({
    isRemote: true,
    allowEval: true,
    allowLoopbackEgress: true,
    createBrowser: () => createBrowser({ endpoint: daemon.origin, apiKey: KEY }),
  });
  const call = async (name: string, args: object) => {
    const message = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    const { result } = (await mcp.handle(message)) as {
      result: { isError?: true; content: { text: string }[] };
    };
    return { isError: result.isError === true, said: JSON.parse(result.content[0]?.text ?? "{}") };
  };
  try {
    const { sessionId } = (await call("browser_open", { url: site.url.href, allow: [site.url.origin] })).said;
    const act = (...steps: object[]) => call("browser_act", { sessionId, steps });
    const order = await act(
      { op: "fill", target: { name: "Name" }, value: "Grace" },
      { op: "click", target: { role: "button", name: "Send" } },
    );
    expect(order.isError).toBe(false);
    expect(sent.at(-1)).toBe("?n=Grace");

    const told: Partial<Answers> = {};
    for (const [name, step] of Object.entries(STEPS)) {
      await call("browser_act", { sessionId, gotoUrl: site.url.href });
      if (name === "paused") await call("browser_yield", { sessionId });
      const { isError, said } = await act(step);
      const [done = {}] = said.steps ?? [];
      // Fields that are wrong are found before the session hears of them.
      const { message = done.error ?? said.detail, code = done.refusalReason ?? said.refusalReason } =
        said.error ?? {};
      const hint = done.hint ?? said.hint;
      const reason = code === "invalid_arguments" ? "invalid_step" : code;
      const isDoubt = done.effect === "unverifiable" && name !== "stuck";
      expect([name, isError]).toEqual([name, message !== undefined && !isDoubt]);
      told[name as Mistake] = isError
        ? { error: `${message}. ${hint}`, reason }
        : { effect: done.effect, openedUrl: done.openedTab?.url };
    }
    // Over MCP only the person can end the pause, so the rest is up to a new session.
    await call("browser_close", { sessionId });
    const opening = async (url: string, allow: string) => {
      const { isError, said } = await call("browser_open", { url, allow: [allow] });
      expect(isError).toBe(true);
      return { error: said.error.message, reason: said.error.code };
    };
    const elsewhere = await opening(`${other.url.origin}/x`, site.url.origin);
    const nowhere = await opening(NOWHERE, NOWHERE);
    check({ ...told, elsewhere, gone: await opening(gone, gone), nowhere } as Answers, {
      name: '"target": { "name": "Send" }',
      look: "browser_snapshot shows",
      allow: `browser_open with "${other.url.origin}" in "allow"`,
      takeBack: "browser_yield",
      hasReceipts: false,
    });
  } finally {
    await mcp.close();
  }
}, 90_000);
