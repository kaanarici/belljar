// SPDX-License-Identifier: Apache-2.0
// Steps name their target on the page as it is, and one that did not happen cannot be overlooked.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import {
  ActionRefusalError,
  type ActionStep,
  type BelljarBrowser,
  type BrowserSession,
  compileTrace,
  createBrowser,
} from "../src/index.ts";

let site: ReturnType<typeof Bun.serve>;
let framed: ReturnType<typeof Bun.serve>;
let browser: BelljarBrowser;
let session: BrowserSession;
let posts = 0;

const PAGES: Record<string, () => string> = {
  "/": () => `<h1>Shop</h1><p id="out">nothing</p>
    <label>Name <input id="name"></label>
    <button onclick="out.textContent = 'saved'">Save</button>
    <button onclick="out.textContent = 'draft'">Save draft</button>
    <a href="/about" target="_blank" rel="noopener">About us</a>
    <button onclick="window.open('/about')">Pop up</button>
    <button onclick="window.open('about:blank').close()">Flash</button>
    <button onclick="fetch('/pay', { method: 'POST' })">Pay</button>`,
  "/late": () => `<p id="out">nothing</p><script>setTimeout(() => {
    document.body.insertAdjacentHTML("beforeend", '<button onclick="out.textContent = 1">Later</button>');
  }, 400)</script>`,
  "/long": () =>
    `${"<p>text</p><a href='#'>row</a>".repeat(600)}<button onclick="document.title = 'end'">End</button>`,
  "/frame": () => `<iframe src="${framed.url.origin}/inside" width="300" height="100"></iframe>`,
  "/inside": () => `<button onclick="this.textContent = 'Pressed'">Inside</button>`,
  "/about": () => `<title>About</title><button onclick="document.title = 'Read'">Read</button>`,
};

beforeAll(() => {
  const fetch = (req: Request) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/pay") posts += 1;
    if (pathname === "/file")
      return new Response("a,b", { headers: { "content-disposition": "attachment; filename=a.csv" } });
    const page = PAGES[pathname];
    const headers = { "content-type": "text/html" };
    return page ? new Response(page(), { headers }) : new Response("none", { status: 404, headers });
  };
  site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  framed = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch });
  browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
});
afterAll(async () => {
  await browser?.close();
  await Promise.all([site?.stop(true), framed?.stop(true)]);
});
beforeEach(async () => {
  await session?.close();
  session = await browser.open({ allow: [site.url.origin, framed.url.origin], ttlMs: 60_000 });
});

const go = (path: string) => session.goto(`${site.url.origin}${path}`);
const read = async (selector = "#out") => (await session.act({ op: "extract", selector })).value;
const click = (name: string, role?: string) => session.act({ op: "click", target: { role, name } });
const refusal = async (work: Promise<unknown>): Promise<ActionRefusalError> => {
  const error = await work.then(
    () => new Error("nothing was refused"),
    (error: unknown) => error,
  );
  expect(error).toBeInstanceOf(ActionRefusalError);
  return error as ActionRefusalError;
};

test("a name is looked up on the page as it is, and leaves the caller's own refs and snapshots alone", async () => {
  await go("/");
  const drop = "Object.assign(document.createElement('button'), { textContent: 'Drop draft' })";
  await session.act({ op: "eval", fn: `() => document.body.append(${drop})` });
  const before = await session.snapshot();
  const draft = before.find({ name: "Save draft" });
  await session.act({
    op: "eval",
    fn: "() => { document.querySelector('button').before(document.createElement('hr')) }",
  });
  // Its whole name is "Save", so the other one is not meant.
  expect(await click("save")).toMatchObject({ effect: "confirmed", target: '"save"' });
  expect(await read()).toBe("saved");
  expect(session.latestSnapshotId).toBe(before.snapshotId);
  await session.act({ op: "click", target: draft?.ref ?? "", snapshotId: before.snapshotId });
  expect(await read()).toBe("draft");
  // Both that fit are listed by the refs that the caller knows.
  const twins = await refusal(click("draft"));
  expect(twins.reason).toBe("ambiguous_ref");
  const saves = before.findAll({ name: "draft" }).map(({ name, ref }) => `button "${name}" ${ref}`);
  expect(twins.message).toContain(`2 controls fit "draft": ${saves.join(", ")}`);
  expect(() => before.find({ name: "draft" })).toThrow(saves.join(", "));
}, 30_000);

test("a control that comes late, far down or in another site's frame is found by its name", async () => {
  await go("/late");
  await click("Later", "button");
  expect(await read()).toBe("1");
  await go("/long");
  await click("End");
  expect((await session.tabs())[0]?.title).toBe("end");
  await go("/frame");
  expect(await click("Inside")).toMatchObject({ ok: true });
  expect((await session.snapshot()).find({ name: "Pressed" })).toBeDefined();
}, 30_000);

