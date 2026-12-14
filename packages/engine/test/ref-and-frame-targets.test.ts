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

/** Each Renew button records the row it actually hit (its last cell); rows are re-rendered from the test. */
const ROWS_PAGE = `<table><tbody id="rows"></tbody></table><div id="cards"></div>`;
const RECORD_ROW = `document.body.dataset.writes = (document.body.dataset.writes || '') + this.closest('tr').lastElementChild.textContent + ','`;
const rowHtml = (name: string, prefix = "") =>
  `<tr><td>${prefix}</td><td><button onclick="${RECORD_ROW}">Renew</button></td><td>${name}</td></tr>`;
/** Plain div cards (`div`) or custom-element cards whose name and Renew button live in an open shadow root. */
const renderCards = (kind: "div" | "shadow", names: string[]) => `(() => {
  const record = (name) => { document.body.dataset.writes = (document.body.dataset.writes || "") + name + ","; };
  const cards = document.getElementById("cards");
  cards.replaceChildren();
  for (const name of ${JSON.stringify(names)}) {
    const card = document.createElement(${JSON.stringify(kind === "div" ? "div" : "x-card")});
    const root = ${JSON.stringify(kind)} === "div" ? card : card.attachShadow({ mode: "open" });
    const label = document.createElement("span");
    label.textContent = name;
    const button = document.createElement("button");
    button.textContent = "Renew";
    button.addEventListener("click", () => record(label.textContent));
    root.append(label, button);
    cards.append(card);
  }
})()`;
/** Swaps the first two card labels in place, keeping every node (an index-keyed recycle). */
const recycleCards = (kind: "div" | "shadow") => `(() => {
  const labels = [...document.getElementById("cards").children].map((card) =>
    (${JSON.stringify(kind)} === "div" ? card : card.shadowRoot).querySelector("span"));
  const [a, b] = [labels[0].textContent, labels[1].textContent];
  labels[0].textContent = b;
  labels[1].textContent = a;
})()`;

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
        if (new URL(req.url).pathname === "/rows") return html(ROWS_PAGE);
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

  /**
   * Renders `initial` (default Acme then Beta) as table rows or cards, snapshots, and returns the first Renew
   * ref plus helpers to click it and re-render.
   */
  async function acmeRenewRef(
    control: QuietBrowserControl,
    {
      initial = ["Acme", "Beta"],
      prefix = "",
      cards,
    }: { initial?: string[]; prefix?: string; cards?: "div" | "shadow" } = {},
  ) {
    await control.navigate(`${mainOrigin}/rows`, { waitUntil: "load", timeoutMs: 10_000 });
    const rebuild = (names: string[]) =>
      control.evaluateIsolated(
        cards
          ? renderCards(cards, names)
          : `document.getElementById("rows").innerHTML = ${JSON.stringify(names.map((n) => rowHtml(n, prefix)).join(""))}`,
      );
    await rebuild(initial);
    const snap = await control.evaluateIsolated<RawSnapshotResult>(
      buildSnapshotExpression({ interactive: true }, { refs: "owner", snapshotId: 1 }),
    );
    const renew = Object.values(snap.nodes).filter((n) => n.name === "Renew");
    expect(renew.length).toBe(2);
    const ref = renew[0]?.ref ?? "";
    const click = () =>
      control.evaluateIsolated<{ ok: boolean; reason?: string }>(`(() => {
        ${ISOLATED_PRISTINE_DOM_HELPERS}
        const r = __belljarResolvePinned(${JSON.stringify(ref)}, 1);
        if (!r.ok) return { ok: false, reason: r.reason };
        r.entry.el.click();
        return { ok: true };
      })()`);
    const writes = () => control.evaluateIsolated<string>(`document.body.dataset.writes || ""`);
    return { click, writes, rebuild };
  }

  test("a ref to a recycled table row is refused once that node shows another row", async () => {
    await withControl(async (control) => {
      const { click, writes } = await acmeRenewRef(control);
      expect(await click()).toEqual({ ok: true });
      expect(await writes()).toBe("Acme,");

      // Index-keyed re-render: the rows swap text in place and keep their Renew nodes.
      await control.evaluateIsolated(`(() => {
        const rows = document.getElementById("rows").rows;
        rows[0].cells[2].textContent = "Beta";
        rows[1].cells[2].textContent = "Acme";
      })()`);
      expect(await click()).toEqual({ ok: false, reason: "stale_snapshot" });
      expect(await writes()).toBe("Acme,");
    });
  }, 30_000);

  test("a ref to a rebuilt, re-sorted row follows its row and never another row's duplicate", async () => {
    await withControl(async (control) => {
      const { click, writes, rebuild } = await acmeRenewRef(control);
      await rebuild(["Beta", "Acme"]);
      expect(await click()).toEqual({ ok: true });
      expect(await writes()).toBe("Acme,");

      await rebuild(["Beta"]);
      expect((await click()).ok).toBe(false);
      await rebuild(["Beta", "Acme", "Acme"]);
      expect(await click()).toEqual({ ok: false, reason: "ambiguous_ref" });
      expect(await writes()).toBe("Acme,");
    });
  }, 30_000);

  test("rows sharing a 200-char prefix never rebind to each other once the target row is gone", async () => {
    await withControl(async (control) => {
      const { click, writes, rebuild } = await acmeRenewRef(control, { prefix: "Invoice ".repeat(25) });
      await rebuild(["Beta"]);
      expect(["ambiguous_ref", "node_detached"]).toContain((await click()).reason ?? "");
      expect(await writes()).toBe("");
    });
  }, 30_000);

  test("of two identical rows, removing one refuses the ref instead of clicking the survivor", async () => {
    await withControl(async (control) => {
      const { click, writes, rebuild } = await acmeRenewRef(control, { initial: ["Acme", "Acme"] });
      await rebuild(["Acme"]);
      expect(await click()).toEqual({ ok: false, reason: "ambiguous_ref" });
      expect(await writes()).toBe("");
    });
  }, 30_000);

  test("a row moved without changing its text still clicks that row", async () => {
    await withControl(async (control) => {
      const { click, writes } = await acmeRenewRef(control);
      await control.evaluateIsolated(`(() => {
        const rows = document.getElementById("rows");
        rows.appendChild(rows.rows[0]);
      })()`);
      expect(await click()).toEqual({ ok: true });
      expect(await writes()).toBe("Acme,");
    });
  }, 30_000);

  for (const cards of ["div", "shadow"] as const) {
    test(`a ${cards} card ref is refused when recycled in place and never writes to another card`, async () => {
      await withControl(async (control) => {
        const { click, writes } = await acmeRenewRef(control, { cards });
        await control.evaluateIsolated(recycleCards(cards));
        expect(await click()).toEqual({ ok: false, reason: "stale_snapshot" });
        expect(await writes()).toBe("");
      });
    }, 30_000);

    test(`a ${cards} card ref follows its card across remounts and refuses once it is gone`, async () => {
      await withControl(async (control) => {
        const { click, writes, rebuild } = await acmeRenewRef(control, { cards });
        await rebuild(["Beta", "Acme"]);
        expect(await click()).toEqual({ ok: true });
        expect(await writes()).toBe("Acme,");
        await rebuild(["Beta"]);
        expect(["ambiguous_ref", "node_detached"]).toContain((await click()).reason ?? "");
        expect(await writes()).toBe("Acme,");
      });
    }, 30_000);
  }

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
