// SPDX-License-Identifier: Apache-2.0
// Local SDK jobs, straight from the README, skill and STEALTH guide.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as B from "@belljar/sdk";
import {
  click,
  eq,
  fakeModel,
  has,
  hasNot,
  type Json,
  job,
  ok,
  runJobs,
  sleep,
  startSite,
  throws,
  until,
} from "./lib.ts";

const { createBrowser } = B;
const open = async (origin: string, o: Json = {}, b: Json = {}) => {
  const browser = createBrowser(b);
  const session = await browser.open({ allow: [origin], ...o });
  return {
    browser,
    session,
    [Symbol.asyncDispose]: async () => {
      await session.close().catch(() => {});
      await browser.close();
    },
  };
};
const tree = async (s: Json) => (await s.snapshot({ diff: false })).tree as string;

job("quickstart: open, read, click a ref, read the diff", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const snap = await s.snapshot();
  has(snap.tree, "Home");
  has(snap.tree, "Press me");
  eq(snap.title, "Home", "title");
  const btn = snap.find({ role: "button", name: "Press me" });
  ok(btn, "button found");
  ok(/^@e\d+$/.test(btn.ref), `ref looks like @eN: ${btn.ref}`);
  const r = await s.act({ op: "click", target: btn }, { returnSnapshot: "diff" });
  eq(r.effect, "confirmed", "effect");
  has(r.snapshot?.tree, "clicked 1");
  hasNot(r.snapshot?.tree, "Disabled one", "diff");
  eq(snap.find({ role: "link", name: "Open form" })?.role, "link", "find link");
  ok(snap.findAll({ role: "link" }).length === 2, "two links");
});
job("what comes back shows no empty fields when printed", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  const print = (what: string, answer: unknown) =>
    hasNot(Bun.inspect(answer, { depth: 9 }), ": undefined", what);
  print("goto", await s.goto(`${origin}/form`));
  const page = await s.snapshot();
  print("snapshot", page);
  print("fill", await s.act({ op: "fill", target: { name: "Name" }, value: "Ada" }));
  print("refused", await s.act({ op: "click", target: "#gone", timeoutMs: 200 }, { throwOnRefusal: false }));
  print(
    "run",
    await s.run([
      { op: "extract", selector: "h1" },
      { op: "goto", url: `${origin}/` },
    ]),
  );
  print("tabs", await s.tabs());
  print("requests", [s.receipts(), s.listNetworkRequests(), s.apiExchanges(), s.exportApiSpec()]);
  const recording = s.startTraceRecording({ traceId: "t" });
  await s.goto(`${origin}/`);
  print("trace", await recording.stop());
  print("capabilities", s.capabilities());
  print("close", await s.close());
});
job("deny by default, private and metadata addresses stay blocked under *", async ({ origin }) => {
  const b = createBrowser();
  try {
    const s = await b.open({ quietDenyAllWarning: true });
    await throws(() => s.goto(`${origin}/`), /EgressRefused|EGRESS_REFUSED/, "no allow list");
    await s.close();
    const w = await b.open({ allow: ["*"] });
    for (const u of [
      `${origin}/`,
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://[::1]:1/",
      "http://localhost:1/",
      "http://[::ffff:127.0.0.1]/",
      "http://0x7f000001/",
    ])
      await throws(() => w.goto(u), /EgressRefused|EGRESS_REFUSED/, `blocked ${u}`);
    const res = await w.goto(`${origin}/`, { throwOnRefusal: false });
    eq(res.receipt.outcome, "egress_refused", "outcome");
    await w.close();
  } finally {
    await b.close();
  }
});
job("a page cannot reach an origin outside the allow list", async ({ other, origin }) => {
  await using x = await open(origin);
  const s = x.session;
  const n = other.hits.length;
  await s.goto(`${origin}/leak?to=${encodeURIComponent(other.origin)}`);
  await s.act({ op: "fill", target: "#s", value: "plain" });
  await s.act({ op: "click", target: "#b" });
  await until(async () => (await tree(s)).includes("blocked"), "blocked text");
  eq(other.hits.length, n, "other site untouched");
  ok(
    s.receipts().some((r: Json) => !r.allowed && r.url.startsWith(other.origin)),
    "receipt records the block",
  );
  // A public site that is not on the list, asked for by the page and by the agent.
  await s.goto(`${origin}/leak?to=https://example.com`);
  await s.act({ op: "click", target: "#b" });
  await until(async () => (await tree(s)).includes("blocked"), "public site blocked");
  const isNamed = (r: Json) => r.host === "example.com" && r.blockedReason === "origin_not_allowed";
  ok(s.receipts().some(isNamed), "named reason");
  await throws(() => s.goto("https://example.com/"), /origin_not_allowed/, "goto of a public site");
});
job(
  "fill, type, select, check, press and submit a form; the site gets exactly one post",
  async ({ site, origin }) => {
    await using x = await open(origin);
    const s = x.session;
    site.hits.length = 0;
    await s.goto(`${origin}/form`);
    const p = await s.snapshot();
    const f = await s.act({ op: "fill", target: p.find({ role: "textbox", name: "Name" })!, value: "Ada" });
    eq(f.effect, "confirmed", "fill effect");
    await s.act({ op: "select", target: { role: "combobox", name: "Color" }, value: "blue" });
    await s.act({ op: "click", target: { role: "checkbox", name: "Agree" } });
    await s.act({ op: "type", target: { name: "Notes" }, text: "hello there" });
    const r = await s.act({
      op: "click",
      target: { role: "button", name: "Send" },
      expect: { request: { method: "POST", path: "/submit" }, textContains: "Received" },
    });
    eq(r.effect, "confirmed", "submit effect");
    const posts = site.posts("/submit");
    eq(posts.length, 1, "one post");
    eq(
      Object.fromEntries(new URLSearchParams(posts[0]!.body)),
      { name: "Ada", color: "blue", ok: "yes", notes: "hello there" },
      "form body",
    );
    await s.act({ op: "back" });
    has((await s.snapshot()).url, "/form");
    await s.act({ op: "forward" });
    has((await s.snapshot()).url, "/submit");
  },
);
job("refusals say why and do nothing", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const old = await s.snapshot();
  const btn = old.find({ name: "Press me" })!;
  const d = await s.act(
    { op: "click", target: { role: "button", name: "Disabled one" } },
    { throwOnRefusal: false },
  );
  eq([d.effect, d.evidence.reason], ["refused", "target_disabled"], "disabled");
  const m = await s.act(
    { op: "click", target: { role: "button", name: "No such thing" } },
    { throwOnRefusal: false },
  );
  eq([m.effect, m.evidence.reason], ["refused", "target_not_found"], "missing");
  await s.goto(`${origin}/about`);
  const st = await s.act(
    { op: "click", target: btn.ref, snapshotId: old.snapshotId },
    { throwOnRefusal: false },
  );
  eq(st.effect, "refused", "stale");
  ok(
    /stale_snapshot|target_not_found/.test(String(st.evidence.reason)),
    `stale reason ${st.evidence.reason}`,
  );
  await throws(() => s.act({ op: "click", target: { name: "nope" } }), /ActionRefusal/, "a refusal throws");
});
job("batch run, extract, eval, waitFor, hover, scroll", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  const b = await s.run([
    { op: "goto", url: `${origin}/` },
    { op: "click", target: "#go" },
    { op: "hover", target: "#hov" },
    { op: "waitFor", text: "hovered" },
    {
      op: "extract",
      schema: { status: { selector: "#status" }, links: { selector: "a", attr: "href", all: true } },
    },
  ]);
  ok(b.ok, `batch ok ${JSON.stringify(b.steps.map((q: Json) => [q.op, q.ok, q.error]))}`);
  eq(b.steps.length, 5, "steps");
  const got: Json = b.steps[4]!.value;
  eq(got.status, "clicked 1", "extracted");
  eq(got.links, ["/form", "/about"], "links");
  eq((b.extracted as Json).step_4.status, "clicked 1", "batch extracted");
  const e = await s.act({ op: "eval", fn: "() => document.title + '!' " });
  eq(e.value, "Home!", "eval");
  await s.goto(`${origin}/long`);
  await s.act({ op: "scroll", deltaY: 600 });
  eq(await s.act({ op: "eval", fn: "() => scrollY > 300" }).then((r: Json) => r.value), true, "scrolled");
  const bad = await s.run(
    [
      { op: "click", target: "#nope", timeoutMs: 500 },
      { op: "goto", url: `${origin}/about` },
    ],
    { throwOnRefusal: false },
  );
  ok(!bad.ok, "batch stops");
  has((await s.snapshot()).url, "/long");
});
job("interactive view and search keep long pages small; budget keeps refs", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/long`);
  const full = await s.snapshot({ diff: false });
  const inter = await s.snapshot({ interactive: true, diff: false });
  has(inter.tree, "Bottom button");
  ok(inter.tree.length < full.tree.length / 5, "interactive much smaller");
  const { snapshot: cut } = B.applySnapshotTokenBudget(full, 300);
  has(cut.tree, "Bottom button");
  ok(cut.tree.length < full.tree.length / 5, "budget smaller");
  const d = await s.snapshot();
  ok(d.diffMode === "diff" || d.tree.length < 2000, "second default snapshot is a diff");
});
job("shadow DOM click", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/shadow`);
  const b = (await s.snapshot()).find({ role: "button", name: "Inner button" });
  ok(b, "inner button");
  await s.act({ op: "click", target: b });
  has(await tree(s), "inner done");
});
job("tabs: new, list, switch, close, refuse last", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const t = await s.newTab(`${origin}/about`);
  eq((await s.tabs()).length, 2, "two tabs");
  has((await s.snapshot()).tree, "lamps");
  const first = (await s.tabs()).find((q: Json) => q.targetId !== t.targetId)!;
  await s.switchTab(first.targetId);
  has(await tree(s), "Press me");
  await s.closeTab(t.targetId);
  eq((await s.tabs()).length, 1, "one tab");
  await throws(() => s.closeTab(first.targetId), /last_tab/, "last tab");
});
job("dialogs: dismissed by default, one-shot accept with text, listed", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/dialogs`);
  const r = await s.act({ op: "click", target: "#c" });
  has(await tree(s), "confirm:false");
  eq(r.dialogs?.length, 1, "receipt dialog");
  await s.setDialogPolicy({ accept: true, promptText: "Ada", once: true });
  await s.act({ op: "click", target: "#p" });
  has(await tree(s), "prompt:Ada");
  await s.act({ op: "click", target: "#c" });
  has(await tree(s), "confirm:false");
  eq((await s.dialogs()).length, 3, "three dialogs");
  await s.setDialogPolicy({ accept: true, once: true });
  await s.act({ op: "hover", target: "#p" });
  await s.act({ op: "click", target: "#c" });
  has(await tree(s), "confirm:false", "one-shot expired unspent");
  await s.setDialogPolicy("accept");
  await s.act({ op: "click", target: "#c" });
  has(await tree(s), "confirm:true");
});
job("uploads only from allowed roots", async ({ site, origin, tmp }) => {
  const dir = join(tmp, "up");
  mkdirSync(dir);
  writeFileSync(join(dir, "cv.txt"), "my resume");
  writeFileSync(join(tmp, "outside.txt"), "no");
  await using x = await open(origin, { uploadRoots: [dir] });
  const s = x.session;
  site.hits.length = 0;
  await s.goto(`${origin}/upload`);
  const bad = await s.act(
    { op: "upload", target: "input[type=file]", files: [join(tmp, "outside.txt")] },
    { throwOnRefusal: false },
  );
  eq(bad.evidence.reason, "upload_path_refused", "outside refused");
  const dots = await s.act(
    { op: "upload", target: "input[type=file]", files: [`${dir}/../outside.txt`] },
    { throwOnRefusal: false },
  );
  eq(dots.effect, "refused", "dots refused");
  await s.act({ op: "upload", target: "input[type=file]", files: [join(dir, "cv.txt")] });
  await click(s, "Upload it");
  await until(() => site.posts("/uploaded").length, "upload post");
  has(site.posts("/uploaded")[0]!.body, "my resume");
});
job("downloads: wait, list, fetch bytes and to disk", async ({ origin, tmp }) => {
  await using x = await open(origin, { enableDownloads: true });
  const s = x.session;
  await s.goto(`${origin}/download`);
  const wait = s.waitForDownload(15_000);
  await click(s, "Get CSV", "link");
  const d = await wait;
  eq(d.suggestedFilename, "report.csv", "name");
  const l = await s.listDownloads();
  eq(l.length, 1, "one");
  eq(l[0]!.bytes, 8, "bytes");
  const f = await s.downloadFile("report.csv");
  eq(Buffer.from(f.data!).toString(), "a,b\n1,2\n", "content");
  const p = join(tmp, "r.csv");
  await s.downloadFile("report.csv", p);
  eq(readFileSync(p, "utf8"), "a,b\n1,2\n", "on disk");
});
job("pdf navigation downloads when the viewer is off; pdf() and screenshot()", async ({ origin }) => {
  await using x = await open(origin, { enableDownloads: true, enablePdfViewer: false });
  const s = x.session;
  await s.goto(`${origin}/doc.pdf`).catch(() => {});
  await until(async () => (await s.listDownloads()).length, "pdf download");
  await s.goto(`${origin}/`);
  const p = await s.pdf();
  eq(Buffer.from(p.data.slice(0, 5)).toString(), "%PDF-", "pdf");
  ok(p.pageCount >= 1, "pages");
  const png = await s.screenshot();
  eq([...png.slice(0, 4)], [137, 80, 78, 71], "png");
});
job(
  "secrets: filled by name, redacted everywhere, blocked from another origin even encoded",
  async ({ site, other, origin }) => {
    const seen: Json[] = [];
    const pw = "s3cr3t-Value/42+x";
    const browser = createBrowser({ onExfilAttempt: (e: Json) => seen.push(e) });
    try {
      browser.registerSecret("pw", pw, { allowedOrigins: [origin] });
      const s = await browser.open({ allow: [origin, other.origin] });
      site.hits.length = 0;
      other.hits.length = 0;
      await s.goto(`${origin}/login`);
      const r = await s.act({ op: "fill", target: { name: "Password" }, secret: "pw" });
      hasNot(r, pw, "receipt");
      hasNot(await s.snapshot(), pw, "snapshot");
      await click(s, "Sign in");
      await until(() => site.posts("/session").length, "login");
      eq(new URLSearchParams(site.posts("/session")[0]!.body).get("pw"), pw, "site got it");
      const recording = s.startTraceRecording({ traceId: "leaks" });
      const shown: unknown[] = [];
      for (const p of ["/leak", "/leak64"]) {
        await s.goto(`${origin}${p}?to=${encodeURIComponent(other.origin)}`);
        await s.act({ op: "fill", target: "#s", secret: "pw" });
        shown.push(await s.act({ op: "click", target: "#b" }, { returnSnapshot: "full" }));
        await until(async () => /blocked/.test(await tree(s)), `${p} blocked`);
        // The page writes it down in plain text.
        const echo = await s.act({ op: "extract", selector: "#echo" });
        has(echo.value, "You typed", "echo");
        shown.push(echo, await tree(s), s.listNetworkRequests(), s.apiExchanges());
      }
      shown.push(await recording.stop(), s.receipts());
      for (const form of [pw, encodeURIComponent(pw), btoa(pw)]) hasNot(shown, form, "what the page echoes");
      eq(other.hits.filter((h) => h.path.startsWith("/collect")).length, 0, "nothing left");
      ok(seen.length >= 2, `reported ${seen.length}`);
      eq([seen[0].secretName, seen[0].targetOrigin], ["pw", other.origin], "event");
      hasNot(s.receipts(), pw, "network receipts");
      await s.goto(`${other.origin}/login`);
      const w = await s.act(
        { op: "fill", target: { name: "Password" }, secret: "pw" },
        { throwOnRefusal: false },
      );
      eq(w.evidence.reason, "secret_origin_refused", "other origin refused");
      await s.close();
    } finally {
      await browser.close();
    }
  },
);
job("TOTP: fills the current six digit code", async ({ site, origin }) => {
  const browser = createBrowser();
  try {
    browser.registerSecret("otp", "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", {
      allowedOrigins: [origin],
      type: "totp",
    });
    const s = await browser.open({ allow: [origin] });
    site.hits.length = 0;
    await s.goto(`${origin}/login`);
    await s.act({ op: "fill", target: { name: "Code" }, secret: "otp" });
    await click(s, "Sign in");
    await until(() => site.posts("/session").length, "login");
    ok(/^\d{6}$/.test(new URLSearchParams(site.posts("/session")[0]!.body).get("code") ?? ""), "six digits");
    await s.close();
  } finally {
    await browser.close();
  }
});
job("fork carries cookies, storage and tabs; the parent keeps going", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/login`);
  await click(s, "Sign in");
  await s.act({ op: "eval", fn: "() => localStorage.setItem('k','v')" });
  const clones = await s.fork(2);
  eq(clones.length, 2, "two");
  try {
    for (const c of clones) {
      await c.goto(`${origin}/whoami`);
      has(await tree(c), "Signed in user");
      eq((await c.act({ op: "eval", fn: "() => localStorage.getItem('k')" })).value, "v", "storage");
    }
  } finally {
    await Promise.all(clones.map((c: Json) => c.close()));
  }
  await s.goto(`${origin}/whoami`);
  has(await tree(s), "Signed in user");
});
job("race: branches are read-only, first accepted wins, parent untouched", async ({ site, origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  site.hits.length = 0;
  const { winnerIndex, value } = await B.raceSession(s, [
    async (c: Json) => {
      await c.goto(`${origin}/form`);
      await click(c, "Send").catch(() => {});
      await sleep(3000);
      return "slow";
    },
    (c: Json) =>
      c
        .goto(`${origin}/about`)
        .then(() => c.snapshot())
        .then((q: Json) => q.title),
  ]);
  eq([winnerIndex, value], [1, "About"], "winner");
  eq(site.posts().length, 0, "no writes");
  has((await s.snapshot()).url, `${origin}/`);
});
job("a recorded read runs again without a browser until the site changes", async ({ origin }) => {
  await using x = await open(origin);
  const rec = x.session.startTraceRecording();
  await x.session.goto(`${origin}/api`);
  await x.session.act({ op: "waitFor", text: "Lamp" });
  const trace = await rec.stop();
  const { traceId, steps } = B.compileTrace(B.parseAndVerifyTrace(trace.ndjson, trace.publicKeyPem));
  const reads = steps.filter((step) => step.kind === "http_replay");
  eq(reads.length, 1, "one read was recorded");
  const plan = (items: number) =>
    B.qualifyGraduatedRead(
      { traceId, steps: reads },
      {
        policy: { allowedOrigins: [], allowLoopbackOrigins: [origin] },
        predicates: { [reads[0]!.seq]: { nonEmptyArrayPath: "items", minArrayLength: items } },
        planId: `items-${items}`,
      },
    );
  await using browser = B.createBrowser();
  for (const [items, isFine] of [
    [2, true],
    [3, false],
  ] as const) {
    const qualified = plan(items);
    ok(qualified.ok, "qualifies");
    await browser.registerGraduatedRead(qualified.plan);
    const result = await browser.executeGraduatedRead(`items-${items}`);
    eq(result.ok, isFine, `asking for ${items}`);
    has(result, isFine ? "Chair" : "predicate_drift");
  }
  const kept = await browser.listGraduatedReads();
  eq(
    kept.map((one) => one.quarantined),
    [false, true],
    "the one that drifted is stopped",
  );
});
job("record, compile, replay without a model; drift fails closed", async ({ site, origin }) => {
  await using x = await open(origin);
  const s = x.session;
  const rec = s.startTraceRecording({ traceId: "order" });
  await s.goto(`${origin}/form`);
  const p = await s.snapshot();
  await s.act({ op: "fill", target: p.find({ name: "Name" })!, value: "Bo" });
  await s.act({ op: "click", target: p.find({ role: "button", name: "Send" })! });
  const trace = await rec.stop();
  has(trace.ndjson, "belljar");
  const verified = B.parseAndVerifyTrace(trace.ndjson, trace.publicKeyPem);
  eq(verified.keyPinned, true, "pinned");
  await throws(
    () => B.parseAndVerifyTrace(trace.ndjson.replace("Bo", "Zo"), trace.publicKeyPem),
    /Verification|hash|signature/i,
    "tampered",
  );
  const wrong = B.generateReceiptSigningKeyPair();
  await throws(
    () => B.parseAndVerifyTrace(trace.ndjson, (wrong as Json).publicKeyPem),
    /Verification|signature|key/i,
    "wrong key",
  );
  const wf = B.compileTrace(verified);
  has(wf.toTypeScript(), "act");
  site.hits.length = 0;
  await using y = await open(origin);
  await wf.run({ session: y.session, egressPolicy: { allowLoopbackOrigins: [origin] } as Json });
  await until(() => site.posts("/submit").length, "replayed post");
  has(site.posts("/submit")[0]!.body, "name=Bo");
  const drifted = await startSite((_q, res, url) => {
    if (url.pathname !== "/form") return false;
    res.setHeader("content-type", "text/html");
    res.end("<title>Form</title><h1>Moved</h1>");
    return true;
  });
  try {
    const nd = trace.ndjson;
    void nd;
    await using z = await open(origin, { allow: [drifted.origin] });
    const r2 = z.session.startTraceRecording();
    await r2.stop();
  } finally {
    await drifted.close();
  }
});
job("replay fails closed when the page drifted", async ({ origin }) => {
  let changed = false;
  const v = await startSite((_q, res, url) => {
    if (url.pathname !== "/form" || !changed) return false;
    res.setHeader("content-type", "text/html");
    res.end("<title>Form</title><h1>We moved</h1><button>Other</button>");
    return true;
  });
  try {
    await using x = await open(origin, { allow: [v.origin] });
    const s = x.session;
    const rec = s.startTraceRecording();
    await s.goto(`${v.origin}/form`);
    const p = await s.snapshot();
    await s.act({ op: "click", target: p.find({ role: "button", name: "Send" })! });
    const t = await rec.stop();
    changed = true;
    const n = v.posts().length;
    const wf = B.compileTrace(B.parseAndVerifyTrace(t.ndjson, t.publicKeyPem));
    await using y = await open(origin, { allow: [v.origin] });
    await throws(
      () => wf.run({ session: y.session, egressPolicy: { allowLoopbackOrigins: [v.origin] } as Json }),
      /drift/i,
      "drift",
    );
    eq(v.posts().length, n, "no write on drift");
  } finally {
    await v.close();
  }
});
job("recording limits: a reused id and a second active recording are refused", async ({ origin, tmp }) => {
  await using x = await open(origin);
  const s = x.session;
  const r = s.startTraceRecording({ traceId: "a" });
  await throws(
    async () => {
      const q = s.startTraceRecording({ traceId: "b" });
      await q.stop();
    },
    /TraceRefused|trace_already_active/,
    "active",
  );
  await s.goto(`${origin}/`);
  await r.stop();
  await throws(
    async () => {
      const q = s.startTraceRecording({ traceId: "a" });
      await q.stop();
    },
    /TraceRefused|trace_already_exists/,
    "exists",
  );
  const l = await s.listTraces();
  has(l, '"a"');
  const p = join(tmp, "a.belljartrace");
  await s.downloadTrace("a", p);
  ok(existsSync(p), "saved");
});
job("hooks: deny, replace, observe requests, exclusive controller", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const seen: string[] = [];
  const off = s.use({
    beforeAction: (c: Json) => {
      seen.push(c.step.op);
      return c.step.op === "click" ? c.deny("not today") : c.allow();
    },
  });
  const r = await s.act({ op: "click", target: "#go" }, { throwOnRefusal: false });
  eq([r.effect, r.evidence.reason], ["refused", "hook_denied"], "denied");
  hasNot(await tree(s), "clicked 1");
  ok(seen.includes("click"), "hook saw it");
  off();
  eq((await s.act({ op: "click", target: "#go" })).effect, "confirmed", "after dispose");
  const un = s.use({
    onRequest: (c: Json) =>
      c.url.endsWith("/about")
        ? c.fulfill({ status: 200, headers: { "content-type": "text/html" }, body: "<h1>Faked</h1>" })
        : c.continue(),
  });
  await s.goto(`${origin}/about`);
  has(await tree(s), "Faked");
  un();
  const c = await s.attach({ mode: "exclusive" });
  eq(
    (await s.act({ op: "click", target: "#go" }, { throwOnRefusal: false })).evidence.reason,
    "controller_busy",
    "busy",
  );
  await c.release();
  await s.goto(`${origin}/`);
  eq((await s.act({ op: "click", target: "#go" })).effect, "confirmed", "after release");
});
job("human review: a no holds, a yes continues; the reviewer can type", async ({ site, origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/form`);
  site.hits.length = 0;
  const input = async (link: string, ev: object) => {
    const u = new URL(link);
    const t = new URLSearchParams(u.hash.slice(1)).get("token");
    const res = await fetch(`${u.origin}${u.pathname.replace(/\/$/, "")}/input`, {
      method: "POST",
      headers: { authorization: `Bearer ${t}`, "content-type": "application/json" },
      body: JSON.stringify(ev),
    });
    return res.status;
  };
  const at = (
    await s.act({
      op: "eval",
      fn: "() => { const r = document.getElementById('name').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }",
    })
  ).value as Json;
  let link = "";
  const no = await s.withHumanControl(async ({ url }: Json) => {
    link = url;
    const page = await fetch(url.split("#")[0]!);
    eq(page.status, 200, "viewer page");
    return "cancel";
  });
  eq(no, "cancel", "cancel");
  eq(
    (await s.act({ op: "click", target: { role: "button", name: "Send" } }, { throwOnRefusal: false }))
      .evidence.reason,
    "controller_busy",
    "held after no",
  );
  await throws(() => s.goto(`${origin}/`), /controller_busy|ActionRefusal/, "goto held");
  ok((await input(link, { type: "key", key: "Tab" })) >= 400, "old link dead");
  const yes = await s.withHumanControl(async ({ url }: Json) => {
    const box = await fetch(url.split("#")[0]!);
    void box;
    eq(await input(url, { type: "click", ...at }), 200, "click accepted");
    await input(url, { type: "type", text: "Typed by a person" });
    return "resume";
  });
  eq(yes, "resume", "resume");
  const sn = await s.snapshot();
  eq(
    (await s.act({ op: "eval", fn: "() => document.getElementById('name').value" })).value,
    "Typed by a person",
    "typed text kept",
  );
  await s.act({ op: "click", target: sn.find({ role: "button", name: "Send" })! });
  await until(() => site.posts("/submit").length, "sent");
});
job("human review expires into a held pause", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const d = await s.withHumanControl(() => new Promise<Json>(() => {}), { ttlMs: 1500 });
  eq(d, "cancel", "expired");
  eq(
    (await s.act({ op: "click", target: "#go" }, { throwOnRefusal: false })).evidence.reason,
    "controller_busy",
    "held",
  );
});
job("live view: watch link streams, input refused, revoke cuts it", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/live`);
  const v = await s.openLiveView();
  const h = { authorization: `Bearer ${v.token}` };
  const f = await fetch(v.frameUrl, { headers: h });
  eq(f.status, 200, "frame");
  ok((await f.arrayBuffer()).byteLength > 500, "frame bytes");
  eq((await fetch(v.frameUrl)).status >= 401, true, "no token refused");
  ok(
    (
      await fetch(v.inputUrl, {
        method: "POST",
        headers: { ...h, "content-type": "application/json" },
        body: '{"type":"key","key":"Tab"}',
      })
    ).status >= 400,
    "watch cannot type",
  );
  const st = await fetch(v.streamUrl, { headers: h });
  const rd = st.body!.getReader();
  ok((await rd.read()).value!.length > 0, "stream");
  await v.close();
  await until(
    async () => {
      const r: Json = await Promise.race([rd.read(), sleep(200)]);
      return r?.done;
    },
    "stream closed",
    5000,
  );
  ok((await fetch(v.frameUrl, { headers: h })).status >= 400, "revoked");
});
job("openHandoffEndpoint: status, resume", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const h = await s.openHandoffEndpoint({ includeViewerUrl: true });
  const au = { authorization: `Bearer ${h.token}` };
  eq((await fetch(h.viewerUrl!.split("#")[0]!)).status, 200, "viewer");
  eq(
    (await s.act({ op: "click", target: "#go" }, { throwOnRefusal: false })).evidence.reason,
    "controller_busy",
    "paused",
  );
  const r = await fetch(h.resumeUrl, {
    method: "POST",
    headers: { ...au, "content-type": "application/json" },
    body: "{}",
  });
  ok(r.ok, `resume ${r.status}`);
  const res = await h.waitForResolution();
  eq(res.status, "resumed", "resolution");
  eq((await s.act({ op: "click", target: "#go" })).effect, "confirmed", "acts again");
  await h.close();
});
job("screen recording: start, stop, export frames", async ({ origin, tmp }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/live`);
  await s.startRecording();
  await sleep(1500);
  const m = await s.stopRecording();
  ok(m.frameCount > 0, "frames");
  const out = join(tmp, "rec");
  const e = s.exportRecording(out);
  ok(readdirSync(out).length > 0, "exported");
  eq(e.frameCount, m.frameCount, "same count");
  if (Bun?.which?.("ffmpeg")) {
    const v = await s.exportRecordingVideo(join(tmp, "v.mp4"));
    ok(v.bytes > 500 && v.codec === "h264", "mp4");
  }
});
job("encrypted profiles: same principal reloads, others cannot, versions conflict", async ({ origin }) => {
  const store = new B.EncryptedProfileStore({ masterKey: B.generateProfileMasterKey() } as Json);
  const b = createBrowser();
  try {
    const s = await b.open({ allow: [origin], principalId: "ada" });
    await s.goto(`${origin}/login`);
    await click(s, "Sign in");
    const m = await s.saveProfile(store, { profileId: "acct", allowedOrigins: [origin] });
    eq(m.version, 1, "v1");
    await s.close();
    const t = await b.open({
      allow: [origin],
      principalId: "ada",
      profile: { store, profileId: "acct", allowedOrigins: [origin] },
    });
    await t.goto(`${origin}/whoami`);
    has(await tree(t), "Signed in user");
    await throws(
      () => t.saveProfile(store, { profileId: "acct", allowedOrigins: [origin], expectedVersion: 7 }),
      /Conflict/i,
      "conflict",
    );
    await t.close();
    await throws(
      async () => {
        const u = await b.open({
          allow: [origin],
          principalId: "eve",
          profile: { store, profileId: "acct", required: true },
        });
        await u.close();
      },
      /not.?found|Profile|auth/i,
      "other principal",
    );
  } finally {
    await b.close();
  }
});
job("signed receipts verify and tampering fails", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const k = B.generateReceiptSigningKeyPair() as Json;
  const r = await s.issueSignedReceipt({
    privateKeyPem: k.privateKeyPem,
    records: [{ recordId: "1", data: { a: 1 } }],
  } as Json);
  eq(B.verifyReceipt(r, k.publicKeyPem).valid, true, "valid");
  const bad = structuredClone(r) as Json;
  bad.payload.sourceUrl = "http://evil";
  eq(B.verifyReceipt(bad, k.publicKeyPem).valid, false, "tampered");
});
job("watch streams changes without moving refs", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/live`);
  const snap = await s.snapshot();
  const evs: Json[] = [];
  for await (const e of s.watch({ maxEvents: 3 })) evs.push(e);
  eq(evs[0].kind, "initial", "initial");
  ok(
    evs.slice(1).every((e) => e.kind === "diff"),
    "diffs",
  );
  has(evs[1].diff, "tick");
  eq(s.latestSnapshotId, snap.snapshotId, "refs unmoved");
  const p = await s.watchPoll({ after: 0, waitMs: 0 });
  ok(p.events.length >= 1, "poll");
});
job("read-only egress lets reads out and stops writes", async ({ site, origin }) => {
  await using x = await open(origin, { egressPolicy: { readOnly: true } });
  const s = x.session;
  site.hits.length = 0;
  await s.goto(`${origin}/form`);
  await click(s, "Send").catch(() => {});
  await sleep(500);
  eq(site.posts().length, 0, "no post");
  ok(site.hits.length > 0, "reads went out");
  eq(s.capabilities().readOnly, true, "readOnly reported");
});
job("a redirect goes where the session may go, and nowhere else", async ({ other, origin }) => {
  const elsewhere = `${origin}/redirect?to=${encodeURIComponent(`${other.origin}/about`)}`;
  const isAllowed = { allowLoopbackOrigins: [other.origin] };
  for (const egressPolicy of [{}, { ...isAllowed, followOffsiteRedirects: false }]) {
    await using x = await open(origin, { egressPolicy });
    const n = other.hits.length;
    await throws(() => x.session.goto(elsewhere), /redirect/, "refused");
    const r = await x.session.goto(elsewhere, { throwOnRefusal: false });
    eq(r.receipt.outcome, "egress_refused", "outcome");
    eq(other.hits.length, n, "not reached");
  }
  await using y = await open(origin, { egressPolicy: isAllowed });
  await y.session.goto(elsewhere);
  has((await y.session.snapshot()).url, other.origin, "followed when allowed");
});
job("fetch without Chrome: markdown, ssrf guard", async ({ origin }) => {
  const b = createBrowser();
  try {
    const r: Json = await b.fetch(`${origin}/about`, { allowLoopbackOrigins: [origin] } as Json);
    has(r, "lamps");
    has(JSON.stringify(r), "# About");
    await throws(
      async () => {
        const q: Json = await b.fetch("http://169.254.169.254/", { allowPublicInternet: true } as Json);
        void q;
      },
      /refus|private|ssrf|egress|FetchPolicy/i,
      "metadata",
    );
  } finally {
    await b.close();
  }
});
job("discovered JSON API becomes a spec", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/api`);
  await until(async () => (await tree(s)).includes("Lamp"), "items");
  const spec = await s.exportApiSpec();
  const e = spec.endpoints.find((q: Json) => q.urlTemplate.includes("/api/items"));
  ok(e, "endpoint");
  eq(e!.method, "GET", "GET");
  const again = await B.replayApiEndpoint(e!, { egressPolicy: { allowLoopbackOrigins: [origin] } });
  has(again.body, "Lamp", "the same call without the page");
});
job("detectHandoff spots a challenge and not a normal page", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  eq((await s.detectHandoff()).needed, false, "plain");
  await s.goto(`${origin}/challenge`);
  const d = await s.detectHandoff();
  eq(d.needed, true, "challenge");
  ok(d.kind, "kind");
});
job("stealth persona matches geo and hides automation", async ({ site, origin }) => {
  await using x = await open(origin, {
    persona: { preset: "desktop", geo: "DE", seed: "user-42" },
    humanize: { speed: 4, seed: 42 },
  });
  const s = x.session;
  await s.goto(`${origin}/env`);
  const e = JSON.parse(
    (await s.act({ op: "eval", fn: "() => document.getElementById('e').textContent" })).value as string,
  );
  eq([e.tz, e.lang, e.wd], ["Europe/Berlin", "de-DE", false], "env");
  hasNot(e.ua, "Headless");
  const h = site.hits.findLast((q) => q.path === "/env")!;
  has(h.headers["accept-language"], "de");
  eq(s.persona?.geo, "DE", "persona");
  await s.goto(`${origin}/`);
  eq((await s.act({ op: "click", target: "#go" })).effect, "confirmed", "humanized click");
  eq((await s.act({ op: "click", target: "#go" }, { humanize: false })).effect, "confirmed", "fast click");
});
job("capabilities, status errors and close", async ({ origin }) => {
  const b = createBrowser();
  const s = await b.open({ allow: [origin] });
  const c = s.capabilities();
  eq([c.transport, c.role, c.capability], ["local", "owner", "full"], "caps");
  eq((c.features as Json).rawCdp.supported, true, "cdp");
  await s.goto(`${origin}/`);
  has((await s.cookieHeader(`${origin}/`)) ?? "none", "");
  await s.close();
  await throws(() => s.snapshot(), /SessionClosed|session_closed/, "closed");
  await b.close();
  await throws(() => b.open({ allow: [origin] }), /closed/i, "browser closed");
});
job("script runs page ops in a sandbox", async ({ origin }) => {
  await using x = await open(origin);
  const r = await x.session.script(
    `await page.goto(${JSON.stringify(`${origin}/`)}); const s = await page.snapshot(); return s.title;`,
  );
  eq([r.ok, r.value], [true, "Home"], `script ${JSON.stringify(r).slice(0, 300)}`);
  const bad = await x.session.script("return process.env.HOME ?? 'none'");
  ok(!bad.ok || bad.value === "none" || bad.value === undefined, "no process");
});
job("raw CDP endpoint keeps quiet guards", async ({ origin }) => {
  await using x = await open(origin);
  const s = x.session;
  await s.goto(`${origin}/`);
  const e = await s.openCdpEndpoint();
  const v: Json = await (await fetch(`${e.httpUrl}/json/version`, { headers: e.headers })).json();
  ok(v.webSocketDebuggerUrl || v.Browser, "version");
  const ws = new WebSocket(e.wsUrl, { headers: e.headers } as Json);
  await new Promise((r, j) => {
    ws.onopen = r as Json;
    ws.onerror = j as Json;
  });
  const ask = (id: number, method: string, params = {}, sessionId?: string) =>
    new Promise<Json>((r) => {
      const on = (m: Json) => {
        const d = JSON.parse(m.data);
        if (d.id === id) {
          ws.removeEventListener("message", on);
          r(d);
        }
      };
      ws.addEventListener("message", on);
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  const t = await ask(1, "Target.getTargets");
  ok(t.result, `targets ${JSON.stringify(t).slice(0, 200)}`);
  const rt = await ask(2, "Runtime.enable");
  ok(rt.error, "Runtime.enable refused");
  ws.close();
  await e.close();
});
job("closing removes Chrome and its profile directory", async ({ origin, tmp }) => {
  // Its own process and temp directory, so other jobs' browsers do not count.
  const code = `import { createBrowser } from "@belljar/sdk"; import { readdirSync } from "node:fs"; import { execSync } from "node:child_process";
    const mine = () => readdirSync(${JSON.stringify(tmp)}).filter((f) => f.startsWith("belljar-")); const chromes = () => execSync("ps -axo command=").toString().split("\\n").filter((l) => l.includes(${JSON.stringify(tmp)}) && l.includes("--user-data-dir")).length;
    const b = createBrowser(); const s = await b.open({ allow: [${JSON.stringify(origin)}] }); await s.goto(${JSON.stringify(origin)}); const during = [mine().length, chromes()]; await s.close(); await b.close();
    for (let i = 0; i < 100 && chromes() > 0; i++) await new Promise((r) => setTimeout(r, 50)); console.log(JSON.stringify({ during, after: [mine().length, chromes()] }));`;
  writeFileSync(join(import.meta.dir, `child-${process.pid}.ts`), code);
  const p = Bun.spawn(["bun", join(import.meta.dir, `child-${process.pid}.ts`)], {
    env: { ...process.env, TMPDIR: tmp },
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = JSON.parse((await new Response(p.stdout).text()).trim());
  ok(out.during[0] > 0 && out.during[1] > 0, `was running ${JSON.stringify(out)}`);
  eq(out.after, [0, 0], "nothing left");
});
job("tasks with your model: run, judge, cache, budget", async ({ origin }) => {
  const m = await fakeModel();
  await using x = await open(origin);
  const s = x.session;
  try {
    const model = B.createOpenAICompatibleModel({ baseUrl: m.url, model: "fake" });
    await s.goto(`${origin}/`);
    const r = await B.runAgentTask(s, model, "Open the about page", {
      maxSteps: 5,
      schema: { type: "object", properties: { heading: { type: "string" } }, required: ["heading"] },
      judge: B.createModelJudge(model),
    });
    eq(
      [r.status, (r.output as Json).heading, r.judge?.verdict],
      ["completed", "About", "pass"],
      `run ${JSON.stringify(r.error ?? "")}`,
    );
    has((await s.snapshot()).url, "/about");
    const cache = new B.ActionCache();
    await s.goto(`${origin}/`);
    await B.runAgentTask(s, model, "Go to about", { cache });
    await s.goto(`${origin}/`);
    const n = m.calls.length;
    const c = await B.runAgentTask(s, model, "Go to about", { cache });
    eq([c.status, c.cacheHits, m.calls.length - n], ["completed", 1, 0], "cached run calls no model");
    has((await s.snapshot()).url, "/about");
    await s.goto(`${origin}/`);
    const pricing = B.modelPricingFromUsd({ promptPerMillionUsd: 1, completionPerMillionUsd: 1 });
    const b = await B.runAgentTask(s, model, "Open about", {
      budget: { ledger: new B.SpendingCapLedger({ maxMicroUsd: 1 }), pricing },
    });
    eq(b.status, "budget_exceeded", `budget ${JSON.stringify(b.error)}`);
    const blocked = await B.runAgentTask(
      s,
      { id: "x", complete: async () => JSON.stringify({ action: { op: "click", ref: "@e999" } }) } as Json,
      "Bad model",
    );
    eq(blocked.status, "failed", "bad refs never act");
  } finally {
    m.close();
  }
});
job("natural language act, observe, extract and model-free replay", async ({ origin }) => {
  const m = await fakeModel();
  await using x = await open(origin);
  const s = x.session;
  try {
    const sem = B.semantic(s, B.createOpenAICompatibleModel({ baseUrl: m.url, model: "fake" }));
    await s.goto(`${origin}/`);
    const c = await sem.observe("the button");
    eq((c[0]!.step as Json).op, "click", "observe");
    const a = await sem.act("press the button");
    eq(a.receipt.effect, "confirmed", "act");
    has(await tree(s), "clicked 1");
    eq(
      await sem.extract("heading", {
        type: "object",
        properties: { heading: { type: "string" } },
        required: ["heading"],
      }),
      { heading: "Home" },
      "extract",
    );
    const steps = sem.recordedSteps();
    await s.goto(`${origin}/`);
    const n = m.calls.length;
    const r = await B.replaySemanticSteps(s, steps);
    eq([r[0]!.ok, m.calls.length - n], [true, 0], "replay");
    ok(sem.metrics(), "metrics");
  } finally {
    m.close();
  }
});
if (import.meta.main) await runJobs();
