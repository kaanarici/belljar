// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { LocalLeaseProvider, resolveKeyDescriptor } from "@belljar/engine";
import { RuntimeSession } from "../src/index.ts";

interface RecordedKeyEvent {
  type: "keydown" | "keyup";
  target: string;
  key: string;
  code: string;
  keyCode: number;
  shiftKey: boolean;
}

describe("US QWERTY keyboard synthesis fidelity", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";

  beforeAll(() => {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(
          `<!doctype html>
          <html>
            <head><meta charset="utf-8"><title>Keyboard Fidelity</title></head>
            <body>
              <input id="email" type="text" />
              <input id="greeting" type="text" />
              <pre id="log">[]</pre>
              <script>
                const events = [];
                const logEl = document.getElementById("log");
                for (const id of ["email", "greeting"]) {
                  const el = document.getElementById(id);
                  for (const type of ["keydown", "keyup"]) {
                    el.addEventListener(type, (e) => {
                      events.push({
                        type,
                        target: id,
                        key: e.key,
                        code: e.code,
                        keyCode: e.keyCode,
                        shiftKey: e.shiftKey,
                      });
                      logEl.textContent = JSON.stringify(events);
                    });
                  }
                }
              </script>
            </body>
          </html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
  });

  test("resolveKeyDescriptor maps US QWERTY punctuation, shifted chars, and non-ASCII fallback accurately", () => {
    expect(resolveKeyDescriptor(".")).toMatchObject({ code: "Period", keyCode: 190, shift: false });
    expect(resolveKeyDescriptor("-")).toMatchObject({ code: "Minus", keyCode: 189, shift: false });
    expect(resolveKeyDescriptor("/")).toMatchObject({ code: "Slash", keyCode: 191, shift: false });
    expect(resolveKeyDescriptor("@")).toMatchObject({ code: "Digit2", keyCode: 50, shift: true });
    expect(resolveKeyDescriptor("!")).toMatchObject({ code: "Digit1", keyCode: 49, shift: true });
    expect(resolveKeyDescriptor("H")).toMatchObject({ code: "KeyH", keyCode: 72, shift: true });
    expect(resolveKeyDescriptor("a")).toMatchObject({ code: "KeyA", keyCode: 65, shift: false });
    expect(resolveKeyDescriptor("é")).toMatchObject({ insertTextOnly: true, text: "é" });
  });

  test("real Chrome emits real ShiftLeft keydown/keyup around shifted chars and accurate US QWERTY codes for unshifted & non-ASCII text", async () => {
    const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
    const deadline = Date.now() + 30_000;
    const acq = await provider.acquire(
      {
        principalId: "keyboard-fidelity",
        engineDigest: provider.engineInfo.digest,
        renderProfile: {
          mode: "headless-new",
          viewport: { width: 1280, height: 720, deviceScaleFactor: 1 },
          locale: "en-US",
          timeZone: "UTC",
        },
        egressPolicy: { allowLoopbackOrigins: [origin] },
        deadlineMs: deadline,
      },
      "kbd-req-1",
      deadline,
    );
    expect(acq.ok).toBe(true);
    if (!acq.ok) return;

    let leaseId = acq.leaseId;
    let generation = acq.generation;
    try {
      const { lease } = await provider.ready(acq);
      leaseId = lease.leaseId;
      generation = lease.generation;

      const control = await provider.openControl(lease, "full");
      const runtime = new RuntimeSession(control);

      await runtime.goto(`${origin}/`, { waitUntil: "load" });
      const snap = await runtime.snapshot();
      const emailNode = snap.find({ role: "textbox" });
      expect(emailNode).toBeDefined();
      const t1 = await runtime.act({ op: "type", target: "#email", text: "a.b-c@d.com/x" });
      expect(t1.ok, t1.error).toBe(true);
      const t2 = await runtime.act({ op: "type", target: "#greeting", text: "Hello! café" });
      expect(t2.ok, t2.error).toBe(true);

      const result = await runtime.act({
        op: "eval",
        fn: `(() => ({
          email: document.getElementById("email").value,
          greeting: document.getElementById("greeting").value,
          events: JSON.parse(document.getElementById("log").textContent || "[]"),
        }))()`,
      });
      expect(result.ok, result.error).toBe(true);

      const data = result.value as {
        email: string;
        greeting: string;
        events: RecordedKeyEvent[];
      };

      expect(data.email).toBe("a.b-c@d.com/x");
      expect(data.greeting).toBe("Hello! café");

      const keydowns = data.events.filter((e) => e.type === "keydown");
      const byKeyDown = (target: string, key: string) =>
        keydowns.find((e) => e.target === target && e.key === key);

      expect(byKeyDown("email", ".")).toEqual({
        type: "keydown",
        target: "email",
        key: ".",
        code: "Period",
        keyCode: 190,
        shiftKey: false,
      });
      expect(byKeyDown("email", "-")).toEqual({
        type: "keydown",
        target: "email",
        key: "-",
        code: "Minus",
        keyCode: 189,
        shiftKey: false,
      });
      expect(byKeyDown("email", "/")).toEqual({
        type: "keydown",
        target: "email",
        key: "/",
        code: "Slash",
        keyCode: 191,
        shiftKey: false,
      });
      expect(byKeyDown("greeting", "e")).toEqual({
        type: "keydown",
        target: "greeting",
        key: "e",
        code: "KeyE",
        keyCode: 69,
        shiftKey: false,
      });

      // Assert exact ShiftLeft rawKeyDown -> shifted char keydown/keyup (shiftKey: true) -> ShiftLeft keyUp sequence
      const assertShiftedSequence = (target: string, char: string, code: string, keyCode: number) => {
        const targetEvents = data.events.filter((e) => e.target === target);
        const charDownIdx = targetEvents.findIndex((e) => e.type === "keydown" && e.key === char);
        expect(charDownIdx).toBeGreaterThanOrEqual(1);
        expect(targetEvents.slice(charDownIdx - 1, charDownIdx + 3)).toEqual([
          { type: "keydown", target, key: "Shift", code: "ShiftLeft", keyCode: 16, shiftKey: true },
          { type: "keydown", target, key: char, code, keyCode, shiftKey: true },
          { type: "keyup", target, key: char, code, keyCode, shiftKey: true },
          { type: "keyup", target, key: "Shift", code: "ShiftLeft", keyCode: 16, shiftKey: false },
        ]);
      };

      assertShiftedSequence("email", "@", "Digit2", 50);
      assertShiftedSequence("greeting", "H", "KeyH", 72);
      assertShiftedSequence("greeting", "!", "Digit1", 49);

      // Unshifted characters must never be wrapped with Shift events
      const emailShiftCount = data.events.filter(
        (e) => e.target === "email" && e.type === "keydown" && e.key === "Shift",
      ).length;
      expect(emailShiftCount).toBe(1); // Only '@' is shifted in "a.b-c@d.com/x"

      const greetingShiftCount = data.events.filter(
        (e) => e.target === "greeting" && e.type === "keydown" && e.key === "Shift",
      ).length;
      expect(greetingShiftCount).toBe(2); // Only 'H' and '!' are shifted in "Hello! café"
    } finally {
      await provider.end(leaseId, generation, "completed").catch(() => {});
      await provider.close();
    }
  }, 30_000);
});
