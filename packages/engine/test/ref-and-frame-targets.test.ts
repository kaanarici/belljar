// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider, QuietBrowserControl, resolvePersona } from "../src/index.ts";
import {
  buildSnapshotExpression,
  ISOLATED_PRISTINE_DOM_HELPERS,
  type RawSnapshotResult,
} from "../src/internal.ts";

const html = (body: string) =>
  new Response(`<!doctype html><html><body>${body}</body></html>`, {
    headers: { "content-type": "text/html; charset=utf-8" },
  });

const REFS_PAGE = `
  <button id="confirm" onclick="this.dataset.clicks = String(Number(this.dataset.clicks || 0) + 1)">Confirm order #1001</button>
  <input id="q" aria-label="Search orders">
  <div id="note" contenteditable="true">Draft</div>`;

describe("real-Chrome ref resolution and same-site cross-origin frames", () => {
  let mainServer: ReturnType<typeof Bun.serve>;
  let frameServer: ReturnType<typeof Bun.serve>;
  let mainOrigin = "";
  let frameOrigin = "";

  beforeAll(() => {
    frameServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => html(`<button id="inner">Inner action</button>`),
    });
    frameOrigin = `http://127.0.0.1:${frameServer.port}`;
    mainServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        if (new URL(req.url).pathname === "/refs") return html(REFS_PAGE);
        return html(
          `<p>outer</p><iframe id="child" src="${frameOrigin}/inner" width="300" height="200" style="margin:40px;border:5px solid #000;padding:3px"></iframe>`,
        );
      },
    });
    mainOrigin = `http://127.0.0.1:${mainServer.port}`;
  });

  afterAll(() => {
    mainServer?.stop(true);
    frameServer?.stop(true);
  });

  async function withControl(run: (control: QuietBrowserControl) => Promise<void>): Promise<void> {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const acquired = await provider.acquire(
        {
          principalId: "ref-frame-test",
          engineDigest: provider.engineInfo.digest,
          renderProfile: resolvePersona({ preset: "desktop", seed: 7 }).renderProfile,
          egressPolicy: { allowLoopbackOrigins: [mainOrigin, frameOrigin] },
          deadlineMs: Date.now() + 30_000,
        },
        "ref-frame-req",
        Date.now() + 30_000,
      );
      if (!acquired.ok) throw new Error("lease acquire failed");
      const ready = await provider.ready(acquired);
      const control = await provider.openControl(ready.lease, "full", { token: ready.controlToken.token });
      try {
        if (!(control instanceof QuietBrowserControl)) throw new Error("expected a QuietBrowserControl");
        await run(control);
      } finally {
        await control.close();
        await provider.end(ready.lease.leaseId, ready.lease.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  }

  test("a relabelled connected node is refused as stale_snapshot while fill and contenteditable typing keep their ref", async () => {
    await withControl(async (control) => {
      await control.navigate(`${mainOrigin}/refs`, { waitUntil: "load", timeoutMs: 10_000 });
      const snap = await control.evaluateIsolated<RawSnapshotResult>(
        buildSnapshotExpression({ interactive: true }, { refs: "owner", snapshotId: 1 }),
      );
      const refOf = (name: string) => {
        const node = Object.values(snap.nodes).find((n) => n.name === name);
        if (!node) throw new Error(`no ref named ${name}: ${JSON.stringify(snap.nodes)}`);
        return node.ref;
      };
      const act = (ref: string, action: string) =>
        control.evaluateIsolated<{ ok: boolean; reason?: string; detail?: string; value?: string }>(`(() => {
          ${ISOLATED_PRISTINE_DOM_HELPERS}
          const r = __belljarResolvePinned(${JSON.stringify(ref)}, 1);
          if (!r.ok) return { ok: false, reason: r.reason, detail: r.detail };
          const el = r.entry.el;
          ${action}
        })()`);
      const clicks = () =>
        control.evaluateIsolated<string>(`document.getElementById("confirm").dataset.clicks || "0"`);

      const confirm = refOf("Confirm order #1001");
      expect((await act(confirm, "el.click(); return { ok: true };")).ok).toBe(true);
      expect(await clicks()).toBe("1");

      await control.evaluateIsolated(`document.getElementById("confirm").textContent = "Cancel order #1001"`);
      const refused = await act(confirm, "el.click(); return { ok: true };");
      expect(refused.ok).toBe(false);
      expect(refused.reason).toBe("stale_snapshot");
      expect(refused.detail).toContain("Cancel order #1001");
      expect(await clicks()).toBe("1");

      const search = refOf("Search orders");
      const fill = `el.focus(); el.value = "order 1001"; el.dispatchEvent(new Event("input", { bubbles: true }));
        return { ok: true, value: el.value };`;
      expect(await act(search, fill)).toEqual({ ok: true, value: "order 1001" });
      expect(await act(search, "return { ok: true, value: el.value };")).toEqual({
        ok: true,
        value: "order 1001",
      });

      const note = refOf("Draft");
      const type = `el.focus(); el.textContent = el.textContent + " hello"; return { ok: true, value: el.textContent };`;
      expect(await act(note, type)).toEqual({ ok: true, value: "Draft hello" });
      expect(await act(note, "return { ok: true, value: el.textContent };")).toEqual({
        ok: true,
        value: "Draft hello",
      });
    });
  }, 30_000);

  test("a same-site cross-origin iframe kept in-process is listed, evaluable and placed", async () => {
    await withControl(async (control) => {
      await control.navigate(`${mainOrigin}/frames`, { waitUntil: "load", timeoutMs: 10_000 });
      const snap = await control.evaluateIsolated<RawSnapshotResult>(
        buildSnapshotExpression({ interactive: true }, { refs: "owner", snapshotId: 1 }),
      );
      expect(snap.crossOriginFrames?.length).toBe(1);

      let frames = await control.listFrameTargets();
      for (let i = 0; i < 40 && frames.length === 0; i++) {
        await Bun.sleep(100);
        frames = await control.listFrameTargets();
      }
      expect(frames.length).toBe(1);
      const [frame] = frames;
      if (!frame) throw new Error("no frame target");
      expect(frame.url).toBe(`${frameOrigin}/inner`);
      expect(frame.parentFrameIndex).toBeUndefined();
      expect(frame.ownerRect).toBeDefined();
      expect((await control.listFrameTargets()).map((f) => f.frameIndex)).toEqual([frame.frameIndex]);

      expect(await control.evaluateIsolatedInFrame<string>(frame.frameIndex, "location.origin")).toBe(
        frameOrigin,
      );
      expect(
        await control.evaluateIsolatedInFrame<string>(
          frame.frameIndex,
          `document.getElementById("inner").textContent`,
        ),
      ).toBe("Inner action");

      const origin = await control.frameViewportOrigin(frame.frameIndex);
      const expected = await control.evaluateIsolated<{ x: number; y: number }>(`(() => {
        const f = document.getElementById("child");
        const r = f.getBoundingClientRect();
        return { x: r.left + f.clientLeft + 3, y: r.top + f.clientTop + 3 };
      })()`);
      expect(Math.abs(origin.x - expected.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(origin.y - expected.y)).toBeLessThanOrEqual(1);

      await control.evaluateIsolated(`document.getElementById("child").remove()`);
      expect(await control.listFrameTargets()).toEqual([]);
      await expect(control.evaluateIsolatedInFrame(frame.frameIndex, "1")).rejects.toThrow(
        /unknown cross-origin frame/,
      );
    });
  }, 30_000);
});
