// SPDX-License-Identifier: Apache-2.0
// `belljar mcp` over stdio and HTTP, the way Claude Code, Cursor or Codex drive it.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  BIN,
  eq,
  fakeModel,
  has,
  hasNot,
  http,
  type Json,
  job,
  keyFile,
  ok,
  runJobs,
  sendMuch,
  sleep,
  until,
} from "./lib.ts";

async function client(tmp: string, args: string[] = [], env: Record<string, string> = {}) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("BELLJAR_")),
  ) as Record<string, string>;
  const p = spawn(BIN, ["mcp", "--allow-loopback-egress", ...args], {
    env: { ...base, TMPDIR: tmp, BELLJAR_HOME: join(tmp, "home"), ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "",
    err = "";
  const wait = new Map<number, (m: Json) => void>();
  const notes: Json[] = [];
  p.stderr.on("data", (d) => (err += d));
  p.stdout.on("data", (d) => {
    buf += d;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (m.id !== undefined && wait.has(m.id)) {
        wait.get(m.id)!(m);
        wait.delete(m.id);
      } else notes.push(m);
    }
  });
  let id = 0;
  const rpc = (method: string, params: Json = {}) =>
    new Promise<Json>((r, j) => {
      const n = ++id;
      wait.set(n, r);
      p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
      setTimeout(() => j(new Error(`${method} timed out ${err.slice(-300)}`)), 40_000).unref();
    });
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  });
  eq(init.result.serverInfo.name, "belljar", "server");
  p.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  const call = async (name: string, a: Json = {}) => {
    const m = await rpc("tools/call", { name, arguments: a });
    const text = (m.result?.content ?? []).map((c: Json) => c.text ?? "").join("\n---\n");
    let data: Json;
    try {
      data = JSON.parse(m.result.content[0].text);
    } catch {
      data = undefined;
    }
    return {
      error: m.result?.isError === true || m.error !== undefined,
      text: m.error ? JSON.stringify(m.error) : text,
      data,
      content: m.result?.content,
    };
  };
  const open = async (url: string, more: Json = {}) => {
    const r = await call("browser_open", { url, allow: [new URL(url).origin], ...more });
    if (r.error) throw new Error(r.text.slice(0, 400));
    return { ...r, id: r.data.sessionId as string };
  };
  return {
    rpc,
    call,
    open,
    notes,
    tools: async () => (await rpc("tools/list")).result.tools as Json[],
    stop: async () => {
      p.stdin.end();
      const t = setTimeout(() => p.kill("SIGKILL"), 8000);
      await new Promise((r) => p.on("close", r));
      clearTimeout(t);
      return err;
    },
  };
}
const ref = (text: string, name: string) =>
  text
    .split("\n")
    .find((l) => l.includes(`"${name}"`) && l.includes("@e"))!
    .match(/@e\d+/)![0];
