// SPDX-License-Identifier: Apache-2.0
import { describe, expect, setSystemTime, test } from "bun:test";
import { once } from "node:events";
import http from "node:http";
import type net from "node:net";
import { type FakeControl, harness } from "./mcp-harness.ts";

describe("MCP browser_yield (fake browser)", () => {
  test("browser_yield gives control back only after the person returns it, and cleans up endpoints", async () => {
    const ctl: FakeControl = {};
    const h = harness({}, { ctl });
    try {
      expect(h.handler.toolNames).toEqual(expect.arrayContaining(["browser_yield", "browser_call"]));
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        sessionId,
        state: "active",
        active: false,
      });

      const started = h.meta(
        await h.call("browser_yield", { sessionId, reason: "interactive_challenge", ttlMs: 30_000 }),
      );
      expect(started).toMatchObject({
        sessionId,
        status: "paused",
        handoffState: "paused_for_human",
        reason: "interactive_challenge",
        handoffId: "h_1",
        url: "http://127.0.0.1:4101",
        viewerUrl: "http://127.0.0.1:4101/view#token=tok_1",
      });
      expect(typeof started.expiresAtMs).toBe("number");

      // Idempotent while paused.
      const again = h.meta(await h.call("browser_yield", { sessionId }));
      expect(again.handoffId).toBe("h_1");

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        sessionId,
        state: "paused_for_human",
        active: true,
        endpointStatus: "paused",
        reason: "interactive_challenge",
      });

      // Asking early leaves the person's page open.
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "resume" }))).toMatchObject({
        sessionId,
        status: "waiting_for_person",
        state: "paused_for_human",
        viewerUrl: "http://127.0.0.1:4101/view#token=tok_1",
      });
      expect(h.log.endpointClosures).toBe(0);
      ctl.personReturns?.();
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "resume" }))).toMatchObject({
        sessionId,
        status: "resumed",
        state: "active",
      });
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        state: "active",
        active: false,
      });

      // Cancelling closes the page but is no approval.
      h.meta(await h.call("browser_yield", { sessionId, action: "start", reason: "auth_required" }));
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "cancel" }))).toMatchObject({
        sessionId,
        status: "cancelled",
        state: "paused_for_human",
      });
      expect(h.log.endpointClosures).toBe(1);

      // Active endpoint is cleaned up on browser_close.
      h.meta(await h.call("browser_yield", { sessionId, action: "start" }));
      h.meta(await h.call("browser_close", { sessionId }));
      expect(h.log.endpointClosures).toBe(2);

      // Active endpoint is cleaned up on handler.close().
      const s2 = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      h.meta(await h.call("browser_yield", { sessionId: s2 }));
    } finally {
      await h.handler.close();
    }
    expect(h.log.endpointClosures).toBe(3);
    expect(h.log.handoffCalls).toEqual([
      "endpoint:interactive_challenge",
      "resume",
      "endpoint:auth_required",
      "cancel",
      "endpoint:manual",
      "endpoint:manual",
    ]);
  });

  test("browser_yield falls back to pause + interactive openLiveView on remote sessions", async () => {
    const ctl: FakeControl = {};
    const h = harness({}, { remote: true, ctl });
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const started = h.meta(
        await h.call("browser_yield", { sessionId, reason: "auth_required", ttlMs: 45_000 }),
      );
      expect(started).toMatchObject({
        sessionId,
        status: "paused",
        handoffState: "paused_for_human",
        reason: "auth_required",
        url: "https://remote.test/live/1#token=lv_1",
        viewerUrl: "https://remote.test/live/1#token=lv_1",
      });

      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        state: "paused_for_human",
        active: true,
        endpointStatus: "paused",
      });
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "resume" }))).toMatchObject({
        status: "waiting_for_person",
        state: "paused_for_human",
        viewerUrl: "https://remote.test/live/1#token=lv_1",
      });
      expect(h.log.liveViewClosures).toBe(0);
      ctl.personReturns?.();
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "resume" }))).toMatchObject({
        status: "resumed",
        state: "active",
      });
      expect(h.log.liveViewClosures).toBe(1);

      h.meta(await h.call("browser_yield", { sessionId, reason: "security_block" }));
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "cancel" }))).toMatchObject({
        status: "cancelled",
        state: "paused_for_human",
      });
      expect(h.log.liveViewClosures).toBe(2);
      expect(h.log.handoffCalls).toEqual([
        "pause:auth_required",
        "live_view:interactive",
        "review:auth_required",
        "resume",
        "resume",
        "pause:security_block",
        "live_view:interactive",
        "review:security_block",
        "cancel",
      ]);
    } finally {
      await h.handler.close();
    }
  });
});

