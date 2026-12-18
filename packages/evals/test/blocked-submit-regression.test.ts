// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { createBrowser } from "@belljar/sdk";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function buildPage(mode: string, nonce: string): string {
  const inlineAttr = mode === "inline_invalid" ? ' oninvalid="window.__delayedOrder()"' : "";
  const prefill = mode === "valid_delayed_submit" ? ' value="ok@example.test"' : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${mode}</title></head><body>
    <form id="f">
      <input id="email" type="email" required${prefill}${inlineAttr} />
      <button id="save" type="submit">Save Profile</button>
    </form>
    <div id="status">idle</div>
    <script>
      const MODE = ${JSON.stringify(mode)};
      const NONCE = ${JSON.stringify(nonce)};
      window.__delayedOrder = () => {
        setTimeout(() => { fetch("/api/order?nonce=" + encodeURIComponent(NONCE), { method: "POST" }); }, 260);
      };
      const form = document.getElementById("f");
      const email = document.getElementById("email");
      const save = document.getElementById("save");
      email.addEventListener("input", () => {});
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        if (MODE === "valid_delayed_submit") {
          window.__delayedOrder();
          return;
        }
        document.getElementById("status").textContent = "saved:" + email.value;
      });
      if (MODE === "invalid_listener") {
        email.addEventListener("invalid", (e) => {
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
        res.end(buildPage(u.searchParams.get("mode") ?? "blocked", nonce));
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
        "click_listener",
        "valid_delayed_submit",
      ] as const) {
        const nonce = `n-${mode}`;
        const res = await runMode(mode, nonce);
        expect(res.ok).toBe(false);
        expect(res.effect).toBe("unverifiable");
        expect(res.outcome).toBe("action_unknown_after_dispatch");
        expect(res.evidence.reason).toBe("unconfirmed_handler_activity");
        await sleep(360);
        expect(orders.get(nonce)).toBe(1);
      }
    } finally {
      await session.close("completed");
    }
  }, 60_000);
});
