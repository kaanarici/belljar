// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createBrowser,
  EgressRefusedError,
  EncryptedProfileStore,
  generateProfileMasterKey,
  generateReceiptSigningKeyPair,
  ReceiptCleanCertificationError,
  verifyReceipt,
} from "../src/index.ts";

const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

describe("local sessions (real Chrome)", () => {
  let server: http.Server;
  let origin: string;

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      if (req.url === "/api/big") {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "sid=COOKIE-SECRET-123" });
        res.end(JSON.stringify({ rows: Array.from({ length: 1_000 }, (_, i) => `row-${i}`) }));
        return;
      }
      if (req.url === "/pixel.png") {
        res.writeHead(200, { "content-type": "image/png" });
        res.end(PIXEL_PNG);
        return;
      }
      if (req.url === "/net") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html>
          <html><head><title>Net Test</title></head><body>
            <nav aria-label="Toolbar"><ul><li><button id="load" type="button">Load secrets</button></li></ul></nav>
            <img src="/pixel.png" alt="pixel" />
            <div id="out">idle</div>
            <script>
              document.querySelector("#load").addEventListener("click", async () => {
                const r = await fetch("/api/big", { headers: { authorization: "Bearer sk-live-TOKEN-456" } });
                const data = await r.json();
                document.querySelector("#out").textContent = "loaded " + data.rows.length;
              });
            </script>
          </body></html>`);
        return;
      }
      if (req.url === "/api/items") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: [{ id: 1, title: "Belljar Runtime" }] }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html><head><title>SDK Test</title></head><body>
          <input id="q" placeholder="Search" />
          <button id="go" type="button">Load</button>
          <div id="out">empty</div>
          <script>
            document.querySelector("#go").addEventListener("click", async () => {
              const r = await fetch("/api/items");
              const data = await r.json();
              document.querySelector("#out").textContent =
                document.querySelector("#q").value + ":" + data.items[0].title;
            });
          </script>
        </body></html>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as net.AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  test("a failed step fails its batch, and closing after a crash leaves no recording behind", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    const session = await browser.open({ allow: [origin] });
    await session.goto(`${origin}/`, { waitUntil: "load" });
    const failed = await session.run([{ op: "click", target: "#nonexistent-btn", timeoutMs: 80 }], {
      throwOnRefusal: false,
    });
    expect(failed).toMatchObject({ ok: false, outcome: "action_failed", steps: [{ ok: false }] });
    const { tempDir } = await session.startRecording({ maxFrames: 4 });
    expect(existsSync(tempDir)).toBe(true);
    for (const pid of browser.liveTrackedPids) process.kill(pid, "SIGKILL");
    const { receipt } = await session.goto(`${origin}/`, { throwOnRefusal: false });
    // Unknown, unless its end was noticed before anything was sent.
    expect(["action_unknown_after_dispatch", "action_failed"]).toContain(receipt.outcome);
    await session.close();
    expect(existsSync(tempDir)).toBe(false);
  });

  test("an HTTPS redirect to another allowed origin is refused before it is followed, when asked", async () => {
    const certDir = mkdtempSync(join(tmpdir(), "belljar-sdk-tls-"));
    const servers: https.Server[] = [];
    let bHitCount = 0;
    try {
      const keyPath = join(certDir, "key.pem");
      const certPath = join(certDir, "cert.pem");
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "ec",
          "-pkeyopt",
          "ec_paramgen_curve:prime256v1",
          "-keyout",
          keyPath,
          "-out",
          certPath,
          "-days",
          "2",
          "-nodes",
          "-subj",
          "/CN=127.0.0.1",
          "-addext",
          "subjectAltName=IP:127.0.0.1,DNS:localhost",
        ],
        { stdio: "pipe", timeout: 10_000 },
      );
      const key = readFileSync(keyPath, "utf8");
      const cert = readFileSync(certPath, "utf8");
      const pin = createHash("sha256")
        .update(new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" }))
        .digest("base64");

      const httpsB = https.createServer({ key, cert }, (_req, res) => {
        bHitCount += 1;
        res.writeHead(200, { "content-type": "text/html" });
        res.end("<html><body>origin-b-reached</body></html>");
      });
      servers.push(httpsB);
      httpsB.listen(0, "127.0.0.1");
      await once(httpsB, "listening");
      const originB = `https://127.0.0.1:${(httpsB.address() as net.AddressInfo).port}`;

      const httpsA = https.createServer({ key, cert }, (_req, res) => {
        res.writeHead(302, { location: `${originB}/secret` });
        res.end();
      });
      servers.push(httpsA);
      httpsA.listen(0, "127.0.0.1");
      await once(httpsA, "listening");
      const originA = `https://127.0.0.1:${(httpsA.address() as net.AddressInfo).port}`;

      await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
      await using session = await browser.open({
        allow: [originA, originB],
        egressPolicy: { spkiPins: [pin], followOffsiteRedirects: false },
      });
      const { receipt } = await session.goto(`${originA}/start`, { timeoutMs: 5_000, throwOnRefusal: false });
      expect(receipt).toMatchObject({ outcome: "egress_refused" });
      expect(receipt.detail).toContain("offsite_redirect_blocked");
      expect(bHitCount).toBe(0);
    } finally {
      for (const each of servers) each.close();
      rmSync(certDir, { recursive: true, force: true });
    }
  });

  test("unfinished 200 backing XHR/fetch call waits for loadingFinished and never certifies clean", async () => {
    const openResponses = new Set<http.ServerResponse>();
    const streamServer = http.createServer((req, res) => {
      if (req.url === "/api/stalled-200") {
        openResponses.add(res);
        res.on("close", () => openResponses.delete(res));
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"partial":');
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html><body>
          <div id="status">loading</div>
          <script>
            fetch("/api/stalled-200").catch(() => {});
          </script>
        </body></html>`);
    });
    streamServer.listen(0, "127.0.0.1");
    await once(streamServer, "listening");
    const streamOrigin = `http://127.0.0.1:${(streamServer.address() as net.AddressInfo).port}`;

    const keys = generateReceiptSigningKeyPair();
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const session = await browser.open({
        principalId: "sdk-p1d-unfinished",
        egressPolicy: { allowLoopbackOrigins: [streamOrigin] },
      });

      const nav = await session.goto(`${streamOrigin}/`, { waitUntil: "load" });
      expect(nav.receipt.outcome).toBe("ok");

      // Give the browser a moment to receive 200 headers for /api/stalled-200 while body stays unfinished.
      await new Promise((resolve) => setTimeout(resolve, 100));

      // requireClean:true MUST wait for settleTimeoutMs (not stop on 200 headers) and refuse clean certification.
      const t0 = Date.now();
      await expect(
        session.issueSignedReceipt({
          records: [{ id: "1", ok: true }],
          privateKeyPem: keys.privateKeyPem,
          requireClean: true,
          settleTimeoutMs: 200,
        }),
      ).rejects.toThrow(ReceiptCleanCertificationError);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(170);

      // requireClean:false MUST mark the receipt source_partial + certifiedClean:false with backing_api_incomplete_response.
      const honestReceipt = await session.issueSignedReceipt({
        records: [{ id: "1", ok: true }],
        privateKeyPem: keys.privateKeyPem,
        requireClean: false,
        settleTimeoutMs: 120,
      });
      expect(honestReceipt.payload.outcome).toBe("source_partial");
      expect(honestReceipt.payload.certifiedClean).toBe(false);
      expect(
        honestReceipt.payload.backingFailures.some(
          (f) => f.url.includes("/api/stalled-200") && f.reason === "backing_api_incomplete_response",
        ),
      ).toBe(true);
      expect(verifyReceipt(honestReceipt, keys.publicKeyPem)).toEqual({ valid: true, errors: [] });

      await session.close("completed");
    } finally {
      for (const r of openResponses) r.destroy();
      await browser.close();
      await new Promise<void>((resolve) => streamServer.close(() => resolve()));
    }
    expect(browser.liveTrackedPids).toEqual([]);
  });

  test("goto refusal keeps the structured reason for URLs containing parentheses", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    await using session = await browser.open({ allow: ["https://allowed.test"] });
    for (const [url, reason] of [
      ["https://blocked.test/wiki/Foo_(bar)", "origin_not_allowed"],
      ["http://169.254.169.254/wiki/Foo_(bar)", "ssrf_private_ip_blocked"],
    ] as const) {
      const err = await session.goto(url).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(EgressRefusedError);
      expect((err as EgressRefusedError).reason).toBe(reason);
      const nav = await session.goto(url, { throwOnRefusal: false });
      expect(nav.receipt.refusalReason).toBe(reason);
    }
  });

  test("without options a session lasts five minutes and reaches nothing, and the refusal teaches", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    const store = new EncryptedProfileStore({ masterKey: generateProfileMasterKey() });
    await expect(browser.open({ profile: { store, profileId: "p" } })).rejects.toThrow("principalId");
    await expect(browser.open({ allow: [], ttlMs: -10 })).rejects.toThrow();
    await using session = await browser.open({ quietDenyAllWarning: true });
    const { deadlineMs, acquiredAtMs } = session.lease;
    expect(Math.round((deadlineMs - acquiredAtMs) / 1_000)).toBe(300);
    const refused = await session.goto("https://example.com").catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(EgressRefusedError);
    expect(refused).toMatchObject({ reason: "origin_not_allowed" });
    expect((refused as Error).message).toContain('open the session with allow: ["https://example.com", ...]');
    expect((refused as Error).message).toContain('allow: ["*"]');
  });

  test("a person opens the handoff link, acts and presses Resume; the link leaves no token behind", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
    await using session = await browser.open({ allow: [origin] });
    await session.goto(`${origin}/`, { waitUntil: "load" });
    await using handoff = Object.assign(
      await session.openHandoffEndpoint({ reason: "interactive_challenge", includeViewerUrl: true }),
      { [Symbol.asyncDispose]: async () => handoff.close() },
    );
    const { url, viewerUrl = "", token } = handoff;
    expect(url).not.toContain(token);
    expect(new URL(viewerUrl).hash).toBe(`#token=${token}`);
    await using person = await browser.open({ allow: [new URL(url).origin] });
    await person.goto(viewerUrl, { waitUntil: "load" });
    const see = async (fn: string) => (await person.act({ op: "eval", fn })).value;
    for (let tries = 0; (await see("document.body.dataset.mode")) !== "interactive"; tries++) {
      if (tries > 100) throw new Error("the page never connected");
      await Bun.sleep(20);
    }
    expect(await see("location.href")).toBe(url);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const body = JSON.stringify({ type: "move", x: 100, y: 100 });
    expect((await fetch(handoff.inputUrl, { method: "POST", headers, body })).status).toBe(200);
    expect(handoff.status).toBe("paused");
    const resume = (await person.snapshot()).find({ role: "button", name: "Resume" });
    if (!resume) throw new Error(`no Resume button: ${(await person.snapshot({ diff: false })).tree}`);
    expect(await person.act({ op: "click", target: resume })).toMatchObject({ ok: true });
    expect(await handoff.waitForResolution()).toMatchObject({
      status: "resumed",
      reason: "interactive_challenge",
      profileSaved: false,
    });
    expect(session.humanInteractionSeq).toBe(1);
    expect((await session.act({ op: "click", target: "#go" })).ok).toBe(true);
    expect((await fetch(handoff.frameUrl, { headers })).status).toBe(401);
  }, 30_000);

  test("network inspection stays lazy, capped, and redacted", async () => {
    await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
    await using session = await browser.open({ allow: [origin] });
    await session.goto(`${origin}/net`, { waitUntil: "load" });
    const { ref } = (await session.snapshot()).find({ role: "button", name: "Load secrets" }) ?? {};
    const click = await session.act({ op: "click", target: ref ?? "" });
    expect(click.ok).toBe(true);
    const wait = await session.run([{ op: "waitFor", text: "loaded 1000", timeoutMs: 3_000 }]);
    expect(wait.outcome).toBe("ok");
    await session.exportApiSpec();

    const [api] = session.listNetworkRequests({ urlPattern: "/api/big" });
    expect(api).toMatchObject({ method: "GET", status: 200, allowed: true, hasResponseBody: true });
    if (!api) throw new Error("api request missing");
    expect(
      session.listNetworkRequests({ urlPattern: /\/api\/big$/, statusMin: 200, statusMax: 299 }),
    ).toHaveLength(1);
    expect(session.listNetworkRequests({ urlPattern: "/api/big", onlyFailed: true })).toHaveLength(0);
    expect(session.listNetworkRequests({ limit: 1 })).toHaveLength(1);

    expect(session.inspectNetworkRequest(api.id, "summary")).toEqual({
      requestId: api.id,
      part: "summary",
      data: api,
    });
    const reqHeaders = session.inspectNetworkRequest(api.id, "request_headers");
    expect(reqHeaders?.part).toBe("request_headers");
    const resHeaders = session.inspectNetworkRequest(api.id, "response_headers");
    expect(resHeaders?.part).toBe("response_headers");
    const headerDump = JSON.stringify([reqHeaders, resHeaders]);
    expect(headerDump).not.toContain("sk-live-TOKEN-456");
    expect(headerDump).not.toContain("COOKIE-SECRET-123");

    const capped = session.inspectNetworkRequest(api.id, "response_body", { maxBodyChars: 100 });
    if (capped?.part !== "response_body") throw new Error("expected response_body detail");
    expect(capped.data).toHaveLength(100);
    expect(capped.truncated).toBe(true);
    expect(capped.contentType).toContain("application/json");
    const full = session.inspectNetworkRequest(api.id, "response_body");
    if (full?.part !== "response_body" || full.data === null) throw new Error("expected full body");
    expect(full.truncated).toBeUndefined();
    expect(JSON.parse(full.data).rows).toHaveLength(1_000);

    const pixel = session.listNetworkRequests({ urlPattern: "/pixel.png" })[0];
    expect(pixel).toMatchObject({ resourceType: "image", hasResponseBody: false });
    if (!pixel) throw new Error("pixel request missing");
    expect(session.inspectNetworkRequest(pixel.id, "response_body")).toEqual({
      requestId: pixel.id,
      part: "response_body",
      data: null,
      note: "Response body not captured (non-API or binary resource).",
    });
    const doc = session.listNetworkRequests({ resourceType: "document", urlPattern: "/net" })[0];
    expect(doc?.hasResponseBody).toBe(false);
    expect(session.inspectNetworkRequest("no-such-request", "summary")).toBeNull();
  }, 20_000);
});