test("static browser_call routes discovered site tools by short or full name and enforces guards", async () => {
  const fixture = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: ["alpha", "beta"] }));
  });
  fixture.listen(0, "127.0.0.1");
  await once(fixture, "listening");
  const origin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;

  const h = harness(
    { allowDynamicMutations: true, allowLoopbackEgress: true },
    { forms: true, api: true, apiOrigin: origin },
  );
  const readOnlyH = harness({ allowDynamicMutations: false }, { forms: true });
  try {
    const a = String(h.meta(await h.call("browser_open", { url: `${origin}/`, allow: [origin] })).sessionId);
    const b = String(h.meta(await h.call("browser_open", { url: `${origin}/`, allow: [origin] })).sessionId);

    // Short name & full <sessionId>__<tool> name both route to the exact target session.
    h.meta(await h.call("browser_call", { sessionId: b, tool: "add_item", args: { title: "from-b" } }));
    h.meta(
      await h.call("browser_call", {
        sessionId: a,
        tool: `${a}__add_item`,
        args: { title: "from-a" },
      }),
    );
    expect(h.log.runs.map((r) => r.session)).toEqual([2, 1]);

    // Read-only GET API tool replay via static browser_call.
    const replayed = h.meta(await h.call("browser_call", { sessionId: a, tool: "get_api_items" }));
    expect(replayed).toMatchObject({ status: 200, ok: true, body: { items: ["alpha", "beta"] } });

    // Inner argument validation and unknown tool handling.
    expect(
      h.err(await h.call("browser_call", { sessionId: a, tool: "add_item", args: { extra: 1 } })).code,
    ).toBe("invalid_arguments");
    expect(h.err(await h.call("browser_call", { sessionId: a, tool: "nope" })).code).toBe("unknown_tool");

    // Mutating form tools stay blocked when allowDynamicMutations is false.
    const roSession = String(
      readOnlyH.meta(await readOnlyH.call("browser_open", { url: "https://a.test/", allow: ["*"] }))
        .sessionId,
    );
    expect(
      readOnlyH.err(
        await readOnlyH.call("browser_call", {
          sessionId: roSession,
          tool: "add_item",
          args: { title: "blocked" },
        }),
      ).code,
    ).toBe("dynamic_mutations_disabled");
  } finally {
    await h.handler.close();
    await readOnlyH.handler.close();
    await new Promise<void>((done) => fixture.close(() => done()));
  }
});

