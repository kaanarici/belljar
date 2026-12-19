import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SESSION_FEATURES, type SessionCapabilities } from "@belljar/contracts";
import { isProcessAlive } from "@belljar/engine";
import { chromeFlavorWarning, readSkill, runCli, SKILL_PATH } from "../src/cli.ts";
import { parseTimeline, renderTimelineHtml, writeTimelineHtml } from "../src/view.ts";

const CLI_ENTRY = resolve(import.meta.dir, "../src/cli.ts");
const EM_DASH = "\u2014";
const PNG_1PX =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

describe("belljar skill", () => {
  test("reads SKILL.md from the repo root and fails cleanly when missing", async () => {
    expect(SKILL_PATH.endsWith(join("skills", "belljar", "SKILL.md"))).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), "belljar-skill-"));
    try {
      const path = join(dir, "SKILL.md");
      writeFileSync(path, "---\nname: belljar\n---\n# Belljar\n");
      expect(readSkill(path)).toEqual({ ok: true, text: "---\nname: belljar\n---\n# Belljar\n" });
      const missing = readSkill(join(dir, "nope.md"));
      expect(missing.ok).toBe(false);
      if (!missing.ok) expect(missing.error).toContain("skills/belljar/SKILL.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const res = spawnSync(process.execPath, [CLI_ENTRY, "skill"], { encoding: "utf8", timeout: 10_000 });
    if (existsSync(SKILL_PATH)) {
      expect(res.status).toBe(0);
      expect(res.stdout).toBe(readFileSync(SKILL_PATH, "utf8"));
    } else {
      expect(res.status).toBe(1);
      expect(res.stderr).toContain("Belljar skill not found");
    }
  });
});

