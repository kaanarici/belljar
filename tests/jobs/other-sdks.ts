// SPDX-License-Identifier: Apache-2.0
// The Python and Go SDKs as their READMEs use them, and the TypeScript SDK on Node 24.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP, BIN, daemon, eq, has, job, KEY, ok, runJobs, until } from "./lib.ts";

const run = async (cmd: string[], cwd: string, env: Record<string, string>) => {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("BELLJAR_")),
  ) as Record<string, string>;
  const p = Bun.spawn(cmd, { cwd, env: { ...base, ...env }, stdout: "pipe", stderr: "pipe" });
  const [o, e, c] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  if (c !== 0) throw new Error(`${cmd[0]} exited ${c}: ${(e || o).slice(-700)}`);
  return o;
};
const PY = `
import json, os, sys
sys.path.insert(0, os.environ["SDK"])
from belljar import ProfileOptions, create_browser
o = os.environ["ORIGIN"]
def common(session):
    session.goto(o + "/")
    snap = session.snapshot(include_provenance=True); assert "Press me" in snap["tree"], snap["tree"]
    tab2 = session.open_tab(o + "/about"); assert len(session.list_tabs()) == 2
    shot = session.screenshot(); assert shot.bytes > 100 and shot.sha256
    session.switch_tab(tab2.target_id); session.close_tab(tab2.target_id)
    initial = session.watch_poll(after=0, wait_ms=0); assert len(initial["events"]) >= 1
if os.environ.get("ENDPOINT"):
    with create_browser(endpoint=os.environ["ENDPOINT"], api_key=os.environ["KEY"]) as browser:
        with browser.open(allow=[o]) as session:
            common(session); session.goto(o + "/")
            r = session.act({"op": "click", "target": "#go"}); assert "clicked 1" in session.snapshot()["tree"], r
            receipt = session.upload("hello.txt", b"hello"); assert receipt
            session.goto(o + "/download"); session.act({"op": "click", "target": "a"})
            import time
            for _ in range(100):
                d = session.list_downloads()
                if d: break
                time.sleep(0.05)
            assert session.download("report.csv") == b"a,b\\n1,2\\n"
            live = session.create_live_view_grant(mode="watch", ttl_ms=30_000); assert session.fetch_live_frame(live)
            cdp = session.create_cdp_grant(scope="cdp_owner", ttl_ms=30_000); assert cdp.discovery_url and cdp.ws_url
            session.pause_handoff(reason="manual")
            try:
                rr = session.act({"op": "click", "target": "a"}); held = "refused" in json.dumps(rr, default=str)
            except Exception: held = True
            assert held, "paused session must refuse"
            session.resume_handoff(reviewed=True)
else:
    with create_browser(binary_path=os.environ["BIN"], allow_loopback_egress=True) as browser:
        with browser.open(allow=[o]) as session: common(session)
print("python ok")
`;
const GO = `package main
import ("context";"fmt";"log";"os";"strings";"time"; belljar "github.com/kaanarici/belljar/sdks/go")
func must(err error) { if err != nil { log.Fatal(err) } }
func main() { ctx := context.Background(); o := os.Getenv("ORIGIN"); opts := belljar.Options{Endpoint: os.Getenv("ENDPOINT"), APIKey: os.Getenv("KEY")}; if opts.Endpoint == "" { opts = belljar.Options{BinaryPath: os.Getenv("BIN"), AllowLoopbackEgress: true} }
 b := belljar.CreateBrowser(opts); defer b.Close(); s, err := b.Open(ctx, belljar.OpenOptions{Allow: []string{o}}); must(err); defer s.Close(ctx, "client_ended")
 _, err = s.Goto(ctx, o+"/", nil); must(err); snap, err := s.Snapshot(ctx, belljar.SnapshotCatalogInput{IncludeProvenance: belljar.Ptr(true)}); must(err); if !strings.Contains(snap["tree"].(string), "Press me") { log.Fatal(snap["tree"]) }
 t, err := s.OpenTab(ctx, o+"/about"); must(err); shot, err := s.Screenshot(ctx); must(err); if shot.Bytes < 100 { log.Fatal("shot") }; must(s.CloseTab(ctx, t.TargetID)); w, err := s.WatchPoll(ctx, belljar.WatchCatalogInput{After: belljar.Ptr(0), WaitMs: belljar.Ptr(0)}); must(err); if len(w["events"].([]any)) < 1 { log.Fatal("watch") }
 if os.Getenv("ENDPOINT") != "" { _, err = s.Upload(ctx, "hello.txt", []byte("hello")); must(err); live, err := s.CreateLiveViewGrant(ctx, belljar.LiveViewGrantOptions{Mode: "watch", TTLMs: 30_000}); must(err); _, err = s.FetchLiveFrame(ctx, live.Token); must(err); cdp, err := s.CreateCdpGrant(ctx, belljar.CdpGrantOptions{Scope: "cdp_owner", TTLMs: 30_000}); must(err); if cdp.WSURL == "" { log.Fatal("cdp") }; _, err = s.PauseHandoff(ctx, "manual"); must(err); _, err = s.ResumeHandoff(ctx, belljar.HandoffResumeOptions{Reviewed: true}); must(err) }
 _ = time.Second; fmt.Println("go ok") }
`;
const env = (tmp: string, more: Record<string, string>) => ({
  BIN,
  SDK: join(APP, "sdks/python/src"),
  BELLJAR_HOME: join(tmp, "home"),
  BELLJAR_RUNTIME_DIR: `/tmp/bjp${process.pid}${Math.random().toString(36).slice(2, 6)}`,
  BELLJAR_DAEMON_IDLE_MS: "2000",
  ...more,
});
job("python: README flow against a daemon and with its own", async ({ origin, tmp }) => {
  writeFileSync(join(tmp, "t.py"), PY);
  await using d = await daemon(tmp);
  const [a, b] = await Promise.all([
    run(["python3", "-B", "t.py"], tmp, env(tmp, { ORIGIN: origin, ENDPOINT: d.url, KEY })),
    run(["python3", "-B", "t.py"], tmp, env(tmp, { ORIGIN: origin })),
  ]);
  has(a, "python ok");
  has(b, "python ok");
});
job("go: README flow against a daemon and with its own", async ({ origin, tmp }) => {
  if (!Bun.which("go")) return;
  const m = join(tmp, "m");
  mkdirSync(m);
  cpSync(join(APP, "sdks/go"), join(tmp, "sdk"), { recursive: true });
  writeFileSync(join(m, "main.go"), GO);
  writeFileSync(
    join(m, "go.mod"),
    "module t\n\ngo 1.22\n\nrequire github.com/kaanarici/belljar/sdks/go v0.0.0\nreplace github.com/kaanarici/belljar/sdks/go => ../sdk\n",
  );
  await run(["go", "build", "-o", "t", "."], m, {});
  await using d = await daemon(tmp);
  const [a, b] = await Promise.all([
    run([join(m, "t")], m, env(tmp, { ORIGIN: origin, ENDPOINT: d.url, KEY })),
    run([join(m, "t")], m, env(tmp, { ORIGIN: origin })),
  ]);
  has(a, "go ok");
  has(b, "go ok");
});
job(
  "node: the SDK drives local Chrome and a daemon, and says what needs Bun",
  async ({ origin, tmp, site }) => {
    const f = join(APP, "jobs", `n-${process.pid}.mjs`);
    writeFileSync(
      f,
      `import { createBrowser, compileTrace } from "@belljar/sdk"; const o = process.env.ORIGIN; for (const opt of [{}, { endpoint: process.env.ENDPOINT, apiKey: process.env.KEY }]) { const b = createBrowser(opt); const s = await b.open({ allow: [o] }); await s.goto(o + "/form"); const p = await s.snapshot(); await s.act({ op: "fill", target: p.find({ name: "Name" }), value: "Node" }); await s.act({ op: "click", target: p.find({ role: "button", name: "Send" }) }, { throwOnRefusal: true }); const c = s.capabilities().features; if (!opt.endpoint && c.rawCdp.reason !== "bun_runtime_required") throw new Error("rawCdp " + JSON.stringify(c.rawCdp)); if (opt.endpoint && !c.rawCdp.supported) throw new Error("remote rawCdp"); await s.close(); await b.close(); } console.log("node ok", typeof compileTrace);`,
    );
    await using d = await daemon(tmp);
    const o = await run(["node", f], join(APP, "jobs"), env(tmp, { ORIGIN: origin, ENDPOINT: d.url, KEY }));
    has(o, "node ok function");
    await until(() => site.posts("/submit").length === 2, "two posts");
    eq(site.posts("/submit").length, 2, "one each");
    ok(true, "");
  },
);
if (import.meta.main) await runJobs();
