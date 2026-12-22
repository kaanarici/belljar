// SPDX-License-Identifier: Apache-2.0
// A killed daemon must not leave a customer's files on disk once Belljar runs again on that host.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowser } from "@belljar/sdk";

const apiKey = "belljar_sk_crash_leftovers_0123456789";
const cli = join(import.meta.dir, "../../packages/cli/src/cli.ts");
let root = "";
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "belljar-crash-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Uploaded copies anywhere under the daemon's temp directory. Folders may vanish while they are read. */
const resumes = () =>
  [...new Bun.Glob("belljar-*/uploads/*.pdf").scanSync({ cwd: root, dot: true })].filter((path) =>
    existsSync(join(root, path)),
  );

async function start() {
  const env = { ...process.env, TMPDIR: root, BELLJAR_DAEMON_API_KEY: apiKey };
  const child = Bun.spawn([process.execPath, cli, "daemon", "--host", "127.0.0.1", "--port", "0"], {
    env,
    stdout: "pipe",
    stderr: "ignore",
  });
  let out = "";
  for await (const chunk of child.stdout) {
    out += new TextDecoder().decode(chunk);
    const url = /"url":"([^"]+)"/.exec(out)?.[1];
    if (url) return { child, url };
  }
  throw new Error(`the daemon never listened: ${out}`);
}

test("an uploaded file and the browser's profile are gone after a crash and a restart", async () => {
  const crashed = await start();
  const browser = createBrowser({ endpoint: crashed.url, apiKey });
  const session = await browser.open({ allow: [] });
  await session.uploadFile("resume.pdf", Buffer.from("%PDF synthetic resume"));
  expect(resumes()).toHaveLength(1);
  crashed.child.kill("SIGKILL");
  await crashed.child.exited;
  expect(resumes()).toHaveLength(1);

  const next = await start();
  try {
    const owned = () => readdirSync(root).filter((name) => /^belljar-(profile|files|downloads)-/.test(name));
    for (let i = 0; i < 100 && (resumes().length > 0 || owned().length > 0); i++) await Bun.sleep(50);
    expect(resumes()).toEqual([]);
    expect(owned()).toEqual([]);
  } finally {
    next.child.kill("SIGTERM");
    await next.child.exited;
  }
}, 60_000);