test("a click that opens a tab names it, and the session can go there", async () => {
  for (const name of ["About us", "Pop up"]) {
    await go("/");
    const { effect, openedTab } = await click(name);
    expect(effect).toBe("confirmed");
    expect(openedTab).toMatchObject({ url: `${site.url.origin}/about`, active: false });
    await session.switchTab(openedTab?.targetId ?? "");
    await click("Read");
    expect((await session.tabs()).find(({ active }) => active)?.title).toBe("Read");
    await session.closeTab(openedTab?.targetId ?? "");
  }
  await go("/");
  // One that has closed itself again cannot be gone to.
  expect((await click("Flash")).openedTab).toBeUndefined();
  expect((await click("Save")).openedTab).toBeUndefined();
}, 40_000);

test("a batch says which step failed, and one that makes no sense keeps all of them from running", async () => {
  await go("/");
  const save = { op: "click", target: { name: "Save", exact: true } } as const;
  const missing = { op: "click", target: { name: "Sell" }, timeoutMs: 50 } as const;
  const failed = await refusal(session.run([save, missing, save]));
  expect(failed.message).toStartWith('steps[1] (click): There is no control named "Sell" on the page');
  expect(failed.receipt).toMatchObject({ ok: false, steps: [{ ok: true }, { ok: false }] });
  expect(await read()).toBe("saved");

  await go("/");
  const wrong: [step: object, detail: string][] = [
    [{ op: "fill", target: "#name", text: "Ada" }, 'fill has no field "text"'],
    [
      { op: "fill", target: "#name", value: process.env.NOT_SET },
      'fill needs "value" or "secret", and "value" is undefined',
    ],
    [{ op: "fill", target: "#name", value: 5 }, '"value" of fill must be a string, not a number'],
    [{ op: "clik", target: "#name" }, 'there is no step "clik"'],
    [{ target: "#name" }, 'the step has no "op"'],
    [{ op: "click", target: { text: "Save" } }, 'click: "target" has no field "text"'],
    [{ op: "click", target: {} }, 'click: "target" needs a "role" or a "name"'],
    [{ op: "waitFor" }, 'waitFor needs "selector" or "text" or "networkIdle"'],
  ];
  for (const [step, detail] of wrong) {
    expect((await refusal(session.act(step as ActionStep))).message).toContain(detail);
    const batch = await refusal(session.run([save, step as ActionStep]));
    expect(batch.message).toContain(`steps[1]: ${detail}`);
  }
  expect(await read()).toBe("nothing");
}, 30_000);

test("what surely did not happen throws, and what may have is told", async () => {
  await go("/");
  const unmet = await refusal(
    session.act(
      { op: "click", target: { name: "Save", exact: true }, expect: { textContains: "Paid" } },
      { settleMaxMs: 200 },
    ),
  );
  expect(unmet).toMatchObject({ reason: "expect_unmet", receipt: { effect: "suspected_noop" } });
  expect(unmet.message).toContain("The step was sent, so look before you repeat it");
  // Steps that the caller called off did not happen either.
  await go("/late");
  const steps = [
    { op: "waitFor", selector: "button" },
    { op: "click", target: "button" },
  ] as const;
  const aborted = await refusal(session.run(steps, { signal: AbortSignal.timeout(100) }));
  expect(aborted.message).toContain("action_aborted");
  expect(await read()).toBe("nothing");
  // A page that says 404 is a page, and so is a file to download. A server that is not there is neither.
  expect((await go("/nowhere")).status).toBe(404);
  const gone = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { origin } = gone.url;
  await gone.stop(true);
  await session.close();
  session = await browser.open({ allow: [site.url.origin, origin], enableDownloads: true, ttlMs: 60_000 });
  await go("/file");
  expect(await refusal(session.goto(origin))).toMatchObject({ reason: "navigation_failed" });
  expect((await session.goto(origin, { throwOnRefusal: false })).receipt.outcome).not.toBe("ok");
  // A script of the caller stops where a step failed, too.
  const script = await session.script(
    `await page.goto(${JSON.stringify(site.url.href)}); await page.act({ op: "clik" }); return 1`,
  );
  expect(script).toMatchObject({ ok: false, error: expect.stringContaining('there is no step "clik"') });
}, 30_000);

test("in a session that may only read, a step that wanted to send something throws", async () => {
  await session.close();
  session = await browser.open({ allow: [site.url.origin], egressPolicy: { readOnly: true }, ttlMs: 60_000 });
  await go("/");
  posts = 0;
  const kept = await refusal(click("Pay"));
  expect(kept.message).toContain("The session may only read");
  expect(posts).toBe(0);
}, 30_000);

test("a recording knows the control that a name has found, and is replayed on that one only", async () => {
  await go("/");
  await click("Save");
  const recording = session.startTraceRecording({ traceId: "by-name" });
  await go("/");
  // What was named before the recording is no part of it.
  await session.act({
    op: "fill",
    target: (await session.snapshot()).find({ name: "Name" })?.ref ?? "",
    value: "Ada",
  });
  await click("draft");
  const workflow = compileTrace(await recording.stop());
  const acted = workflow.steps.filter((step) => step.kind === "browser_action");
  expect(acted.map(({ targetDescriptor }) => targetDescriptor)).toEqual([
    { role: "textbox", name: "Name" },
    { role: "button", name: "Save draft" },
  ]);
  await workflow.run({ session, egressPolicy: { allowLoopbackOrigins: [site.url.origin] } });
  expect(await read()).toBe("draft");
}, 30_000);
