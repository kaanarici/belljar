// SPDX-License-Identifier: Apache-2.0
// Runs every sample of the guides against the practice shop, and compares what it prints with what the guide says.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createAgent } from "@belljar/sdk";
import ts from "typescript";
import { startShop } from "../examples/shop.ts";
import { difference, type Sample, samplesIn } from "./samples.ts";

const root = resolve(import.meta.dir, "..");
const GUIDES = [
  "README.md",
  "docs/STEPS.md",
  "docs/SESSIONS.md",
  "docs/LOGINS.md",
  "docs/AGENT-TOOLS.md",
  "docs/RECORDINGS.md",
  "sdks/python/README.md",
  "sdks/go/README.md",
];
/** Lines that set a machine up, or start a program that is not ours. */
const SETUP =
  /^(?:git clone|bun (?:install|add|run pack)|bunx |ollama |claude |codex |sha256sum|mkdir|pip |go get|\(cd |chmod )/;
/** Part C of the API: one object for a model. Its samples are true once this is. */
const hasAgentObject =
  "extract" in createAgent({} as never, { id: "none", complete: async () => "" } as never);

const shop = startShop();
/** What the first command opens. Its page is written as the real one is. */
const news = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: () =>
    new Response(
      `<!doctype html><title>Hacker News</title><a href="/"><img alt="" style="width:18px;height:18px"></a> <b><a href="/news">Hacker News</a></b>
       <div><a href="/newest">new</a></div><div><a href="/front">past</a></div><p>1. <a href="/item">A story</a></p>`,
      { headers: { "content-type": "text/html" } },
    ),
});
/** Stands in for the reader's model: knows the page it is sent, and says what a good model would. */
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const { messages } = (await request.json()) as { messages: { role: string; content: string }[] };
    const [system = "", asked = ""] = [
      messages[0]?.content,
      messages.findLast(({ role }) => role === "user")?.content,
    ];
    const ref = /"ref":"(@e\d+)","role":"link","name":"Order"/.exec(asked)?.[1];
    const click = { op: "click", ref };
    const isThere = /^URL: \S+\/order$/m.test(asked);
    const reply = /extract data/.test(system)
      ? { data: { price: Number(/Desk lamp[^$]*\$(\d+)/.exec(asked)?.[1]) } }
      : /list the page elements/.test(system)
        ? { candidates: [click] }
        : /^Goal:/m.test(asked)
          ? isThere
            ? { done: true, summary: "The order page is open" }
            : { action: click }
          : click;
    return Response.json({
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(reply) } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  },
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const server = createServer().listen(0, "127.0.0.1", () => {
      const address = server.address();
      server.close(() => resolve(typeof address === "object" ? (address?.port ?? 0) : 0));
    });
  });

let dir = "";
let bin = "";
let port = 0;
/** The addresses of the guides, and who answers there now. */
const places = (): [string, string][] => [
  ["https://news.ycombinator.com", news.url.origin],
  ["http://127.0.0.1:4000", shop.url.origin],
  ["http://localhost:11434", model.url.origin],
  ["127.0.0.1:8790", `127.0.0.1:${port}`],
];
const here = (text: string) => places().reduce((all, [from, to]) => all.replaceAll(from, to), text);

const read = (guide: string) => samplesIn(guide, readFileSync(join(root, guide), "utf8"));
const samples = GUIDES.flatMap(read);
const firstOf = (language: string, from: string) =>
  read(from).find((sample) => sample.language === language)?.code ?? "";
/** The first sample of a language is whole. Others go below its line that opens the session. */
const upTo = (code: string, opening: RegExp) => {
  const lines = code.split("\n");
  return lines.slice(0, lines.findIndex((line) => opening.test(line)) + 1).join("\n");
};
const START = {
  ts: () => upTo(firstOf("ts", "README.md"), /browser\.open\(/),
  python: () => upTo(firstOf("python", "sdks/python/README.md"), /browser\.open\(/),
  go: () => upTo(firstOf("go", "sdks/go/README.md"), /defer session\.Close\(/),
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "belljar-samples-"));
  port = await freePort();
  // A file in the clone finds these in its node_modules.
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: join(root, "tsconfig.json") }));
  mkdirSync(join(dir, "node_modules"));
  Bun.spawnSync([
    "ln",
    "-s",
    join(root, "node_modules/playwright-core"),
    join(dir, "node_modules/playwright-core"),
  ]);
  bin = join(dir, "bin");
  mkdirSync(bin);
  const cli = `exec "${process.execPath}" "${join(root, "packages/cli/src/cli.ts")}" "$@"`;
  writeFileSync(join(bin, "belljar"), `#!/bin/sh\n${cli}\n`);
  chmodSync(join(bin, "belljar"), 0o755);
  writeFileSync(
    join(dir, "go.mod"),
    `module sample\n\ngo 1.22\n\nrequire github.com/kaanarici/belljar/sdks/go v0.0.0\n\nreplace github.com/kaanarici/belljar/sdks/go => ${join(root, "sdks/go")}\n`,
  );
});
afterAll(async () => {
  for (const server of [shop, news, model]) server.stop(true);
  Bun.spawnSync([join(bin, "belljar"), "daemon", "stop"], { env: env("shell") });
  rmSync(dir, { recursive: true, force: true });
});

