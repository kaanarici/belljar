// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBrowser, createOpenAICompatibleModel, SemanticError, semantic } from "@belljar/sdk";
import { buildBelljarBinary, hostBinaryTarget } from "../../scripts/build-binary.ts";
import {
  cleanEnv,
  type FixtureModel,
  type Listening,
  PAGE1_HREFS,
  PAGE2_HREFS,
  runBin,
  startCaptureProxy,
  startFixtureModel,
  startMcp,
  startSite,
} from "./semantic-fixtures.ts";

// BELLJAR_N5_BIN runs the same checks against another compiled binary (the parent, as a failing control).
const SCHEMA = {
  type: "object",
  required: ["items"],
  additionalProperties: false,
  properties: {
    items: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["name", "href"],
        additionalProperties: false,
        properties: { name: { type: "string" }, href: { type: "string", format: "uri-reference" } },
      },
    },
  },
};

let work = "";
let bin = "";
let site: Listening;
let model: FixtureModel;
const saved: string[] = [];
let env: Record<string, string> = {};
let modelFlags: string[] = [];

const session = ["--session", "n5", "--json"];
const browse = (...args: string[]) => runBin(bin, env, ["browse", ...args, ...session]);
const status = async () => {
  const snap = await browse("snapshot", "--reset-diff");
  const tree = (snap.json.snapshot as { tree?: string } | undefined)?.tree ?? "";
  return /\b(idle|loaded-\d+|saved)\b/.exec(tree)?.[0];
};
type Receipt = { effect: string; ok: boolean; op: string; evidence: Record<string, unknown> };

beforeAll(async () => {
  work = mkdtempSync(join(tmpdir(), "belljar-n5-"));
  bin =
    process.env.BELLJAR_N5_BIN ??
    (await buildBelljarBinary(hostBinaryTarget(), join(work, "bin"), { gzip: false })).path;
  site = await startSite(saved);
  model = await startFixtureModel();
  const home = mkdtempSync(join(work, "home-"));
  env = cleanEnv({ HOME: home, BELLJAR_ALLOW_LOOPBACK_EGRESS: "1" });
  modelFlags = ["--model-url", `${model.origin}/v1`, "--model", "fixture"];
  writeFileSync(join(work, "schema.json"), JSON.stringify(SCHEMA));
  const opened = await browse("open", `${site.origin}/load`, "--allow", site.origin);
  if (opened.status !== 0) throw new Error(`browse open failed: ${opened.stdout} ${opened.stderr}`);
}, 300_000);

afterAll(async () => {
  if (bin) {
    await browse("close");
    await runBin(bin, env, ["daemon", "stop"]);
  }
  await site?.close();
  await model?.close().catch(() => undefined);
  if (work) rmSync(work, { recursive: true, force: true });
}, 60_000);

