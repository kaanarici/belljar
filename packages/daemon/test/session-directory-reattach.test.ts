// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readOwnerRecords } from "../src/owner-process.ts";

// Separate SDK processes ensure neither the provider's tracked leases nor a grant can survive.
const clientCode = `
const {createBrowser}=await import(process.argv[1]);
const {endpoint,origin,labels,mode}=JSON.parse(process.argv[2]);
const browser=createBrowser({endpoint,apiKey:process.env.BELLJAR_DAEMON_API_KEY});
if(mode==="open") {
 const session=await browser.open({allow:[origin],labels,ttlMs:90000});
 await session.goto(origin+"/start",{waitUntil:"load"});
 console.log(JSON.stringify({leaseId:session.lease.leaseId,tabs:await session.tabs()}));
} else {
 const leases=await browser.listSessions({labels:{workflow:labels.workflow}});
 if(leases.length!==1) throw new Error("expected exactly one live session, got "+leases.length);
 const session=await browser.attachSession(leases[0].leaseId);
 const tabs=await session.tabs();
 await session.goto(origin+"/check",{waitUntil:"load"});
 console.log(JSON.stringify({leaseId:session.lease.leaseId,tabs,leases}));
 await browser.close();
}`;

function stopOwner(pid: number) {
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

test("a new SDK process finds an adopted owner by label and resumes the same tab and cookie", async () => {
  const root = mkdtempSync(join(tmpdir(), "bj-d-"));
  const dir = join(root, "o");
  const locator = join(root, "locator");
  const agents: Bun.Subprocess[] = [];
  const labels = { workflow: "reports:daily=1 + 2", team: "qa" };
  const cookie = `resume=${crypto.randomUUID()}`;
  const env = {
    PATH: process.env.PATH,
    HOME: root,
    TMPDIR: root,
    CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"),
    BELLJAR_DAEMON_API_KEY: crypto.randomUUID(),
  };
  const hits: string[] = [];
  const fixture = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/start") hits.push("start");
      if (path === "/check") hits.push(req.headers.get("cookie") ?? "missing");
      return new Response("<title>Session fixture</title>", {
        headers: {
          "content-type": "text/html",
          "cache-control": "no-store",
          ...(path === "/start" ? { "set-cookie": `${cookie}; HttpOnly; Path=/` } : {}),
        },
      });
    },
  });
  const origin = fixture.url.origin;
  async function start() {
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../src/main.ts"),
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--backend",
        "local",
        "--warm-pool",
        "0",
        "--max-concurrent",
        "1",
        "--allow-loopback-egress",
        "--owner-dir",
        dir,
        "--locator-file",
        locator,
      ],
      { env, stdout: "ignore", stderr: "inherit" },
    );
    agents.push(proc);
    const until = Date.now() + 8000;
    while (Date.now() < until && proc.exitCode === null) {
      if (existsSync(locator)) {
        const info = JSON.parse(readFileSync(locator, "utf8"));
        if (info.pid === proc.pid) return { proc, url: info.url as string, adopted: info.adoptedOwners };
      }
      await Bun.sleep(10);
    }
    throw new Error("daemon startup failed");
  }
  async function client(mode: string, endpoint: string) {
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        clientCode,
        resolve(import.meta.dir, "../../sdk/src/index.ts"),
        JSON.stringify({ mode, endpoint, origin, labels }),
      ],
      { env, stdout: "pipe", stderr: "inherit" },
    );
    const timeout = setTimeout(() => proc.kill("SIGKILL"), 25000);
    try {
      const output = await new Response(proc.stdout).text();
      expect(await proc.exited).toBe(0);
      return JSON.parse(output);
    } finally {
      clearTimeout(timeout);
    }
  }
  try {
    const first = await start();
    const opened = await client("open", first.url);
    expect(hits).toEqual(["start"]);
    expect(opened.tabs).toMatchObject([{ active: true, url: `${origin}/start` }]);
    expect(readOwnerRecords(dir)).toMatchObject([{ leaseId: opened.leaseId, labels }]);
    first.proc.kill("SIGKILL");
    await first.proc.exited;
    const next = await start();
    expect(next.adopted).toBe(1);
    expect(next.url).toBe(first.url);
    const resumed = await client("attach", next.url);
    expect(resumed.leaseId).toBe(opened.leaseId);
    expect(resumed.leases).toMatchObject([{ leaseId: opened.leaseId, state: "active", labels }]);
    expect(resumed.tabs).toEqual(opened.tabs);
    expect(hits).toEqual(["start", cookie]);
  } finally {
    fixture.stop(true);
    for (const p of agents) {
      if (p.exitCode === null && !p.signalCode) p.kill("SIGTERM");
      await p.exited;
    }
    if (existsSync(dir)) {
      for (const owner of readOwnerRecords(dir)) {
        stopOwner(owner.pid);
      }
      const until = Date.now() + 5000;
      while (readOwnerRecords(dir).length && Date.now() < until) await Bun.sleep(25);
      expect(readOwnerRecords(dir)).toHaveLength(0);
    }
    rmSync(root, { recursive: true, force: true });
  }
}, 90000);
