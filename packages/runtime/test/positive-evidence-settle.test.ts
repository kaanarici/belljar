// SPDX-License-Identifier: Apache-2.0
// Positive destination evidence + adaptive pre-click stability (P19 Arm B2) against real Chrome.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { LocalLeaseProvider } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function buildFixtureHtml(nonce: string, mode: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>P19 ${mode}</title><style>
    body { font-family: system-ui, sans-serif; padding: 24px; }
    button, a { display: inline-block; margin: 8px 0; padding: 8px 16px; font-size: 14px; }
    #move-zone { position: relative; height: 140px; width: 320px; border: 1px solid #ccc; margin-top: 12px; }
    #decoy-btn { position: absolute; left: 10px; top: 10px; z-index: 1; }
    #move-btn { position: absolute; left: 10px; top: 10px; z-index: 2; }
    @keyframes slideDown { from { transform: translateY(0px); } to { transform: translateY(80px); } }
    .css-moving { animation: slideDown 350ms linear forwards; }
  </style></head><body>
    <div id="live-ticker">tick:0</div>
    <div id="banner">-</div>
    <div id="status">idle</div>
    <div id="rerender-host"><button id="rerender-btn" type="button">Rerender Submit</button></div>
    <div id="delegated-host"><button id="delegated-dead-btn" type="button">Delegated Dead</button></div>
    <a id="dead-link" href="#dead">Dead Link</a>
    <div>
      <button id="delayed-nav-js-btn" type="button">Delayed JS Nav</button>
      <a id="delayed-nav-server-link" href="/slow-redirect?nonce=${encodeURIComponent(nonce)}&delayMs=160">Delayed Server Nav</a>
      <button id="delayed-api-btn" type="button">Delayed API</button>
      <button id="noop-silent-btn" type="button">Silent No-Op</button>
      <button id="noop-ticker-btn" type="button">Ticker No-Op</button>
      <button id="noop-spinner-btn" type="button">Spinner No-Op</button>
      <button id="dead-order-btn" type="button">Place Order Dead</button>
      <button id="live-order-btn" type="button">Place Order Live</button>
      <button id="get-search-btn" type="button">Search Items</button>
      <button id="dom-counter-btn" type="button">Increment Counter</button>
      <span id="dom-counter">0</span>
      <button id="delayed-order-btn" type="button">Delayed Order</button>
      <button id="once-delayed-btn" type="button">Once Delayed Order</button>
      <button id="reject-500-btn" type="button">Reject 500</button>
      <button id="reject-422-btn" type="button">Reject 422</button>
      <button id="lost-reset-btn" type="button">Lost Reset</button>
      <button id="lost-hang-btn" type="button">Lost Hang</button>
      <label><input id="local-checkbox" type="checkbox" /> Local Toggle</label>
    </div>
    <div id="move-zone">
      <button id="decoy-btn" type="button">Decoy Danger</button>
      <button id="move-btn" type="button">Moving Submit</button>
    </div>
    <script>
      const NONCE = ${JSON.stringify(nonce)};
      const MODE = ${JSON.stringify(mode)};
      const statusEl = document.getElementById("status");
      const tickerEl = document.getElementById("live-ticker");
      const bannerEl = document.getElementById("banner");
      if (MODE === "ambient_ticker") {
        let t = 0;
        setInterval(() => { t += 1; tickerEl.textContent = "tick:" + t; }, 15);
      }
      if (MODE === "poll" || MODE === "all_noise" || MODE === "live_with_noise") {
        setInterval(() => fetch("/api/poll").then((r) => r.text()).catch(() => {}), 40);
      }
      if (MODE === "busy") {
        // Draws in every task, and so also while the click is handled.
        const { port1, port2 } = new MessageChannel();
        let t = 0;
        port1.onmessage = () => { tickerEl.textContent = "tick:" + (++t); setTimeout(() => port2.postMessage(0)); };
        port2.postMessage(0);
        document.getElementById("delegated-host").addEventListener("click", () => {
          const until = performance.now() + 20;
          while (performance.now() < until) {}
          tickerEl.textContent = "tick:" + (++t);
        });
      }
      if (MODE === "post_poll") {
        setInterval(() => fetch("/api/poll", { method: "POST" }).catch(() => {}), 10);
        document.getElementById("delegated-host").addEventListener("click", () => {});
      }
      document.getElementById("dead-link").addEventListener("click", (ev) => ev.preventDefault());
      if (MODE === "hash" || MODE === "all_noise") {
        let h = 0;
        setInterval(() => { location.hash = "slide-" + (++h); }, 40);
      }
      if (MODE === "late" || MODE === "all_noise") {
        setTimeout(() => { bannerEl.textContent = "Prices updated"; }, 230);
      }
      if (MODE === "thirdparty" || MODE === "all_noise" || MODE === "live_with_noise") {
        setInterval(() => fetch("http://127.0.0.1:9/x").catch(() => {}), 40);
      }
      if (MODE === "all_noise") {
        document.getElementById("delegated-host").addEventListener("click", (ev) => {
          if (ev.target && ev.target.id === "nonexistent-real-btn") fetch("/api/order?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        });
      }
      document.getElementById("live-order-btn").addEventListener("click", async () => {
        const r = await fetch("/api/order?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        const d = await r.json();
        statusEl.textContent = "ordered:" + d.key;
      });
      let searchSeq = 0;
      document.getElementById("get-search-btn").addEventListener("click", async () => {
        searchSeq += 1;
        const r = await fetch("/api/search?nonce=" + encodeURIComponent(NONCE) + "&q=" + searchSeq);
        const d = await r.json();
        statusEl.textContent = "search:" + d.q;
      });
      let domCount = 0;
      document.getElementById("dom-counter-btn").addEventListener("click", () => {
        domCount += 1;
        document.getElementById("dom-counter").textContent = String(domCount);
      });
      if (MODE.startsWith("delayed_order_")) {
        const ms = Number(MODE.slice("delayed_order_".length));
        document.getElementById("delayed-order-btn").addEventListener("click", () => {
          setTimeout(() => { fetch("/api/order?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); }, ms);
        });
      }
      if (MODE === "once_delayed") {
        document.getElementById("once-delayed-btn").addEventListener("pointerdown", () => {
          setTimeout(() => { fetch("/api/order?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); }, 350);
        }, { once: true });
      }
      document.getElementById("delayed-nav-js-btn").addEventListener("click", () => {
        setTimeout(() => { location.assign("/dest?case=delayed_nav_js&nonce=" + encodeURIComponent(NONCE)); }, 130);
      });
      document.getElementById("delayed-api-btn").addEventListener("click", async () => {
        statusEl.textContent = "Submitting...";
        const r = await fetch("/api/delayed?nonce=" + encodeURIComponent(NONCE) + "&delayMs=130", { method: "POST" });
        const d = await r.json();
        statusEl.textContent = "committed:" + d.key;
      });
      document.getElementById("noop-spinner-btn").addEventListener("click", () => {
        statusEl.textContent = "Working...";
        setTimeout(() => { statusEl.textContent = "idle"; }, 85);
      });
      for (const [id, code] of [["reject-500-btn", 500], ["reject-422-btn", 422]]) {
        document.getElementById(id).addEventListener("click", async () => {
          statusEl.textContent = "Submitting...";
          const r = await fetch("/api/reject?status=" + code + "&nonce=" + encodeURIComponent(NONCE), { method: "POST" });
          await r.text();
          statusEl.textContent = "rejected:" + r.status;
        });
      }
      document.getElementById("lost-reset-btn").addEventListener("click", async () => {
        statusEl.textContent = "Submitting...";
        try { await fetch("/api/lost-reset?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); } catch { statusEl.textContent = "net-err"; }
      });
      document.getElementById("lost-hang-btn").addEventListener("click", async () => {
        statusEl.textContent = "Submitting...";
        try { await fetch("/api/lost-hang?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); } catch { statusEl.textContent = "net-err"; }
      });
      const wireRerender = (el) => el.addEventListener("click", async () => {
        const r = await fetch("/api/rerender?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        const d = await r.json();
        statusEl.textContent = "rerender:" + d.key;
      });
      wireRerender(document.getElementById("rerender-btn"));
      document.addEventListener("p19:rerender", () => {
        const host = document.getElementById("rerender-host");
        const spacer = document.createElement("div");
        spacer.style.height = "48px";
        spacer.textContent = "Banner";
        const fresh = document.createElement("button");
        fresh.id = "rerender-btn";
        fresh.type = "button";
        fresh.textContent = "Rerender Submit";
        wireRerender(fresh);
        host.replaceChildren(spacer, fresh);
      });
      document.getElementById("decoy-btn").addEventListener("click", () => {
        fetch("/api/decoy?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      });
      document.getElementById("move-btn").addEventListener("click", async () => {
        const r = await fetch("/api/move?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
        const d = await r.json();
        statusEl.textContent = "moved:" + d.key;
      });
      document.addEventListener("p19:css-move", () => {
        const mb = document.getElementById("move-btn");
        mb.classList.remove("css-moving");
        void mb.offsetWidth;
        mb.classList.add("css-moving");
      });
      document.addEventListener("p19:raf-move", () => {
        const mb = document.getElementById("move-btn");
        const start = performance.now();
        const step = (now) => {
          const p = Math.min(1, (now - start) / 350);
          mb.style.transform = "translateY(" + Math.round(p * 80) + "px)";
          if (p < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      });
    </script></body></html>`;
}

describe("positive destination evidence settle (P19 Arm B2)", () => {
  const counts = new Map<string, number>();
  const bump = (k: string) => counts.set(k, (counts.get(k) ?? 0) + 1);
  const hungSockets = new Set<net.Socket>();
  let srv: http.Server;
  let origin: string;
  let provider: LocalLeaseProvider;
  let session: RuntimeSession;
  let end: () => Promise<void>;

  beforeAll(async () => {
    srv = http.createServer(async (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const nonce = u.searchParams.get("nonce") ?? "n0";
      if (u.pathname === "/page") {
        const html = buildFixtureHtml(nonce, u.searchParams.get("mode") ?? "default");
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "content-length": String(Buffer.byteLength(html)),
          connection: "close",
        });
        res.end(html);
        return;
      }
      if (u.pathname === "/slow-redirect") {
        await sleep(Number(u.searchParams.get("delayMs") ?? "160"));
        bump(`nav_server:${nonce}`);
        res.writeHead(302, { location: `/dest?case=delayed_nav_server&nonce=${encodeURIComponent(nonce)}` });
        res.end();
        return;
      }
      if (u.pathname === "/dest") {
        const c = u.searchParams.get("case") ?? "";
        if (c === "delayed_nav_js") bump(`nav_js:${nonce}`);
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><body><main id="dest">dest:${c}:${nonce}</main></body></html>`);
        return;
      }
      if (u.pathname === "/api/delayed") {
        await sleep(Number(u.searchParams.get("delayMs") ?? "130"));
        bump(`api_delayed:${nonce}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, key: nonce }));
        return;
      }
      if (u.pathname === "/api/reject") {
        const status = Number(u.searchParams.get("status") ?? "500");
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      if (u.pathname === "/api/lost-reset") {
        bump(`lost_reset:${nonce}`);
        req.socket.write(
          'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n{"partial":',
        );
        req.socket.destroy();
        return;
      }
      if (u.pathname === "/api/lost-hang") {
        bump(`lost_hang:${nonce}`);
        hungSockets.add(req.socket);
        req.socket.once("close", () => hungSockets.delete(req.socket));
        return;
      }
      if (u.pathname === "/api/poll") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      if (u.pathname === "/api/order") {
        bump(`order:${nonce}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, key: nonce }));
        return;
      }
      if (u.pathname === "/api/search") {
        bump(`search:${nonce}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, q: u.searchParams.get("q") ?? "" }));
        return;
      }
      if (u.pathname === "/api/rerender" || u.pathname === "/api/move" || u.pathname === "/api/decoy") {
        bump(`${u.pathname.slice(5)}:${nonce}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, key: nonce }));
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;

    provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    const deadline = Date.now() + 60_000;
    const pending = await provider.acquire(
      {
        principalId: "p19-test",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy: { allowLoopbackOrigins: [origin, "http://127.0.0.1:9"] },
        deadlineMs: deadline,
      },
      "req-p19-test",
      deadline,
    );
    if (!pending.ok) throw new Error("lease acquisition failed");
    const { lease, controlToken } = await provider.ready(pending);
    session = new RuntimeSession(await provider.openControl(lease, "full", { token: controlToken.token }));
    end = async () => {
      await session.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    };
  }, 60_000);

  afterAll(async () => {
    for (const s of hungSockets) s.destroy();
    hungSockets.clear();
    await end?.();
    await provider?.close();
    await new Promise<void>((r) => srv?.close(() => r()));
    expect(provider.liveTrackedPids).toEqual([]);
  });

  async function openPage(nonce: string, mode = "default") {
    await session.goto(`${origin}/page?nonce=${encodeURIComponent(nonce)}&mode=${mode}`, {
      waitUntil: "load",
    });
    return session.snapshot({ diff: false });
  }

  test("delayed JS and server navigations confirm without missing effects", async () => {
    const s1 = await openPage("nav-exp");
    const r1 = await session.act({
      op: "click",
      target: s1.find({ role: "button", name: "Delayed JS Nav" })!.ref,
      expect: { urlContains: "/dest", textContains: "dest:delayed_nav_js:nav-exp" },
    });
    expect(r1.ok).toBe(true);
    expect(r1.effect).toBe("confirmed");
    expect(counts.get("nav_js:nav-exp")).toBe(1);

    const s2 = await openPage("nav-unann");
    const r2 = await session.act({
      op: "click",
      target: s2.find({ role: "button", name: "Delayed JS Nav" })!.ref,
    });
    expect(r2.ok).toBe(true);
    expect(r2.effect).toBe("confirmed");
    expect(r2.url).toContain("/dest");
    expect(counts.get("nav_js:nav-unann")).toBe(1);

    const s3 = await openPage("nav-srv");
    const r3 = await session.act({
      op: "click",
      target: s3.find({ role: "link", name: "Delayed Server Nav" })!.ref,
      expect: { urlContains: "/dest", textContains: "dest:delayed_nav_server:nav-srv" },
    });
    expect(r3.ok).toBe(true);
    expect(r3.effect).toBe("confirmed");
    expect(counts.get("nav_server:nav-srv")).toBe(1);
  });

  test("delayed API with synchronous spinner waits for 2xx and never confirms prematurely", async () => {
    const snap = await openPage("api-spin");
    const t0 = performance.now();
    const r = await session.act({
      op: "click",
      target: snap.find({ role: "button", name: "Delayed API" })!.ref,
    });
    const dt = performance.now() - t0;
    expect(r.ok).toBe(true);
    expect(r.effect).toBe("confirmed");
    expect(dt).toBeGreaterThanOrEqual(115);
    expect(counts.get("api_delayed:api-spin")).toBe(1);
  });

  test("ambient ticker, reverting spinner, silent no-op, and 422/500 rejections never falsely confirm", async () => {
    const sTicker = await openPage("noop-ticker", "ambient_ticker");
    const rTicker = await session.act({
      op: "click",
      target: sTicker.find({ role: "button", name: "Ticker No-Op" })!.ref,
    });
    expect(rTicker.effect).toBe("suspected_noop");

    const sSpin = await openPage("noop-spin");
    const rSpin = await session.act({
      op: "click",
      target: sSpin.find({ role: "button", name: "Spinner No-Op" })!.ref,
    });
    expect(rSpin.effect).toBe("unverifiable");
    expect(rSpin.outcome).toBe("action_unknown_after_dispatch");
    expect(rSpin.ok).toBe(false);

    const sSilent = await openPage("noop-silent");
    const rSilent = await session.act({
      op: "click",
      target: sSilent.find({ role: "button", name: "Silent No-Op" })!.ref,
    });
    expect(rSilent.effect).toBe("suspected_noop");

    const s500 = await openPage("rej-500");
    const r500 = await session.act({
      op: "click",
      target: s500.find({ role: "button", name: "Reject 500" })!.ref,
    });
    expect(r500.effect).not.toBe("confirmed");
    expect(r500.evidence.reason).toBe("server_rejected");
    expect(r500.evidence.serverRejected?.status).toBe(500);

    const s422 = await openPage("rej-422");
    const r422 = await session.act({
      op: "click",
      target: s422.find({ role: "button", name: "Reject 422" })!.ref,
    });
    expect(r422.effect).not.toBe("confirmed");
    expect(r422.evidence.reason).toBe("server_rejected");
    expect(r422.evidence.serverRejected?.status).toBe(422);
  });

  test("lost replies (TCP reset and hang timeout) are held as uncertain without retries", async () => {
    const sReset = await openPage("lost-r");
    const rReset = await session.act({
      op: "click",
      target: sReset.find({ role: "button", name: "Lost Reset" })!.ref,
    });
    expect(rReset.ok).toBe(false);
    expect(rReset.outcome).toBe("action_unknown_after_dispatch");
    expect(rReset.effect).toBe("unverifiable");
    expect(rReset.evidence.reason).toBe("lost_reply");
    expect(counts.get("lost_reset:lost-r")).toBe(1);

    const sHang = await openPage("lost-h");
    const rHang = await session.act(
      { op: "click", target: sHang.find({ role: "button", name: "Lost Hang" })!.ref },
      { settleMaxMs: 350 },
    );
    expect(rHang.ok).toBe(false);
    expect(rHang.outcome).toBe("action_unknown_after_dispatch");
    expect(rHang.effect).toBe("unverifiable");
    expect(rHang.evidence.reason).toBe("in_flight_timeout");
    expect(counts.get("lost_hang:lost-h")).toBe(1);
  });

  test("pre-click rerender, moving targets (CSS and rAF), and direct checkbox toggle", async () => {
    const sRerender = await openPage("rr");
    const rrRef = sRerender.find({ role: "button", name: "Rerender Submit" })!.ref;
    await session.act({ op: "eval", fn: 'document.dispatchEvent(new Event("p19:rerender"))' });
    const rRerender = await session.act({ op: "click", target: rrRef });
    expect(rRerender.ok).toBe(true);
    expect(rRerender.effect).toBe("confirmed");
    expect(rRerender.rerenderSurvived).toBe(true);
    expect(counts.get("rerender:rr")).toBe(1);

    // Moving CSS target: refuses while moving (0 decoy hits), confirms once settled.
    const sCss = await openPage("move-css");
    const cssRef = sCss.find({ role: "button", name: "Moving Submit" })!.ref;
    await session.act({ op: "eval", fn: 'document.dispatchEvent(new Event("p19:css-move"))' });
    const rCssMoving = await session.act({ op: "click", target: cssRef, timeoutMs: 45 });
    expect(rCssMoving.effect).toBe("refused");
    expect(rCssMoving.evidence.reason).toBe("target_unstable");
    expect(counts.get("decoy:move-css") ?? 0).toBe(0);
    await sleep(370);
    const rCssSettled = await session.act({ op: "click", target: cssRef });
    expect(rCssSettled.effect).toBe("confirmed");
    expect(counts.get("move:move-css")).toBe(1);
    expect(counts.get("decoy:move-css") ?? 0).toBe(0);

    // Moving rAF target: refuses while moving (0 decoy hits), confirms once settled.
    const sRaf = await openPage("move-raf");
    const rafRef = sRaf.find({ role: "button", name: "Moving Submit" })!.ref;
    await session.act({ op: "eval", fn: 'document.dispatchEvent(new Event("p19:raf-move"))' });
    await sleep(20);
    const rRafMoving = await session.act({ op: "click", target: rafRef, timeoutMs: 45 });
    expect(rRafMoving.effect).toBe("refused");
    expect(rRafMoving.evidence.reason).toBe("target_unstable");
    expect(counts.get("decoy:move-raf") ?? 0).toBe(0);
    await sleep(370);
    const rRafSettled = await session.act({ op: "click", target: rafRef });
    expect(rRafSettled.effect).toBe("confirmed");
    expect(counts.get("move:move-raf")).toBe(1);
    expect(counts.get("decoy:move-raf") ?? 0).toBe(0);

    // Direct local checkbox toggle confirms immediately via checkedFlipped.
    const sChk = await openPage("chk");
    const chkRef = sChk.find({ role: "checkbox" })!.ref;
    const t0 = performance.now();
    const rChk = await session.act({ op: "click", target: chkRef });
    expect(rChk.effect).toBe("confirmed");
    expect(rChk.evidence.checkedFlipped).toBe(true);
    expect(performance.now() - t0).toBeLessThan(120);
  });

  test("background polling, hash ticks, unrelated late text, and third-party failures never falsely confirm or block", async () => {
    for (const mode of ["poll", "hash", "late", "thirdparty"] as const) {
      for (let rep = 0; rep < 2; rep++) {
        await session.goto(`${origin}/page?nonce=noise-${mode}-${rep}&mode=${mode}`, { waitUntil: "load" });
        await sleep(150);
        const snap = await session.snapshot({ diff: false });
        const r = await session.act({
          op: "click",
          target: snap.find({ role: "button", name: "Place Order Dead" })!.ref,
        });
        expect(r.ok).toBe(true);
        expect(r.effect).toBe("suspected_noop");
        expect(r.evidence.requestMatched).toBeUndefined();
        expect(r.evidence.urlChanged).toBe(false);
        expect(r.evidence.domMutated).toBe(false);
      }
    }

    // Delegated listener on ancestor + all background noises simultaneously: never confirms, never lost_reply.
    await session.goto(`${origin}/page?nonce=noise-all&mode=all_noise`, { waitUntil: "load" });
    await sleep(150);
    const sAll = await session.snapshot({ diff: false });
    const rAll = await session.act({
      op: "click",
      target: sAll.find({ role: "button", name: "Delegated Dead" })!.ref,
    });
    expect(rAll.effect).toBe("unverifiable");
    expect(rAll.outcome).toBe("action_unknown_after_dispatch");
    expect(rAll.evidence.reason).toBe("unconfirmed_handler_activity");
    expect(rAll.evidence.requestMatched).toBeUndefined();
    expect(counts.get("order:noise-all") ?? 0).toBe(0);

    // Live order button on a page with polling + failing third-party fetches confirms on /api/order only.
    await session.goto(`${origin}/page?nonce=live-noise&mode=live_with_noise`, { waitUntil: "load" });
    await sleep(150);
    const sLive = await session.snapshot({ diff: false });
    const rLive = await session.act({
      op: "click",
      target: sLive.find({ role: "button", name: "Place Order Live" })!.ref,
    });
    expect(rLive.ok).toBe(true);
    expect(rLive.effect).toBe("confirmed");
    expect(rLive.evidence.requestMatched?.url).toContain("/api/order");
    expect(counts.get("order:live-noise")).toBe(1);
  }, 60_000);

  test("a page's own posts, drawings and new addresses prove nothing about a click that did nothing", async () => {
    for (const [mode, role, name] of [
      ["post_poll", "button", "Delegated Dead"],
      ["busy", "button", "Delegated Dead"],
      ["hash", "link", "Dead Link"],
    ] as const) {
      await session.goto(`${origin}/page?nonce=own-${mode}&mode=${mode}`, { waitUntil: "load" });
      await sleep(150);
      const snap = await session.snapshot({ diff: false });
      const receipt = await session.act({ op: "click", target: snap.find({ role, name })!.ref });
      expect([mode, receipt.effect]).toEqual([mode, "unverifiable"]);
      expect(receipt.evidence).toMatchObject({ reason: "unconfirmed_handler_activity" });
      expect(receipt.evidence.requestMatched).toBeUndefined();
    }
  }, 30_000);

  test("late handlers (>180ms) and {once:true} handlers report unknown rather than suspected_noop", async () => {
    for (const delay of [200, 400, 800] as const) {
      const nonce = `late-${delay}`;
      const snap = await openPage(nonce, `delayed_order_${delay}`);
      const r = await session.act({
        op: "click",
        target: snap.find({ role: "button", name: "Delayed Order" })!.ref,
      });
      expect(r.ok).toBe(false);
      expect(r.outcome).toBe("action_unknown_after_dispatch");
      expect(r.effect).toBe("unverifiable");
      expect(r.evidence.reason).toBe("unconfirmed_handler_activity");
      await sleep(delay + 150);
      expect(counts.get(`order:${nonce}`)).toBe(1);
    }

    const sOnce = await openPage("once-late", "once_delayed");
    const rOnce = await session.act({
      op: "click",
      target: sOnce.find({ role: "button", name: "Once Delayed Order" })!.ref,
    });
    expect(rOnce.ok).toBe(false);
    expect(rOnce.outcome).toBe("action_unknown_after_dispatch");
    expect(rOnce.effect).toBe("unverifiable");
    await sleep(500);
    expect(counts.get("order:once-late")).toBe(1);
  }, 60_000);

  test("clicks confirm after external writer handback without reintroducing false confirms on polling pages", async () => {
    const clickCenter = async (selector: string) =>
      session.control.evaluateIsolated<{ x: number; y: number }>(
        `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()`,
      );

    // 1. External writer (human live-view input) clicks POST, GET, and DOM-counter buttons on a polling page.
    await session.goto(`${origin}/page?nonce=handback&mode=live_with_noise`, { waitUntil: "load" });
    await sleep(120);
    // Warm in-page layout observer before handoff so ambientMut/ambientResourcePaths are active during the human turn.
    const preSnap = await session.snapshot({ diff: false });
    const preDom = await session.act({
      op: "click",
      target: preSnap.find({ role: "button", name: "Increment Counter" })!.ref,
    });
    expect(preDom.effect).toBe("confirmed");

    for (const sel of ["#live-order-btn", "#get-search-btn", "#dom-counter-btn"]) {
      const pt = await clickCenter(sel);
      await session.dispatchHumanInput({ type: "click", x: pt.x, y: pt.y }, { id: "human-grant-1" });
      await sleep(80);
    }
    expect(counts.get("order:handback")).toBe(1);
    expect(counts.get("search:handback")).toBe(1);

    // 2. Reviewed resume hands control back to automation.
    await session.takeBack({ reviewed: true });
    await sleep(100);
    const snap = await session.snapshot({ diff: false });

    // Dead button on the same polling page MUST still report suspected_noop (0 false confirms).
    const rDead = await session.act({
      op: "click",
      target: snap.find({ role: "button", name: "Place Order Dead" })!.ref,
    });
    expect(rDead.ok).toBe(true);
    expect(rDead.effect).toBe("suspected_noop");
    expect(rDead.evidence.requestMatched).toBeUndefined();

    // Same POST button the external writer clicked MUST confirm.
    const rOrder = await session.act({
      op: "click",
      target: snap.find({ role: "button", name: "Place Order Live" })!.ref,
    });
    expect(rOrder.ok).toBe(true);
    expect(rOrder.effect).toBe("confirmed");
    expect(rOrder.evidence.requestMatched?.url).toContain("/api/order");
    expect(counts.get("order:handback")).toBe(2);

    // Same GET button the external writer clicked MUST confirm.
    const rSearch = await session.act({
      op: "click",
      target: snap.find({ role: "button", name: "Search Items" })!.ref,
    });
    expect(rSearch.ok).toBe(true);
    expect(rSearch.effect).toBe("confirmed");
    expect(rSearch.evidence.requestMatched?.url).toContain("/api/search");
    expect(counts.get("search:handback")).toBe(2);

    // Same pure DOM button the external writer mutated MUST confirm.
    const rDom = await session.act({
      op: "click",
      target: snap.find({ role: "button", name: "Increment Counter" })!.ref,
    });
    expect(rDom.ok).toBe(true);
    expect(rDom.effect).toBe("confirmed");
    expect(rDom.evidence.domMutated).toBe(true);
  }, 60_000);
});
