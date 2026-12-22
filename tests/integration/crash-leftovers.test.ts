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

async function start(...args: string[]) {
  const env = { ...process.env, TMPDIR: root, BELLJAR_DAEMON_API_KEY: apiKey };
  const child = Bun.spawn([process.execPath, cli, "daemon", "--host", "127.0.0.1", "--port", "0", ...args], {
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

// Session owners outlive the daemon on purpose, so its restart must not mistake their files for leftovers.
test("a session that survives a daemon crash keeps its uploaded file", async () => {
  const owners = ["--owner-dir", join(root, "owners")];
  const crashed = await start(...owners);
  const browser = createBrowser({ endpoint: crashed.url, apiKey });
  const session = await browser.open({ allow: [] });
  await session.uploadFile("resume.pdf", Buffer.from("%PDF synthetic resume"));
  const before = resumes();
  expect(before).toHaveLength(1);
  crashed.child.kill("SIGKILL");
  await crashed.child.exited;

  const next = await start(...owners);
  try {
    // Past the first repeat of the sweep.
    await Bun.sleep(1_500);
    expect(resumes()).toEqual(before);
    const again = createBrowser({ endpoint: next.url, apiKey });
    expect((await again.listLeaseUploads(session.lease.leaseId)).map((file) => file.filename)).toEqual([
      "resume.pdf",
    ]);
    const survivor = await again.attachSession(session.lease.leaseId);
    await survivor.close();
  } finally {
    next.child.kill("SIGTERM");
    await next.child.exited;
  }
}, 60_000);
