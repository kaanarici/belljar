// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isProcessAlive } from "@belljar/engine";
import {
  createBrowser,
  generateReceiptSigningKeyPair,
  UnsupportedRemoteOperationError,
  verifyReceipt,
} from "../src/index.ts";

interface SpawnedDaemon {
  origin: string;
  pid: number;
  proc: ChildProcess;
  stop(): Promise<void>;
}

async function spawnTestDaemon(apiKey: string, workDir: string): Promise<SpawnedDaemon> {
  const keyFile = join(workDir, "api.key");
  const locatorFile = join(workDir, "locator.json");
  const dbPath = join(workDir, "journal.sqlite");
  writeFileSync(keyFile, `${apiKey}\n`, { mode: 0o600 });

  const daemonEntry = resolve(import.meta.dir, "../../daemon/src/main.ts");
  const proc = spawn(
    process.execPath,
    [
      daemonEntry,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--backend",
      "local",
      "--max-concurrent",
      "2",
      "--warm-pool",
      "0",
      "--allow-loopback-egress",
      "--api-key-file",
      keyFile,
      "--locator-file",
      locatorFile,
      "--journal-db",
      dbPath,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let stderr = "";
  proc.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });

  const exited = new Promise<number | null>((resolveExit) => {
    proc.once("exit", (code) => resolveExit(code));
  });

  const deadline = Date.now() + 10_000;
  let origin = "";
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(locatorFile, "utf8");
      const parsed = JSON.parse(raw) as { url?: string };
      if (parsed.url) {
        const res = await fetch(`${parsed.url}/v1/health`).catch(() => null);
        if (res?.ok) {
          origin = parsed.url;
          break;
        }
      }
    } catch {
      // wait for daemon startup
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  if (!origin) {
    proc.kill("SIGKILL");
    throw new Error(`Test daemon failed to start within 10s. stderr: ${stderr}`);
  }

  return {
    origin,
    pid: proc.pid!,
    proc,
    async stop() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await exited;
        }
      }
    },
  };
}