describe("MCP lifecycle races and stable tool identity (fake browser)", () => {
  const formOf = (h: ReturnType<typeof harness>): string | undefined =>
    String((h.log.runs.at(-1)?.steps.at(-1) as { target?: string } | undefined)?.target ?? "").match(
      /toolname="([^"]+)"/,
    )?.[1];

  test("colliding form slugs keep their tool names when the page reorders, drops, or adds forms", async () => {
    const ctl: FakeControl = { formNames: ["save-item", "save_item"] };
    const h = harness({ allowDynamicMutations: true }, { ctl });
    try {
      const s = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const bound = async (name: string): Promise<string | undefined> => {
        h.meta(await h.call(name, { title: "x" }));
        const direct = formOf(h);
        h.meta(await h.call("browser_call", { sessionId: s, tool: name, args: { title: "x" } }));
        expect(formOf(h)).toBe(direct);
        return direct;
      };
      expect(await bound(`${s}__save_item`)).toBe("save-item");
      expect(await bound(`${s}__save_item_2`)).toBe("save_item");

      ctl.formNames = ["save_item", "save-item"];
      h.meta(await h.call("browser_snapshot", { sessionId: s }));
      expect((await h.tools()).map((t) => t.name).filter((n) => n.startsWith(s))).toEqual([
        `${s}__save_item_2`,
        `${s}__save_item`,
      ]);
      expect(await bound(`${s}__save_item`)).toBe("save-item");
      expect(await bound(`${s}__save_item_2`)).toBe("save_item");

      // A vanished form's name is never handed to a different form, and comes back with its form.
      ctl.formNames = ["save_item", "save.item"];
      h.meta(await h.call("browser_snapshot", { sessionId: s }));
      const names = (await h.tools()).map((t) => t.name).filter((n) => n.startsWith(s));
      expect(names).toEqual([`${s}__save_item_2`, `${s}__save_item_3`]);
      expect((await h.call(`${s}__save_item`, { title: "x" })).error?.code).toBe(-32602);
      expect(await bound(`${s}__save_item_3`)).toBe("save.item");
      ctl.formNames = ["save-item", "save.item", "save_item"];
      h.meta(await h.call("browser_snapshot", { sessionId: s }));
      expect(await bound(`${s}__save_item`)).toBe("save-item");
      expect(await bound(`${s}__save_item_2`)).toBe("save_item");
    } finally {
      await h.handler.close();
    }
  });

  test("concurrent browser_yield starts share one viewer (local endpoint and remote live view)", async () => {
    for (const remote of [false, true]) {
      const ctl: FakeControl = {};
      const h = harness({}, { remote, ctl });
      try {
        const sessionId = String(
          h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
        );
        const gate = Promise.withResolvers<void>();
        ctl.liveViewGate = gate.promise;
        const both = Promise.all([
          h.call("browser_yield", { sessionId, action: "start" }),
          h.call("browser_yield", { sessionId, action: "start" }),
        ]);
        gate.resolve();
        const [a, b] = (await both).map((r) => h.meta(r));
        expect(a?.url).toBe(b?.url);
        expect(a?.status).toBe("paused");
        const opened = h.log.handoffCalls.filter((c) => c.startsWith(remote ? "live_view" : "endpoint"));
        expect(opened).toHaveLength(1);
        h.meta(await h.call("browser_yield", { sessionId, action: "cancel" }));
        expect(remote ? h.log.liveViewClosures : h.log.endpointClosures).toBe(1);
      } finally {
        await h.handler.close();
      }
    }
  });

  test("an expired remote viewer is revoked and leaves the session paused (status check and timer)", async () => {
    const ctl: FakeControl = {};
    const h = harness({}, { remote: true, ctl });
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      // Status path: the clock passes expiry before the timer fires.
      h.meta(await h.call("browser_yield", { sessionId, ttlMs: 60_000 }));
      try {
        setSystemTime(new Date(Date.now() + 61_000));
        // A failed revocation keeps the session paused and the viewer tracked.
        ctl.liveViewCloseFails = true;
        expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
          state: "paused_for_human",
          active: false,
          endpointStatus: "expired",
        });
        expect(h.log.handoffCalls).not.toContain("cancel");
        ctl.liveViewCloseFails = false;
        expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
          state: "paused_for_human",
          active: false,
        });
      } finally {
        setSystemTime();
      }
      expect(h.log.liveViewClosures).toBe(1);

      // Timer path: nobody polls; the expiry timer revokes the viewer on its own.
      h.meta(await h.call("browser_yield", { sessionId, ttlMs: 1_000 }));
      await Bun.sleep(1_150);
      expect(h.log.liveViewClosures).toBe(2);
      expect(h.log.handoffCalls).not.toContain("cancel");
      expect(h.meta(await h.call("browser_yield", { sessionId, action: "status" }))).toMatchObject({
        state: "paused_for_human",
        active: false,
      });
    } finally {
      await h.handler.close();
    }
  });

  test("maxSessions holds a slot for in-flight opens and releases it when an open fails", async () => {
    const ctl: FakeControl = {};
    const h = harness({ maxSessions: 1 }, { ctl });
    try {
      const gate = Promise.withResolvers<void>();
      ctl.gotoGate = gate.promise;
      const first = h.call("browser_open", { url: "https://a.test/", allow: ["*"] });
      const second = await h.call("browser_open", { url: "https://a.test/", allow: ["*"] });
      expect(h.err(second).code).toBe("session_cap_reached");
      gate.resolve();
      const sessionId = String(h.meta(await first).sessionId);
      expect(h.handler.activeSessionCount).toBe(1);
      expect(h.err(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).code).toBe(
        "session_cap_reached",
      );
      h.meta(await h.call("browser_close", { sessionId }));

      ctl.failOpen = true;
      expect(h.err(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).message).toContain(
        "open failed",
      );
      ctl.failOpen = false;
      h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] }));
      expect(h.handler.activeSessionCount).toBe(1);
    } finally {
      await h.handler.close();
    }
  });
});
