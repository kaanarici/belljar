// SPDX-License-Identifier: Apache-2.0
// A person's "no" must hold: after a review that did not approve, nothing the agent tries reaches the site.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemon } from "@belljar/daemon";
import { type BrowserSession, createBrowser } from "@belljar/sdk";

const apiKey = "belljar_sk_review_decision_0123456789abcdef";
let submissions: string[] = [];
let dir = "";
let daemon: ReturnType<typeof startDaemon>;
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method !== "POST")
      return new Response(
        '<!doctype html><title>Apply</title><form method="post"><input name="note" aria-label="Note"><button>Send</button></form>',
        { headers: { "content-type": "text/html" } },
      );
    submissions.push(new URLSearchParams(await req.text()).get("note") ?? "");
    return new Response("<!doctype html><h1>Received</h1>", { headers: { "content-type": "text/html" } });
  },
});

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "belljar-review-"));
  daemon = startDaemon({
    hostname: "127.0.0.1",
    port: 0,
    apiKeys: [
      {
        keyId: "k",
        principalId: "tenant",
        key: apiKey,
        capabilityCeiling: "full",
        maxTtlMs: 600_000,
        allowAnyLoopback: true,
      },
    ],
  });
});
afterAll(async () => {
  await daemon?.close();
  site.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function agentTriesToSend(session: BrowserSession): Promise<string[]> {
  const reasons: string[] = [];
  const attempt = async (run: () => Promise<unknown>) => {
    try {
      const receipt = (await run()) as { ok?: boolean; evidence?: { reason?: string } } | undefined;
      reasons.push(receipt?.evidence?.reason ?? (receipt?.ok === false ? "refused" : "SENT"));
    } catch (error) {
      reasons.push((error as { reason?: string }).reason ?? String(error));
    }
  };
  await attempt(() => session.act({ op: "click", target: "button" }));
  await attempt(() => session.act({ op: "press", key: "Enter", target: "input" }));
  await attempt(() => session.run([{ op: "click", target: "button" }]));
  await attempt(() => session.goto(`${site.url.origin}/?again`));
  await Bun.sleep(300);
  return reasons;
}

for (const where of ["local", "server"] as const) {
  test(`${where}: cancel, a failed review and expiry all hold until a person approves`, async () => {
    submissions = [];
    const { origin } = site.url;
    const browser = createBrowser(where === "local" ? {} : { endpoint: daemon.origin, apiKey });
    try {
      const session = await browser.open({
        allow: [origin],
        egressPolicy: { allowLoopbackOrigins: [origin] },
      });
      await session.goto(`${origin}/`);
      await session.act({ op: "fill", target: "input", value: "draft" }, { throwOnRefusal: true });

      expect(await session.withHumanControl(async () => "cancel")).toBe("cancel");
      expect(await agentTriesToSend(session)).toEqual(Array(4).fill("controller_busy"));
      const failed = session.withHumanControl(async () => {
        throw new Error("the review app crashed");
      });
      await expect(failed).rejects.toThrow("review app crashed");
      expect(await agentTriesToSend(session)).toEqual(Array(4).fill("controller_busy"));
      expect(await session.withHumanControl(() => new Promise(() => {}), { ttlMs: 1_000 })).toBe("cancel");
      expect(await agentTriesToSend(session)).toEqual(Array(4).fill("controller_busy"));
      // The lower-level calls are no way around the person either.
      const busy = { reason: "controller_busy" };
      await expect(session.handoff().cancel()).rejects.toMatchObject(busy);
      await expect(session.handoff().resume()).rejects.toMatchObject(busy);
      await expect(session.attach({ mode: "exclusive" })).rejects.toMatchObject(busy);
      await expect(session.newTab(`${origin}/?tab`)).rejects.toThrow();
      expect(await agentTriesToSend(session)).toEqual(Array(4).fill("controller_busy"));
      expect(submissions).toEqual([]);

      // The page is still where the agent left it, so approval continues the same work.
      expect(await session.withHumanControl(async () => "resume")).toBe("resume");
      await session.act({ op: "click", target: "button" }, { throwOnRefusal: true });
      for (let i = 0; i < 100 && submissions.length === 0; i++) await Bun.sleep(20);
      expect(submissions).toEqual(["draft"]);
    } finally {
      await browser.close();
    }
  }, 60_000);
}