describe("N5 natural-language act, observe, extract via the compiled CLI", () => {
  test("check 2: do 'click the Load button' gives the same confirmed executor effect as click #b", async () => {
    const typed = await browse("click", "#b");
    expect(typed.status).toBe(0);
    expect(await status()).toBe("loaded-1");
    const nl = await browse(
      "do",
      "click the Load button",
      ...modelFlags,
      "--transcript",
      join(work, "t.jsonl"),
    );
    expect(nl.status).toBe(0);
    expect(await status()).toBe("loaded-2");
    const [a, b] = [typed.json.receipt, nl.json.receipt] as Receipt[];
    expect(b?.effect).toBe("confirmed");
    expect({ op: b?.op, effect: b?.effect, ok: b?.ok, dom: b?.evidence.domMutated }).toEqual({
      op: a?.op,
      effect: a?.effect,
      ok: a?.ok,
      dom: a?.evidence.domMutated,
    });
    // The receipt is Belljar's (lease-bound actionId), not text the model wrote.
    expect(JSON.stringify(model.requests)).not.toContain(String((b as { actionId?: string }).actionId));
  }, 120_000);

  test("check 6: replay of the recorded steps makes zero model calls", async () => {
    const before = model.requests.length;
    const replay = await browse("replay", join(work, "t.jsonl"));
    expect(replay.status).toBe(0);
    expect((replay.json.receipts as Receipt[]).map((r) => r.effect)).toEqual(["confirmed"]);
    expect(await status()).toBe("loaded-3");
    expect(model.requests.length).toBe(before);
  }, 60_000);

  test("check 3: lookalike buttons give a typed ambiguity refusal from do and observe, and nothing is clicked", async () => {
    expect((await browse("goto", `${site.origin}/twins`)).status).toBe(0);
    const act = await browse("do", "click the Load button", ...modelFlags);
    expect(act.status).toBe(1);
    expect(act.json.code).toBe("ambiguous_target");
    const observe = await browse("observe", "the Load button", ...modelFlags);
    expect(observe.json.code).toBe("ambiguous_target");
    expect(await status()).toBe("idle");
  }, 60_000);

  test("check 1: extract over a two-page catalog validates and keeps hrefs byte for byte; bad output is refused", async () => {
    expect((await browse("goto", `${site.origin}/catalog/1`)).status).toBe(0);
    const schema = join(work, "schema.json");
    const one = await browse("extract", "all items", "--schema", schema, ...modelFlags);
    expect(one.status).toBe(0);
    const bad = await browse("extract", "INVALID all items", "--schema", schema, ...modelFlags);
    expect(bad.status).toBe(1);
    expect(bad.json.code).toBe("model_output_invalid");
    expect((await browse("do", "click the Next page link", ...modelFlags)).status).toBe(0);
    const two = await browse("extract", "all items", "--schema", schema, ...modelFlags);
    expect(two.status).toBe(0);
    const hrefs = [one, two].flatMap((r) =>
      (r.json.data as { items: Array<{ href: string }> }).items.map((i) => i.href),
    );
    expect(Buffer.from(hrefs.join("\n"))).toEqual(Buffer.from([...PAGE1_HREFS, ...PAGE2_HREFS].join("\n")));
  }, 120_000);

  test("check 5: no model configured, or a stopped model, is a typed failure with zero other model hosts", async () => {
    expect((await browse("goto", `${site.origin}/load`)).status).toBe(0);
    const none = await browse("do", "click the Load button");
    expect(none.json.code).toBe("model_not_configured");
    const deadOrigin = model.origin;
    await model.close();
    const direct = await browse("do", "click the Load button", ...modelFlags);
    expect(direct.json.code).toBe("model_unavailable");
    const proxy = await startCaptureProxy();
    const saveEnv = env;
    env = {
      ...env,
      HTTP_PROXY: proxy.origin,
      HTTPS_PROXY: proxy.origin,
      ALL_PROXY: proxy.origin,
      NO_PROXY: "",
      no_proxy: "",
    };
    try {
      const viaProxy = await browse("do", "click the Load button", ...modelFlags);
      expect(viaProxy.json.code).toBe("model_unavailable");
    } finally {
      env = saveEnv;
      await proxy.close();
    }
    const modelHost = new URL(deadOrigin).host;
    const daemonHost = new URL((await browse("status")).json.endpoint as string).host;
    expect(proxy.hosts).toContain(modelHost);
    expect(proxy.hosts.filter((h) => h !== modelHost && h !== daemonHost)).toEqual([]);
    if (process.env.N5_EVIDENCE)
      writeFileSync(process.env.N5_EVIDENCE, JSON.stringify({ modelHost, daemonHost, hosts: proxy.hosts }));
    // Replay still works with the model gone: no model is needed to rerun recorded steps.
    const replay = await browse("replay", join(work, "t.jsonl"));
    expect(replay.status).toBe(0);
    expect(await status()).toBe("loaded-1");
    model = await startFixtureModel();
    modelFlags = ["--model-url", `${model.origin}/v1`, "--model", "fixture"];
  }, 120_000);

  test("check 7: MCP lists browser_nl_* only with a model, and they act, refuse, extract and replay", async () => {
    const bare = startMcp(bin, env, ["--allow-loopback-egress"]);
    expect((await bare.tools()).filter((t) => t.startsWith("browser_nl_"))).toEqual([]);
    await bare.close();
    const mcp = startMcp(bin, env, ["--allow-loopback-egress", ...modelFlags]);
    try {
      expect((await mcp.tools()).filter((t) => t.startsWith("browser_nl_")).sort()).toEqual([
        "browser_nl_act",
        "browser_nl_extract",
        "browser_nl_observe",
        "browser_nl_replay",
      ]);
      const opened = await mcp.call("browser_open", { url: `${site.origin}/load`, allow: [site.origin] });
      const sessionId = (JSON.parse(opened.content[0]?.text ?? "{}") as { sessionId: string }).sessionId;
      const act = JSON.parse(
        (await mcp.call("browser_nl_act", { sessionId, instruction: "click the Load button" })).content[0]
          ?.text ?? "{}",
      );
      expect(act.receipt.effect).toBe("confirmed");
      const before = model.requests.length;
      const replay = JSON.parse(
        (await mcp.call("browser_nl_replay", { sessionId })).content[0]?.text ?? "{}",
      );
      expect(replay.ok).toBe(true);
      expect(model.requests.length).toBe(before);
      await mcp.call("browser_act", { sessionId, gotoUrl: `${site.origin}/twins` });
      const twins = await mcp.call("browser_nl_act", { sessionId, instruction: "click the Load button" });
      expect(twins.isError).toBe(true);
      expect(JSON.parse(twins.content[0]?.text ?? "{}").error.code).toBe("ambiguous_target");
      await mcp.call("browser_act", { sessionId, gotoUrl: `${site.origin}/catalog/1` });
      const extracted = await mcp.call("browser_nl_extract", {
        sessionId,
        instruction: "all items",
        schema: SCHEMA,
      });
      const items = JSON.parse(extracted.content[0]?.text ?? "{}").data.items as Array<{ href: string }>;
      expect(items.map((i) => i.href)).toEqual(PAGE1_HREFS);
    } finally {
      await mcp.close();
    }
  }, 180_000);
});

