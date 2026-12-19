// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { decodeLiveViewInput } from "@belljar/contracts";
import { type CdpTransport, QuietBrowserControl, QuietCdpClient } from "@belljar/engine";
import { ScreencastHub } from "@belljar/engine/internal";
import { dispatchHumanInput, liveViewPageHeaders, renderLiveViewPage } from "../src/live-view.ts";

describe("live view controls, clipboard paste, and crisp settle", () => {
  test("decodeLiveViewInput accepts navigate back/forward/reload and rejects invalid actions", () => {
    expect(decodeLiveViewInput({ type: "navigate", action: "back" })).toEqual({
      ok: true,
      value: { type: "navigate", action: "back" },
    });
    expect(decodeLiveViewInput({ type: "navigate", action: "forward" })).toEqual({
      ok: true,
      value: { type: "navigate", action: "forward" },
    });
    expect(decodeLiveViewInput({ type: "navigate", action: "reload" })).toEqual({
      ok: true,
      value: { type: "navigate", action: "reload" },
    });
    expect(decodeLiveViewInput({ type: "navigate", action: "goto" }).ok).toBe(false);
  });

  test("renderLiveViewPage embeds strict nonce toolbar, controls toggle, and paste handlers", () => {
    const nonce = "test-nonce-123";
    const html = renderLiveViewPage(nonce);
    const headers = liveViewPageHeaders(nonce);
    expect(headers["content-security-policy"]).toContain(`script-src 'nonce-${nonce}'`);
    expect(html).toContain(`nonce="${nonce}"`);
    expect(html).toContain('action: "back"');
    expect(html).toContain('action: "forward"');
    expect(html).toContain('action: "reload"');
    expect(html).toContain("belljar:paste");
    expect(html).toContain("ev.source !== parent || ev.source === window || ev.origin !== location.origin");
    expect(html).toContain('addEventListener("paste"');
  });

  test("dispatchHumanInput executes Page.reload and history navigation over guarded CDP", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    let onMessage: ((raw: string) => void) | undefined;
    const transport: CdpTransport = {
      send(raw: string) {
        const msg = JSON.parse(raw) as { id: number; method: string; params?: Record<string, unknown> };
        calls.push({ method: msg.method, params: msg.params ?? {} });
        const result =
          msg.method === "Page.getNavigationHistory"
            ? { currentIndex: 1, entries: [{ id: 10 }, { id: 20 }, { id: 30 }] }
            : {};
        queueMicrotask(() => onMessage?.(JSON.stringify({ id: msg.id, result })));
      },
      onMessage(handler) {
        onMessage = handler;
      },
      onClose() {},
      close() {},
    };
    const cdp = new QuietCdpClient(transport);
    const control = await QuietBrowserControl.attach({
      leaseId: "lease-1",
      principalId: "p-1",
      generation: 1,
      capability: "full",
      role: "owner",
      deadlineMs: Date.now() + 60_000,
      cdp,
      sessionId: "sess-1",
      preEnabled: true,
      broker: {} as Parameters<typeof QuietBrowserControl.attach>[0]["broker"],
      egressPolicy: {},
      readiness: {} as Parameters<typeof QuietBrowserControl.attach>[0]["readiness"],
      assertActive: () => {},
    });
    calls.length = 0;

    await dispatchHumanInput(control, { type: "navigate", action: "reload" }, { id: "person" });
    await dispatchHumanInput(control, { type: "navigate", action: "back" }, { id: "person" });
    await dispatchHumanInput(control, { type: "navigate", action: "forward" }, { id: "person" });

    expect(calls).toEqual([
      { method: "Page.reload", params: {} },
      { method: "Page.getNavigationHistory", params: {} },
      { method: "Page.navigateToHistoryEntry", params: { entryId: 10 } },
      { method: "Page.getNavigationHistory", params: {} },
      { method: "Page.navigateToHistoryEntry", params: { entryId: 30 } },
    ]);
  });

  test("ScreencastHub schedules a single debounced crisp settle frame after screencast bursts", async () => {
    let frameListener: ((method: string, params: Record<string, unknown>) => void) | undefined;
    let screenshotCalls = 0;
    const chunks: string[] = [];

    const handle = {
      sessionId: "sess-1",
      subscribeGuardedEvents: (fn: (method: string, params: Record<string, unknown>) => void) => {
        frameListener = fn;
        return () => {
          frameListener = undefined;
        };
      },
      onActiveTabChange: () => () => {},
      dispatchGuardedCdp: async (method: string) => {
        if (method === "Page.captureScreenshot") {
          screenshotCalls += 1;
          return { data: `crisp-${screenshotCalls}` };
        }
        return {};
      },
    };

    const hub = new ScreencastHub({
      handle: handle as unknown as ConstructorParameters<typeof ScreencastHub>[0]["handle"],
      settleDelayMs: 30,
    });
    await hub.start();
    const viewer = hub.addSink(
      {
        write: (c) => chunks.push(c),
        end: () => {},
      },
      5_000,
      { minFrameIntervalMs: 500 },
    );

    frameListener?.("Page.screencastFrame", { sessionId: 1, data: "blurry-1" });
    frameListener?.("Page.screencastFrame", { sessionId: 2, data: "blurry-2" });
    expect(screenshotCalls).toBe(0);

    await new Promise((r) => setTimeout(r, 70));
    expect(screenshotCalls).toBe(1);
    // Crisp settle frame bypasses per-viewer minFrameIntervalMs throttling so low-FPS viewers never stay stale.
    expect(chunks.some((c) => c.includes("crisp-1"))).toBe(true);

    viewer.remove();
    await hub.stop();
  });
});
