import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { ControlAuthError, hashScopedToken } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import type { HandoffPageSnapshot } from "../src/handoff-server.ts";
import { createHandoffServer, type HandoffAuditEvent } from "../src/index.ts";

describe("packages/bridge visible human handoff server", () => {
  test("enforces auth, redaction, strict JSON validation, input forwarding (click/move/scroll/type/key), cancel revocation, and observer fail-closed", async () => {
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><meta charset="utf-8"><title>Handoff Input Target</title></head>
          <body style="margin:0;height:2400px;">
            <input id="box" type="text" style="position:fixed;left:40px;top:40px;width:220px;height:36px;" />
            <div id="events" data-moves="0" data-keys="" data-scroll-y="0" style="position:fixed;left:40px;top:100px;"></div>
            <script>
              const evEl = document.querySelector("#events");
              let moves = 0;
              const keys = [];
              window.addEventListener("mousemove", () => {
                moves += 1;
                evEl.dataset.moves = String(moves);
              });
              window.addEventListener("keydown", (e) => {
                keys.push(e.key);
                evEl.dataset.keys = keys.join(",");
              });
              window.addEventListener("scroll", () => {
                evEl.dataset.scrollY = String(Math.round(window.scrollY));
              });
            </script>
          </body>
        </html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const audits: HandoffAuditEvent[] = [];

    try {
      const deadline = Date.now() + 25_000;
      const pending = await provider.acquire(
        {
          principalId: "handoff-unit-1",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [fixtureOrigin] },
          deadlineMs: deadline,
        },
        "handoff-req-1",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const ownerControl = await provider.openControl(lease, "full", { token: controlToken.token });
      await ownerControl.navigate(`${fixtureOrigin}/?token=secret_query_val#secret-fragment-xyz`, {
        waitUntil: "load",
      });

      // Observer control MUST fail closed when attempting to start an interactive handoff server
      const obsToken = provider.issueControlToken(lease.leaseId, lease.generation, {
        role: "observer",
        capability: "read",
      });
      const obsControl = await provider.openControl(lease, "read", {
        token: obsToken.token,
        role: "observer",
      });
      await expect(
        createHandoffServer({
          control: obsControl,
          leaseId: lease.leaseId,
          generation: lease.generation,
        }),
      ).rejects.toThrow(ControlAuthError);
      await obsControl.close();

      const seenHumanSeqs: number[] = [];
      const handoff = await createHandoffServer({
        control: ownerControl,
        leaseId: lease.leaseId,
        generation: lease.generation,
        reason: "interactive_challenge",
        ttlMs: 15_000,
        onHumanInput: (seq) => seenHumanSeqs.push(seq),
        onAudit: (ev) => audits.push(ev),
      });
      expect(handoff.humanInteractionSeq).toBe(0);

      // Never expose raw #cdp and keep token hashed consistently
      expect("cdp" in (handoff as unknown as Record<string, unknown>)).toBe(false);
      expect(handoff.tokenHash).toBe(hashScopedToken(handoff.token));
      expect(handoff.url).not.toContain(handoff.token);

      // Unauthenticated and wrong tokens rejected with 401; raw token never recorded in audit events
      expect((await fetch(handoff.statusUrl)).status).toBe(401);
      expect((await fetch(`${handoff.statusUrl}?token=wrong_secret_tok_99`)).status).toBe(401);
      expect(JSON.stringify(audits)).not.toContain("wrong_secret_tok_99");

      const authHeaders = { authorization: `Bearer ${handoff.token}` };

      // Status redacts query token + fragment
      const statusRes = await fetch(handoff.statusUrl, { headers: authHeaders });
      expect(statusRes.status).toBe(200);
      const statusJson = (await statusRes.json()) as {
        status: string;
        reason: string;
        redactedUrl: string;
      };
      expect(statusJson.status).toBe("paused");
      expect(statusJson.reason).toBe("interactive_challenge");
      expect(statusJson.redactedUrl).not.toContain("secret_query_val");
      expect(statusJson.redactedUrl).not.toContain("secret-fragment-xyz");

      // Query-param auth also works for top-level HTML UI without embedding raw token
      const uiRes = await fetch(`${handoff.url}?token=${encodeURIComponent(handoff.token)}`);
      expect(uiRes.status).toBe(200);
      const html = await uiRes.text();
      expect(html).toContain("Belljar Handoff");
      expect(html).not.toContain(handoff.token);

      // Strict JSON object validation (null, array, primitive, malformed JSON, invalid coords/type -> 400)
      for (const badBody of [
        "null",
        "[]",
        "42",
        "{broken",
        '{"type":"unknown"}',
        '{"type":"click","x":-1,"y":10}',
      ]) {
        const res = await fetch(handoff.inputUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: badBody,
        });
        expect(res.status).toBe(400);
      }

      // Forward move, click, type, key, and scroll events into headless Chrome
      const postInput = (payload: Record<string, unknown>) =>
        fetch(handoff.inputUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify(payload),
        });

      expect((await postInput({ type: "move", x: 100, y: 55 })).status).toBe(200);
      expect((await postInput({ type: "click", x: 120, y: 55 })).status).toBe(200);
      expect((await postInput({ type: "type", text: "belljar-handoff" })).status).toBe(200);
      expect((await postInput({ type: "key", key: "Enter" })).status).toBe(200);
      const scrollRes = await postInput({ type: "scroll", x: 300, y: 300, deltaY: 280 });
      expect(scrollRes.status).toBe(200);
      const scrollJson = (await scrollRes.json()) as { ok: boolean; humanInteractionSeq: number };
      expect(scrollJson.humanInteractionSeq).toBe(5);
      expect(handoff.humanInteractionSeq).toBe(5);
      expect(seenHumanSeqs).toEqual([1, 2, 3, 4, 5]);
      const statusAfterInput = (await (await fetch(handoff.statusUrl, { headers: authHeaders })).json()) as {
        humanInteractionSeq: number;
      };
      expect(statusAfterInput.humanInteractionSeq).toBe(5);
      let domState = { value: "", moves: 0, keys: [] as string[], scrollY: 0 };
      const pollDeadline = Date.now() + 1_500;
      while (Date.now() < pollDeadline) {
        domState = await ownerControl.evaluateIsolated<{
          value: string;
          moves: number;
          keys: string[];
          scrollY: number;
        }>(`(() => {
          const ev = document.querySelector("#events");
          return {
            value: document.querySelector("#box").value,
            moves: Number(ev?.dataset.moves || "0"),
            keys: (ev?.dataset.keys || "").split(",").filter(Boolean),
            scrollY: Number(ev?.dataset.scrollY || "0"),
          };
        })()`);
        if (domState.scrollY > 0 && domState.value === "belljar-handoff" && domState.keys.includes("Enter")) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(domState.value).toBe("belljar-handoff");
      expect(domState.moves).toBeGreaterThanOrEqual(1);
      expect(domState.keys).toContain("Enter");
      expect(domState.scrollY).toBeGreaterThan(0);

      // Open SSE stream, then cancel handoff -> closes stream, revokes token (401), resolves waitForResolution()
      const sseController = new AbortController();
      const sseRes = await fetch(handoff.streamUrl, {
        headers: authHeaders,
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      await reader.read(); // connected comment / initial chunk

      const resolutionP = handoff.waitForResolution();
      const cancelRes = await fetch(handoff.cancelUrl, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: "{}",
      });
      expect(cancelRes.status).toBe(200);

      const resolution = await resolutionP;
      expect(resolution.status).toBe("cancelled");
      expect(handoff.status).toBe("cancelled");

      // Stream drains to done immediately on cancel
      let streamClosed = false;
      for (let i = 0; i < 5; i++) {
        const chunk = await reader.read();
        if (chunk.done) {
          streamClosed = true;
          break;
        }
      }
      sseController.abort();
      expect(streamClosed).toBe(true);

      // Revoked token returns 401 immediately
      expect((await fetch(handoff.statusUrl, { headers: authHeaders })).status).toBe(401);
      expect(
        (
          await fetch(handoff.inputUrl, {
            method: "POST",
            headers: { ...authHeaders, "content-type": "application/json" },
            body: JSON.stringify({ type: "key", key: "Enter" }),
          })
        ).status,
      ).toBe(401);

      expect(JSON.stringify(audits)).not.toContain(handoff.token);

      await handoff.close();
      expect(handoff.isClosed).toBe(true);
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  }, 30_000);

  test("auto-cleans up on TTL expiry and on abrupt lease end() with zero leaked PIDs", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const deadline = Date.now() + 20_000;
      const pending = await provider.acquire(
        {
          principalId: "handoff-ttl-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: {},
          deadlineMs: deadline,
        },
        "handoff-ttl-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });

      // 1. Short TTL auto-expires, resolves waitForResolution(), and closes server
      const expiring = await createHandoffServer({
        control,
        leaseId: lease.leaseId,
        generation: lease.generation,
        ttlMs: 120,
      });
      const expiredRes = await expiring.waitForResolution();
      expect(expiredRes.status).toBe("expired");
      expect(expiring.status).toBe("expired");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(expiring.isClosed).toBe(true);

      // 2. Abrupt provider.end() closes an active handoff server automatically
      const activeHandoff = await createHandoffServer({
        control,
        leaseId: lease.leaseId,
        generation: lease.generation,
        ttlMs: 15_000,
      });
      const abruptResolutionP = activeHandoff.waitForResolution();
      await provider.end(lease.leaseId, lease.generation, "client_ended");
      const abruptRes = await abruptResolutionP;
      expect(abruptRes.status).toBe("expired");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(activeHandoff.isClosed).toBe(true);
    } finally {
      await provider.close();
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("keeps live SSE viewer connected while another caller runs GET /snapshot, POST /input, and POST /resume", async () => {
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html>
        <html>
          <head><meta charset="utf-8"><title>Live Co-Pilot Target</title></head>
          <body style="margin:0;padding:24px;background:#ffffff;font-family:sans-serif;">
            <h1>Challenge Gate</h1>
            <input id="code" type="text" placeholder="Enter code" style="width:260px;height:40px;font-size:18px;" />
            <button id="submit" type="button" style="width:140px;height:40px;font-size:16px;">Verify</button>
            <a id="secret-link" href="/next?token=link_secret_123#frag_secret">Next Step</a>
            <div id="banner" style="margin-top:20px;padding:24px;background:#eee;font-size:24px;">pending</div>
            <script>
              document.querySelector("#submit").addEventListener("click", () => {
                const v = document.querySelector("#code").value;
                const b = document.querySelector("#banner");
                b.textContent = "verified:" + v;
                b.style.background = "#10b981";
                b.style.color = "#ffffff";
              });
            </script>
          </body>
        </html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const deadline = Date.now() + 25_000;
      const pending = await provider.acquire(
        {
          principalId: "handoff-simultaneous-1",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [fixtureOrigin] },
          deadlineMs: deadline,
        },
        "handoff-simultaneous-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      await control.navigate(`${fixtureOrigin}/?token=url_secret_999#frag_url`, { waitUntil: "load" });

      let resumedCallbackCalls = 0;
      const handoff = await createHandoffServer({
        control,
        leaseId: lease.leaseId,
        generation: lease.generation,
        reason: "interactive_challenge",
        ttlMs: 20_000,
        onResume: () => {
          resumedCallbackCalls += 1;
          return { profileSaved: false };
        },
      });

      const authHeaders = { authorization: `Bearer ${handoff.token}` };

      // Unauthenticated and malformed snapshot requests fail closed
      expect((await fetch(handoff.snapshotUrl)).status).toBe(401);
      expect((await fetch(`${handoff.snapshotUrl}?maxNodes=0`, { headers: authHeaders })).status).toBe(400);
      expect(
        (await fetch(`${handoff.snapshotUrl}?includeText=invalid`, { headers: authHeaders })).status,
      ).toBe(400);
      expect((await fetch(handoff.snapshotUrl, { method: "POST", headers: authHeaders })).status).toBe(405);

      // Connect a live SSE viewer and consume frames continuously in the background
      const sseController = new AbortController();
      const sseRes = await fetch(handoff.streamUrl, {
        headers: authHeaders,
        signal: sseController.signal,
      });
      expect(sseRes.status).toBe(200);
      const reader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const receivedFrames: Array<{ index: number; width: number; height: number }> = [];
      let streamClosedCleanly = false;

      const ssePump = (async () => {
        let buffer = "";
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            streamClosedCleanly = true;
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const blocks = buffer.split("\n\n");
          buffer = blocks.pop() ?? "";
          for (const block of blocks) {
            const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
            if (!dataLine) continue;
            const parsed = JSON.parse(dataLine.slice(6)) as {
              index: number;
              width: number;
              height: number;
              data: string;
            };
            if (parsed.data) {
              receivedFrames.push({ index: parsed.index, width: parsed.width, height: parsed.height });
            }
          }
        }
      })();

      const waitForFrames = async (minCount: number, timeoutMs = 4_000): Promise<void> => {
        const start = Date.now();
        while (receivedFrames.length < minCount && Date.now() - start < timeoutMs) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      };

      await waitForFrames(1);
      expect(handoff.activeViewers).toBe(1);
      expect(receivedFrames.length).toBeGreaterThanOrEqual(1);
      const framesBeforeInput = receivedFrames.length;

      // Second authorized caller fetches compact isolated-world snapshot while SSE viewer watches
      const snap1Res = await fetch(handoff.snapshotUrl, { headers: authHeaders });
      expect(snap1Res.status).toBe(200);
      const snap1 = (await snap1Res.json()) as HandoffPageSnapshot;
      expect(snap1.handoffId).toBe(handoff.handoffId);
      expect(snap1.leaseId).toBe(lease.leaseId);
      expect(snap1.redactedUrl).toBe(snap1.url);
      expect(snap1.redactedUrl).not.toContain("url_secret_999");
      expect(snap1.redactedUrl).not.toContain("frag_url");
      expect(snap1.tree).not.toContain("url_secret_999");
      expect(snap1.tree).not.toContain("link_secret_123");
      expect(snap1.tree).not.toContain("frag_secret");
      expect(JSON.stringify(snap1.nodes)).not.toContain("link_secret_123");
      expect(JSON.stringify(snap1.nodes)).not.toContain("frag_secret");
      expect(snap1.interactiveCount).toBeGreaterThanOrEqual(3);
      expect(snap1.estimatedTokens).toBeGreaterThan(0);
      expect(snap1.snapshotMs).toBeGreaterThanOrEqual(1);

      const inputNode = Object.values(snap1.nodes).find((n) => n.role === "textbox");
      const btnNode = Object.values(snap1.nodes).find((n) => n.role === "button");
      expect(inputNode?.ref).toMatch(/^@e\d+$/);
      expect(btnNode?.ref).toMatch(/^@e\d+$/);
      expect(inputNode?.rect).toBeDefined();
      expect(btnNode?.rect).toBeDefined();

      // Use snapshot coordinates via POST /input while SSE viewer remains connected
      const postInput = (payload: Record<string, unknown>) =>
        fetch(handoff.inputUrl, {
          method: "POST",
          headers: { ...authHeaders, "content-type": "application/json" },
          body: JSON.stringify(payload),
        });

      expect(
        (
          await postInput({
            type: "click",
            x: Math.round(inputNode!.rect!.x + inputNode!.rect!.width / 2),
            y: Math.round(inputNode!.rect!.y + inputNode!.rect!.height / 2),
          })
        ).status,
      ).toBe(200);
      expect((await postInput({ type: "type", text: "copilot-42" })).status).toBe(200);
      expect(
        (
          await postInput({
            type: "click",
            x: Math.round(btnNode!.rect!.x + btnNode!.rect!.width / 2),
            y: Math.round(btnNode!.rect!.y + btnNode!.rect!.height / 2),
          })
        ).status,
      ).toBe(200);

      // Live viewer stays connected and receives updated frame(s) reflecting the visual change
      await waitForFrames(framesBeforeInput + 1);
      expect(handoff.activeViewers).toBe(1);
      expect(receivedFrames.length).toBeGreaterThan(framesBeforeInput);

      // Snapshot reflects the mutated DOM state
      const snap2Res = await fetch(handoff.snapshotUrl, { headers: authHeaders });
      expect(snap2Res.status).toBe(200);
      const snap2 = (await snap2Res.json()) as HandoffPageSnapshot;
      expect(snap2.tree).toContain("verified:copilot-42");

      // Resume closes the SSE viewer cleanly and revokes /snapshot immediately
      const resolutionP = handoff.waitForResolution();
      const resumeRes = await fetch(handoff.resumeUrl, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ saveProfile: false }),
      });
      expect(resumeRes.status).toBe(200);
      const resolution = await resolutionP;
      expect(resolution.status).toBe("resumed");
      expect(resumedCallbackCalls).toBe(1);

      await ssePump;
      sseController.abort();
      expect(streamClosedCleanly).toBe(true);
      expect(handoff.activeViewers).toBe(0);
      expect((await fetch(handoff.snapshotUrl, { headers: authHeaders })).status).toBe(401);

      await handoff.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("drains accepted in-flight human input before onResume, enforces same-origin browser mutation guard, and supports #token= fragment UI flow", async () => {
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><body><input id="box" type="text" autofocus /></body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const deadline = Date.now() + 25_000;
      const pending = await provider.acquire(
        {
          principalId: "handoff-drain-guard",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
          egressPolicy: { allowLoopbackOrigins: [fixtureOrigin] },
          deadlineMs: deadline,
        },
        "handoff-drain-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      await control.navigate(`${fixtureOrigin}/`, { waitUntil: "load" });

      // Intercept guarded CDP on a mockable wrapper via monkeypatching Input.insertText latency
      const events: string[] = [];
      let resumeSeenSeq = -1;

      const handoff = await createHandoffServer({
        control,
        leaseId: lease.leaseId,
        generation: lease.generation,
        reason: "manual",
        ttlMs: 20_000,
        onHumanInput: (seq) => {
          events.push(`input_done:${seq}`);
        },
        onResume: ({ humanInteractionSeq }) => {
          resumeSeenSeq = humanInteractionSeq;
          events.push(`on_resume:${humanInteractionSeq}`);
          return { profileSaved: false };
        },
      });
      const authHeaders = { authorization: `Bearer ${handoff.token}` };
      const serverOrigin = `http://127.0.0.1:${handoff.port}`;

      // 1. Cross-origin browser mutation requests MUST be rejected with 403 even with a valid Bearer token
      for (const endpoint of [handoff.inputUrl, handoff.resumeUrl, handoff.cancelUrl]) {
        const badOrigin = await fetch(endpoint, {
          method: "POST",
          headers: {
            ...authHeaders,
            "content-type": "application/json",
            origin: "https://evil.example",
          },
          body: JSON.stringify({ type: "key", key: "Enter" }),
        });
        expect(badOrigin.status).toBe(403);

        const badFetchSite = await fetch(endpoint, {
          method: "POST",
          headers: {
            ...authHeaders,
            "content-type": "application/json",
            "sec-fetch-site": "cross-site",
          },
          body: JSON.stringify({ type: "key", key: "Enter" }),
        });
        expect(badFetchSite.status).toBe(403);
      }

      // 2. Query-string ?token= MUST NOT authorize mutation endpoints
      const qsMutation = await fetch(`${handoff.inputUrl}?token=${encodeURIComponent(handoff.token)}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "key", key: "Enter" }),
      });
      expect(qsMutation.status).toBe(401);

      // 3. Fragment viewer shell (/view) serves clean HTML with ZERO secret/URL leak and parses location.hash
      const viewRes = await fetch(`${handoff.url}/view`);
      expect(viewRes.status).toBe(200);
      const viewHtml = await viewRes.text();
      expect(viewHtml).toContain("window.location.hash");
      expect(viewHtml).toContain("window.history?.replaceState");
      expect(viewHtml).not.toContain(handoff.token);
      expect(viewHtml).not.toContain(fixtureOrigin);

      // 4. Deterministically hold an accepted in-flight Input.insertText open while POST /resume arrives:
      //    resume MUST wait for the in-flight input to complete BEFORE invoking onResume, and reject late inputs!
      const bridge = getGuardedControlBridge(control)!;
      const origDispatch = bridge.dispatchGuardedCdp;
      let releaseSlowInput!: () => void;
      const slowInputStarted = new Promise<void>((resolve) => {
        bridge.dispatchGuardedCdp = (async (method, params, opts) => {
          if (method === "Input.insertText") {
            events.push("input_cdp_start");
            resolve();
            await new Promise<void>((r) => {
              releaseSlowInput = r;
            });
            const res = await origDispatch(method, params, opts);
            events.push("input_cdp_end");
            return res;
          }
          return origDispatch(method, params, opts);
        }) as typeof bridge.dispatchGuardedCdp;
      });

      const inputPromise = fetch(handoff.inputUrl, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          origin: serverOrigin,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ type: "type", text: "drained-before-resume" }),
      });

      await slowInputStarted;

      // Fire POST /resume while Input.insertText is still in-flight
      let resumeResolved = false;
      const resumePromise = fetch(handoff.resumeUrl, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          origin: serverOrigin,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ saveProfile: false }),
      }).then((r) => {
        resumeResolved = true;
        return r;
      });

      // Give resume time to enter resolving=true and await pendingInputs
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(resumeResolved).toBe(false);
      expect(events).toEqual(["input_cdp_start"]);

      // Any NEW input admitted after resume entered resolving=true MUST be refused with 409!
      const rejectedMidResume = await fetch(handoff.inputUrl, {
        method: "POST",
        headers: {
          ...authHeaders,
          "content-type": "application/json",
          origin: serverOrigin,
          "sec-fetch-site": "same-origin",
        },
        body: JSON.stringify({ type: "type", text: "should-not-land" }),
      });
      expect(rejectedMidResume.status).toBe(409);

      // Release the accepted in-flight input -> finishes CDP, publishes seq=1, THEN onResume executes!
      releaseSlowInput();
      const [inputRes, resumeRes] = await Promise.all([inputPromise, resumePromise]);
      bridge.dispatchGuardedCdp = origDispatch;

      expect(inputRes.status).toBe(200);
      expect(resumeRes.status).toBe(200);
      expect(resumeSeenSeq).toBe(1);
      expect(events).toEqual(["input_cdp_start", "input_cdp_end", "input_done:1", "on_resume:1"]);

      // Late input after resume MUST be rejected (401 revoked) and never land
      const lateInput = await fetch(handoff.inputUrl, {
        method: "POST",
        headers: { ...authHeaders, "content-type": "application/json" },
        body: JSON.stringify({ type: "type", text: "after-resume" }),
      });
      expect(lateInput.status).toBe(401);

      await handoff.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });

  test("GET /view serves a 100% static generic shell with zero unauthenticated session metadata while authenticated GET /status returns expiresAtMs, viewport, and profileSaveAvailable", async () => {
    const fixture = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<!doctype html><html><head><title>Secret Viewport Page</title></head><body>ok</body></html>");
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const fixtureOrigin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const deadline = Date.now() + 25_000;
      const pending = await provider.acquire(
        {
          principalId: "handoff-static-view",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1337, height: 777 } },
          egressPolicy: { allowLoopbackOrigins: [fixtureOrigin] },
          deadlineMs: deadline,
        },
        "handoff-static-view-req",
        deadline,
      );
      expect(pending.ok).toBe(true);
      if (!pending.ok) return;

      const { lease, controlToken } = await provider.ready(pending);
      const control = await provider.openControl(lease, "full", { token: controlToken.token });
      await control.navigate(`${fixtureOrigin}/private-path`, { waitUntil: "load" });

      let viewHtmlA = "";
      let viewCspA = "";
      const handoffA = await createHandoffServer({
        control,
        leaseId: lease.leaseId,
        generation: lease.generation,
        reason: "interactive_challenge",
        ttlMs: 17_500,
        profileSaveAvailable: true,
        maxWidth: 1337,
        maxHeight: 777,
      });
      try {
        const viewResA = await fetch(`${handoffA.url}/view`);
        expect(viewResA.status).toBe(200);
        viewCspA = viewResA.headers.get("content-security-policy") ?? "";
        viewHtmlA = await viewResA.text();

        expect(viewHtmlA).not.toContain(String(handoffA.expiresAtMs));
        expect(viewHtmlA).not.toContain("1337");
        expect(viewHtmlA).not.toContain("777");
        expect(viewHtmlA).not.toContain(handoffA.handoffId);
        expect(viewHtmlA).not.toContain(lease.leaseId);
        expect(viewHtmlA).not.toContain(handoffA.token);
        expect(viewHtmlA).not.toContain("interactive_challenge");
        expect(viewHtmlA).not.toContain(fixtureOrigin);
        expect(viewHtmlA).not.toContain("Secret Viewport Page");
        expect(viewHtmlA).not.toContain("data-expires-at");
        expect(viewHtmlA).not.toContain("data-viewport-width");
        expect(viewHtmlA).not.toContain("data-base-path");

        // Unauthenticated /status still fails closed
        expect((await fetch(handoffA.statusUrl)).status).toBe(401);

        // Authenticated GET /status returns expiresAtMs, viewport, and profileSaveAvailable cleanly
        const statusResA = await fetch(handoffA.statusUrl, {
          headers: { authorization: `Bearer ${handoffA.token}` },
        });
        expect(statusResA.status).toBe(200);
        const statusA = (await statusResA.json()) as {
          handoffId: string;
          expiresAtMs: number;
          viewport: { width: number; height: number };
          profileSaveAvailable: boolean;
          reason: string;
          redactedUrl: string;
        };
        expect(statusA.handoffId).toBe(handoffA.handoffId);
        expect(statusA.expiresAtMs).toBe(handoffA.expiresAtMs);
        expect(statusA.viewport.width).toBe(1337);
        expect(statusA.viewport.height).toBeGreaterThan(0);
        expect(statusA.viewport.height).toBeLessThanOrEqual(777);
        expect(viewHtmlA).not.toContain(String(statusA.viewport.width));
        expect(viewHtmlA).not.toContain(String(statusA.viewport.height));
        expect(statusA.profileSaveAvailable).toBe(true);
        expect(statusA.reason).toBe("interactive_challenge");
        expect(statusA.redactedUrl).toContain(`${fixtureOrigin}/private-path`);
      } finally {
        await handoffA.close();
      }

      const handoffB = await createHandoffServer({
        control,
        leaseId: lease.leaseId,
        generation: lease.generation,
        reason: "manual",
        ttlMs: 24_000,
        profileSaveAvailable: false,
      });
      try {
        const viewResB = await fetch(`${handoffB.url}/view`);
        expect(viewResB.status).toBe(200);
        const viewCspB = viewResB.headers.get("content-security-policy") ?? "";
        const viewHtmlB = await viewResB.text();

        // /view MUST enforce nonce-based CSP (zero 'unsafe-inline'), use distinct nonces per response,
        // and stay a 100% static generic HTML shell (byte-for-byte identical once nonces are normalized).
        const extractCspNonce = (csp: string): string => {
          expect(csp).not.toContain("'unsafe-inline'");
          const scriptNonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1] ?? "";
          const styleNonce = csp.match(/style-src 'nonce-([^']+)'/)?.[1] ?? "";
          expect(scriptNonce.length).toBeGreaterThan(0);
          expect(styleNonce).toBe(scriptNonce);
          return scriptNonce;
        };
        const extractHtmlNonces = (html: string): string[] =>
          [...html.matchAll(/\bnonce="([^"]+)"/g)].map((m) => m[1] ?? "");

        const nonceA = extractCspNonce(viewCspA);
        const nonceB = extractCspNonce(viewCspB);
        expect(nonceA).not.toBe(nonceB);
        const htmlNoncesA = extractHtmlNonces(viewHtmlA);
        const htmlNoncesB = extractHtmlNonces(viewHtmlB);
        expect(htmlNoncesA.length).toBeGreaterThanOrEqual(2);
        expect(htmlNoncesA.every((n) => n === nonceA)).toBe(true);
        expect(htmlNoncesB.length).toBeGreaterThanOrEqual(2);
        expect(htmlNoncesB.every((n) => n === nonceB)).toBe(true);
        const normalizeNonce = (html: string) => html.replace(/\bnonce="[^"]+"/g, 'nonce="NONCE"');
        expect(normalizeNonce(viewHtmlA)).toBe(normalizeNonce(viewHtmlB));
        expect(viewHtmlB).not.toContain(String(handoffB.expiresAtMs));

        const statusResB = await fetch(handoffB.statusUrl, {
          headers: { authorization: `Bearer ${handoffB.token}` },
        });
        expect(statusResB.status).toBe(200);
        const statusB = (await statusResB.json()) as {
          expiresAtMs: number;
          viewport: { width: number; height: number };
          profileSaveAvailable: boolean;
        };
        expect(statusB.expiresAtMs).toBe(handoffB.expiresAtMs);
        expect(statusB.viewport.width).toBe(1337);
        expect(statusB.viewport.height).toBeGreaterThan(0);
        expect(statusB.viewport.height).toBeLessThanOrEqual(777);
        expect(statusB.profileSaveAvailable).toBe(false);
      } finally {
        await handoffB.close();
      }

      await provider.end(lease.leaseId, lease.generation, "completed");
    } finally {
      await provider.close();
      await new Promise<void>((resolve) => fixture.close(() => resolve()));
    }
    expect(provider.liveTrackedPids).toEqual([]);
  });
});
