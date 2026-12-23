// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { QuietCdpClient } from "@belljar/engine";
import { createBrowser } from "@belljar/sdk";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `isHeld`: the page sends its order only once it is told to, so no receipt can have seen it. */
function buildPage(mode: string, nonce: string, isHeld: boolean): string {
  const inlineAttr = mode === "inline_invalid" ? ' oninvalid="window.__delayedOrder()"' : "";
  const prefill = mode === "valid_delayed_submit" ? ' value="ok@example.test"' : "";
  const externalInput =
    mode === "external_invalid_listener"
      ? '<input id="ext-email" form="f" type="email" required />'
      : mode === "external_inline_invalid"
        ? '<input id="ext-email" form="f" type="email" required oninvalid="window.__delayedOrder()" />'
        : "";
  const formInputs =
    mode === "external_invalid_listener" || mode === "external_inline_invalid"
      ? ""
      : mode === "many_invalid_with_listener" || mode === "many_invalid_no_listener"
        ? Array.from({ length: 25 }, (_, i) => `<input id="email-${i}" type="email" required />`).join(
            "\n      ",
          )
        : `<input id="email" type="email" required${prefill}${inlineAttr} />`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${mode}</title></head><body>
    ${externalInput}
    <form id="f">
      ${formInputs}
      <button id="save" type="submit">Save Profile</button>
    </form>
    <div id="status">idle</div>
    <script>
      const MODE = ${JSON.stringify(mode)};
      const NONCE = ${JSON.stringify(nonce)};
      const order = () => {
        if (${isHeld} && !document.documentElement.dataset.go) return setTimeout(order, 20);
        fetch("/api/order?nonce=" + encodeURIComponent(NONCE), { method: "POST" });
      };
      window.__delayedOrder = () => { setTimeout(order, 260); };
      const form = document.getElementById("f");
      const email = document.getElementById("email");
      const save = document.getElementById("save");
      if (email) email.addEventListener("input", () => {});
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        if (MODE === "valid_delayed_submit") {
          window.__delayedOrder();
          return;
        }
        document.getElementById("status").textContent = "saved:" + (email ? email.value : "");
      });
      if (MODE === "invalid_listener" && email) {
        email.addEventListener("invalid", (e) => {
          e.preventDefault();
          window.__delayedOrder();
        });
      }
      if (MODE === "external_invalid_listener") {
        document.getElementById("ext-email").addEventListener("invalid", (e) => {
          e.preventDefault();
          window.__delayedOrder();
        });
      }
      if (MODE === "many_invalid_with_listener") {
        document.getElementById("email-24").addEventListener("invalid", (e) => {
          e.preventDefault();
          window.__delayedOrder();
        });
      }
      if (MODE === "click_listener") {
        save.addEventListener("click", () => {
          window.__delayedOrder();
        });
      }
    </script>
  </body></html>`;
}

describe("HTML5 validation-blocked submit classification", () => {
  const orders = new Map<string, number>();
  let srv: http.Server;
  let origin: string;
  let browser: ReturnType<typeof createBrowser>;

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const nonce = u.searchParams.get("nonce") ?? "n0";
      if (u.pathname === "/form") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(buildPage(u.searchParams.get("mode") ?? "blocked", nonce, !u.searchParams.has("late")));
        return;
      }
      if (u.pathname === "/api/order" && req.method === "POST") {
        orders.set(nonce, (orders.get(nonce) ?? 0) + 1);
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404).end();
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
  }, 30_000);

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((r) => srv?.close(() => r()));
    expect(browser.liveTrackedPids).toEqual([]);
  });

  const letGo = (session: Awaited<ReturnType<typeof browser.open>>) =>
    session.act({ op: "eval", fn: `() => { document.documentElement.dataset.go = "1"; }` });

  test("blocked submit with only form submit listener is suspected_noop; any active handler stays unverifiable", async () => {
    const session = await browser.open({
      principalId: "blocked-submit-regression",
      egressPolicy: { allowLoopbackOrigins: [origin] },
    });
    try {
      const runMode = async (mode: string, nonce: string) => {
        await session.goto(`${origin}/form?mode=${mode}&nonce=${nonce}`, { waitUntil: "load" });
        const snap = await session.snapshot({ diff: false });
        const save = snap.find({ role: "button", name: "Save Profile" });
        expect(save).toBeDefined();
        return session.act({ op: "click", target: save!.ref, snapshotId: snap.snapshotId });
      };

      const blocked = await runMode("blocked", "n-blocked");
      expect(blocked.ok).toBe(true);
      expect(blocked.effect).toBe("suspected_noop");
      expect(blocked.evidence.domMutated).toBe(false);
      expect(blocked.evidence.urlChanged).toBe(false);
      expect(blocked.evidence.reason).toBe("no_observable_state_change");
      expect(orders.get("n-blocked") ?? 0).toBe(0);

      for (const mode of [
        "invalid_listener",
        "inline_invalid",
        "external_invalid_listener",
        "external_inline_invalid",
        "many_invalid_with_listener",
        "click_listener",
        "valid_delayed_submit",
      ] as const) {
        const nonce = `n-${mode}`;
        const { ok, effect, outcome, evidence } = await runMode(mode, nonce);
        expect({ mode, ok, effect, outcome, reason: evidence.reason }).toEqual({
          mode,
          ok: false,
          effect: "unverifiable",
          outcome: "action_unknown_after_dispatch",
          reason: "unconfirmed_handler_activity",
        });
        expect([mode, orders.get(nonce) ?? 0]).toEqual([mode, 0]);
        await letGo(session);
        await sleep(360);
        expect([mode, orders.get(nonce)]).toEqual([mode, 1]);
      }

      // > 20 invalid controls without listeners must still classify as unverifiable (truncated set is unknown).
      const manyNoListener = await runMode("many_invalid_no_listener", "n-many-none");
      expect(manyNoListener.ok).toBe(false);
      expect(manyNoListener.effect).toBe("unverifiable");
      expect(manyNoListener.outcome).toBe("action_unknown_after_dispatch");
      expect(manyNoListener.evidence.reason).toBe("unconfirmed_handler_activity");
      expect(orders.get("n-many-none") ?? 0).toBe(0);
    } finally {
      await session.close("completed");
    }
  }, 90_000);

  test("an order that arrives before a late receipt is in it, and confirms the click", async () => {
    const session = await browser.open({
      principalId: "blocked-submit-late",
      egressPolicy: { allowLoopbackOrigins: [origin] },
    });
    const origSend = QuietCdpClient.prototype.send;
    try {
      for (const mode of ["invalid_listener", "click_listener", "valid_delayed_submit"]) {
        const nonce = `late-${mode}`;
        await session.goto(`${origin}/form?mode=${mode}&nonce=${nonce}&late`, { waitUntil: "load" });
        // Chrome confirms the click only once the order was sent, as on a machine that has too much to do.
        QuietCdpClient.prototype.send = async function <T extends object>(
          method: string,
          params?: object,
          to?: Parameters<typeof origSend>[2],
        ): Promise<T> {
          const reply = (await origSend.call(this, method, params, to)) as T;
          const isRelease = params && "type" in params && params.type === "mouseReleased";
          for (let i = 0; isRelease && i < 200 && !orders.has(nonce); i++) await sleep(10);
          return reply;
        };
        const target = { role: "button", name: "Save Profile" };
        const { ok, effect, evidence } = await session.act({ op: "click", target });
        QuietCdpClient.prototype.send = origSend;
        expect({
          mode,
          ok,
          effect,
          status: evidence.requestMatched?.status,
          orders: orders.get(nonce),
        }).toEqual({ mode, ok: true, effect: "confirmed", status: 200, orders: 1 });
      }
    } finally {
      QuietCdpClient.prototype.send = origSend;
      await session.close("completed");
    }
  }, 60_000);

  test("rejected CDP listener-probe calls propagate as unknown and never classify blocked submit as suspected_noop", async () => {
    const session = await browser.open({
      principalId: "blocked-submit-cdp-fault",
      egressPolicy: { allowLoopbackOrigins: [origin] },
    });
    const origSend = QuietCdpClient.prototype.send;
    try {
      for (const fault of [
        { method: "DOM.describeNode", failAfterCall: 0, mode: "invalid_listener" },
        { method: "DOM.resolveNode", failAfterCall: 1, mode: "invalid_listener" },
        { method: "DOMDebugger.getEventListeners", failAfterCall: 1, mode: "invalid_listener" },
        { method: "DOM.describeNode", failAfterCall: 0, mode: "blocked" },
      ] as const) {
        const nonce = `cdp-${fault.method}-${fault.mode}`;
        await session.goto(`${origin}/form?mode=${fault.mode}&nonce=${nonce}`, { waitUntil: "load" });
        const snap = await session.snapshot({ diff: false });
        const save = snap.find({ role: "button", name: "Save Profile" });
        expect(save).toBeDefined();
        let seenCalls = 0;
        let injectedErrors = 0;
        QuietCdpClient.prototype.send = function <T extends object>(
          method: string,
          params?: object,
          to?: Parameters<typeof origSend>[2],
        ): Promise<T> {
          if (method === fault.method) {
            seenCalls += 1;
            if (seenCalls > fault.failAfterCall) {
              injectedErrors += 1;
              return Promise.reject(new Error(`simulated ${fault.method} failure`));
            }
          }
          return origSend.call(this, method, params, to) as Promise<T>;
        };
        let res: Awaited<ReturnType<typeof session.act>>;
        try {
          res = await session.act({ op: "click", target: save!.ref, snapshotId: snap.snapshotId });
        } finally {
          QuietCdpClient.prototype.send = origSend;
        }
        expect(injectedErrors).toBeGreaterThan(0);
        expect(res.ok).toBe(false);
        expect(res.effect).toBe("unverifiable");
        expect(res.outcome).toBe("action_unknown_after_dispatch");
        expect(res.evidence.reason).toBe("unconfirmed_handler_activity");
        if (fault.mode === "invalid_listener") {
          await letGo(session);
          await sleep(360);
          expect(orders.get(nonce)).toBe(1);
        }
      }
    } finally {
      QuietCdpClient.prototype.send = origSend;
      await session.close("completed");
    }
  }, 90_000);
});
