// SPDX-License-Identifier: Apache-2.0
// A person's "no" must hold: after a review that did not approve, nothing the agent tries reaches the site.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpHandler } from "@belljar/cli";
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

/** Someone with the review link open: a live connection, and input sent the way the page sends it. */
async function openReviewLink(link: string) {
  const url = new URL(link);
  const base = `${url.origin}${url.pathname.replace(/\/$/, "")}`;
  const authorization = `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}`;
  const leave = new AbortController();
  const stream = await fetch(`${base}/stream`, { headers: { authorization }, signal: leave.signal });
  expect(stream.status).toBe(200);
  const send = async (event: object) =>
    (
      await fetch(`${base}/input`, {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(event),
      })
    ).status;
  return { send, leave: () => leave.abort() };
}

/** What the page's Return control button sends. Belljar's own browser cannot play the person: it hides `x-belljar-*` headers. */
async function pressReturnControl(link: string) {
  const url = new URL(link);
  expect(await (await fetch(link)).text()).toContain(">Return control</button>");
  const authorization = `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}`;
  const res = await fetch(`${url.origin}${url.pathname.replace(/\/$/, "")}/return`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: "{}",
  });
  expect(res.status).toBe(200);
}

test("a model on MCP cannot approve its own review; the person's press on the page can", async () => {
  submissions = [];
  const { origin } = site.url;
  const handler = createMcpHandler({
    isRemote: true,
    allowLoopbackEgress: true,
    outputDir: dir,
    createBrowser: () => createBrowser({ endpoint: daemon.origin, apiKey }),
  });
  let id = 0;
  const call = async (name: string, args: Record<string, unknown>) => {
    const params = { name, arguments: args };
    const { result } = (await handler.handle({ jsonrpc: "2.0", id: ++id, method: "tools/call", params })) as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    const text = result.content[0]?.text ?? "";
    return { isError: result.isError === true, text, data: text.startsWith("{") ? JSON.parse(text) : {} };
  };
  try {
    const { sessionId } = (await call("browser_open", { url: `${origin}/`, allow: [origin] })).data;
    const click = () => call("browser_act", { sessionId, steps: [{ op: "click", target: "button" }] });
    const { viewerUrl } = (await call("browser_yield", { sessionId, action: "start" })).data;
    for (const action of ["resume", "cancel", "resume"]) {
      const asked = (await call("browser_yield", { sessionId, action })).data;
      expect(asked.state).toBe("paused_for_human");
      expect(asked.hint).toContain("has not returned control");
      if (action === "resume") expect(asked.status).toBe("waiting_for_person");
      expect((await click()).text).toContain("controller_busy");
    }
    expect(viewerUrl).toBeString();
    const again = (await call("browser_yield", { sessionId, action: "start" })).data;
    await pressReturnControl(again.viewerUrl);
    expect((await call("browser_yield", { sessionId, action: "resume" })).data).toMatchObject({
      status: "resumed",
    });
    expect(submissions).toEqual([]);
    await click();
    for (let i = 0; i < 100 && submissions.length === 0; i++) await Bun.sleep(20);
    expect(submissions).toEqual([""]);
  } finally {
    await handler.close();
  }
}, 60_000);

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

      // One person types and leaves; the next continues on the same page, then approves.
      const typed = async (text: string, decision: "cancel" | "resume") =>
        await session.withHumanControl(async ({ url }) => {
          const person = await openReviewLink(url);
          expect(await person.send({ type: "type", text })).toBe(200);
          person.leave();
          return decision;
        });
      expect(await typed(" one", "cancel")).toBe("cancel");
      await expect(session.openLiveView({ mode: "interactive" })).rejects.toMatchObject(busy);
      expect(await typed(" two", "resume")).toBe("resume");
      await session.act({ op: "click", target: "button" }, { throwOnRefusal: true });
      for (let i = 0; i < 100 && submissions.length === 0; i++) await Bun.sleep(20);
      expect(submissions).toEqual(["draft one two"]);
    } finally {
      await browser.close();
    }
  }, 60_000);
}

test("server: after a no, neither a second client nor the person's earlier return lets the form through", async () => {
  submissions = [];
  const { origin } = site.url;
  const app = createBrowser({ endpoint: daemon.origin, apiKey });
  const other = createBrowser({ endpoint: daemon.origin, apiKey });
  const busy = { reason: "controller_busy" };
  try {
    const session = await app.open({ allow: [origin], egressPolicy: { allowLoopbackOrigins: [origin] } });
    await session.goto(`${origin}/`);
    await session.act({ op: "click", target: "input" }, { throwOnRefusal: true });
    let late: Promise<unknown> | undefined;
    let answeredAt = 0;
    for (const presses of [false, true]) {
      const decision = await session.withHumanControl(async ({ url }) => {
        const person = await openReviewLink(url);
        expect(await person.send({ type: "type", text: presses ? "b" : "a" })).toBe(200);
        if (presses) {
          await pressReturnControl(url);
          // Another client goes ahead on the person's return before the app has answered.
          const ahead = await other.attachSession(session.lease.leaseId);
          await ahead.handoff().resume();
          // Still busy when the no arrives.
          late = ahead
            .act({ op: "waitFor", selector: "#never", timeoutMs: 5_000 })
            .then(() => ahead.act({ op: "click", target: "button" }))
            .catch((error: unknown) => error);
          await Bun.sleep(200);
        }
        person.leave();
        answeredAt = performance.now();
        return "cancel";
      });
      expect(decision).toBe("cancel");
      expect(performance.now() - answeredAt).toBeLessThan(3_000);
      const second = await other.attachSession(session.lease.leaseId);
      await expect(session.handoff().resume()).rejects.toMatchObject(busy);
      await expect(second.handoff().resume()).rejects.toMatchObject(busy);
      const view = await second.openLiveView({ mode: "interactive" });
      const link = await openReviewLink(view.url);
      expect(await link.send({ type: "key", key: "Enter" })).toBe(409);
      link.leave();
      await view.close();
    }
    expect(late).toBeDefined();
    await late;
    await Bun.sleep(300);
    expect(submissions).toEqual([]);

    const approved = await session.withHumanControl(async ({ url }) => {
      const person = await openReviewLink(url);
      expect(await person.send({ type: "type", text: "c" })).toBe(200);
      person.leave();
      return "resume";
    });
    expect(approved).toBe("resume");
    await session.act({ op: "click", target: "button" }, { throwOnRefusal: true });
    for (let i = 0; i < 100 && submissions.length === 0; i++) await Bun.sleep(20);
    expect(submissions).toEqual(["abc"]);
  } finally {
    await other.close();
    await app.close();
  }
}, 60_000);
