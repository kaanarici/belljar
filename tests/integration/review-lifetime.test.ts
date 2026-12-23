// SPDX-License-Identifier: Apache-2.0
// A review lasts the time it was given, even when the session was opened for less.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startClients } from "./clients.ts";

let submissions: string[] = [];
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    if (req.method === "POST") submissions.push(new URLSearchParams(await req.text()).get("note") ?? "");
    return new Response(
      '<!doctype html><title>Apply</title><form method="post"><input name="note" autofocus><button>Send</button></form>',
      { headers: { "content-type": "text/html" } },
    );
  },
});
const origin = site.url.origin;
let clients: ReturnType<typeof startClients>;
beforeAll(() => {
  clients = startClients();
});
afterAll(async () => {
  await clients?.close();
  site.stop(true);
});
const DAY = 24 * 60 * 60_000;

const SESSION_MS = 4_000;
const REVIEW_MS = 12_000;

/** Sends what the review page sends when the person types, or presses its return button. */
async function person(link: string, path: string, body: object) {
  const url = new URL(link);
  const base = `${url.origin}${url.pathname.replace(/\/view$/, "")}`;
  const authorization = `Bearer ${new URLSearchParams(url.hash.slice(1)).get("token")}`;
  const res = await fetch(`${base}/${path}`, {
    method: "POST",
    headers: { authorization, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return res.status;
}
const sent = async () => {
  for (let i = 0; i < 100 && submissions.length === 0; i++) await Bun.sleep(20);
  return submissions;
};

for (const where of ["local", "server"] as const) {
  test(`${where}: typing after the session's own time still reaches the site`, async () => {
    submissions = [];
    const session = await clients.sdk(where).open({ allow: [origin], ttlMs: SESSION_MS });
    // An open watch link must not take the review down with it.
    await session.openLiveView({ mode: "watch" });
    await session.goto(origin);
    await session.act({ op: "click", target: "input" });
    const started = Date.now();
    const decision = await session.withHumanControl(
      async ({ url, expiresAtMs }) => {
        expect(expiresAtMs - started).toBeGreaterThan(REVIEW_MS - 500);
        await Bun.sleep(SESSION_MS + 1_000);
        expect(await person(url, "input", { type: "type", text: "typed late" })).toBe(200);
        return "resume";
      },
      { ttlMs: REVIEW_MS },
    );
    expect(decision).toBe("resume");
    expect(session.lease.deadlineMs).toBeGreaterThan(Date.now());
    await session.act({ op: "click", target: "button" }, { throwOnRefusal: true });
    expect(await sent()).toEqual(["typed late"]);

    // More than a session may last: refused before anyone is shown the page, and the agent is not paused.
    let shown = false;
    const tooLong = session.withHumanControl(
      async () => {
        shown = true;
        return "resume";
      },
      { ttlMs: DAY + 2 * 60_000 },
    );
    await expect(tooLong).rejects.toThrow(/24 hours and 1 minute and this one can go on for \d+ s more/);
    expect(shown).toBe(false);
    expect((await session.act({ op: "press", key: "Tab" })).evidence.reason).not.toBe("controller_busy");

    // Without a time a review gets five minutes.
    const defaulted = await session.withHumanControl(async ({ expiresAtMs }) => {
      expect(expiresAtMs - Date.now()).toBeGreaterThan(4.9 * 60_000);
      return "resume";
    });
    expect(defaulted).toBe("resume");
  }, 60_000);
}

test("a review as long as a session may last fits a new session", async () => {
  for (const where of ["local", "server"] as const) {
    const session = await clients.sdk(where).open({ allow: [origin] });
    await session.goto(origin);
    expect(await session.withHumanControl(async () => "resume", { ttlMs: DAY })).toBe("resume");
  }
}, 60_000);

test("MCP: the link browser_yield returns outlives the session's own time", async () => {
  submissions = [];
  const call = clients.mcp();
  const opened = await call("browser_open", { url: origin, allow: [origin], ttlMs: SESSION_MS });
  const { sessionId } = opened.data;
  await call("browser_act", { sessionId, steps: [{ op: "click", target: "input" }] });
  const refused = await call("browser_yield", { sessionId, action: "start", ttlMs: DAY + 1 });
  expect(refused.isError).toBe(true);
  expect(refused.text).toContain(`<= ${DAY}`);
  const { viewerUrl } = (await call("browser_yield", { sessionId, action: "start", ttlMs: REVIEW_MS })).data;
  await Bun.sleep(SESSION_MS + 1_000);
  expect(await person(viewerUrl, "input", { type: "type", text: "over mcp" })).toBe(200);
  expect(await person(viewerUrl, "return", {})).toBe(200);
  await call("browser_yield", { sessionId, action: "resume" });
  expect((await call("browser_act", { sessionId, steps: [{ op: "click", target: "button" }] })).data.ok).toBe(
    true,
  );
  expect(await sent()).toEqual(["over mcp"]);
}, 60_000);

test("Python: an interactive link keeps the session, and its token, alive", async () => {
  const ran = await clients.python(`
import time
with browser.open(allow=["${origin}"], ttl_ms=${SESSION_MS}) as session:
    session.goto("${origin}")
    link = session.create_live_view_grant(mode="interactive", ttl_ms=${REVIEW_MS})
    time.sleep(${SESSION_MS / 1000 + 1})
    print(session.snapshot()["title"])
    try:
        session.create_live_view_grant(mode="interactive", ttl_ms=${DAY + 2 * 60_000})
    except belljar.BelljarHttpError as error:
        print(error.reason, "s more" in str(error))`);
  expect(ran).toMatchObject({ code: 0, out: "Apply\nreview_exceeds_session_limit True\n" });
}, 60_000);