describe("belljar view", () => {
  const header = {
    kind: "header",
    format: "belljar-trace/1",
    traceId: "tr_1",
    principalId: "p",
    createdAtMs: 1_000,
    startUrl: "https://shop.test/",
  };
  const trace = [
    header,
    {
      seq: 0,
      timestampMs: 1_000,
      kind: "navigate",
      url: "https://shop.test/",
      finalUrl: "https://shop.test/",
      status: 200,
    },
    {
      seq: 1,
      timestampMs: 1_200,
      kind: "snapshot",
      url: "https://shop.test/",
      snapshotId: 1,
      tree: `page "Shop ${EM_DASH} Home"\n  button @e3 "<script>alert(1)</script>"`,
      estimatedTokens: 40,
    },
    {
      seq: 2,
      timestampMs: 1_500,
      kind: "action",
      step: { op: "click", target: "@e3" },
      effect: "navigated",
      urlAfter: "https://shop.test/cart",
      targetDescriptor: { role: "button", name: "Add" },
    },
    {
      seq: 3,
      timestampMs: 1_550,
      kind: "action",
      step: { op: "fill", target: "@e9", secret: "pw" },
      effect: "refused",
      refusalReason: "secret_origin_refused",
      urlAfter: "https://shop.test/cart",
    },
    {
      seq: 4,
      timestampMs: 1_600,
      kind: "http",
      method: "get",
      url: "https://api.shop.test/cart",
      status: 500,
      contentType: "application/json",
    },
    { kind: "signature", entryCount: 6, sha256: "x", algorithm: "ed25519", signatureBase64: "x" },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n");

  test("renders a .belljartrace into self-contained, escaped HTML with zero em dashes", () => {
    const timeline = parseTimeline(`${trace}\n`, "run.belljartrace");
    expect(timeline.events.map((e) => [e.kind, e.label])).toEqual([
      ["navigate", "navigate"],
      ["snapshot", "snapshot #1"],
      ["action", "click"],
      ["action", "fill"],
      ["http", "GET"],
    ]);
    expect(timeline.events[2]?.target).toBe('@e3 (button "Add")');
    expect(timeline.events[3]).toMatchObject({ ok: false, status: "refused" });
    const html = renderTimelineHtml(timeline);
    expect(html).not.toContain(EM_DASH);
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toMatch(/(src|href)=["']?(https?:)?\/\//i);
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("+0.500s");
    expect(html).toContain("secret_origin_refused");
    expect(html).toContain("api.shop.test (1)");
    expect(html.match(/<script>/g)).toHaveLength(1);
  });

  test("renders a retirement receipt flight trace with network summary and screenshot", () => {
    const receipt = {
      leaseId: "lease_1",
      reason: "completed",
      outcome: "ok",
      trace: {
        leaseId: "lease_1",
        principalId: "p",
        actions: [
          { verb: "goto", startedAtMs: 10, durationMs: 120, outcome: "ok", url: "https://a.test/" },
          {
            verb: "click",
            startedAtMs: 200,
            durationMs: 30,
            outcome: "egress_refused",
            detail: `blocked ${EM_DASH} origin`,
            screenshot: `data:image/png;base64,${PNG_1PX}`,
          },
        ],
        network: [
          {
            requestId: "r1",
            method: "GET",
            url: "https://a.test/",
            allowed: true,
            status: 200,
            bytesReceived: 2048,
            startedAtMs: 20,
            durationMs: 50,
          },
          {
            requestId: "r2",
            method: "GET",
            url: "https://evil.test/x",
            allowed: false,
            blockedReason: "origin_not_allowed",
            bytesReceived: 0,
            startedAtMs: 210,
            durationMs: 1,
          },
        ],
      },
    };
    const html = renderTimelineHtml(parseTimeline(JSON.stringify(receipt), "receipt.json"));
    expect(html).not.toContain(EM_DASH);
    expect(html).toContain(`<img alt="screenshot" src="data:image/png;base64,${PNG_1PX}">`);
    expect(html).toContain("blocked: origin_not_allowed");
    expect(html).toContain("2.0 KiB");
    expect(html).toContain("leaseId: lease_1");
    // A non-base64 screenshot field is dropped, never injected.
    const hostile = parseTimeline(
      JSON.stringify({ steps: [{ op: "click", ok: true, screenshot: '"><script>x()</script>' }] }),
      "b.json",
    );
    expect(hostile.events[0]?.screenshot).toBeUndefined();
  });

  test("CLI writes --out or a temp file and rejects unusable input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-view-"));
    try {
      const input = join(dir, "run.belljartrace");
      writeFileSync(input, `${trace}\n`);
      const out = join(dir, "nested", "view.html");
      expect(await runCli(["view", input, "--out", out])).toBe(0);
      expect(readFileSync(out, "utf8")).toStartWith("<!doctype html>");
      const tmp = writeTimelineHtml(input);
      expect(tmp.startsWith(tmpdir())).toBe(true);
      expect(existsSync(tmp)).toBe(true);
      rmSync(tmp, { force: true });

      const empty = join(dir, "empty.json");
      writeFileSync(empty, "{}");
      expect(await runCli(["view", empty])).toBe(1);
      const garbage = join(dir, "bad.ndjson");
      writeFileSync(garbage, "{}\nnot json\n");
      expect(await runCli(["view", garbage])).toBe(1);
      expect(await runCli(["view"])).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("belljar --help and doctor", () => {
  test("help groups user commands apart from maintainer benchmarks", () => {
    const res = spawnSync(process.execPath, [CLI_ENTRY, "--help"], { encoding: "utf8", timeout: 10_000 });
    expect(res.status).toBe(0);
    const out = res.stdout;
    const maint = out.indexOf("Maintainer benchmarks:");
    expect(maint).toBeGreaterThan(0);
    for (const cmd of ["doctor", "browse", "mcp", "view", "skill", "daemon status|stop"]) {
      expect(out.indexOf(`  ${cmd}`)).toBeGreaterThan(0);
      expect(out.indexOf(`  ${cmd}`)).toBeLessThan(maint);
    }
    for (const cmd of ["oracle", "eval", "bench", "bench-live"])
      expect(out.indexOf(`  ${cmd} `)).toBeGreaterThan(maint);
    expect(out).not.toContain(EM_DASH);
    for (const args of [
      ["view", "--help"],
      ["skill", "--help"],
      ["daemon", "status", "--help"],
    ]) {
      expect(
        spawnSync(process.execPath, [CLI_ENTRY, ...args], { encoding: "utf8", timeout: 10_000 }).status,
      ).toBe(0);
    }
  });

  test("doctor warns on Chromium but not on Google Chrome", () => {
    expect(chromeFlavorWarning("/usr/bin/chromium-browser")).toContain("Google Chrome");
    expect(chromeFlavorWarning("/Applications/Chromium.app/Contents/MacOS/Chromium")).toContain("Chromium");
    expect(chromeFlavorWarning("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBeNull();
    expect(chromeFlavorWarning("/usr/bin/google-chrome-stable")).toBeNull();
  });
});

describe("belljar browse verbs (real Chrome)", () => {
  test("goto, act, press, scroll, tabs, screenshot, ls, open --replace, daemon status/stop", async () => {
    let posts = 0;
    const fixture = http.createServer((req, res) => {
      if (req.method === "POST") {
        posts += 1;
        res.end("ok");
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      const page = req.url === "/two" ? "Two" : "One";
      res.end(`<!doctype html><html><head><title>Page ${page}</title></head><body style="height:3000px">
        <h1>${page}</h1><button id="b" type="button" onclick="this.textContent='clicked'">Press me</button>
        <input id="q" aria-label="Query">
        <button id="c" type="button" onclick="out.textContent = confirm('Sure?') ? 'confirmed' : 'cancelled'">Confirm</button>
        <button id="p" type="button" onclick="out.textContent = 'name:' + prompt('Name?', 'def')">Prompt</button>
        <button id="t" type="button" onclick="out.textContent = 'twice:' + confirm('First?') + ':' + confirm('Second?')">Twice</button>
        <button id="w" type="button" onclick="fetch('/w', { method: 'POST' }).then((r) => { out.textContent = r.ok ? 'posted' : 'blocked' }, () => { out.textContent = 'blocked' })">Write</button>
        <div id="out">idle</div></body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    const origin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
    const runtimeDir = mkdtempSync(join(tmpdir(), "belljar-browse-verbs-"));
    const env = { ...process.env, BELLJAR_RUNTIME_DIR: runtimeDir, BELLJAR_DAEMON_IDLE_MS: "20000" };
    const run = (args: string[]): Promise<{ status: number; stdout: string; stderr: string }> =>
      new Promise((done, fail) => {
        const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d: Buffer) => {
          stdout += d.toString("utf8");
        });
        child.stderr.on("data", (d: Buffer) => {
          stderr += d.toString("utf8");
        });
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          fail(new Error(`timed out: ${args.join(" ")}`));
        }, 25_000);
        child.once("exit", (code) => {
          clearTimeout(timer);
          done({ status: code ?? -1, stdout, stderr });
        });
      });
    const ok = async (args: string[]): Promise<Record<string, unknown>> => {
      const r = await run([...args, "--session", "v", "--json"]);
      expect(r.status, `${args.join(" ")}: ${r.stderr || r.stdout}`).toBe(0);
      return JSON.parse(r.stdout);
    };
    let daemonPid = 0;
    try {
      const first = await ok(["browse", "open", `${origin}/`]);
      daemonPid = (JSON.parse(readFileSync(join(runtimeDir, "daemon.json"), "utf8")) as { pid: number }).pid;

      const ls = await ok(["browse", "ls"]);
      expect(ls.sessions).toEqual([
        expect.objectContaining({ session: "v", state: "live", leaseId: first.leaseId, localDaemon: true }),
      ]);

      const again = await run(["browse", "open", `${origin}/`, "--session", "v", "--json"]);
      expect(again.status).toBe(1);
      expect(again.stdout).toContain("--replace");

      expect(await ok(["browse", "goto", `${origin}/two`])).toMatchObject({
        url: `${origin}/two`,
        status: 200,
      });
      const acted = await ok(["browse", "act", '{"op":"click","target":"#b"}']);
      expect(acted.receipt).toMatchObject({ ok: true, op: "click" });
      const snap = await ok(["browse", "snapshot"]);
      expect(JSON.stringify(snap)).toContain("clicked");
      expect((await ok(["browse", "hover", "#b"])).receipt).toMatchObject({ ok: true });
      expect((await ok(["browse", "type", "#q", "abc"])).receipt).toMatchObject({ ok: true });
      expect((await ok(["browse", "press", "Enter", "#q"])).receipt).toMatchObject({ ok: true });
      expect((await ok(["browse", "scroll", "-100"])).receipt).toMatchObject({ ok: true });
      expect((await ok(["browse", "back"])).receipt).toMatchObject({ ok: true });

      const tabs = await ok(["browse", "tabs"]);
      expect((tabs.tabs as unknown[]).length).toBeGreaterThanOrEqual(1);

      expect(await ok(["browse", "status"])).toMatchObject({
        leaseId: first.leaseId,
        handoffState: "active",
        readOnly: false,
        tabs: (tabs.tabs as unknown[]).length,
        capabilities: {
          transport: "remote",
          role: "owner",
          unsupported: { traceRecording: "not_exposed_on_surface", rawCdp: "not_exposed_on_surface" },
        },
      });
      // browse advertises only what a subcommand can invoke: watch, recording, downloads/download, upload, pdf,
      // dialog(s), handoff/resume, tabs, --humanize.
      const caps = (await ok(["browse", "capabilities"])).capabilities as SessionCapabilities;
      expect(SESSION_FEATURES.filter((f) => caps.features[f].supported)).toEqual([
        "watch",
        "screencastRecording",
        "downloads",
        "uploads",
        "pdf",
        "dialogs",
        "handoff",
        "tabs",
        "humanize",
      ]);
      expect(caps.features.playwrightMode).toEqual({ supported: false, reason: "not_exposed_on_surface" });
      expect(caps.readOnly).toBe(false);

      // Dialogs: dismissed by default; accept is one-shot unless --persist; every receipt reports what fired.
      const brief = (r: Record<string, unknown>) =>
        (
          (r.receipt as { dialogs?: Array<{ type: string; message: string; handledAction: string }> })
            .dialogs ?? []
        ).map((d) => `${d.type}:${d.message}:${d.handledAction}`);
      await ok(["browse", "snapshot"]);
      expect(brief(await ok(["browse", "click", "#c"]))).toEqual(["confirm:Sure?:dismissed"]);
      expect(await ok(["browse", "dialog", "accept"])).toMatchObject({
        policy: { accept: true, once: true },
      });
      const twiceText = await run(["browse", "click", "#t", "--session", "v"]);
      expect(twiceText.stdout).toContain('Dialog confirm "First?" accepted');
      expect(twiceText.stdout).toContain('Dialog confirm "Second?" dismissed');
      expect(brief(await ok(["browse", "click", "#c"]))).toEqual(["confirm:Sure?:dismissed"]);
      expect(await ok(["browse", "dialog", "accept", "--text", "Ada"])).toMatchObject({
        policy: { accept: true, promptText: "Ada", once: true },
      });
      expect(brief(await ok(["browse", "click", "#p"]))).toEqual(["prompt:Name?:accepted"]);
      expect(JSON.stringify(await ok(["browse", "snapshot"]))).toContain("name:Ada");
      expect(await ok(["browse", "dialog", "accept", "--persist"])).toMatchObject({
        policy: { accept: true },
      });
      expect(brief(await ok(["browse", "click", "#t"]))).toEqual([
        "confirm:First?:accepted",
        "confirm:Second?:accepted",
      ]);
      const listed = (await ok(["browse", "dialogs"])).dialogs as Array<{ handledAction: string }>;
      expect(listed.map((d) => d.handledAction)).toEqual([
        "dismissed",
        "accepted",
        "dismissed",
        "dismissed",
        "accepted",
        "accepted",
        "accepted",
      ]);
      for (const flag of [["--text", "x"], ["--persist"]])
        expect((await run(["browse", "dialog", "dismiss", ...flag, "--session", "v"])).status).toBe(1);
      expect(await ok(["browse", "dialog", "dismiss"])).toMatchObject({ policy: "dismiss" });

      // --read-only: reported by open/status/capabilities, and page writes never reach the server.
      const ro = (args: string[]) => run([...args, "--session", "ro", "--json"]);
      const roOpen = await ro(["browse", "open", `${origin}/`, "--read-only"]);
      expect(roOpen.status, roOpen.stderr || roOpen.stdout).toBe(0);
      expect(JSON.parse(roOpen.stdout)).toMatchObject({ readOnly: true });
      expect(JSON.parse((await ro(["browse", "status"])).stdout)).toMatchObject({
        readOnly: true,
        capabilities: { readOnly: true },
      });
      expect(JSON.parse((await ro(["browse", "capabilities"])).stdout).capabilities.readOnly).toBe(true);
      const roCapsText = await run(["browse", "capabilities", "--session", "ro"]);
      expect(roCapsText.stdout).toMatch(/^readOnly\s+true$/m);
      const postsBefore = posts;
      const roClick = await ro(["browse", "click", "#w"]);
      expect(roClick.status, roClick.stderr || roClick.stdout).toBe(0);
      const roReceipt = JSON.parse(roClick.stdout).receipt as {
        effect: string;
        evidence: { reason?: string };
      };
      expect(roReceipt.effect).not.toBe("confirmed");
      expect(roReceipt.evidence.reason).toBe("readonly_egress_blocked");
      expect((await ro(["browse", "act", '{"op":"waitFor","text":"blocked","timeoutMs":5000}'])).status).toBe(
        0,
      );
      expect(posts).toBe(postsBefore);
      expect((await ro(["browse", "close"])).status).toBe(0);

      const shotPath = join(runtimeDir, "shot.png");
      expect(await ok(["browse", "screenshot", "--out", shotPath])).toMatchObject({ outPath: shotPath });
      expect(readFileSync(shotPath).subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      expect(statSync(shotPath).size).toBeGreaterThan(100);

      const bad = await run(["browse", "act", "{not json", "--session", "v", "--json"]);
      expect(bad.status).toBe(1);

      const replaced = await ok([
        "browse",
        "open",
        `${origin}/`,
        "--replace",
        "--stealth",
        "--persona",
        "desktop",
        "--geo",
        "DE",
        "--humanize-speed",
        "2.5",
      ]);
      expect(replaced.leaseId).not.toBe(first.leaseId);
      expect(replaced.persona).toMatchObject({ geo: "DE", renderProfile: { locale: "de-DE" } });
      expect(replaced.humanize).toEqual({ speed: 2.5 });
      const fastClick = await ok(["browse", "click", "#b", "--no-humanize"]);
      expect(fastClick.receipt).toMatchObject({ ok: true, op: "click" });

      const oneShot = await run([
        "open",
        `${origin}/`,
        "--allow",
        origin,
        "--stealth",
        "--geo",
        "GB",
        "--json",
      ]);
      expect(oneShot.status, oneShot.stderr || oneShot.stdout).toBe(0);
      expect(JSON.parse(oneShot.stdout)).toMatchObject({
        ok: true,
        persona: { geo: "GB", renderProfile: { locale: "en-GB" } },
      });

      const status = await run(["daemon", "status", "--json"]);
      expect(status.status).toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({ running: true, pid: daemonPid, liveSessions: 1 });

      const stop = await run(["daemon", "stop", "--json"]);
      expect(stop.status, stop.stderr).toBe(0);
      expect(JSON.parse(stop.stdout)).toMatchObject({ stopped: true, pid: daemonPid });
      expect(isProcessAlive(daemonPid)).toBe(false);
      expect(existsSync(join(runtimeDir, "sessions", "v.json"))).toBe(false);
      expect((await run(["daemon", "status", "--json"])).status).toBe(1);
      expect(JSON.parse((await run(["daemon", "stop", "--json"])).stdout)).toMatchObject({ stopped: false });
    } finally {
      if (daemonPid > 0 && isProcessAlive(daemonPid)) process.kill(daemonPid, "SIGKILL");
      await new Promise<void>((r) => fixture.close(() => r()));
      rmSync(runtimeDir, { recursive: true, force: true });
    }
  }, 90_000);
});