describe("RemoteLeaseProvider SDK parity & 1-RTT budget", () => {
  let fixtureServer: http.Server;
  let fixtureOrigin: string;
  let workDir: string;
  let daemon: SpawnedDaemon;
  const apiKey = "belljar_sk_remote_sdk_test_key_0123456789";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-sdk-remote-"));
    fixtureServer = http.createServer((req, res) => {
      if (req.url === "/api/catalog") {
        res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
        res.end(JSON.stringify({ products: [{ id: "sku-1", name: "Bolt", price: 12 }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><head><title>Remote SDK Fixture</title></head><body>
        <h1 id="title">Remote Store</h1>
        <input id="search" aria-label="Search Catalog" placeholder="Search..." />
        <input id="qty" aria-label="Quantity" value="1" />
        <button id="inc" type="button">Increment Counter</button>
        <button id="apply" type="button">Apply Filter</button>
        <div id="counter">count=0</div>
        <div id="out">idle</div>
        <script>
          let n = 0;
          fetch('/api/catalog').then((r) => r.json()).catch(() => {});
          document.getElementById('inc').addEventListener('click', () => {
            n += 1;
            document.getElementById('counter').textContent = 'count=' + n;
          });
          document.getElementById('apply').addEventListener('click', () => {
            const q = document.getElementById('search').value;
            const qty = document.getElementById('qty').value;
            document.getElementById('out').textContent = q + ':' + qty + ':' + n;
          });
        </script>
      </body></html>`);
    });
    fixtureServer.listen(0, "127.0.0.1");
    await once(fixtureServer, "listening");
    fixtureOrigin = `http://127.0.0.1:${(fixtureServer.address() as net.AddressInfo).port}`;
    daemon = await spawnTestDaemon(apiKey, workDir);
  }, 20_000);

  afterAll(async () => {
    await daemon?.stop();
    await new Promise<void>((resolveClose) => fixtureServer?.close(() => resolveClose()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
    if (daemon?.pid) {
      await new Promise((r) => setTimeout(r, 80));
      expect(isProcessAlive(daemon.pid)).toBe(false);
    }
  });

  test("rejects combining endpoint with local engine knobs or non-loopback HTTP", () => {
    expect(() => createBrowser({ endpoint: daemon.origin, apiKey, warmPoolSize: 1 })).toThrow(
      /cannot be combined/,
    );
    expect(() => createBrowser({ endpoint: "http://remote.example.com", apiKey })).toThrow(/HTTPS/);
  });

  test("1 HTTP exchange per snapshot / diff / act / 5-step run, RegExp find, client-side Ed25519 receipt, handoff, and exportApiSpec", async () => {
    const wireLog: Array<{ method: string; url: string; body?: string }> = [];
    const countingFetch: typeof globalThis.fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : undefined;
      wireLog.push({ method, url, ...(body ? { body } : {}) });
      return globalThis.fetch(input, init);
    }) as typeof globalThis.fetch;

    const browser = createBrowser({
      endpoint: daemon.origin,
      apiKey,
      fetch: countingFetch,
    });

    try {
      const session = await browser.open({
        allow: [fixtureOrigin],
        ttlMs: 30_000,
      });

      try {
        await session.goto(`${fixtureOrigin}/`, { waitUntil: "load" });

        // 1. Full snapshot -> strictly 1 HTTP exchange + client-side RegExp find/findAll!
        const beforeSnap1 = wireLog.length;
        const snap1 = await session.snapshot({ diff: false });
        expect(wireLog.length - beforeSnap1).toBe(1);
        expect(snap1.diffMode).toBe("full");

        const incBtn = snap1.find({ role: "button", name: /increment\s+counter/i });
        expect(incBtn).toBeDefined();
        const allButtons = snap1.findAll({ role: "button" });
        expect(allButtons.length).toBeGreaterThanOrEqual(2);

        // 2. Single act() -> strictly 1 HTTP exchange!
        const beforeAct = wireLog.length;
        const actReceipt = await session.act(
          { op: "click", target: incBtn! },
          { snapshotId: snap1.snapshotId },
        );
        expect(wireLog.length - beforeAct).toBe(1);
        expect(actReceipt.ok).toBe(true);

        // 3. Diff snapshot -> strictly 1 HTTP exchange using host-side Myers baseline!
        const beforeSnap2 = wireLog.length;
        const snap2 = await session.snapshot({ diff: true });
        expect(wireLog.length - beforeSnap2).toBe(1);
        expect(snap2.diffMode).toBe("diff");
        expect(snap2.tree).toContain("count=1");

        // 4. 5-step run() -> strictly 1 HTTP exchange!
        const beforeRun = wireLog.length;
        const batch = await session.run(
          [
            { op: "fill", target: "#search", value: "wrench" },
            { op: "fill", target: "#qty", value: "3" },
            { op: "click", target: "#inc" },
            { op: "click", target: "#apply" },
            { op: "extract", selector: "#out" },
          ],
          { snapshotId: snap2.snapshotId },
        );
        expect(wireLog.length - beforeRun).toBe(1);
        expect(batch.ok).toBe(true);
        expect(batch.steps.length).toBe(5);
        expect(batch.steps[4]?.value).toBe("wrench:3:2");

        // 5. exportApiSpec() with toWebMcpTools() rehydration
        const apiSpec = await session.exportApiSpec();
        expect(apiSpec.endpoints.some((e) => e.sampleUrl.includes("/api/catalog"))).toBe(true);
        expect(typeof apiSpec.toWebMcpTools).toBe("function");

        // 6. Client-side Ed25519 receipt signing: privateKeyPem and caller records NEVER cross the wire!
        const { publicKeyPem, privateKeyPem } = generateReceiptSigningKeyPair();
        const secretRecordToken = "SUPER_PRIVATE_CLIENT_RECORD_VALUE_987654";
        const beforeReceipt = wireLog.length;
        const receipt = await session.issueSignedReceipt({
          records: [{ id: "item-1", value: secretRecordToken }],
          privateKeyPem,
          keyId: "client-ed25519-key",
          requireClean: true,
        });
        expect(wireLog.length - beforeReceipt).toBe(1);
        expect(verifyReceipt(receipt, publicKeyPem).valid).toBe(true);
        expect(receipt.payload.outcome).toBe("ok");
        expect(receipt.payload.records[0]?.data).toEqual({ id: "item-1", value: secretRecordToken });

        const receiptWireEntry = wireLog[beforeReceipt];
        expect(receiptWireEntry?.body ?? "").not.toContain("PRIVATE KEY");
        expect(receiptWireEntry?.body ?? "").not.toContain(secretRecordToken);

        // 7. Handoff controller parity (detect, pause, resume)
        const detection = await session.detectHandoff();
        expect(detection.needed).toBe(false);
        const paused = await session.handoff().pause("manual");
        expect(paused).toEqual({ state: "paused_for_human" });
        expect(session.handoff().state).toBe("paused_for_human");
        expect((await session.act({ op: "click", target: "@e1" })).evidence.reason).toBe("controller_busy");
        const resumed = await session.handoff().resume();
        expect(resumed.state).toBe("resumed");

        // 8. Unsupported local filesystem/recording ops fail with typed UnsupportedRemoteOperationError
        await expect(session.startRecording()).rejects.toThrow(UnsupportedRemoteOperationError);
        await expect(session.enableDownloads()).rejects.toThrow(UnsupportedRemoteOperationError);
      } finally {
        await session.close("completed");
      }
    } finally {
      await browser.close();
    }
  }, 30_000);
});