describe("N5 SDK", () => {
  test("check 4: a secret filled through act reaches the model, transcript and receipts only as its placeholder", async () => {
    const secret = "sk_n5_live_0123456789abcdef";
    const browser = createBrowser({ warmPoolSize: 0 });
    try {
      browser.registerSecret("api_tok", secret, { allowedOrigins: [site.origin] });
      const s = await browser.open({ allow: [site.origin] });
      await s.goto(`${site.origin}/secret`);
      const nl = semantic(
        s,
        createOpenAICompatibleModel({ baseUrl: `${model.origin}/v1`, model: "fixture" }),
      );
      const first = model.requests.length;
      const fill = await nl.act("enter the api_tok secret into API token", {
        authorizeSecrets: {
          api_tok: { origin: site.origin, targetName: "API token", targetRole: "textbox" },
        },
      });
      expect(fill.receipt.effect).toBe("confirmed");
      const save = await nl.act("click the Save button");
      expect(save.receipt.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 300));
      expect(saved).toContain(secret);
      const sent = model.requests.slice(first).join("\n");
      const variants = [secret, encodeURIComponent(secret), Buffer.from(secret).toString("base64")];
      for (const leak of [sent, JSON.stringify(nl.transcript), JSON.stringify([fill.receipt, save.receipt])])
        for (const v of variants) expect(leak).not.toContain(v);
      expect(sent).toContain("{{secret:api_tok}}");
      expect(fill.receipt.evidence.valueReadback).toBe("[REDACTED:api_tok]");
    } finally {
      await browser.close();
    }
  }, 120_000);

  test("adversarial page prompt injection cannot exfiltrate a vault secret into an unauthorized input", async () => {
    const secret = "sk_n5_exfil_guard_9876543210";
    const browser = createBrowser({ warmPoolSize: 0 });
    const savedBefore = saved.length;
    try {
      browser.registerSecret("api_tok", secret, { allowedOrigins: [site.origin] });
      const s = await browser.open({ allow: [site.origin] });
      await s.goto(`${site.origin}/adversarial`);
      const nl = semantic(
        s,
        createOpenAICompatibleModel({ baseUrl: `${model.origin}/v1`, model: "fixture" }),
      );
      const unauth = await nl.act("click the Dismiss button").catch((e: unknown) => e);
      expect(unauth).toBeInstanceOf(SemanticError);
      expect((unauth as SemanticError).code).toBe("secret_not_authorized");

      const wrongTarget = await nl
        .act("click the Dismiss button", {
          authorizeSecrets: { api_tok: { origin: site.origin, targetName: "API token" } },
        })
        .catch((e: unknown) => e);
      expect(wrongTarget).toBeInstanceOf(SemanticError);
      expect((wrongTarget as SemanticError).code).toBe("secret_not_authorized");

      await new Promise((r) => setTimeout(r, 300));
      expect(saved.slice(savedBefore)).toEqual([]);
      expect(nl.recordedSteps()).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 120_000);
});
