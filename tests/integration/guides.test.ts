// SPDX-License-Identifier: Apache-2.0
// The guides, followed literally: only the site and the model server are swapped for local ones.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startClients } from "./clients.ts";

const root = resolve(import.meta.dir, "../..");
const page = (body: string, headers: Record<string, string> = {}) =>
  new Response(`<!doctype html><title>News</title>${body}`, {
    headers: { "content-type": "text/html", ...headers },
  });
let uploads: string[] = [];
let passwords: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { pathname } = new URL(req.url);
    if (pathname === "/login" && req.method === "POST") {
      const user = new URLSearchParams(await req.text()).get("user") ?? "";
      if (user.startsWith("pw:")) passwords.push(user);
      return new Response(null, {
        status: 303,
        headers: { location: "/", "set-cookie": `user=${user}; Max-Age=3600; HttpOnly` },
      });
    }
    if (pathname === "/login")
      return page('<form method="post"><input name="user" autofocus><button>Go</button></form>');
    if (pathname === "/file" && req.method === "POST") {
      const file = (await req.formData()).get("file") as File;
      uploads.push(`${file.name}:${await file.text()}`);
      return page("<h1>Received</h1>");
    }
    if (pathname === "/file")
      return page(
        '<form method="post" enctype="multipart/form-data"><input type="file" name="file"><button>Send</button></form>',
      );
    if (pathname === "/page2") return page("<a>Story A</a><p>Page two</p>");
    const user = /user=([^;]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
    return page(`<p>${user ? `signed in as ${user}` : "signed out"}</p><a href="/page2">More</a>`);
  },
});
/** Stands in for Ollama: picks the element the instruction means, from the page it was sent. */
const model = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const { messages } = (await req.json()) as { messages: { content: string }[] };
    const asked = messages.map((m) => m.content).join("\n");
    const ref = /"ref":"(@e\d+)","role":"link","name":"More"/.exec(asked)?.[1];
    const step = { op: "click", ref };
    const reply = asked.includes('JSON schema for "data"')
      ? { data: { titles: ["Story A"] } }
      : asked.includes("the link to the next page")
        ? { candidates: [step] }
        : step;
    return Response.json({ choices: [{ message: { role: "assistant", content: JSON.stringify(reply) } }] });
  },
});

