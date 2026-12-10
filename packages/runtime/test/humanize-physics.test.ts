// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider } from "@belljar/engine";
import {
  planKeystrokeTiming,
  planMousePath,
  planScrollTicks,
  RuntimeSession,
  resolveHumanizeConfig,
  sampleTargetPoint,
} from "../src/index.ts";

function maxPerpendicularDeviation(points: ReadonlyArray<{ x: number; y: number }>): number {
  if (points.length < 3) return 0;
  const start = points[0];
  const end = points[points.length - 1];
  if (!start || !end) return 0;
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const chordLen = Math.hypot(dx, dy);
  if (chordLen < 1e-6) return 0;
  let maxDev = 0;
  for (let i = 1; i < points.length - 1; i += 1) {
    const p = points[i];
    if (!p) continue;
    const area2 = Math.abs(dy * p.x - dx * p.y + end.x * start.y - end.y * start.x);
    const dev = area2 / chordLen;
    if (dev > maxDev) maxDev = dev;
  }
  return maxDev;
}

describe("Human input physics planners (unit)", () => {
  test("resolveHumanizeConfig merges session and call options cleanly", () => {
    expect(resolveHumanizeConfig(undefined, undefined)).toBeNull();
    expect(resolveHumanizeConfig(true, false)).toBeNull();
    expect(resolveHumanizeConfig(false, true)).not.toBeNull();
    const cfg = resolveHumanizeConfig({ speed: 1.5, seed: 11 }, { speed: 2.5, keyboard: false });
    expect(cfg).not.toBeNull();
    expect(cfg?.speed).toBe(2.5);
    expect(cfg?.keyboard).toBe(false);
    expect(cfg?.pointer).toBe(true);
  });

  test("planMousePath generates deterministic curved paths with bell-shaped velocity and inner-box landing", () => {
    const cfgA = resolveHumanizeConfig({ seed: 42, speed: 1 }, undefined);
    const cfgB = resolveHumanizeConfig({ seed: 42, speed: 1 }, undefined);
    expect(cfgA).not.toBeNull();
    expect(cfgB).not.toBeNull();
    if (!cfgA || !cfgB) return;

    const target = { cx: 600, cy: 360, width: 160, height: 48 };
    const pathA = planMousePath({ x: 80, y: 90 }, target, cfgA);
    const pathB = planMousePath({ x: 80, y: 90 }, target, cfgB);

    expect(pathA).toEqual(pathB);
    expect(pathA.points.length).toBeGreaterThanOrEqual(8);
    expect(maxPerpendicularDeviation(pathA.points)).toBeGreaterThan(2);

    // Landing point stays inside target rect
    expect(pathA.landing.x).toBeGreaterThanOrEqual(target.cx - target.width / 2);
    expect(pathA.landing.x).toBeLessThanOrEqual(target.cx + target.width / 2);
    expect(pathA.landing.y).toBeGreaterThanOrEqual(target.cy - target.height / 2);
    expect(pathA.landing.y).toBeLessThanOrEqual(target.cy + target.height / 2);

    // Minimum-jerk velocity profile: midpoint step covers more distance than initial/final step
    const pts = pathA.points;
    const first = pts[0];
    const second = pts[1];
    const midIdx = Math.floor(pts.length / 2);
    const midPrev = pts[midIdx - 1];
    const midCurr = pts[midIdx];
    const prevLast = pts[pts.length - 2];
    const last = pts[pts.length - 1];
    if (first && second && midPrev && midCurr && prevLast && last) {
      const startStep = Math.hypot(second.x - first.x, second.y - first.y);
      const midStep = Math.hypot(midCurr.x - midPrev.x, midCurr.y - midPrev.y);
      const endStep = Math.hypot(last.x - prevLast.x, last.y - prevLast.y);
      expect(midStep).toBeGreaterThan(startStep);
      expect(midStep).toBeGreaterThan(endStep);
    }

    // Multiple samples avoid landing on exact dead center every time
    const offsets = Array.from({ length: 12 }, (_, idx) => {
      const c = resolveHumanizeConfig({ seed: 100 + idx }, undefined);
      return c ? sampleTargetPoint(target, c.rng) : { x: target.cx, y: target.cy };
    });
    const nonCenter = offsets.filter((p) => Math.hypot(p.x - target.cx, p.y - target.cy) > 1);
    expect(nonCenter.length).toBeGreaterThanOrEqual(10);
  });

  test("planScrollTicks sums exactly to requested deltaY for positive and negative scrolls", () => {
    const cfg = resolveHumanizeConfig({ seed: 77, speed: 1.5 }, undefined);
    expect(cfg).not.toBeNull();
    if (!cfg) return;

    const down = planScrollTicks(640, cfg);
    expect(down.length).toBeGreaterThanOrEqual(3);
    expect(down.reduce((acc, t) => acc + t.deltaY, 0)).toBe(640);
    expect(down.every((t) => t.deltaY > 0 && t.delayMs > 0)).toBe(true);

    const up = planScrollTicks(-420, cfg);
    expect(up.length).toBeGreaterThanOrEqual(3);
    expect(up.reduce((acc, t) => acc + t.deltaY, 0)).toBe(-420);
    expect(up.every((t) => t.deltaY < 0 && t.delayMs > 0)).toBe(true);
  });

  test("planKeystrokeTiming yields variable hold/flight cadence and Shift lead/trail overlap", () => {
    const cfg = resolveHumanizeConfig({ seed: 99, speed: 1 }, undefined);
    expect(cfg).not.toBeNull();
    if (!cfg) return;

    const timings = ["a", "a", "B", "!", " ", "7", "x"].map((ch, idx, arr) =>
      planKeystrokeTiming(ch, idx > 0 ? arr[idx - 1] : undefined, cfg),
    );
    expect(timings.every((t) => t.holdMs >= 14)).toBe(true);
    expect(timings.every((t) => t.flightMs >= 12)).toBe(true);
    expect(timings[2]?.shiftLeadMs).toBeGreaterThan(0);
    expect(timings[2]?.shiftTrailMs).toBeGreaterThan(0);
    // Distinct hold durations show natural timing jitter rather than a fixed constant
    const uniqueHolds = new Set(timings.map((t) => t.holdMs));
    expect(uniqueHolds.size).toBeGreaterThanOrEqual(4);
  });
});