job("mcp: documented tools are listed", async ({ tmp }) => {
  const c = await client(tmp);
  try {
    const names = (await c.tools()).map((t) => t.name);
    for (const n of [
      "open",
      "snapshot",
      "act",
      "dialog",
      "screenshot",
      "tabs",
      "network_requests",
      "network_request",
      "detect_handoff",
      "yield",
      "call",
      "sessions",
      "capabilities",
      "close",
      "fetch",
      "downloads",
      "download",
      "upload",
      "fill_secret",
      "trace",
      "trace_replay",
    ])
      ok(names.includes(`browser_${n}`), `browser_${n}`);
  } finally {
    await c.stop();
  }
});
job("mcp: open, act by ref, dialogs, tabs, network, close", async ({ origin, tmp, site }) => {
  const c = await client(tmp);
  try {
    const o = await c.open(`${origin}/form`);
    const sessionId = o.id;
    const r = await c.call("browser_act", {
      sessionId,
      steps: [
        { op: "fill", target: ref(o.text, "Name"), value: "Mo" },
        { op: "click", target: ref(o.text, "Send") },
      ],
    });
    ok(!r.error && r.data.ok, r.text.slice(0, 300));
    has(r.text, "Received");
    eq(site.posts("/submit").length, 1, "one post");
    has(await c.call("browser_snapshot", { sessionId, search: "Received" }).then((x) => x.text), "Received");
    await c.call("browser_act", { sessionId, gotoUrl: `${origin}/dialogs` });
    await c.call("browser_dialog", { sessionId, action: "accept", promptText: "Zed" });
    has(
      (await c.call("browser_act", { sessionId, steps: [{ op: "click", target: "#p" }] })).text,
      "prompt:Zed",
    );
    eq((await c.call("browser_dialog", { sessionId, action: "list" })).data.dialogs.length, 1, "dialogs");
    eq(
      (await c.call("browser_tabs", { sessionId, action: "new", url: `${origin}/about` })).data.tabs.length,
      2,
      "tabs",
    );
    const n = await c.call("browser_network_requests", { sessionId, urlPattern: "about" });
    const rq = n.data.find((x: Json) => x.url.endsWith("/about"));
    eq([rq?.method, rq?.status, rq?.allowed], ["GET", 200, true], "request listed");
    has(
      (await c.call("browser_network_request", { sessionId, requestId: rq.id, part: "response_headers" }))
        .text,
      "text/html",
    );
    has(
      (await c.call("browser_network_request", { sessionId, requestId: rq.id, part: "summary" })).text,
      "/about",
    );
    eq((await c.call("browser_screenshot", { sessionId })).content[0].type, "image", "image");
    ok((await c.call("browser_sessions")).text.includes(sessionId), "sessions");
    ok(!(await c.call("browser_capabilities", { sessionId })).error, "caps");
    eq((await c.call("browser_close", { sessionId })).data.closed, true, "closed");
    ok((await c.call("browser_snapshot", { sessionId })).error, "closed session");
  } finally {
    await c.stop();
  }
});
job(
  "mcp: egress is denied unless allowed; the operator ceiling cannot be widened; bad arguments are refused",
  async ({ origin, other, tmp }) => {
    const c = await client(tmp, ["--allow", origin]);
    try {
      const o = await c.open(`${origin}/`);
      ok((await c.call("browser_open", { url: `${other.origin}/`, allow: [other.origin] })).error, "ceiling");
      const e = await c.call("browser_act", { sessionId: o.id, gotoUrl: `${other.origin}/` });
      ok(e.error || /egress|refus|not_allowed/.test(e.text), "goto refused");
      ok(
        (await c.call("browser_act", { sessionId: o.id, steps: [{ op: "eval", fn: "() => 1" }] })).error,
        "eval is off",
      );
      ok((await c.call("browser_act", { sessionId: o.id, nope: 1 })).error, "unknown argument");
      eq(other.hits.length, 0, "other untouched");
    } finally {
      await c.stop();
    }
  },
);
job("mcp: a person must return control before the model continues", async ({ origin, tmp, site }) => {
  const c = await client(tmp);
  try {
    const { id: sessionId } = await c.open(`${origin}/form`);
    const y = await c.call("browser_yield", { sessionId, action: "start" });
    ok(y.data.viewerUrl, "viewer url");
    const r = await c.call("browser_yield", { sessionId, action: "resume" });
    eq(r.data.status, "waiting_for_person", "waits");
    has(
      (await c.call("browser_act", { sessionId, steps: [{ op: "click", target: "button" }] })).text,
      "controller_busy",
    );
    eq(site.posts().length, 0, "nothing sent");
    const u = new URL(y.data.viewerUrl);
    const token = new URLSearchParams(u.hash.slice(1)).get("token");
    const page = await (await fetch(u.origin + u.pathname)).text();
    ok(/Resume|Return control/.test(page), "button");
    for (const p of ["/return", "/resume", "/../resume"]) {
      const res = await fetch(
        new URL(`${u.pathname.replace(/\/$/, "").replace(/\/view$/, "")}${p}`, u.origin),
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: "{}",
        },
      );
      if (res.ok) break;
    }
    await until(
      async () => (await c.call("browser_yield", { sessionId, action: "resume" })).data.status === "resumed",
      "resumed",
    );
    ok(
      !(await c.call("browser_act", { sessionId, steps: [{ op: "click", target: "button" }] })).error,
      "acts again",
    );
    await until(() => site.posts("/submit").length, "sent");
  } finally {
    await c.stop();
  }
});
job("mcp: secrets by handle only, never shown", async ({ origin, other, tmp, site }) => {
  const pw = "Mcp-Secret-99";
  const f = join(tmp, "s.json");
  writeFileSync(
    f,
    JSON.stringify({
      secrets: [
        { name: "app_pw", allowedOrigins: [origin], value: pw },
        { name: "from_env", allowedOrigins: [origin], env: "MY_PW" },
      ],
    }),
    { mode: 0o600 },
  );
  const c = await client(tmp, ["--secrets-file", f], { MY_PW: "Env-Secret-77" });
  try {
    const o = await c.open(`${origin}/login`, { allow: [origin, other.origin] });
    const sessionId = o.id;
    const l = await c.call("browser_list_secrets", { sessionId });
    has(l.text, "app_pw");
    has(l.text, "from_env");
    hasNot(l.text, pw);
    const r = await c.call("browser_fill_secret", {
      sessionId,
      target: ref(o.text, "Password"),
      secret: "app_pw",
    });
    ok(!r.error, r.text.slice(0, 200));
    hasNot(r.text, pw);
    await c.call("browser_act", { sessionId, steps: [{ op: "click", target: "button" }] });
    await until(() => site.posts("/session").length, "login");
    eq(new URLSearchParams(site.posts("/session")[0]!.body).get("pw"), pw, "filled");
  } finally {
    hasNot(await c.stop(), pw, "stderr");
  }
  const loose = join(tmp, "loose.json");
  writeFileSync(loose, "{}", { mode: 0o644 });
  const p = spawn(BIN, ["mcp", "--secrets-file", loose], { stdio: "ignore" });
  eq((await new Promise((x) => p.on("close", x))) !== 0, true, "a world-readable secrets file is refused");
});
job("mcp: files, recording and replay stay in the output directory", async ({ origin, tmp, site }) => {
  const out = join(tmp, "out");
  const c = await client(tmp, ["--output-dir", out]);
  try {
    const o = await c.open(`${origin}/download`);
    const sessionId = o.id;
    await c.call("browser_act", { sessionId, steps: [{ op: "click", target: "a" }] });
    await until(
      async () => (await c.call("browser_downloads", { sessionId })).data.downloads.length,
      "download",
    );
    const d = await c.call("browser_download", { sessionId, filename: "report.csv" });
    eq(readFileSync(d.data.path, "utf8"), "a,b\n1,2\n", "csv");
    ok(d.data.path.includes("/out/"), "inside");
    ok(
      (await c.call("browser_download", { sessionId, filename: "report.csv", outPath: "../x" })).error,
      "escape refused",
    );
    const up = await c.call("browser_upload", {
      sessionId,
      filename: "a.txt",
      contentBase64: Buffer.from("mcp file").toString("base64"),
    });
    await c.call("browser_act", {
      sessionId,
      gotoUrl: `${origin}/upload`,
      steps: [
        { op: "upload", target: "input[type=file]", files: [up.data.path] },
        { op: "click", target: "button" },
      ],
    });
    await until(() => site.posts("/uploaded").length, "uploaded");
    has(site.posts("/uploaded")[0]!.body, "mcp file");
    ok(existsSync((await c.call("browser_pdf", { sessionId })).data.path), "pdf");
    ok(!(await c.call("browser_trace", { sessionId, action: "start", traceId: "t" })).error, "start");
    const f = await c.call("browser_act", { sessionId, gotoUrl: `${origin}/form` });
    void f;
    const s = await c.call("browser_snapshot", { sessionId });
    await c.call("browser_act", { sessionId, steps: [{ op: "click", target: ref(s.text, "Send") }] });
    const t = await c.call("browser_trace", { sessionId, action: "stop" });
    ok(existsSync(t.data.path), "trace");
    const n = site.posts("/submit").length;
    ok((await c.call("browser_trace_replay", { sessionId, traceId: "t" })).error, "unpinned replay refused");
    const rp = await c.call("browser_trace_replay", { sessionId, traceId: "t", allowUnpinned: true });
    ok(!rp.error, rp.text.slice(0, 300));
    await until(() => site.posts("/submit").length > n, "replayed");
  } finally {
    await c.stop();
  }
});
job("mcp: discovered site tools can be called", async ({ origin, tmp }) => {
  const c = await client(tmp);
  try {
    const o = await c.open(`${origin}/api`);
    const sessionId = o.id;
    await sleep(400);
    const t = await until(async () => {
      const s = await c.call("browser_snapshot", { sessionId });
      const l = (await c.tools()).filter((x) => x.name.includes("__"));
      return l.length ? { s, l } : undefined;
    }, "dynamic tools");
    const r = await c.call("browser_call", { sessionId, tool: t.l[0].name, args: {} });
    has(r.text, "Lamp");
  } finally {
    await c.stop();
  }
});
job("mcp: natural language and tasks with a configured model; none without", async ({ origin, tmp }) => {
  const m = await fakeModel();
  const c = await client(tmp, ["--model-url", m.url, "--model", "fake"]);
  try {
    const names = (await c.tools()).map((t) => t.name);
    for (const n of ["nl_act", "nl_observe", "nl_extract", "nl_replay", "agent_run"])
      ok(names.includes(`browser_${n}`), `browser_${n}`);
    const { id: sessionId } = await c.open(`${origin}/`);
    const r = await c.call("browser_nl_act", { sessionId, instruction: "press the button" });
    ok(!r.error, r.text.slice(0, 300));
    has((await c.call("browser_snapshot", { sessionId })).text, "clicked 1");
    const g = await c.call("browser_agent_run", { sessionId, goal: "Open the about page" });
    ok(!g.error, g.text.slice(0, 300));
    has(g.text, "completed");
  } finally {
    m.close();
    await c.stop();
  }
  const d = await client(tmp);
  try {
    ok(!(await d.tools()).some((t) => /nl_|agent_run/.test(t.name)), "no model tools without a model");
  } finally {
    await d.stop();
  }
});
job("mcp: HTTP needs its token and a loopback host", async ({ origin, tmp }) => {
  const tok = "mcp-http-token-0123456789";
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("BELLJAR_")),
  ) as Record<string, string>;
  const p = spawn(
    BIN,
    ["mcp", "--http", "--port", "0", "--allow-loopback-egress", "--auth-token-file", keyFile(tmp, "t", tok)],
    { env: { ...base, TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let log = "";
  p.stdout.on("data", (d) => (log += d));
  p.stderr.on("data", (d) => (log += d));
  try {
    const url = await until(() => /http:\/\/[\d.]+:\d+\/mcp/.exec(log)?.[0], "listening");
    const h = { accept: "application/json, text/event-stream" };
    const body = {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    };
    eq((await http(url, "POST", { headers: h, body })).status, 401, "no token");
    for (const mib of [2, 5, 20])
      eq(await sendMuch(url, tok, mib * 2 ** 20), "413", `${mib} MiB are refused with an answer`);
    const i = await http(url, "POST", { key: tok, headers: h, body });
    eq(i.status, 200, `init ${i.text.slice(0, 200)}`);
    const sid = i.headers.get("mcp-session-id");
    const parse = (x: Json) =>
      x.json ??
      JSON.parse(
        x.text
          .split("\n")
          .find((l: string) => l.startsWith("data:"))!
          .slice(5),
      );
    const o = await http(url, "POST", {
      key: tok,
      headers: { ...h, ...(sid ? { "mcp-session-id": sid } : {}) },
      body: {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "browser_open", arguments: { url: `${origin}/`, allow: [origin] } },
      },
    });
    has(JSON.stringify(parse(o)), "Press me");
    eq(
      (
        await fetch(url, {
          method: "POST",
          headers: {
            ...h,
            authorization: `Bearer ${tok}`,
            "content-type": "application/json",
            origin: "http://evil.example",
          },
          body: JSON.stringify(body),
        })
      ).status >= 400,
      true,
      "foreign origin",
    );
  } finally {
    p.kill("SIGTERM");
    await new Promise((r) => p.on("close", r));
  }
});
job("mcp: fetch without a browser", async ({ tmp }) => {
  const c = await client(tmp);
  try {
    has(
      (await c.call("browser_fetch", { url: "https://example.com/", allow: ["https://example.com"] })).text,
      "documentation examples",
    );
    ok(
      (await c.call("browser_fetch", { url: "http://169.254.169.254/", allow: ["*"] })).error,
      "metadata refused",
    );
  } finally {
    await c.stop();
  }
});
if (import.meta.main) await runJobs();
