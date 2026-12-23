// SPDX-License-Identifier: Apache-2.0
// A website chooses what its downloads are called. That may cost the caller nothing: no file of theirs, and no
// download that was kept for later.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { localArtifacts } from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import { createBrowser } from "@belljar/sdk";
import { KEY } from "../../packages/daemon/test/harness.ts";

const repo = resolve(import.meta.dir, "../..");
const root = mkdtempSync("/tmp/bj-names-");
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch({ url }) {
    const { pathname, searchParams } = new URL(url);
    if (pathname === "/")
      return new Response("<title>Shop</title>", { headers: { "content-type": "text/html" } });
    const name = encodeURIComponent(searchParams.get("name") ?? "");
    const headers = { "content-disposition": `attachment; filename*=UTF-8''${name}` };
    return new Response(searchParams.get("body"), {
      headers: { ...headers, "content-type": "application/zip" },
    });
  },
});
const { origin } = site.url;
const daemon = startDaemon({
  nodeId: "names",
  apiKeys: [{ keyId: "a", key: KEY, principalId: "tenant-a", allowAnyLoopback: true }],
  artifacts: localArtifacts(join(root, "kept")),
  local: { warmPoolSize: 0, maxConcurrent: 3 },
});
afterAll(async () => {
  await daemon.close();
  site.stop(true);
  rmSync(root, { recursive: true, force: true });
});
const SMILE = `${"\u{1F600}".repeat(62)}.txt`;
const urlOf = (name: string, body: string) => `${origin}/get?${new URLSearchParams({ name, body })}`;

test("every download is kept after the session, whatever its name", async () => {
  const names = [
    "Invoice.pdf",
    "invoice.pdf",
    "caf\u00e9.txt",
    "cafe\u0301.txt",
    `${"文".repeat(60)}.pdf`,
    SMILE,
    SMILE,
  ];
  await using browser = createBrowser({ endpoint: daemon.origin, apiKey: KEY });
  const session = await browser.open({ allow: [origin] });
  await session.goto(origin);
  const live: string[] = [];
  for (const [index, name] of names.entries()) {
    await session.goto(urlOf(name, `body ${index}`), { throwOnRefusal: false });
    live.push((await session.waitForDownload()).filename);
  }
  const { id } = session;
  await session.close();
  const kept = await browser.listLeaseDownloads(id);
  expect(kept.map(({ filename }) => filename).toSorted()).toEqual(live.toSorted());
  expect(Object.keys(kept[0] ?? {})).not.toContain("id");
  for (const [index, filename] of live.entries()) {
    const { data } = await browser.downloadLeaseArtifact(id, filename);
    expect(new TextDecoder().decode(data)).toBe(`body ${index}`);
  }
}, 60_000);

const LONG = `${"y".repeat(236)}.txt`;
const NAMES = ["notes.py", LONG, SMILE, SMILE];
const URLS = NAMES.map((name, index) => urlOf(name, `site ${index}`));

const TYPESCRIPT = `import { createBrowser } from ${JSON.stringify(join(repo, "packages/sdk/src/index.ts"))};
const { SITE = "", OUT, URLS = "", BELLJAR_ENDPOINT } = process.env;
await using browser = createBrowser(BELLJAR_ENDPOINT ? {} : { warmPoolSize: 0 });
await using session = await browser.open({ allow: [SITE] });
for (const url of JSON.parse(URLS)) {
  await session.goto(url, { throwOnRefusal: false });
  const { filename } = await session.waitForDownload();
  const save = (options) => session.downloadFile(filename, OUT + "/" + filename, options);
  await save().then(() => console.log("saved"), async (error) => {
    console.log(error.message);
    if (process.env.REPLACE) await save({ replace: true });
  });
}`;
const PYTHON = `import json, os
from belljar import create_browser
with create_browser() as browser, browser.open(allow=[os.environ["SITE"]]) as session:
    for url in json.loads(os.environ["URLS"]):
        try:
            session.goto(url)
        except Exception:
            pass
        name = session.wait_for_download().filename
        path = os.environ["OUT"] + "/" + name
        try:
            session.download_file(name, path)
            print("saved")
        except FileExistsError as error:
            print(error)
            if os.environ["REPLACE"]:
                session.download_file(name, path, replace=True)
`;
const GO = `package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"

	belljar "github.com/kaanarici/belljar/sdks/go"
)

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func main() {
	ctx := context.Background()
	browser := belljar.CreateBrowser(belljar.Options{})
	defer browser.Close()
	session := must(browser.Open(ctx, belljar.OpenOptions{Allow: []string{os.Getenv("SITE")}}))
	var urls []string
	if err := json.Unmarshal([]byte(os.Getenv("URLS")), &urls); err != nil {
		panic(err)
	}
	for _, url := range urls {
		_, _ = session.Goto(ctx, url, nil)
		name := must(session.WaitForDownload(ctx, 0)).Filename
		path := os.Getenv("OUT") + "/" + name
		_, err := session.DownloadFile(ctx, name, path)
		if errors.Is(err, fs.ErrExist) {
			fmt.Println(err)
			if os.Getenv("REPLACE") != "" {
				must(session.DownloadFile(ctx, name, path, belljar.SaveOptions{Replace: true}))
			}
			continue
		}
		must(0, err)
		fmt.Println("saved")
	}
}
`;
const programs = join(root, "programs");
mkdirSync(programs);
writeFileSync(join(programs, "a.ts"), TYPESCRIPT);
writeFileSync(join(programs, "a.py"), PYTHON);
writeFileSync(join(programs, "main.go"), GO);
writeFileSync(
  join(programs, "go.mod"),
  `module names\n\ngo 1.22\n\nrequire github.com/kaanarici/belljar/sdks/go v0.0.0\n\nreplace github.com/kaanarici/belljar/sdks/go => ${join(repo, "sdks/go")}\n`,
);
const server = { BELLJAR_ENDPOINT: daemon.origin, BELLJAR_API_KEY: KEY };

test.each([
  ["TypeScript on this machine", [process.execPath, "a.ts"], {}, "{ replace: true }"],
  ["TypeScript on a server", [process.execPath, "a.ts"], server, "{ replace: true }"],
  ["Python", ["python3", "-B", "a.py"], server, "replace=True"],
  ["Go", ["go", "run", "."], server, "belljar.SaveOptions{Replace: true}"],
] as const)(
  "%s saves under the site's name, and never over a file of the caller's",
  async (name, command, where, how) => {
    for (const replace of ["", "yes"]) {
      const out = join(root, `${name} ${replace}`);
      mkdirSync(out);
      writeFileSync(join(out, "notes.py"), "MINE");
      const child = Bun.spawn([...command], {
        cwd: programs,
        env: {
          ...process.env,
          ...{ BELLJAR_ENDPOINT: "", PYTHONPATH: join(repo, "sdks/python/src"), ...where },
          ...{ SITE: origin, OUT: out, URLS: JSON.stringify(URLS), REPLACE: replace },
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const said = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
      const [taken = "", ...rest] = said[0].trim().split("\n");
      expect([said[1], await child.exited, rest]).toEqual(["", 0, ["saved", "saved", "saved"]]);
      expect(taken).toStartWith(
        `${join(out, "notes.py")} already exists and was left as it is. To replace it, pass ${how}`,
      );
      expect(readFileSync(join(out, "notes.py"), "utf8")).toBe(replace ? "site 0" : "MINE");
      // Nothing half done stays behind.
      expect(readdirSync(out)).toHaveLength(4);
    }
  },
  90_000,
);