let dir = "";
let clients: ReturnType<typeof startClients>;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "belljar-guides-"));
  // What a file inside the clone gets: `@belljar/sdk` from the source.
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: join(root, "tsconfig.json") }));
  clients = startClients();
});
afterAll(async () => {
  await clients?.close();
  site.stop(true);
  model.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function sample(heading: string, language: string): string {
  const section =
    readFileSync(join(root, "README.md"), "utf8").split(`### ${heading}\n`)[1]?.split("\n### ")[0] ?? "";
  const code = new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, "m").exec(section)?.[1];
  if (!code) throw new Error(`no ${language} sample under "${heading}"`);
  return code
    .replaceAll("https://news.ycombinator.com", site.url.origin)
    .replaceAll("http://localhost:11434", model.url.origin);
}

test("README: one step in plain language", async () => {
  // `bun run belljar` works in the clone; here it is the same command on the PATH.
  const bin = join(dir, "belljar");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${root}/packages/cli/src/cli.ts" "$@"\n`);
  chmodSync(bin, 0o755);
  const env = { ...process.env, BELLJAR_RUNTIME_DIR: join(dir, "run"), PATH: `${dir}:${process.env.PATH}` };
  const script = sample("One step in plain language", "bash").replaceAll("bun run belljar", "belljar");
  const shell = Bun.spawn(["sh", "-e", "-c", script], { cwd: dir, env, stdout: "pipe", stderr: "pipe" });
  const out = await new Response(shell.stdout).text();
  expect(await new Response(shell.stderr).text()).toBe("");
  expect(await shell.exited).toBe(0);
  expect(out).toContain("More");
  expect(out).toContain("Story A");
  await Bun.spawn([bin, "daemon", "stop"], { cwd: dir, env, stdout: "ignore" }).exited;

  writeFileSync(join(dir, "plain.ts"), sample("One step in plain language", "ts"));
  const run = Bun.spawn([process.execPath, "plain.ts"], { cwd: dir, stdout: "pipe", stderr: "inherit" });
  const printed = await new Response(run.stdout).text();
  expect(printed).toContain("confirmed");
  expect(printed).toContain("Story A");
}, 60_000);

test("README: stay signed in", async () => {
  writeFileSync(join(dir, "signed-in.ts"), sample("Stay signed in", "ts"));
  const start = () =>
    Bun.spawn([process.execPath, "signed-in.ts"], {
      cwd: dir,
      env: { ...process.env, BELLJAR_HOME: join(dir, "home") },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "inherit",
    });
  const first = start();
  let out = "";
  const reading = (async () => {
    for await (const chunk of first.stdout) out += new TextDecoder().decode(chunk);
  })();
  for (let i = 0; i < 400 && !out.includes("press Enter"); i++) await Bun.sleep(25);
  const link = new URL(/Sign in at (\S+)/.exec(out)?.[1] ?? "");
  const authorization = `Bearer ${new URLSearchParams(link.hash.slice(1)).get("token")}`;
  for (const event of [
    { type: "type", text: "ada" },
    { type: "key", key: "Enter" },
  ]) {
    const res = await fetch(`${link.origin}${link.pathname}/input`, {
      method: "POST",
      headers: { authorization, "content-type": "application/json" },
      body: JSON.stringify(event),
    });
    expect(res.status).toBe(200);
  }
  await Bun.sleep(500);
  first.stdin.write("\n");
  first.stdin.end();
  expect(await first.exited).toBe(0);
  await reading;
  expect(out).toContain("signed in as ada");

  const second = start();
  const again = await new Response(second.stdout).text();
  expect(await second.exited).toBe(0);
  expect(again).not.toContain("press Enter");
  expect(again).toContain("signed in as ada");
  expect(existsSync(join(dir, "home/profiles/master.key"))).toBe(true);
}, 60_000);

test("skill: the CLI and MCP can upload, and open without a list allows the page's own site", async () => {
  uploads = [];
  const { origin } = site.url;
  writeFileSync(join(clients.dir, "resume.txt"), "hello");
  const browse = clients.cli("skill");
  expect(await browse("open", `${origin}/file`)).toMatchObject({ code: 0 });
  const path = (await browse("upload", "resume.txt")).out.split("  ")[0];
  const step = JSON.stringify({ op: "upload", target: "input[type=file]", files: [path] });
  expect(await browse("act", step)).toMatchObject({ code: 0 });
  expect(await browse("click", "button")).toMatchObject({ code: 0 });
  expect((await browse("goto", "https://elsewhere.example/")).err).toContain("not");
  await browse("close");

  const call = clients.mcp();
  expect((await call("browser_open", { url: `${origin}/file` })).isError).toBe(true);
  const { sessionId } = (await call("browser_open", { url: `${origin}/file`, allow: [origin] })).data;
  const contentBase64 = Buffer.from("hi").toString("base64");
  const staged = (await call("browser_upload", { sessionId, filename: "note.txt", contentBase64 })).data;
  const steps = [
    { op: "upload", target: "input[type=file]", files: [staged.path] },
    { op: "click", target: "button" },
  ];
  expect((await call("browser_act", { sessionId, steps })).data.ok).toBe(true);
  for (let i = 0; i < 100 && uploads.length < 2; i++) await Bun.sleep(20);
  expect(uploads).toEqual(["resume.txt:hello", "note.txt:hi"]);

  // The SDK without a list reaches nothing.
  const closed = await clients.sdk("local").open({ quietDenyAllWarning: true });
  await expect(closed.goto(origin)).rejects.toMatchObject({ name: "EgressRefusedError" });
  await closed.close();
}, 60_000);

test("skill: a remote session fills a registered secret", async () => {
  passwords = [];
  const { origin } = site.url;
  const session = await clients.sdk("server").open({ allow: [origin] });
  await session.registerSecret("app_pw", "pw:hunter2", { allowedOrigins: [origin] });
  await session.goto(`${origin}/login`);
  await session.act({ op: "fill", target: "input", secret: "app_pw" }, { throwOnRefusal: true });
  expect(JSON.stringify(await session.snapshot())).not.toContain("hunter2");
  await session.act({ op: "click", target: "button" });
  for (let i = 0; i < 100 && passwords.length === 0; i++) await Bun.sleep(20);
  expect(passwords).toEqual(["pw:hunter2"]);
}, 60_000);
