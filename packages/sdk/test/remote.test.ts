// SPDX-License-Identifier: Apache-2.0

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatGenerationEtag, isProcessAlive } from "@belljar/contracts";
import { Daemon } from "../../daemon/test/harness.ts";
import {
  type BrowserSession,
  createBrowser,
  EncryptedProfileStore,
  generateReceiptSigningKeyPair,
  UnsupportedRemoteOperationError,
  verifyReceipt,
} from "../src/index.ts";
import { connect } from "./connect.ts";
import { type SpawnedDaemon, spawnTestDaemon } from "./test-daemon.ts";

function serveFixture(req: http.IncomingMessage, res: http.ServerResponse) {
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
          fetch('/api/catalog').then((r) => r.json()).catch(console.error);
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
}

async function verifyRemoteRecording(session: BrowserSession, fixtureOrigin: string) {
  const started = await session.startRecording({ maxFrames: 4 });
  expect(started.recordingId).toBeTruthy();
  expect(started.stoppedAtMs).toBeUndefined();
  await session.goto(fixtureOrigin, { waitUntil: "load" });
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (await session.recordingStatus()).frameCount === 0) {
    await Bun.sleep(25);
  }
  const stopped = await session.stopRecording();
  expect(stopped.recordingId).toBe(started.recordingId);
  expect(stopped.stoppedAtMs).toBeGreaterThanOrEqual(started.startedAtMs);
  expect(stopped.frameCount).toBeGreaterThan(0);
  expect(stopped.totalBytes).toBeGreaterThan(0);
}

describe("RemoteLeaseProvider SDK parity & 1-RTT budget", () => {
  let fixtureServer: http.Server;
  let fixtureOrigin: string;
  let workDir: string;
  let daemon: SpawnedDaemon;
  const apiKey = "belljar_sk_remote_sdk_test_key_0123456789";

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-sdk-remote-"));
    fixtureServer = http.createServer(serveFixture);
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

  test("two programs with one session are each told only what changed since their own last page", async () => {
    await using browser = createBrowser({ endpoint: daemon.origin, apiKey });
    await using other = createBrowser({ endpoint: daemon.origin, apiKey });
    await using ours = await browser.open({ allow: [fixtureOrigin], ttlMs: 30_000 });
    await ours.goto(`${fixtureOrigin}/`, { waitUntil: "load" });
    expect((await ours.snapshot()).diffMode).toBe("full");
    expect((await ours.snapshot()).tree).toContain("(unchanged)");
    const theirs = await other.attachSession(ours.lease.leaseId);
    expect(await theirs.snapshot()).toMatchObject({
      diffMode: "full",
      tree: expect.stringContaining("count=0"),
    });
    expect((await theirs.snapshot()).tree).toContain("(unchanged)");
    // Ours never saw the page that this would be a difference to.
    expect((await ours.snapshot()).diffMode).toBe("full");
    const { snapshot } = await theirs.act({ op: "click", target: "#inc" }, { returnSnapshot: "diff" });
    expect(snapshot?.diffMode).toBe("full");
    expect(snapshot?.tree).toContain("count=1");
  }, 30_000);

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

        // 5. exportApiSpec()
        const apiSpec = await session.exportApiSpec();
        expect(apiSpec.endpoints.some((e) => e.sampleUrl.includes("/api/catalog"))).toBe(true);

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
        await expect(session.act({ op: "click", target: "@e1" })).rejects.toMatchObject({
          reason: "controller_busy",
        });
        const resumed = await session.handoff().resume();
        expect(resumed.state).toBe("resumed");

        // 8. The daemon records real frames, but local download paths remain unavailable.
        await verifyRemoteRecording(session, fixtureOrigin);
        await expect(session.waitForDownload(10)).rejects.toThrow(UnsupportedRemoteOperationError);
        // Downloads need no opt-in remotely: the daemon captures them, so there is no local directory.
        expect(await session.enableDownloads()).toBeNull();
      } finally {
        await session.close("completed");
      }
    } finally {
      await browser.close();
    }
  }, 30_000);

  test("a cancelled click does not reach the page, and a profile the server keeps does", async () => {
    const cookies: (string | undefined)[] = [];
    const site = http.createServer((req, res) => {
      cookies.push(req.headers.cookie);
      const cookie = req.url === "/login" && { "set-cookie": "theme=dark; Path=/; Max-Age=600" };
      res.writeHead(200, { "content-type": "text/html", ...cookie });
      res.end('<title>0</title><button onclick="document.title++">Go</button>');
    });
    await once(site.listen(0, "127.0.0.1"), "listening");
    const origin = `http://127.0.0.1:${(site.address() as net.AddressInfo).port}`;
    const local = { warmPoolSize: 0, maxConcurrent: 1 };
    const profiles = new EncryptedProfileStore({ masterKey: new Uint8Array(32).fill(7) });
    await using server = new Daemon({ backend: undefined, local, profiles });
    const { browser } = connect(server);
    try {
      const session = await browser.open({ allow: [origin] });
      await session.goto(`${origin}/login`);
      const click = { op: "click", target: "button" } as const;
      const clicks = async () => (await session.tabs())[0]?.title;
      const cancelled = session.act(click, { signal: AbortSignal.abort() });
      await expect(cancelled).rejects.toMatchObject({ code: "aborted", message: "action_aborted" });
      expect((await session.act(click)).ok).toBe(true);
      expect(await clicks()).toBe("1");
      const at = `/v1/leases/${session.lease.leaseId}`;
      const { owner } = (await server.ask(`${at}?include=owner`)).body;
      const attach = { op: "attach", capability: "full" };
      const headers = { "if-match": formatGenerationEtag(session.lease.generation) };
      const { grant } = (
        await server.ask(`${at}/control`, "POST", { token: owner.token, headers, body: attach })
      ).body;
      const body = { profileId: "work" };
      const saved = await server.ask(`${at}/profile/save`, "POST", { token: grant.token, headers, body });
      expect(saved.status).toBe(200);
      await session.close();
      const next = await browser.open({ allow: [origin], profile: { profileId: "work" } });
      await next.goto(origin);
      expect(cookies.at(-1) ?? cookies.at(-2)).toBe("theme=dark");
      expect(next.profileVersion).toBe(saved.body.version);
    } finally {
      await browser.close();
      site.close();
    }
  }, 60_000);
});