const env = (home: string) => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("BELLJAR_"))),
  ...{ PW: "correct horse 9", APP_PASSWORD: "correct horse 9", BELLJAR_HOME: join(dir, home) },
  ...{
    BELLJAR_DAEMON_PORT: `${port}`,
    BELLJAR_DAEMON_IDLE_MS: "1500",
    PYTHONPATH: join(root, "sdks/python/src"),
  },
  ...{ PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, GOFLAGS: "-mod=mod", GOPROXY: "off" },
});

/** Signs in on the live page behind a link, as a person does who was sent it. */
async function signIn(link: URL) {
  const authorization = `Bearer ${new URLSearchParams(link.hash.slice(1)).get("token")}`;
  const events = [
    { type: "type", text: "ada" },
    { type: "key", key: "Tab" },
    { type: "type", text: "correct horse 9" },
    { type: "key", key: "Enter" },
  ];
  for (const event of events) {
    const { status } = await fetch(`${link.origin}${link.pathname}/input`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    expect(status).toBe(200);
  }
  await Bun.sleep(500);
}

/** Runs a program to its end. Does what it asks of a person, and presses Enter. */
async function run(command: string[], home: string, cwd: string, more: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd,
    env: { ...env(home), ...more },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let out = "";
  const reading = (async () => {
    for await (const chunk of child.stdout) {
      const wasAsked = /press Enter/.test(out);
      out += new TextDecoder().decode(chunk);
      if (!wasAsked && /press Enter/.test(out)) {
        const [, link] = /Sign in at (\S+)/.exec(out) ?? [];
        if (link) await signIn(new URL(link));
        child.stdin.write("\n");
        child.stdin.end();
      }
    }
  })();
  const [err, code] = await Promise.all([new Response(child.stderr).text(), child.exited, reading]);
  return { out, err, code };
}

/** A server that keeps what a closed session leaves, for the samples that read it. */
async function server(home: string) {
  const [at, store] = [await freePort(), join(dir, "store")];
  const args = ["daemon", "--port", `${at}`, "--allow-loopback-egress", "--artifact-store-dir", store];
  const child = Bun.spawn([join(bin, "belljar"), ...args], {
    env: { ...env(home), BELLJAR_API_KEY: "dev-secret" },
    ...{ stdout: "ignore", stderr: "ignore" },
  });
  const endpoint = `http://127.0.0.1:${at}`;
  while (!(await fetch(`${endpoint}/v1/health`).catch(() => undefined))?.ok) await Bun.sleep(50);
  const stop = async () => {
    child.kill();
    await child.exited;
  };
  return { env: { BELLJAR_ENDPOINT: endpoint, BELLJAR_API_KEY: "dev-secret" }, [Symbol.asyncDispose]: stop };
}

/** What to run for a sample, written into the folder where it runs. */
function commandOf({ language, code }: Sample, cwd: string): string[] {
  const save = (name: string, text: string) => {
    writeFileSync(join(cwd, name), here(text));
    return name;
  };
  if (language === "ts") {
    const isWhole = code.includes("createBrowser(");
    return [process.execPath, save("sample.ts", isWhole ? code : `${START.ts()}\n${code}`)];
  }
  if (language === "python") {
    const isWhole = code.includes("create_browser(");
    const text = isWhole ? code : `${START.python()}\n${code}\nbrowser.close()\n`;
    return ["python3", "-B", save("sample.py", text)];
  }
  if (language === "go") {
    // Go wants every import used, and its imports in one place.
    const [, start = ""] = START.go().split(/^\)$/m);
    const used = ["context", "errors", "fmt", "log", "os"].map((name) => `"${name}"`).join("\n");
    const imports = `package main\nimport (\n${used}\nbelljar "github.com/kaanarici/belljar/sdks/go"\n)\n`;
    const uses = "var _, _, _, _ = fmt.Sprint, log.Print, os.Getenv, errors.New\n";
    const whole = code.includes("package main") ? code : `${imports}${uses}${start}\n${code}\n}\n`;
    return ["go", "run", save("main.go", whole)];
  }
  save("first.ts", firstOf("ts", "README.md"));
  save(
    "secrets.json",
    '{ "secrets": [{ "name": "pw", "env": "PW", "allowedOrigins": ["http://127.0.0.1:4000"] }] }',
  );
  chmodSync(join(cwd, "secrets.json"), 0o600);
  const ready = `until curl -sf http://127.0.0.1:${port}/v1/health > /dev/null; do sleep 0.1; done`;
  const lines = code
    .replaceAll("bun run belljar", "belljar")
    .split("\n")
    .filter((line) => !SETUP.test(line))
    // A reader sees when a server is up. It ends with the script, by $! because dash has no jobs in $(jobs -p).
    .map((line) => (/ &(?: |$)/.test(line) ? `${line}\n${ready}` : line));
  return ["sh", "-e", save("sample.sh", `trap 'kill $! 2> /dev/null || true' EXIT\n${lines.join("\n")}`)];
}

