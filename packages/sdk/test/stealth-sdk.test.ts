// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isProcessAlive } from "@belljar/engine";
import { createBrowser, resolvePersona } from "../src/index.ts";

describe("SDK stealth, persona, and humanize surface (real Chrome)", () => {
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const acceptLang = req.headers.get("accept-language") ?? "";
        const html = `<!doctype html><html><head><title>SDK Stealth Fixture</title>
          <style>#go { position: absolute; left: 420px; top: 260px; width: 140px; height: 42px; }</style>
        </head><body>
          <button id="go" type="button">Launch</button>
          <pre id="meta">${JSON.stringify({
            acceptLang,
          })}</pre>
          <pre id="moves">0</pre>
          <script>
            let moveCount = 0;
            let allTrusted = true;
            window.addEventListener("mousemove", (e) => {
              moveCount += 1;
              if (!e.isTrusted) allTrusted = false;
              document.getElementById("moves").textContent = JSON.stringify({
                moveCount,
                allTrusted,
                lang: navigator.language,
                tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
                ownProps: Object.getOwnPropertyNames(navigator).length,
              });
            }, true);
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

  test("open({ stealth }) resolves coherent persona, enables humanized input, and preserves both across fork()", async () => {
    const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 2 });
    try {
      const session = await browser.open({
        allow: [origin],
        stealth: {
          persona: { preset: "desktop", geo: "GB", seed: 55 },
          humanize: { speed: 2.5, seed: 55 },
        },
        ttlMs: 30_000,
      });

      try {
        expect(session.persona).toBeDefined();
        expect(session.persona?.geo).toBe("GB");
        expect(session.persona?.renderProfile.locale).toBe("en-GB");
        expect(session.persona?.renderProfile.timeZone).toBe("Europe/London");
        expect(session.persona?.coherence.hostOsMatched).toBe(true);
        expect(session.persona?.coherence.workerPlatformCoherent).toBe(true);
        expect(session.humanize).toEqual({ speed: 2.5, seed: 55 });

        await session.goto(origin);
        const snap = await session.snapshot({ diff: false });
        expect(snap.tree).toContain("en-GB");
        const btn = snap.find({ role: "button", name: "Launch" });
        expect(btn).toBeTruthy();
        if (!btn) return;

        const receipt = await session.act({ op: "click", target: btn.ref }, { returnSnapshot: "full" });
        expect(receipt.effect).not.toBe("refused");
        const afterSnap = receipt.snapshot ?? (await session.snapshot({ diff: false }));
        const match = afterSnap.tree.match(
          /\{"moveCount":(\d+),"allTrusted":(true|false),"lang":"([^"]+)","tz":"([^"]+)","ownProps":(\d+)\}/,
        );
        expect(match).not.toBeNull();
        if (match) {
          expect(Number(match[1])).toBeGreaterThanOrEqual(8);
          expect(match[2]).toBe("true");
          expect(match[3]).toBe("en-GB");
          expect(match[4]).toBe("Europe/London");
          expect(Number(match[5])).toBe(0);
        }

        // Fork preserves persona and humanize configuration
        const [clone] = await session.fork(1);
        expect(clone).toBeDefined();
        if (clone) {
          try {
            expect(clone.persona?.geo).toBe("GB");
            expect(clone.persona?.renderProfile.locale).toBe("en-GB");
            expect(clone.humanize).toEqual({ speed: 2.5, seed: 55 });
          } finally {
            await clone.close("completed");
          }
        }
      } finally {
        await session.close("completed");
      }
    } finally {
      await browser.close();
    }
  }, 30_000);

  test("SDK re-exports resolvePersona and matches proxy exit geo cleanly", () => {
    const p = resolvePersona("auto", {
      upstreamProxy: { url: "http://customer-country-nl:secret@proxy.example:8080", tier: "residential" },
    });
    expect(p.geo).toBe("NL");
    expect(p.renderProfile.timeZone).toBe("Europe/Amsterdam");
    expect(p.renderProfile.locale).toBe("nl-NL");
  });

  test("remote SDK wires stealth/persona/humanize end to end through daemon HTTP and preserves across fork()", async () => {
    expect(() =>
      createBrowser({
        endpoint: "http://127.0.0.1:9999",
        apiKey: "test-key",
        extraChromeArgs: ["--custom=1"],
      }),
    ).toThrow(/extraChromeArgs/);

    const workDir = mkdtempSync(join(tmpdir(), "belljar-stealth-remote-"));
    const apiKey = "stealth-remote-test-key";
    const keyFile = join(workDir, "api.key");
    const locatorFile = join(workDir, "locator.json");
    const dbPath = join(workDir, "journal.sqlite");
    writeFileSync(keyFile, `${apiKey}\n`, { mode: 0o600 });

    const daemonEntry = resolve(import.meta.dir, "../../daemon/src/main.ts");
    const proc = spawn(
      process.execPath,
      [
        daemonEntry,
        "--host",
        "127.0.0.1",
        "--port",
        "0",
        "--backend",
        "local",
        "--max-concurrent",
        "2",
        "--warm-pool",
        "0",
        "--allow-loopback-egress",
        "--api-key-file",
        keyFile,
        "--locator-file",
        locatorFile,
        "--journal-db",
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let daemonOrigin = "";
    try {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          const parsed = JSON.parse(readFileSync(locatorFile, "utf8")) as { url?: string };
          if (parsed.url) {
            daemonOrigin = parsed.url;
            break;
          }
        } catch {
          // wait for daemon locator
        }
        await new Promise((r) => setTimeout(r, 40));
      }
      expect(daemonOrigin).toStartWith("http://127.0.0.1:");

      const remoteBrowser = createBrowser({ endpoint: daemonOrigin, apiKey });
      try {
        const session = await remoteBrowser.open({
          allow: [origin],
          stealth: {
            persona: { preset: "desktop", geo: "DE", seed: 7 },
            humanize: { speed: 2.5, seed: 7 },
          },
          ttlMs: 30_000,
        });

        try {
          expect(session.persona).toBeDefined();
          expect(session.persona?.geo).toBe("DE");
          expect(session.persona?.renderProfile.locale).toBe("de-DE");
          expect(session.persona?.renderProfile.timeZone).toBe("Europe/Berlin");
          expect(session.humanize).toEqual({ speed: 2.5, seed: 7 });

          await session.goto(origin);
          const snap = await session.snapshot({ diff: false });
          expect(snap.tree).toContain("de-DE");
          const btn = snap.find({ role: "button", name: "Launch" });
          expect(btn).toBeTruthy();
          if (!btn) return;

          // Daemon RuntimeSession owns session-level humanize natively without per-op injection.
          const receipt = await session.act({ op: "click", target: btn.ref }, { returnSnapshot: "full" });
          expect(receipt.effect).not.toBe("refused");
          const afterSnap = receipt.snapshot ?? (await session.snapshot({ diff: false }));
          const match = afterSnap.tree.match(
            /\{"moveCount":(\d+),"allTrusted":(true|false),"lang":"([^"]+)","tz":"([^"]+)","ownProps":(\d+)\}/,
          );
          expect(match).not.toBeNull();
          if (match) {
            expect(Number(match[1])).toBeGreaterThanOrEqual(8);
            expect(match[2]).toBe("true");
            expect(match[3]).toBe("de-DE");
            expect(match[4]).toBe("Europe/Berlin");
            expect(Number(match[5])).toBe(0);
          }

          // Per-call { humanize: false } override works on remote daemon.
          const fastReceipt = await session.act({ op: "click", target: btn.ref }, { humanize: false });
          expect(fastReceipt.ok).toBe(true);

          // Remote fork preserves server-resolved persona and humanize.
          const [clone] = await session.fork(1);
          expect(clone).toBeDefined();
          if (clone) {
            try {
              expect(clone.persona?.geo).toBe("DE");
              expect(clone.persona?.renderProfile.locale).toBe("de-DE");
              expect(clone.humanize).toEqual({ speed: 2.5, seed: 7 });
            } finally {
              await clone.close("completed");
            }
          }
        } finally {
          await session.close("completed");
        }
      } finally {
        await remoteBrowser.close();
      }
    } finally {
      if (proc.pid && isProcessAlive(proc.pid)) {
        proc.kill("SIGTERM");
        const exitDeadline = Date.now() + 5_000;
        while (Date.now() < exitDeadline && isProcessAlive(proc.pid)) {
          await new Promise((r) => setTimeout(r, 40));
        }
        if (isProcessAlive(proc.pid)) proc.kill("SIGKILL");
      }
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 45_000);
});
