// SPDX-License-Identifier: Apache-2.0
// The same product behind a daemon: README "Files, and what outlives a session", secrets, limits, and docs/DEPLOYMENT.md.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as B from "@belljar/sdk";
import {
  click,
  daemon,
  eq,
  has,
  hasNot,
  type Json,
  job,
  KEY,
  ok,
  runJobs,
  sleep,
  throws,
  until,
} from "./lib.ts";

const connect = (url: string, o: Json = {}) => B.createBrowser({ endpoint: url, apiKey: KEY, ...o });
const tree = async (s: Json) => (await s.snapshot({ diff: false })).tree as string;

job("remote: open, act, tabs, dialogs, screenshot, pdf, script, capabilities", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin], labels: { team: "x" } });
  await s.goto(`${origin}/`);
  await click(s, "Press me");
  has(await tree(s), "clicked 1");
  eq(s.capabilities().transport, "remote", "transport");
  const t = await s.newTab(`${origin}/about`);
  eq((await s.tabs()).length, 2, "tabs");
  await s.closeTab(t.targetId);
  eq([...(await s.screenshot()).slice(0, 4)], [137, 80, 78, 71], "png");
  ok((await s.pdf()).pageCount >= 1, "pdf");
  await s.goto(`${origin}/dialogs`);
  await s.setDialogPolicy({ accept: true, promptText: "Ada", once: true });
  await s.act({ op: "click", target: "#p" });
  has(await tree(s), "prompt:Ada");
  eq((await s.dialogs()).length, 1, "dialogs");
  const l = await b.listSessions({ labels: { team: "x" } });
  eq(l.length, 1, "listed by label");
  eq((await b.listSessions({ labels: { team: "y" } })).length, 0, "other label");
  const r = await s.script(
    `await page.goto(${JSON.stringify(`${origin}/about`)}); return (await page.snapshot()).title;`,
  );
  eq(r.value, "About", "script");
  ok(
    s.receipts().some((x: Json) => x.url.includes("/about")),
    "receipts",
  );
  ok((s.egressMeteringStats()?.ingressBytes ?? 0) > 0, "metering");
  await throws(() => b.open({ allow: [origin], uploadRoots: [tmp] }), /Unsupported/, "uploadRoots is local");
  await s.close();
  eq((await b.listSessions()).length, 0, "gone");
});
job("remote: wrong key, busy server and waitMs", async ({ origin, tmp }) => {
  await using d = await daemon(tmp, ["--max-concurrent", "1"]);
  await using bad = B.createBrowser({ endpoint: d.url, apiKey: "belljar_sk_wrong" });
  await throws(() => bad.open({ allow: [origin] }), /401|unauth|invalid_api_key/i, "wrong key");
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin] });
  await throws(() => b.open({ allow: [origin] }), /LeaseRefused/, "busy");
  const p = b.open({ allow: [origin], waitMs: 20_000 });
  await sleep(300);
  await s.close();
  const s2 = await p;
  await s2.goto(`${origin}/`);
  await s2.close();
});
job(
  "remote: files, a signed recording and downloads outlive the session with an artifact store",
  async ({ origin, tmp, site }) => {
    await using d = await daemon(tmp, ["--artifact-store-dir", join(tmp, "art")]);
    await using b = connect(d.url);
    const s = await b.open({ allow: [origin] });
    const { leaseId } = s.lease;
    writeFileSync(join(tmp, "resume.pdf"), "my resume");
    const up = await s.uploadFile("resume.pdf", join(tmp, "resume.pdf"));
    eq(up.bytes, 9, "bytes");
    const rec = s.startTraceRecording({ traceId: "application" });
    await s.goto(`${origin}/upload`);
    await s.act({ op: "upload", target: "input[type=file]", files: [up.path] });
    await click(s, "Upload it");
    await until(() => site.posts("/uploaded").length, "post");
    has(site.posts("/uploaded")[0]!.body, "my resume");
    eq(
      (await s.act({ op: "upload", target: "body", files: ["/etc/hosts"] }, { throwOnRefusal: false }))
        .effect,
      "refused",
      "outside refused",
    );
    await s.goto(`${origin}/download`);
    await click(s, "Get CSV", "link");
    await until(async () => (await s.listDownloads()).length, "download");
    eq(Buffer.from((await s.downloadFile("report.csv")).data!).toString(), "a,b\n1,2\n", "live download");
    const { publicKeyPem } = await rec.stop();
    await s.close();
    const out = join(tmp, "a.belljartrace");
    await b.downloadLeaseTrace(leaseId, "application", out, { publicKeyPem });
    B.parseAndVerifyTrace(readFileSync(out, "utf8"), publicKeyPem);
    eq((await b.listLeaseDownloads(leaseId)).length, 1, "archived");
    eq(
      Buffer.from((await b.downloadLeaseArtifact(leaseId, "report.csv")).data!).toString(),
      "a,b\n1,2\n",
      "archived bytes",
    );
    const q = await b.open({ allow: [origin] });
    const qid = q.lease.leaseId;
    await q.close();
    await throws(() => b.listLeaseDownloads(qid), /lease_not_found|404/, "a session that downloaded nothing");
  },
);
job("remote: without storage nothing survives close", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin] });
  const { leaseId } = s.lease;
  const r = s.startTraceRecording({ traceId: "x" });
  await s.goto(`${origin}/`);
  await r.stop();
  await s.close();
  await throws(() => b.downloadLeaseTrace(leaseId, "x"), /./, "gone");
});
job(
  "remote: a secret is held by the daemon, filled by name, never echoed and never leaves",
  async ({ origin, other, tmp, site }) => {
    await using d = await daemon(tmp);
    await using b = connect(d.url);
    const s = await b.open({ allow: [origin, other.origin] });
    const pw = "R3mote-Secret/1";
    await s.registerSecret("db_pw", pw, { allowedOrigins: [origin] });
    has(await s.listSecrets(), "db_pw");
    hasNot(await s.listSecrets(), pw);
    await s.goto(`${origin}/login`);
    const r = await s.act({ op: "fill", target: { name: "Password" }, secret: "db_pw" });
    hasNot(r, pw);
    hasNot(await s.snapshot({ diff: false }), pw);
    await click(s, "Sign in");
    await until(() => site.posts("/session").length, "login");
    eq(new URLSearchParams(site.posts("/session")[0]!.body).get("pw"), pw, "site got it");
    await s.goto(`${origin}/leak64?to=${encodeURIComponent(other.origin)}`);
    await s.act({ op: "fill", target: "#s", secret: "db_pw" });
    await s.act({ op: "click", target: "#b" });
    await until(async () => (await tree(s)).includes("blocked"), "blocked");
    has(await tree(s), "You typed", "echo");
    hasNot(await tree(s), pw, "what the page echoes");
    eq(other.hits.filter((h) => h.path.startsWith("/collect")).length, 0, "nothing left");
    hasNot(d.log(), pw, "daemon log");
    eq(await s.deleteSecret("db_pw"), true, "deleted");
    await s.close();
  },
);
job("remote: human review holds on the server and only a yes resumes", async ({ origin, tmp, site }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin] });
  await s.goto(`${origin}/form`);
  const no = await s.withHumanControl(async ({ url }: Json) => {
    eq((await fetch(url.split("#")[0]!)).status, 200, "page");
    return "cancel";
  });
  eq(no, "cancel", "no");
  eq(
    (await s.act({ op: "click", target: "button" }, { throwOnRefusal: false })).evidence.reason,
    "controller_busy",
    "held",
  );
  const again = await b.attachSession(s.lease.leaseId);
  eq(
    (await again.act({ op: "click", target: "button" }, { throwOnRefusal: false })).evidence.reason,
    "controller_busy",
    "a second client is held too",
  );
  await sleep(200);
  eq(site.posts().length, 0, "nothing sent");
  eq(await s.withHumanControl(async () => "resume"), "resume", "yes");
  await click(s, "Send");
  await until(() => site.posts("/submit").length, "sent");
  await s.close();
});
job("remote: live view and raw CDP grants work and die with the session", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin] });
  await s.goto(`${origin}/live`);
  const v = await s.openLiveView({ mode: "watch" });
  const h = { authorization: `Bearer ${v.token}` };
  eq((await fetch(v.frameUrl, { headers: h })).status, 200, "frame");
  const e = await s.openCdpEndpoint();
  const ver: Json = await (await fetch(e.httpUrl, { headers: e.headers })).json();
  ok(ver.webSocketDebuggerUrl, "discovery");
  const ws = new WebSocket(e.wsUrl, { headers: e.headers } as Json);
  await new Promise((r, j) => {
    ws.onopen = r as Json;
    ws.onerror = j as Json;
  });
  const closed = new Promise((r) => {
    ws.onclose = r as Json;
  });
  await s.close();
  await closed;
  ok((await fetch(v.frameUrl, { headers: h })).status >= 400, "frame dead");
});
job("remote: fork, race, watch and replay behave like local", async ({ origin, tmp, site }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin] });
  await s.goto(`${origin}/login`);
  await click(s, "Sign in");
  const [c] = await s.fork(1);
  await c!.goto(`${origin}/whoami`);
  has(await tree(c), "Signed in user");
  await c!.close();
  const rec = s.startTraceRecording();
  await s.goto(`${origin}/form`);
  const p = await s.snapshot();
  await s.act({ op: "fill", target: p.find({ name: "Name" })!, value: "Cy" });
  await s.act({ op: "click", target: p.find({ role: "button", name: "Send" })! });
  await until(() => site.posts("/submit").length, "first post");
  const t = await rec.stop();
  const n = site.posts("/submit").length;
  const wf = B.compileTrace(B.parseAndVerifyTrace(t.ndjson, t.publicKeyPem));
  await wf.run({ session: s, egressPolicy: { allowLoopbackOrigins: [origin] } as Json });
  eq(site.posts("/submit").length, n + 1, "replayed");
  await s.goto(`${origin}/live`);
  const evs: Json[] = [];
  for await (const e of s.watch({ maxEvents: 2 })) evs.push(e.kind);
  eq(evs, ["initial", "diff"], "watch");
  await s.close();
});
job("remote: screen recording exports video", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const s = await b.open({ allow: [origin] });
  await s.goto(`${origin}/live`);
  await s.startRecording();
  await sleep(1200);
  const m = await s.stopRecording();
  ok(m.frameCount > 0, "frames");
  if (Bun.which("ffmpeg")) {
    const v = await s.exportRecordingVideo(join(tmp, "v.mp4"));
    ok(v.bytes > 500 && existsSync(join(tmp, "v.mp4")), "mp4");
  }
  await s.close();
});
job("remote: workspaces persist across sessions", async ({ origin, tmp, site }) => {
  await using d = await daemon(tmp, ["--artifact-store-dir", join(tmp, "art")]);
  await using b = connect(d.url);
  const w = b.workspace("team-a");
  await w.put("cv.txt", new TextEncoder().encode("from workspace"));
  eq(
    (await w.list()).map((f: Json) => f.filename),
    ["cv.txt"],
    "listed",
  );
  const s = await b.open({ allow: [origin], workspaceId: "team-a" });
  const [f] = await b.listLeaseUploads(s.lease.leaseId);
  await s.goto(`${origin}/upload`);
  await s.act({ op: "upload", target: "input[type=file]", files: [f!.path] });
  await click(s, "Upload it");
  await until(() => site.posts("/uploaded").length, "post");
  has(site.posts("/uploaded")[0]!.body, "from workspace");
  await s.close();
  eq(Buffer.from((await w.get("cv.txt")).data!).toString(), "from workspace", "still there");
  eq((await w.destroy()).deletedFiles, 1, "destroyed");
});
job("remote: a confined extension loads, a dangerous one is refused", async ({ origin, tmp }) => {
  await using d = await daemon(tmp, ["--artifact-store-dir", join(tmp, "art")]);
  await using b = connect(d.url);
  const mk = (n: string, m: object) => {
    const p = join(tmp, n);
    mkdirSync(p);
    writeFileSync(
      join(p, "manifest.json"),
      JSON.stringify({ manifest_version: 3, name: n, version: "1.0", ...m }),
    );
    return p;
  };
  const good = mk("good", { content_scripts: [{ matches: ["http://127.0.0.1/*"], js: ["c.js"] }] });
  writeFileSync(
    join(good, "c.js"),
    "document.addEventListener('DOMContentLoaded',()=>{document.body.append('added by extension')}); if(document.body)document.body.append('added by extension');",
  );
  await b.extensions.upload("good", good);
  await throws(
    () => b.extensions.upload("bad", mk("bad", { permissions: ["debugger"] })),
    /permission|blocked|Extension/i,
    "dangerous",
  );
  const s = await b.open({ allow: [origin], extensionIds: ["good"] });
  await s.goto(`${origin}/about`);
  await until(async () => (await tree(s)).includes("added by extension"), "extension ran");
  await s.close();
  ok(
    (await b.extensions.list()).some((x: Json) => x.extensionId === "good" || x.id === "good"),
    "listed",
  );
});
job("remote: fetch without Chrome", async ({ origin, tmp }) => {
  await using d = await daemon(tmp);
  await using b = connect(d.url);
  const r: Json = await b.fetch("https://example.com/", { allowedOrigins: ["https://example.com"] } as Json);
  has(r.content, "documentation examples");
  eq(r.status, 200, "status");
  await throws(
    () => b.fetch(`${origin}/about`, { allowLoopbackOrigins: [origin] } as Json),
    /loopback_origin_forbidden/,
    "loopback is off for fetch",
  );
  await throws(
    () => b.fetch("http://169.254.169.254/", { allowPublicInternet: true } as Json),
    /ssrf|403|forbidden/i,
    "metadata",
  );
  await throws(
    () => b.fetch("https://example.org/", { allowedOrigins: ["https://example.com"] } as Json),
    /origin_not_allowed|forbidden/,
    "not on the list",
  );
});
job("remote: a killed daemon's browsers and files are swept by the next one", async ({ origin, tmp }) => {
  const d = await daemon(tmp);
  const b = connect(d.url);
  const s = await b.open({ allow: [origin], enableDownloads: true });
  await s.uploadFile("resume.pdf", new TextEncoder().encode("a person's file"));
  const { execSync } = await import("node:child_process");
  const left = () =>
    execSync(`find ${JSON.stringify(join(tmp, "t"))} -name resume.pdf | wc -l`)
      .toString()
      .trim();
  const chromes = () =>
    execSync("ps -axo command=")
      .toString()
      .split("\n")
      .filter((l) => l.includes(tmp) && l.includes("--user-data-dir")).length;
  eq(left(), "1", "file is there");
  await d.stop("SIGKILL");
  await until(() => chromes() === 0, "chrome followed the daemon", 15_000);
  await using d2 = await daemon(tmp);
  void d2;
  await until(() => left() === "0", "swept", 20_000);
});
if (import.meta.main) await runJobs();
