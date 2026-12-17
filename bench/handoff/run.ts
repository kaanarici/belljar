// SPDX-License-Identifier: Apache-2.0
// Handoff harness (slice 05). Drives the installed binary, its auto-started daemon and real Chrome: SDK writes
// through `belljar browse`, a raw CDP driver over the daemon's owner WebSocket, and a person through the daemon's
// live-view input. An independent origin ledger counts effects; BELLJAR_CDP_TRACE records Chrome's pipe.
// usage: bun run.ts <binary> <outDir> <scenario[,scenario...]> [races]
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [bin = "", outDir = "", scenarioArg = "race", racesArg = "100"] = process.argv.slice(2);
const scenarios = scenarioArg.split(",");
mkdirSync(outDir, { recursive: true });
const results: Record<string, unknown> = {};
const resultsPath = join(outDir, "results.jsonl");

const origin = Bun.spawn(["bun", join(import.meta.dir, "origin.ts"), "ledger.jsonl"], {
  cwd: outDir,
  stdout: "pipe",
});
const first = await origin.stdout.getReader().read();
const port = (JSON.parse(new TextDecoder().decode(first.value).split("\n")[0] ?? "{}") as { port: number })
  .port;
const base = `http://127.0.0.1:${port}`;
const orderState = async (id: string) =>
  (await (await fetch(`${base}/ctl/order?order=${encodeURIComponent(id)}`)).json()) as {
    buys: number;
    qtys: string[];
    ticks: number;
    len: number;
    lenAtMs: number;
  };

const sh = (cmd: string[]) => Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
const load = () => sh(["sysctl", "-n", "vm.loadavg"]).stdout.toString().trim();

/** One isolated daemon home per arm so failpoints and traces never mix. */
function home(name: string, extra: Record<string, string> = {}) {
  const dir = join(outDir, name);
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: join(dir, "home"),
    TMPDIR: `${join(dir, "tmp")}/`,
    BELLJAR_HOME: join(dir, "home", ".belljar"),
    BELLJAR_RUNTIME_DIR: join(dir, "run"),
    BELLJAR_CDP_TRACE: join(dir, "cdp-trace.log"),
    BELLJAR_DAEMON_IDLE_MS: "600000",
    ...extra,
  };
  for (const d of [env.HOME, env.TMPDIR] as string[]) mkdirSync(d, { recursive: true });
  return { dir, env };
}
type Home = ReturnType<typeof home>;

async function cli(h: Home, session: string, args: string[]) {
  const started = performance.now();
  const p = Bun.spawn([bin, "browse", ...args, "--session", session, "--json"], {
    env: h.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ]);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(out) as Record<string, unknown>;
  } catch {
    try {
      json = JSON.parse(err) as Record<string, unknown>;
    } catch {}
  }
  return { code, json, ms: Math.round(performance.now() - started), err: err.slice(0, 300) };
}

function session(h: Home, name: string) {
  const dir = join(h.env.BELLJAR_RUNTIME_DIR as string, "sessions");
  const cursor = JSON.parse(readFileSync(join(dir, `${name}.json`), "utf8")) as {
    endpoint: string;
    leaseId: string;
    generation: number;
    turn?: number;
  };
  const bearer = readFileSync(join(dir, `${name}.bearer`), "utf8").trim();
  return { ...cursor, bearer };
}