interface RecordedPointerEvent {
  type: string;
  isTrusted: boolean;
  x: number;
  y: number;
  t: number;
}

interface RecordedKeyEvent {
  type: string;
  isTrusted: boolean;
  key: string;
  code: string;
  t: number;
}

interface RecordedWheelEvent {
  isTrusted: boolean;
  deltaY: number;
  t: number;
}

describe("Humanized input physics (real Chrome integration)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        const html = `<!doctype html><html><head><title>Humanize Fixture</title>
          <style>
            body { margin: 0; font-family: sans-serif; height: 2600px; padding: 24px; }
            #btn-a { position: absolute; left: 480px; top: 320px; width: 150px; height: 44px; }
            #btn-b { position: absolute; left: 160px; top: 180px; width: 140px; height: 44px; }
            #type-input { position: absolute; left: 120px; top: 80px; width: 280px; height: 32px; }
            #fill-input { position: absolute; left: 460px; top: 80px; width: 280px; height: 32px; }
          </style>
        </head><body>
          <input id="type-input" aria-label="Type field" type="text" />
          <input id="fill-input" aria-label="Fill field" type="text" value="stale" />
          <button id="btn-a" type="button">Primary Button</button>
          <button id="btn-b" type="button">Secondary Button</button>
          <pre id="events" style="display:none">{}</pre>
          <script>
            const log = { pointer: [], keys: [], wheel: [] };
            const sync = () => {
              document.getElementById("events").textContent = JSON.stringify(log);
            };
            sync();
            for (const type of ["pointermove", "pointerdown", "pointerup", "mousemove", "mousedown", "mouseup", "click"]) {
              window.addEventListener(type, (e) => {
                log.pointer.push({
                  type,
                  isTrusted: e.isTrusted,
                  x: Math.round(e.clientX * 10) / 10,
                  y: Math.round(e.clientY * 10) / 10,
                  pressure: typeof e.pressure === "number" ? e.pressure : null,
                  t: performance.now(),
                });
                sync();
              }, true);
            }
            for (const type of ["keydown", "keyup"]) {
              window.addEventListener(type, (e) => {
                log.keys.push({
                  type,
                  isTrusted: e.isTrusted,
                  key: e.key,
                  code: e.code,
                  t: performance.now(),
                });
                sync();
              }, true);
            }
            window.addEventListener("wheel", (e) => {
              log.wheel.push({
                isTrusted: e.isTrusted,
                deltaY: e.deltaY,
                t: performance.now(),
              });
              sync();
            }, { capture: true, passive: true });
          </script>
        </body></html>`;
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
  });

  test("humanized click, type, fill, and scroll emit real curved isTrusted event streams with natural timing", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
    try {
      const acquired = await provider.acquire(
        {
          principalId: "humanize-real-chrome",
          engineDigest: provider.engineInfo.digest,
          renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 }, locale: "en-US" },
          egressPolicy: { allowLoopbackOrigins: [origin] },
          deadlineMs: Date.now() + 45_000,
        },
        "humanize-req-1",
        Date.now() + 45_000,
      );
      expect(acquired.ok).toBe(true);
      if (!acquired.ok) return;

      const ready = await provider.ready(acquired);
      const control = await provider.openControl(ready.lease, "full", { token: ready.controlToken.token });
      const runtime = new RuntimeSession(control, {
        humanize: { speed: 2.2, seed: 2026 },
      });

      try {
        await runtime.goto(origin, { waitUntil: "load" });
        const snap = await runtime.snapshot({ diff: false });
        const btnA = snap.find({ role: "button", name: "Primary Button" });
        const btnB = snap.find({ role: "button", name: "Secondary Button" });
        const typeInput = snap.find({ role: "textbox", name: "Type field" });
        const fillInput = snap.find({ role: "textbox", name: "Fill field" });
        expect(btnA && btnB && typeInput && fillInput).toBeTruthy();
        if (!btnA || !btnB || !typeInput || !fillInput) return;

        const readEvents = async () =>
          control.evaluateIsolated<{
            pointer: RecordedPointerEvent[];
            keys: RecordedKeyEvent[];
            wheel: RecordedWheelEvent[];
          }>('JSON.parse(document.getElementById("events").textContent || "{}")');

        // 1. Humanized click on Primary Button
        const before1 = await readEvents();
        const clickReceipt = await runtime.act({ op: "click", target: btnA.ref });
        expect(clickReceipt.effect).not.toBe("refused");

        const after1 = await readEvents();
        const pointer1 = after1.pointer.slice(before1.pointer.length);
        const btnARect = await control.evaluateIsolated<{
          left: number;
          right: number;
          top: number;
          bottom: number;
        }>(`(() => {
          const r = document.getElementById("btn-a").getBoundingClientRect();
          return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
        })()`);

        const moves = pointer1.filter((e) => e.type === "mousemove");
        const pDown = pointer1.find((e) => e.type === "pointerdown") as
          | (RecordedPointerEvent & { pressure?: number | null })
          | undefined;
        const pUp = pointer1.find((e) => e.type === "pointerup") as
          | (RecordedPointerEvent & { pressure?: number | null })
          | undefined;
        const down = pointer1.find((e) => e.type === "mousedown");
        const up = pointer1.find((e) => e.type === "mouseup");
        const click = pointer1.find((e) => e.type === "click");
        expect(pointer1.every((e) => e.isTrusted)).toBe(true);
        expect(moves.length).toBeGreaterThanOrEqual(8);
        expect(maxPerpendicularDeviation(moves)).toBeGreaterThan(0.5);
        expect(pDown?.pressure).toBe(0.5);
        expect(pUp?.pressure).toBe(0);
        expect(down && up && click).toBeTruthy();
        if (down && up && click) {
          expect(up.t - down.t).toBeGreaterThanOrEqual(15);
          expect(click.x).toBeGreaterThanOrEqual(btnARect.left);
          expect(click.x).toBeLessThanOrEqual(btnARect.right);
          expect(click.y).toBeGreaterThanOrEqual(btnARect.top);
          expect(click.y).toBeLessThanOrEqual(btnARect.bottom);
        }

        // 2. Subsequent click starts from previous cursor location (near btnA) and curves to btnB
        const before2 = await readEvents();
        await runtime.act({ op: "click", target: btnB.ref });
        const after2 = await readEvents();
        const secondMoves = after2.pointer
          .slice(before2.pointer.length)
          .filter((e) => e.type === "mousemove");
        expect(secondMoves.length).toBeGreaterThanOrEqual(8);
        expect(secondMoves.every((e) => e.isTrusted)).toBe(true);
        expect(secondMoves[0]?.x).toBeGreaterThan(350);

        // 3. Per-call override { humanize: false } bypasses curved trajectory for fast-path clicks
        //    while still emitting W3C-standard PointerEvent.pressure === 0.5 on pointerdown.
        const before3 = await readEvents();
        await runtime.act({ op: "click", target: btnA.ref }, { humanize: false });
        const after3 = await readEvents();
        const fastPointer = after3.pointer.slice(before3.pointer.length);
        const fastMoves = fastPointer.filter((e) => e.type === "mousemove");
        const fastPDown = fastPointer.find((e) => e.type === "pointerdown") as
          | (RecordedPointerEvent & { pressure?: number | null })
          | undefined;
        const fastPUp = fastPointer.find((e) => e.type === "pointerup") as
          | (RecordedPointerEvent & { pressure?: number | null })
          | undefined;
        expect(fastMoves.length).toBeLessThanOrEqual(2);
        expect(fastPDown?.pressure).toBe(0.5);
        expect(fastPUp?.pressure).toBe(0);

        // 4. Humanized type emits isTrusted keydown/keyup with ShiftLeft + variable hold/inter-key timing
        const before4 = await readEvents();
        const textToType = "Hi! 42";
        await runtime.act({ op: "type", target: typeInput.ref, text: textToType });
        const after4 = await readEvents();
        const typeKeys = after4.keys.slice(before4.keys.length);
        const typeValue = await control.evaluateIsolated<string>(
          'document.getElementById("type-input").value',
        );

        expect(typeValue).toBe(textToType);
        expect(typeKeys.length).toBeGreaterThanOrEqual(textToType.length * 2);
        expect(typeKeys.every((e) => e.isTrusted)).toBe(true);
        expect(typeKeys.some((e) => e.code === "ShiftLeft" && e.type === "keydown")).toBe(true);
        expect(typeKeys.some((e) => e.code === "ShiftLeft" && e.type === "keyup")).toBe(true);

        const nonShiftDowns = typeKeys.filter((e) => e.type === "keydown" && e.code !== "ShiftLeft");
        expect(nonShiftDowns.length).toBeGreaterThanOrEqual(textToType.length);
        const interKeyGaps: number[] = [];
        for (let i = 1; i < nonShiftDowns.length; i += 1) {
          const prev = nonShiftDowns[i - 1];
          const curr = nonShiftDowns[i];
          if (prev && curr) interKeyGaps.push(curr.t - prev.t);
        }
        expect(interKeyGaps.every((g) => g >= 15)).toBe(true);
        const meanGap = interKeyGaps.reduce((a, b) => a + b, 0) / interKeyGaps.length;
        const variance = interKeyGaps.reduce((acc, g) => acc + (g - meanGap) ** 2, 0) / interKeyGaps.length;
        expect(variance).toBeGreaterThan(0);

        // 5. Humanized fill replaces existing value via real keystrokes (not instant insertText)
        const before5 = await readEvents();
        await runtime.act({ op: "fill", target: fillInput.ref, value: "peel@test.io" });
        const after5 = await readEvents();
        const fillKeys = after5.keys.slice(before5.keys.length);
        const fillValue = await control.evaluateIsolated<string>(
          'document.getElementById("fill-input").value',
        );
        expect(fillValue).toBe("peel@test.io");
        expect(fillKeys.length).toBeGreaterThanOrEqual(24);
        expect(fillKeys.every((e) => e.isTrusted)).toBe(true);

        // 6. Humanized scroll emits multiple momentum wheel ticks with isTrusted: true
        const before6 = await readEvents();
        await runtime.act({ op: "scroll", deltaY: 600 });
        const after6 = await readEvents();
        const scrollWheel = after6.wheel.slice(before6.wheel.length);
        const scrollY = await control.evaluateIsolated<number>("window.scrollY");
        expect(scrollY).toBeGreaterThan(200);
        expect(scrollWheel.length).toBeGreaterThanOrEqual(3);
        expect(scrollWheel.every((e) => e.isTrusted)).toBe(true);
        const wheelSpan = (scrollWheel[scrollWheel.length - 1]?.t ?? 0) - (scrollWheel[0]?.t ?? 0);
        expect(wheelSpan).toBeGreaterThan(20);
      } finally {
        await runtime.close();
        await provider.end(ready.lease.leaseId, ready.lease.generation, "completed");
      }
    } finally {
      await provider.close();
    }
  }, 30_000);
});
