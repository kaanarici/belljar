// SPDX-License-Identifier: Apache-2.0
// What the skill promises beyond its samples. The guides themselves are run by tests/readme-examples.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  rmSync(dir, { recursive: true, force: true });
});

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