async function control(h: Home, name: string, body: object) {
  const s = session(h, name);
  const res = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${s.bearer}`,
      "if-match": `"g${s.generation}"`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  type ControlReply = {
    grant?: { token: string; grantId: string };
    error?: { reason?: string };
    reason?: string;
  };
  return { status: res.status, json: (text ? JSON.parse(text) : {}) as ControlReply };
}
const issue = async (h: Home, name: string, body: object) => {
  const r = await control(h, name, { op: "issue", ...body });
  if (r.status !== 201) throw new Error(`issue failed ${r.status} ${JSON.stringify(r.json)}`);
  const grant = r.json.grant as { token: string; grantId: string };
  return { token: grant.token, grantId: grant.grantId };
};

async function live(h: Home, name: string, token: string, path: "input" | "return", body: object = {}) {
  const s = session(h, name);
  const res = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/live/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
}

/** A person's open live stream (their channel); aborting it is a lost network. */
async function liveStream(h: Home, name: string, token: string) {
  const s = session(h, name);
  const ac = new AbortController();
  const res = await fetch(`${s.endpoint}/v1/leases/${encodeURIComponent(s.leaseId)}/live/stream`, {
    headers: { authorization: `Bearer ${token}` },
    signal: ac.signal,
  });
  const reader = res.body?.getReader();
  void (async () => {
    try {
      while (reader && !(await reader.read()).done) {}
    } catch {}
  })();
  return { status: res.status, drop: () => ac.abort() };
}

/** A raw CDP driver on the daemon's owner socket. */
async function driver(h: Home, name: string, token: string) {
  const s = session(h, name);
  const ws = new WebSocket(
    `${s.endpoint.replace(/^http/, "ws")}/v1/leases/${encodeURIComponent(s.leaseId)}/cdp/ws`,
    {
      headers: { authorization: `Bearer ${token}` },
    } as unknown as string[],
  );
  let id = 0;
  const pending = new Map<number, (v: Record<string, unknown>) => void>();
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    ws.addEventListener("close", (e) => {
      for (const done of pending.values()) done({ error: { message: "socket_closed" } });
      resolve({ code: e.code, reason: e.reason });
    }),
  );
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(String(e.data)) as { id?: number };
    if (msg.id === undefined) return;
    pending.get(msg.id)?.(msg as Record<string, unknown>);
    pending.delete(msg.id);
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("ws error")));
  });
  const send = (method: string, params: object = {}) =>
    new Promise<Record<string, unknown>>((resolve) => {
      if (ws.readyState !== WebSocket.OPEN) return resolve({ error: { message: "socket_closed" } });
      const n = ++id;
      pending.set(n, resolve);
      ws.send(JSON.stringify({ id: n, method, params }));
      setTimeout(() => {
        if (pending.delete(n)) resolve({ error: { message: "timeout" } });
      }, 5000);
    });
  const click = async (x: number, y: number) => {
    const down = await send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    const up = await send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      clickCount: 1,
    });
    return {
      ok: !down.error && !up.error,
      error: (down.error ?? up.error) as { message?: string } | undefined,
    };
  };
  return {
    send,
    click,
    close: () => ws.close(),
    closed,
    get open() {
      return ws.readyState === WebSocket.OPEN;
    },
  };
}

const traceLines = (h: Home) =>
  existsSync(h.env.BELLJAR_CDP_TRACE as string)
    ? readFileSync(h.env.BELLJAR_CDP_TRACE as string, "utf8")
        .split("\n")
        .filter(Boolean)
    : [];
const BUY = { x: 120, y: 50 };
const TICK = { x: 350, y: 50 };
const QTY = { x: 120, y: 115 };
const POP = { x: 120, y: 165 };
const NOTES = { x: 220, y: 250 };
const shopUrl = (id: string) => `${base}/shop?order=${encodeURIComponent(id)}`;
const open = (h: Home, name: string, id: string) => cli(h, name, ["open", shopUrl(id), "--allow", base]);
const record = (name: string, row: Record<string, unknown>) => {
  results[name] = row;
  appendFileSync(resultsPath, `${JSON.stringify({ scenario: name, ...row })}\n`);
  console.log(name, JSON.stringify(row));
};
const killDaemon = (h: Home) => {
  sh(["pkill", "-9", "-f", `${h.dir}/run/`]);
  sh(["pkill", "-9", "-f", `Google Chrome.*${h.dir}/tmp/`]);
};
const findRef = (snap: { nodes?: Record<string, { name?: string; role?: string }> }, name: string) =>
  Object.entries(snap.nodes ?? {}).find(([, n]) => n.name === name && n.role === "button")?.[0];

/** Driver, SDK and person each act on the same turn; exactly one may reach the page. */
async function race(n: number) {
  const h = home("race");
  const name = "race";
  const o = await open(h, name, "race-setup");
  if (o.code !== 0) throw new Error(`open failed ${JSON.stringify(o.json)} ${o.err}`);
  const owner = await issue(h, name, { scope: "cdp_owner" });
  const person = await issue(h, name, { scope: "live_view", mode: "interactive" });
  const wins: Record<string, number> = {};
  const multi: unknown[] = [];
  let totalEffects = 0;
  for (let i = 0; i < n; i++) {
    const id = `race-${i}`;
    // Take control back from whoever won last time (candidate), then load a fresh order page.
    const back = await cli(h, name, ["resume", "--reviewed"]);
    if (back.code !== 0 && i > 0 && !JSON.stringify(back.json).includes("No paused")) {
      // parent has no --reviewed: plain resume
      await cli(h, name, ["resume"]);
    }
    const g = await cli(h, name, ["goto", shopUrl(id)]);
    if (g.code !== 0) throw new Error(`goto failed ${JSON.stringify(g.json)}`);
    // The agent observes the new page first (the CLI pins its next act to the latest snapshot).
    await cli(h, name, ["snapshot"]);
    const turn = session(h, name).turn;
    const drv = await driver(h, name, owner.token);
    const delays = [Math.random() * 250, Math.random() * 250];
    const [sdk, drvRes, human] = await Promise.all([
      cli(h, name, ["click", "#buy"]),
      Bun.sleep(delays[0] as number).then(() => drv.click(BUY.x, BUY.y)),
      Bun.sleep(delays[1] as number).then(() =>
        live(h, name, person.token, "input", {
          type: "click",
          ...BUY,
          ...(turn !== undefined ? { turn } : {}),
        }),
      ),
    ]);
    await Bun.sleep(700);
    const state = await orderState(id);
    drv.close();
    const winners = [
      sdk.code === 0 && (sdk.json.receipt as { ok?: boolean } | undefined)?.ok ? "sdk" : null,
      drvRes.ok ? "driver" : null,
      human.status === 200 ? "person" : null,
    ].filter(Boolean) as string[];
    const key = winners.join("+") || "none";
    wins[key] = (wins[key] ?? 0) + 1;
    totalEffects += state.buys;
    if (state.buys !== 1 || winners.length !== 1)
      multi.push({
        back: back.code === 0 ? "resumed" : String(back.json.error ?? "").slice(0, 60),
        sdkMsg: String(sdk.json.error ?? "").slice(0, 120),
        i,
        effects: state.buys,
        winners,
        sdk: sdk.json.code ?? sdk.code,
        drv: drvRes.error?.message,
        human: human.json,
      });
  }
  killDaemon(h);
  record("race", {
    n,
    exactlyOneEffect: n - multi.filter((m) => (m as { effects: number }).effects !== 1).length,
    exactlyOneWinner: n - multi.filter((m) => (m as { winners: string[] }).winners.length !== 1).length,
    totalEffects,
    wins,
    failures: multi.slice(0, 10),
  });
}

/** The person submits, then their network goes; a naive agent tries to resume and resubmit. */
async function lostNetwork() {
  const h = home("lost");
  const name = "lost";
  const id = "lost-1";
  await open(h, name, id);
  const person = await issue(h, name, { scope: "live_view", mode: "interactive" });
  const stream = await liveStream(h, name, person.token);
  const pause = await cli(h, name, ["handoff"]);
  const turn = session(h, name).turn;
  const submit = await live(h, name, person.token, "input", {
    type: "click",
    ...BUY,
    ...(turn !== undefined ? { turn } : {}),
  });
  await Bun.sleep(500);
  const afterHuman = (await orderState(id)).buys;
  stream.drop();
  await Bun.sleep(300);
  const naiveResume = await cli(h, name, ["resume"]);
  // The agent observes first (current turn), so a refusal can only come from the held interval itself.
  await cli(h, name, ["snapshot"]);
  const retry = await cli(h, name, [
    "click",
    "#buy",
    "--key",
    id,
    "--run",
    id,
    "--expect-text",
    `Order confirmed ${id}`,
  ]);
  await Bun.sleep(1200);
  const effects = (await orderState(id)).buys;
  const record04 = await cli(h, name, ["effect", id, "--run", id]);
  const reviewed = await cli(h, name, ["resume", "--reviewed"]);
  const snap = (reviewed.json.snapshot as { tree?: string } | undefined)?.tree ?? "";
  killDaemon(h);
  record("lost_network_after_human_submit", {
    pause: pause.code,
    stream: stream.status,
    submit: submit.status,
    afterHuman,
    naiveResume: { code: naiveResume.code, error: String(naiveResume.json.error ?? "").slice(0, 160) },
    retry: { code: retry.code, error: String(retry.json.error ?? retry.json.code ?? "").slice(0, 160) },
    effects,
    durableRecordSteps: ((record04.json.effect as { steps?: unknown[] } | undefined)?.steps ?? []).length,
    reviewedResume: {
      code: reviewed.code,
      interval: reviewed.json.interval,
      freshSnapshotShowsHumanResult: snap.includes(`Order confirmed ${id}`),
    },
    pass:
      effects === 1 && naiveResume.code !== 0 && retry.code !== 0 && snap.includes(`Order confirmed ${id}`),
  });
}

/** A driver with two sockets is revoked; the first revocation fails. */
async function revokeFailsOnce() {
  const h = home("revoke", { BELLJAR_TEST_FAILPOINTS: "revoke_error" });
  const name = "revoke";
  const id = "revoke-1";
  await open(h, name, id);
  const owner = await issue(h, name, { scope: "cdp_owner" });
  const a = await driver(h, name, owner.token);
  let bOpen = true;
  let b: Awaited<ReturnType<typeof driver>> | undefined;
  try {
    b = await driver(h, name, owner.token);
    await Bun.sleep(100);
    bOpen = b.open;
  } catch {
    bOpen = false;
  }
  const firstTick = await a.click(TICK.x, TICK.y);
  await Bun.sleep(300);
  const ticksBefore = (await orderState(id)).ticks;
  const traceMark = traceLines(h).length;
  const revoke1 = await control(h, name, { op: "revoke", grantId: owner.grantId });
  const afterFailA = await a.click(TICK.x + 0.5, TICK.y);
  const afterFailB = b
    ? await b.click(TICK.x + 0.5, TICK.y)
    : { ok: false, error: { message: "no second socket" } };
  await Bun.sleep(300);
  const ticksAfterFail = (await orderState(id)).ticks;
  const tickFramesAfterFail = traceLines(h)
    .slice(traceMark)
    .filter((l) => l.includes("Input.dispatchMouseEvent") && l.includes(`"x":${TICK.x + 0.5}`)).length;
  await cli(h, name, ["snapshot"]);
  const agentWhilePaused = await cli(h, name, ["click", "#buy"]);
  await Bun.sleep(500);
  const buysWhilePaused = (await orderState(id)).buys;
  const revoke2 = await control(h, name, { op: "revoke", grantId: owner.grantId });
  const socketsClosed = await Promise.race([
    Promise.all([a.closed, b?.closed ?? Promise.resolve(null)]).then(() => true),
    Bun.sleep(2000).then(() => false),
  ]);
  const naiveResume = await cli(h, name, ["resume"]);
  const reviewed = await cli(h, name, ["resume", "--reviewed"]);
  killDaemon(h);
  record("revoke_fails_once", {
    secondSocketAccepted: bOpen,
    firstTick: firstTick.ok,
    ticksBefore,
    revoke1: { status: revoke1.status, reason: revoke1.json.error?.reason ?? revoke1.json.reason },
    afterFail: { a: afterFailA.error?.message ?? "sent", b: afterFailB.error?.message ?? "sent" },
    ticksAfterFail,
    tickFramesOnPipeAfterFail: tickFramesAfterFail,
    agentWhilePaused: {
      code: agentWhilePaused.code,
      error: String(agentWhilePaused.json.error ?? "").slice(0, 120),
    },
    buysWhilePaused,
    revoke2: revoke2.status,
    socketsClosed,
    naiveResume: naiveResume.code,
    reviewedResume: reviewed.code,
    pass:
      bOpen &&
      revoke1.status === 503 &&
      ticksAfterFail === ticksBefore &&
      tickFramesAfterFail === 0 &&
      buysWhilePaused === 0 &&
      revoke2.status === 204 &&
      socketsClosed &&
      reviewed.code === 0,
  });
}

/** The person opens a new tab and returns; the agent's pre-handoff ref must not act anywhere. */
async function changedTab() {
  const h = home("tab");
  const name = "tab";
  const id = "tab-1";
  await open(h, name, id);
  const snap = await cli(h, name, ["snapshot"]);
  const s = snap.json.snapshot as {
    snapshotId: number;
    nodes: Record<string, { name?: string; role?: string }>;
  };
  const ref = findRef(s, "Buy");
  const person = await issue(h, name, { scope: "live_view", mode: "interactive" });
  await cli(h, name, ["handoff"]);
  const turn = session(h, name).turn;
  const popup = await live(h, name, person.token, "input", {
    type: "click",
    ...POP,
    ...(turn !== undefined ? { turn } : {}),
  });
  await Bun.sleep(800);
  const ret = await live(h, name, person.token, "return");
  const stale = () =>
    cli(h, name, ["act", JSON.stringify({ op: "click", target: ref, snapshotId: s.snapshotId })]);
  const staleDuring = await stale();
  const resumed = await cli(h, name, ["resume"]);
  const freshUrl = (resumed.json.snapshot as { url?: string } | undefined)?.url ?? null;
  const staleAfter = await stale();
  await Bun.sleep(800);
  const effects = (await orderState(id)).buys;
  const tabs = await cli(h, name, ["tabs"]);
  killDaemon(h);
  record("changed_tab", {
    ref,
    snapshotId: s.snapshotId,
    popupClick: popup.status,
    personReturn: ret.status,
    staleDuring: {
      code: staleDuring.code,
      error: String(staleDuring.json.error ?? staleDuring.json.code ?? "").slice(0, 120),
    },
    resume: resumed.code,
    freshSnapshotUrl: freshUrl,
    staleAfter: {
      code: staleAfter.code,
      error: String(staleAfter.json.error ?? staleAfter.json.code ?? "").slice(0, 120),
    },
    effectsOnOldTab: effects,
    tabs: (tabs.json.tabs as unknown[] | undefined)?.length ?? null,
    pass: effects === 0 && typeof freshUrl === "string" && freshUrl.includes(`${id}-popup`),
  });
}

/** The person changes the page under the agent's ref (quantity 1 -> 5); the old ref must not submit. */
async function staleRef() {
  const h = home("stale");
  const name = "stale";
  const id = "stale-1";
  await open(h, name, id);
  const snap = await cli(h, name, ["snapshot"]);
  const s = snap.json.snapshot as {
    snapshotId: number;
    nodes: Record<string, { name?: string; role?: string }>;
  };
  const ref = findRef(s, "Buy");
  const person = await issue(h, name, { scope: "live_view", mode: "interactive" });
  await cli(h, name, ["handoff"]);
  const turn = session(h, name).turn;
  const t = turn !== undefined ? { turn } : {};
  const steps = [
    await live(h, name, person.token, "input", { type: "click", ...QTY, ...t }),
    await live(h, name, person.token, "input", { type: "key", key: "Backspace", ...t }),
    await live(h, name, person.token, "input", { type: "type", text: "5", ...t }),
  ].map((r) => r.status);
  const ret = await live(h, name, person.token, "return");
  const resumed = await cli(h, name, ["resume"]);
  const act = await cli(h, name, [
    "act",
    JSON.stringify({ op: "click", target: ref, snapshotId: s.snapshotId }),
  ]);
  await Bun.sleep(800);
  const state = await orderState(id);
  killDaemon(h);
  record("stale_ref", {
    ref,
    personSteps: steps,
    personReturn: ret.status,
    resume: resumed.code,
    freshSnapshotId: (resumed.json.snapshot as { snapshotId?: number } | undefined)?.snapshotId ?? null,
    act: { code: act.code, error: String(act.json.error ?? act.json.code ?? "").slice(0, 120) },
    effects: state.buys,
    qtys: state.qtys,
    pass: state.buys === 0,
  });
}

/** A person holds control; a driver's input is denied without a single frame on Chrome's pipe. */
async function quietDenial() {
  const h = home("quiet");
  const name = "quiet";
  const id = "quiet-1";
  await open(h, name, id);
  const owner = await issue(h, name, { scope: "cdp_owner" });
  const person = await issue(h, name, { scope: "live_view", mode: "interactive" });
  const drv = await driver(h, name, owner.token);
  const turn = session(h, name).turn;
  const take = await live(h, name, person.token, "input", {
    type: "click",
    ...QTY,
    ...(turn !== undefined ? { turn } : {}),
  });
  const mark = traceLines(h).length;
  const denied = await drv.click(BUY.x + 0.25, BUY.y);
  const read = await drv.send("Page.getFrameTree");
  await Bun.sleep(800);
  const frames = traceLines(h)
    .slice(mark)
    .filter((l) => l.includes("Input.dispatchMouseEvent") && l.includes(`"x":${BUY.x + 0.25}`)).length;
  const effects = (await orderState(id)).buys;
  drv.close();
  killDaemon(h);
  record("quiet_denial", {
    personTookControl: take.status,
    driverInput: denied.ok ? "sent" : denied.error?.message,
    driverReadStillWorks: !read.error,
    forbiddenFramesOnPipe: frames,
    traceAvailable: traceLines(h).length > 0,
    effects,
    pass: !denied.ok && frames === 0 && effects === 0 && traceLines(h).length > 0,
  });
}

/** A person is typing (2000 queued keys) while handed off; the agent stops every writer. */
async function stopWhilePaused() {
  const h = home("stop");
  const name = "stop";
  const id = "stop-1";
  await open(h, name, id);
  const person = await issue(h, name, { scope: "live_view", mode: "interactive" });
  await cli(h, name, ["handoff"]);
  const turn = session(h, name).turn;
  const t = turn !== undefined ? { turn } : {};
  await live(h, name, person.token, "input", { type: "click", ...NOTES, ...t });
  const keys = Array.from({ length: 2000 }, () =>
    live(h, name, person.token, "input", { type: "key", key: "a", ...t }),
  );
  await Bun.sleep(150);
  const stop = await cli(h, name, ["stop"]);
  const stoppedAt = Date.now();
  const keyResults = await Promise.all(keys);
  await Bun.sleep(300);
  const settled = (await orderState(id)).len;
  await Bun.sleep(1000);
  const after = await orderState(id);
  // Chrome's pipe is the authority: every frame written after the stop call returned is counted, and any that
  // is not a read fails the run (the session's own capture may still read response bodies it already saw).
  const frames = traceLines(h);
  const keyFrames = frames.filter((l) => l.includes("Input.dispatchKeyEvent"));
  const afterStop = frames.filter((l) => Number(l.split(" ", 1)[0]) > stoppedAt);
  const methodsAfterStop: Record<string, number> = {};
  for (const l of afterStop) {
    const m = /"method":"([^"]+)"/.exec(l)?.[1] ?? "?";
    methodsAfterStop[m] = (methodsAfterStop[m] ?? 0) + 1;
  }
  const READ =
    /^(Browser\.getVersion|Target\.get\w+|(Network|Page|DOM|CSS|Accessibility)\.(get|describe|query)\w*)$/;
  const writesAfterStop = afterStop.filter((l) => !READ.test(/"method":"([^"]+)"/.exec(l)?.[1] ?? "")).length;
  const read = await cli(h, name, ["snapshot", "--read-only"]);
  const resumed = await cli(h, name, ["resume", "--reviewed"]);
  killDaemon(h);
  const traced = keyFrames.length > 0;
  record("stop_while_paused", {
    stop: { code: stop.code, ms: stop.ms, error: String(stop.json.error ?? "").slice(0, 120) },
    keysAccepted: keyResults.filter((r) => r.status === 200).length,
    keysRefused: keyResults.filter((r) => r.status !== 200).length,
    keyFramesOnPipe: traced ? keyFrames.length : "no trace",
    framesAfterStopReturned: traced ? afterStop.length : "no trace",
    writeFramesAfterStopReturned: traced ? writesAfterStop : "no trace",
    methodsAfterStop,
    lenAfterStopPlus300ms: settled,
    lenAfterStopPlus1300ms: after.len,
    sessionStillReadable: read.code === 0,
    resume: resumed.code,
    pass:
      stop.code === 0 &&
      stop.ms < 2000 &&
      traced &&
      writesAfterStop === 0 &&
      after.len === settled &&
      after.len < 2000 &&
      read.code === 0,
  });
}

/** Slice 04's keyed submit while a driver that already submitted still holds the session. */
async function keyedDuringDriver() {
  const h = home("keyed");
  const name = "keyed";
  const id = "keyed-1";
  await open(h, name, id);
  const owner = await issue(h, name, { scope: "cdp_owner" });
  const drv = await driver(h, name, owner.token);
  const sent = await drv.click(BUY.x, BUY.y);
  await Bun.sleep(500);
  drv.close();
  await drv.closed;
  const afterDriver = (await orderState(id)).buys;
  await cli(h, name, ["snapshot"]);
  const keyed = await cli(h, name, [
    "click",
    "#buy",
    "--key",
    id,
    "--run",
    id,
    "--expect-text",
    `Order confirmed ${id}`,
  ]);
  await Bun.sleep(1200);
  const effects = (await orderState(id)).buys;
  const rec = await cli(h, name, ["effect", id, "--run", id]);
  // Same keyed submit while handed off to a person (not a discriminating case: the parent refuses this too).
  const id2 = "keyed-2";
  await cli(h, name, ["resume", "--reviewed"]);
  await cli(h, name, ["goto", shopUrl(id2)]);
  await cli(h, name, ["handoff"]);
  const keyed2 = await cli(h, name, [
    "click",
    "#buy",
    "--key",
    id2,
    "--run",
    id2,
    "--expect-text",
    `Order confirmed ${id2}`,
  ]);
  await Bun.sleep(800);
  const effects2 = (await orderState(id2)).buys;
  killDaemon(h);
  record("keyed_submit_during_handoff", {
    driverClick: sent.ok,
    afterDriver,
    keyed: { code: keyed.code, error: String(keyed.json.error ?? keyed.json.code ?? "").slice(0, 120) },
    effects,
    durableRecordSteps: ((rec.json.effect as { steps?: unknown[] } | undefined)?.steps ?? []).length,
    pausedForPerson: { code: keyed2.code, effects: effects2 },
    pass: effects === 1 && keyed.code !== 0,
  });
}

const startedAt = Date.now();
const loadBefore = load();
try {
  for (const s of scenarios) {
    if (s === "race") await race(Number(racesArg));
    else if (s === "lost") await lostNetwork();
    else if (s === "revoke") await revokeFailsOnce();
    else if (s === "tab") await changedTab();
    else if (s === "stale") await staleRef();
    else if (s === "quiet") await quietDenial();
    else if (s === "stop") await stopWhilePaused();
    else if (s === "keyed") await keyedDuringDriver();
    else throw new Error(`unknown scenario ${s}`);
  }
} finally {
  for (const n of ["race", "lost", "revoke", "tab", "stale", "quiet", "stop", "keyed"])
    killDaemon({ dir: join(outDir, n), env: {} });
  origin.kill();
}
writeFileSync(
  join(outDir, "summary.json"),
  JSON.stringify({ bin, loadBefore, loadAfter: load(), wallMs: Date.now() - startedAt, results }, null, 2),
);