describe("every sample prints what its guide says", () => {
  for (const sample of samples) {
    const { name, language, code, prints } = sample;
    const isOnlySetup = code.split("\n").every((line) => !line || line.startsWith("#") || SETUP.test(line));
    if (language === "bash" && isOnlySetup) continue;
    // It has to fail as long as the object is not there, so nobody can forget it.
    const kind = code.includes("agent.") && !hasAgentObject ? test.failing : test;
    kind(
      name,
      async () => {
        expect(prints.length, `${name} says nothing about what it prints`).toBeGreaterThan(0);
        const cwd = mkdtempSync(join(dir, `${language}-`));
        for (const link of ["tsconfig.json", "go.mod"])
          writeFileSync(join(cwd, link), readFileSync(join(dir, link), "utf8"));
        const home = language === "bash" ? "shell" : `home-${name.replace(/\W/g, "-")}`;
        await using store = code.includes("leaseId") ? await server(home) : undefined;
        const { out, err, code: ended } = await run(commandOf(sample, cwd), home, cwd, store?.env);
        expect(difference(prints.map(here), out), `${name}\n${err}`).toBeUndefined();
        expect([ended, language === "bash" ? "" : err]).toEqual([0, ""]);
      },
      60_000,
    );
  }
});

test("every TypeScript sample compiles", () => {
  const more = ["skills/belljar/SKILL.md", "docs/STEALTH.md"].flatMap(read);
  const sources = new Map<string, string>();
  for (const { name, language, code } of [...samples, ...more]) {
    if (language !== "ts" || (code.includes("agent.") && !hasAgentObject)) continue;
    const isChecked = samples.some((sample) => sample.name === name);
    // Those of the skill go on from each other. Only one with its imports is whole.
    if (!isChecked && !code.includes('from "@belljar/sdk"')) continue;
    const whole = !isChecked || code.includes("createBrowser(") ? code : `${START.ts()}\n${code}`;
    sources.set(join(root, `${name.replace(/\W/g, "-")}.sample.ts`), whole);
  }
  expect(sources.size).toBeGreaterThan(15);
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const compilerOptions = { ...options, noEmit: true, noUnusedLocals: false, incremental: false };
  const host = ts.createCompilerHost(compilerOptions);
  const { readFile, fileExists } = host;
  host.readFile = (path) => sources.get(path) ?? readFile(path);
  host.fileExists = (path) => sources.has(path) || fileExists(path);
  const program = ts.createProgram([...sources.keys()], compilerOptions, host);
  const problems = [...sources.keys()].flatMap((path) =>
    ts
      .getPreEmitDiagnostics(program, program.getSourceFile(path))
      .map(
        ({ messageText }) =>
          `${path.slice(root.length + 1)} ${ts.flattenDiagnosticMessageText(messageText, " ")}`,
      ),
  );
  expect(problems).toEqual([]);
}, 60_000);

test("the guides that are checked have samples, and none is left out without a word", () => {
  for (const guide of GUIDES) expect([guide, read(guide).length > 0]).toEqual([guide, true]);
  expect(samples.filter(({ language }) => language === "ts").length).toBeGreaterThan(15);
});
