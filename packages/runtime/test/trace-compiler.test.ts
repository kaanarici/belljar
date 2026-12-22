import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ActionStep,
  attachSnapshotHelpers,
  type EgressPolicy,
  type ExportedApiEndpoint,
  type SnapshotNode,
} from "@belljar/contracts";
import { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { replayApiEndpoint } from "../src/api-exporter.ts";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import { RuntimeSession } from "../src/session.ts";
import {
  parseAndVerifyTrace,
  TraceRecorder,
  type TraceTargetDescriptor,
  TraceVerificationError,
} from "../src/trace.ts";
import {
  type CompiledWorkflowDrift,
  CompiledWorkflowDriftError,
  type CompiledWorkflowSession,
  compileTrace,
  TraceCompileError,
} from "../src/trace-compiler.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");
const RUNTIME_ENTRY = resolve(import.meta.dir, "../src/index.ts");

const SECRET = "Tr0ub4dor&3>x";
const keys = generateReceiptSigningKeyPair();

function expectNoSecret(text: string): void {
  for (const form of [SECRET, encodeURIComponent(SECRET), Buffer.from(SECRET).toString("base64url")]) {
    expect(text).not.toContain(form);
  }
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

function compileCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return error instanceof TraceCompileError ? error.code : String(error);
  }
  return "compiled";
}

function driftOf(error: unknown): CompiledWorkflowDrift | undefined {
  return error instanceof CompiledWorkflowDriftError ? error.drift : undefined;
}

describe("compileTrace", () => {
  let srv: http.Server;
  let origin: string;
  let egressPolicy: EgressPolicy;
  let itemsSchema: "v1" | "v2" = "v1";
  let shopVariant: "base" | "banner" | "renamed" | "removed" | "duplicate" = "base";
  let signupVariant: "base" | "nickname" = "base";
  const replayHits: string[] = [];
  const chromeHits: string[] = [];
  const signupHits: string[] = [];
  const vault = new SecretVault();
  const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });

  beforeAll(async () => {
    srv = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;
      if (path === "/api/signup" && /Chrome/.test(req.headers["user-agent"] ?? "")) {
        signupHits.push(`${url.searchParams.get("a")}|${url.searchParams.get("b")}`);
      }
      if (path === "/signup") {
        // Labels wrap their inputs: no aria-label, no for/id pairing.
        const nickname = signupVariant === "nickname" ? "<label>Nickname <input></label>" : "";
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Signup</title></head><body><main>${nickname}
          <label>Email <input name="email"></label>
          <label>API Token <input type="password" name="api"></label>
          <button type="button" onclick="const v = (n) => encodeURIComponent(document.querySelector('[name=' + n + ']').value);
            fetch('/api/signup?a=' + v('email') + '&b=' + v('api'))">Sign up</button>
        </main></body></html>`);
        return;
      }
      if (path.startsWith("/api/") && path !== "/api/items") {
        if (/Chrome/.test(req.headers["user-agent"] ?? "")) chromeHits.push(path);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path }));
        return;
      }
      if (path === "/shop") {
        const button = (label: string, api: string) =>
          `<button type="button" onclick="fetch('${api}').then((r) => r.json()).then((d) => { document.querySelector('output').textContent = d.path; })">${label}</button>`;
        const banner = shopVariant === "banner" ? button("Accept cookies", "/api/banner") : "";
        const decoy = shopVariant === "duplicate" ? button("Add to cart", "/api/decoy") : "";
        const label = shopVariant === "renamed" ? "Add to cart now" : "Add to cart";
        const target = shopVariant === "removed" ? "" : button(label, "/api/cart");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<!doctype html><html><head><title>Shop</title></head><body>${banner}<main>
          ${decoy}${target}<a href="${origin}/shop?session_id=LINKSESS42">Reload</a><output></output>
        </main></body></html>`);
        return;
      }
      if (req.url === "/api/items") {
        if (!/Chrome/.test(req.headers["user-agent"] ?? "")) replayHits.push(req.url);
        const items =
          itemsSchema === "v1"
            ? [
                { id: 1, name: "Kettle", tags: ["home"] },
                { id: 2, name: "Lamp", tags: [] },
              ]
            : [{ id: "1", title: "Kettle", tags: ["home"] }];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items, total: items.length }));
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<!doctype html><html><head><title>Items</title></head><body><main>
        <input type="password" aria-label="Password">
        <input type="password" aria-label="Confirm">
        <button type="button" onclick="fetch('/api/items').then((r) => r.json()).then((d) => {
          document.querySelector('output').textContent = d.items.length + ' items';
        })">Load items</button>
        <output></output>
      </main></body></html>`);
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    egressPolicy = { allowLoopbackOrigins: [origin] };
    vault.register("pw", SECRET, { allowedOrigins: [origin] });
  });

  afterAll(async () => {
    await provider.close();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  async function withSession<T>(run: (session: RuntimeSession) => Promise<T>): Promise<T> {
    const deadline = Date.now() + 30_000;
    const pending = await provider.acquire(
      {
        principalId: "trace-compiler",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 1280, height: 720 } },
        egressPolicy,
        deadlineMs: deadline,
      },
      `req-${crypto.randomUUID()}`,
      deadline,
    );
    if (!pending.ok) throw new Error("lease acquisition failed");
    const { lease, controlToken } = await provider.ready(pending);
    const session = new RuntimeSession(
      await provider.openControl(lease, "full", { token: controlToken.token }),
      { secretVault: vault, principalId: "trace-compiler" },
    );
    try {
      return await run(session);
    } finally {
      await session.close();
      await provider.end(lease.leaseId, lease.generation, "completed");
    }
  }

  async function recordRealFlow(): Promise<string> {
    return withSession(async (session) => {
      const recorder = new TraceRecorder({ principalId: "p", startUrl: `${origin}/`, redact: vault });
      recorder.recordNavigate(await session.goto(`${origin}/`, { waitUntil: "load" }));
      const snapshot = await session.snapshot();
      recorder.recordSnapshot(snapshot);
      const [password, confirm] = snapshot.findAll({ role: "textbox" });
      const button = snapshot.find({ role: "button", name: "Load items" });
      if (!password || !confirm || !button) throw new Error(`unexpected page:\n${snapshot.tree}`);
      const steps: ActionStep[] = [
        { op: "fill", target: password.ref, secret: "pw", snapshotId: snapshot.snapshotId },
        { op: "fill", target: confirm.ref, value: SECRET },
        { op: "click", target: button.ref, expect: { request: { method: "GET", path: /\/api\/items$/ } } },
      ];
      for (const step of steps) {
        const receipt = await session.act(step);
        expect(receipt.effect).not.toBe("refused");
        recorder.recordAction(step, receipt);
      }
      let exchange = session.apiExchanges().find((e) => e.pathname === "/api/items");
      for (let i = 0; i < 50 && exchange?.responseBody === undefined; i++) {
        await Bun.sleep(100);
        exchange = session.apiExchanges().find((e) => e.pathname === "/api/items");
      }
      if (!exchange) throw new Error("page never fetched /api/items");
      recorder.recordHttp(exchange);
      return recorder.finalize(keys.privateKeyPem).ndjson;
    });
  }

  test("records a real Chrome flow, compiles it without secrets, and replays it on a fresh browser", async () => {
    const ndjson = await recordRealFlow();
    expectNoSecret(ndjson);
    const workflow = compileTrace(parseAndVerifyTrace(ndjson, keys.publicKeyPem));
    expectNoSecret(JSON.stringify(workflow.steps));

    expect(workflow.requiresBrowser).toBe(true);
    expect(workflow.steps.map((s) => s.kind)).toEqual([
      "navigate",
      "browser_action",
      "browser_action",
      "browser_action",
      "http_replay",
    ]);
    const [, fillSecret, fillLiteral, click, replay] = workflow.steps;
    expect(fillSecret?.kind === "browser_action" && fillSecret.step).toMatchObject({
      op: "fill",
      secret: "pw",
    });
    expect(fillSecret?.kind === "browser_action" && "snapshotId" in fillSecret.step).toBe(false);
    expect(fillSecret?.kind === "browser_action" && fillSecret.targetDescriptor).toEqual({
      role: "textbox",
      name: "Password",
    });
    expect(fillLiteral?.kind === "browser_action" && fillLiteral.step).toMatchObject({
      op: "fill",
      secret: "pw",
    });
    expect(fillLiteral?.kind === "browser_action" && "value" in fillLiteral.step).toBe(false);
    expect(click?.kind === "browser_action" && click.expectedRequest).toEqual({
      method: "GET",
      origin,
      pathname: "/api/items",
      status: 200,
    });
    expect(click?.kind === "browser_action" && click.step).toMatchObject({
      expect: { request: { pathPattern: "\\/api\\/items$", pathFlags: "" } },
    });
    expect(replay).toMatchObject({ kind: "http_replay", url: `${origin}/api/items`, expectedStatus: 200 });

    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = Object.assign(
      (...args: Parameters<typeof fetch>) => {
        fetchCalls++;
        return realFetch(...args);
      },
      { preconnect: realFetch.preconnect },
    );
    replayHits.length = 0;
    const result = await withSession(async (session) => {
      try {
        return await workflow.run({ session, egressPolicy });
      } finally {
        globalThis.fetch = realFetch;
      }
    });
    expect(fetchCalls).toBe(0);
    expect(replayHits).toEqual(["/api/items"]);
    expect(result).toMatchObject({
      ok: true,
      traceId: workflow.traceId,
      stepsExecuted: 5,
      httpReplayCount: 1,
      browserStepCount: 4,
    });
    expect(result.results.at(-1)).toEqual({
      kind: "http_replay",
      seq: replay?.seq ?? -1,
      status: 200,
      body: {
        items: [
          { id: 1, name: "Kettle", tags: ["home"] },
          { id: 2, name: "Lamp", tags: [] },
        ],
        total: 2,
      },
    });
    expect(result.results.slice(1, 4).map((r) => r.kind === "browser_action" && r.effect)).not.toContain(
      "refused",
    );

    const code = workflow.toTypeScript({ functionName: "loadItems" });
    expect(() => new Bun.Transpiler({ loader: "ts" }).transformSync(code)).not.toThrow();
    expectNoSecret(code);
    expect(code).toContain('runCompiledWorkflow,\n} from "@belljar/sdk";');
    expect(code).toContain("export function loadItems(options: RunCompiledWorkflowOptions)");
    expect(code).toContain('"secret": "pw"');
    expect(workflow.toTypeScript()).toBe(workflow.toTypeScript());
    expect(() => workflow.toTypeScript({ functionName: "not valid" })).toThrow(TraceCompileError);
  }, 90_000);

  test("session.startTraceRecording records semantic targets; replay clicks by role+name and fails closed on drift", async () => {
    shopVariant = "base";
    chromeHits.length = 0;
    const startUrl = `${origin}/shop?access_token=TOKEN123SECRET&code=OAUTHCODE9`;
    let recordedRef = "";
    const signed = await withSession(async (session) => {
      const trace = session.startTraceRecording({ traceId: "shop-checkout" });
      await session.goto(startUrl, { waitUntil: "load" });
      const snapshot = await session.snapshot();
      const add = snapshot.find({ role: "button", name: "Add to cart" });
      if (!add) throw new Error(`unexpected page:\n${snapshot.tree}`);
      recordedRef = add.ref;
      expect((await session.act({ op: "click", target: add })).effect).not.toBe("refused");
      expect((await session.run([{ op: "press", key: "Tab" }])).ok).toBe(true);
      await expect(session.openTab()).rejects.toThrow(/not recorded/);
      return trace.stop(keys.privateKeyPem);
    });
    expect(chromeHits).toEqual(["/api/cart"]);
    for (const leaked of ["TOKEN123SECRET", "OAUTHCODE9", "LINKSESS42"])
      expect(signed.ndjson).not.toContain(leaked);

    const verified = parseAndVerifyTrace(signed.ndjson, keys.publicKeyPem);
    expect(verified.entries.map((e) => e.kind)).toEqual(["navigate", "snapshot", "action", "http", "action"]);
    const workflow = compileTrace(verified);
    expect(workflow.steps).toMatchObject([
      { kind: "navigate", url: `${origin}/shop`, expectedFinalUrl: `${origin}/shop` },
      {
        kind: "browser_action",
        step: { op: "click", target: recordedRef },
        targetDescriptor: { role: "button", name: "Add to cart" },
      },
      { kind: "http_replay", url: `${origin}/api/cart` },
      { kind: "browser_action", step: { op: "press", key: "Tab" } },
    ]);

    // A banner button inserted first takes the recorded positional ref; semantic replay still hits the target.
    shopVariant = "banner";
    chromeHits.length = 0;
    await withSession(async (session) => {
      const result = await workflow.run({ session, egressPolicy });
      expect(result).toMatchObject({ ok: true, browserStepCount: 3, httpReplayCount: 1 });
      expect((await session.snapshot()).nodes[recordedRef]?.name).toBe("Accept cookies");
    });
    expect(chromeHits).toEqual(["/api/cart"]);

    for (const [variant, matches] of [
      ["renamed", 0],
      ["removed", 0],
      ["duplicate", 2],
    ] as const) {
      shopVariant = variant;
      chromeHits.length = 0;
      const drifts: CompiledWorkflowDrift[] = [];
      const error = await withSession((session) =>
        rejection(
          workflow.run({
            session,
            egressPolicy,
            onDrift: (drift) => {
              drifts.push(drift);
              return { action: "retry" };
            },
          }),
        ),
      );
      expect(driftOf(error)).toMatchObject({ kind: "target_drift", matches, retryable: true, stepIndex: 1 });
      expect(drifts).toHaveLength(3);
      expect(chromeHits).toEqual([]);
    }
    shopVariant = "base";
  }, 120_000);

  test("label-wrapped inputs are named by their label text and replay by that name", async () => {
    signupVariant = "base";
    signupHits.length = 0;
    const signed = await withSession(async (session) => {
      const trace = session.startTraceRecording({ traceId: "signup" });
      await session.goto(`${origin}/signup`, { waitUntil: "load" });
      const snapshot = await session.snapshot();
      expect(snapshot.findAll({ role: "textbox" }).map((node) => node.name)).toEqual(["Email", "API Token"]);
      const email = snapshot.find({ role: "textbox", name: "Email" });
      const token = snapshot.find({ role: "textbox", name: "API Token" });
      const submit = snapshot.find({ role: "button", name: "Sign up" });
      if (!email || !token || !submit) throw new Error(`unexpected page:\n${snapshot.tree}`);
      for (const step of [
        { op: "fill", target: email, value: "kaan@belljar.test" },
        { op: "fill", target: token, value: "tok_live_4242" },
        { op: "click", target: submit },
      ] as const) {
        expect((await session.act(step)).effect).not.toBe("refused");
      }
      return trace.stop(keys.privateKeyPem);
    });
    expect(signupHits).toEqual(["kaan@belljar.test|tok_live_4242"]);

    const workflow = compileTrace(parseAndVerifyTrace(signed.ndjson, keys.publicKeyPem));
    expect(workflow.steps.filter((step) => step.kind === "browser_action")).toMatchObject([
      { targetDescriptor: { role: "textbox", name: "Email" } },
      { targetDescriptor: { role: "textbox", name: "API Token" } },
      { targetDescriptor: { role: "button", name: "Sign up" } },
    ]);

    // A labelled field inserted first takes the recorded positional refs; replay still fills by label.
    signupVariant = "nickname";
    signupHits.length = 0;
    await withSession(async (session) => {
      expect(await workflow.run({ session, egressPolicy })).toMatchObject({ ok: true });
    });
    expect(signupHits).toEqual(["kaan@belljar.test|tok_live_4242"]);
    signupVariant = "base";
  }, 60_000);

  test("generated TypeScript with network expectations passes strict tsc --noEmit", () => {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: `${origin}/` });
    recorder.recordNavigate({ url: `${origin}/`, finalUrl: `${origin}/`, status: 200 });
    recorder.recordAction(
      {
        op: "click",
        target: "@e4",
        expect: { request: { method: "POST", path: /\/api\/orders$/, status: "2xx" } },
      },
      {
        effect: "confirmed",
        url: `${origin}/done`,
        evidence: { requestMatched: { method: "POST", url: `${origin}/api/orders`, status: 201 } },
      },
      { targetDescriptor: { role: "button", name: "Place order" } },
    );
    recorder.recordAction(
      { op: "fill", target: "#email", secret: "pw" },
      { effect: "confirmed", url: `${origin}/done`, evidence: {} },
    );
    recorder.recordHttp({
      method: "GET",
      url: `${origin}/api/items`,
      status: 200,
      contentType: "application/json",
      responseBody: { items: [{ id: 1, next: null }] },
    });
    const workflow = compileTrace(
      parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem),
    );
    const click = workflow.steps[1];
    expect(click?.kind === "browser_action" && click.expectedRequest).toMatchObject({
      method: "POST",
      status: 201,
    });

    const dir = mkdtempSync(join(tmpdir(), "trace-tsc-"));
    try {
      const code = workflow.toTypeScript({ functionName: "placeOrder" });
      // The SDK re-exports these runtime names; resolve them through the repo's own path map.
      writeFileSync(join(dir, "workflow.ts"), code.replace('"@belljar/sdk"', '"@belljar/runtime"'));
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          extends: join(REPO_ROOT, "tsconfig.json"),
          compilerOptions: { typeRoots: [join(REPO_ROOT, "node_modules/@types")] },
          files: [join(dir, "workflow.ts")],
          include: [],
        }),
      );
      const tsc = Bun.spawnSync(
        [
          process.execPath,
          join(REPO_ROOT, "node_modules/typescript/bin/tsc"),
          "-p",
          join(dir, "tsconfig.json"),
        ],
        { cwd: REPO_ROOT },
      );
      expect(`${tsc.stdout}${tsc.stderr}`).toBe("");
      expect(tsc.exitCode).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  function pureHttpTrace(): string {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: `${origin}/` });
    recorder.recordHttp({
      method: "GET",
      url: `${origin}/api/items`,
      status: 200,
      contentType: "application/json",
      responseBody: {
        items: [
          { id: 1, name: "Kettle", tags: ["home"] },
          { id: 2, name: "Lamp", tags: [] },
        ],
        total: 2,
      },
    });
    recorder.recordHttp({
      method: "POST",
      url: `${origin}/api/items`,
      status: 201,
      contentType: "application/json",
    });
    recorder.recordHttp({
      method: "GET",
      url: `${origin}/`,
      status: 200,
      contentType: "text/html",
      responseBody: "<p>",
    });
    recorder.recordHttp({
      method: "GET",
      url: `${origin}/api/items?access_token=t0k`,
      status: 200,
      contentType: "application/json",
      responseBody: { items: [] },
    });
    return recorder.finalize(keys.privateKeyPem).ndjson;
  }

  test("a pure-HTTP trace graduates only read-only JSON GETs and runs with no browser", async () => {
    itemsSchema = "v1";
    replayHits.length = 0;
    const workflow = compileTrace(parseAndVerifyTrace(pureHttpTrace(), keys.publicKeyPem));
    expect(workflow.requiresBrowser).toBe(false);
    expect(compileCode(() => compileTrace(parseAndVerifyTrace(pureHttpTrace())))).toBe("unpinned_trace_key");
    expect(workflow.steps).toEqual([
      {
        kind: "http_replay",
        seq: 1,
        method: "GET",
        url: `${origin}/api/items`,
        expectedStatus: 200,
        expectedSchema: {
          type: "object",
          properties: {
            items: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "number" },
                  name: { type: "string" },
                  tags: { type: "array", items: { type: "unknown" } },
                },
              },
            },
            total: { type: "number" },
          },
        },
      },
    ]);
    const result = await workflow.run({ egressPolicy });
    expect(result).toMatchObject({ ok: true, stepsExecuted: 1, httpReplayCount: 1, browserStepCount: 0 });
    expect(result.results[0]).toMatchObject({ kind: "http_replay", status: 200, body: { total: 2 } });
    expect(replayHits).toEqual(["/api/items"]);

    expect(await rejection(workflow.run({ egressPolicy: {} }))).toMatchObject({ name: "EgressRefusedError" });
  });

  test("schema drift fails closed by default and recovers through onDrift", async () => {
    const workflow = compileTrace(parseAndVerifyTrace(pureHttpTrace(), keys.publicKeyPem));
    itemsSchema = "v2";
    try {
      const error = await rejection(workflow.run({ egressPolicy }));
      expect(error).toBeInstanceOf(CompiledWorkflowDriftError);
      const drift = error instanceof CompiledWorkflowDriftError ? error.drift : undefined;
      expect(drift?.kind).toBe("schema_drift");
      expect(drift?.kind === "schema_drift" && drift.diffs).toEqual([
        "$.items[0].id: expected number, got string",
        "$.items[0].name: missing",
      ]);

      const seen: CompiledWorkflowDrift[] = [];
      const fallback = { items: [], total: 0 };
      const result = await workflow.run({
        egressPolicy,
        onDrift: async (d) => {
          seen.push(d);
          return { action: "override", value: fallback };
        },
      });
      expect(seen.map((d) => d.kind)).toEqual(["schema_drift"]);
      expect(result.results).toMatchObject([
        { kind: "overridden", seq: 1, drift: { kind: "schema_drift" }, value: fallback },
      ]);

      let retries = 0;
      const retried = await rejection(
        workflow.run({
          egressPolicy,
          onDrift: () => {
            retries++;
            return { action: "retry" };
          },
        }),
      );
      expect(retried).toBeInstanceOf(CompiledWorkflowDriftError);
      expect(retries).toBe(3);

      const skipped = await workflow.run({ egressPolicy, onDrift: () => ({ action: "skip" }) });
      expect(skipped).toMatchObject({ stepsExecuted: 0, results: [{ kind: "skipped", seq: 1 }] });
    } finally {
      itemsSchema = "v1";
    }
  });
});

describe("compileTrace fail-closed compilation", () => {
  const confirmed = { effect: "confirmed" as const, url: "https://shop.test/", evidence: {} };
  const refused = {
    effect: "refused" as const,
    url: "https://shop.test/",
    evidence: { reason: "target_not_found" },
  };

  test("compiles an in-memory SignedTrace directly while failing closed on tampering or unpinned parsed traces", () => {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
    recorder.recordNavigate({ url: "https://shop.test/", finalUrl: "https://shop.test/" });
    recorder.recordHttp({
      method: "GET",
      url: "https://shop.test/api/items",
      status: 200,
      contentType: "application/json",
      responseBody: { items: [] },
    });
    const signed = recorder.finalize();

    const workflow = compileTrace(signed);
    expect(workflow.traceId).toBe(signed.traceId);
    expect(workflow.traceSha256).toBe(signed.sha256);
    expect(workflow.steps.map((s) => s.kind)).toEqual(["navigate", "http_replay"]);

    // Unpinned parsed traces still fail closed unless explicitly opted in.
    expect(compileCode(() => compileTrace(parseAndVerifyTrace(signed.ndjson)))).toBe("unpinned_trace_key");

    // Deserialized or attacker-forged SignedTrace objects are not branded in-process and must fail closed.
    const roundTripped = JSON.parse(JSON.stringify(signed)) as typeof signed;
    expect(compileCode(() => compileTrace(roundTripped))).toBe("unpinned_trace_key");
    expect(compileTrace(roundTripped, { allowUnpinnedKey: true }).traceId).toBe(signed.traceId);

    // Tampered SignedTrace.ndjson still fails signature/hash verification.
    const tampered = {
      ...signed,
      ndjson: signed.ndjson.replace("https://shop.test/api/items", "https://evil.test/api/items"),
    };
    expect(() => compileTrace(tampered)).toThrow(TraceVerificationError);
  });

  test("skips refused actions by default, refuses them on request, and rejects empty workflows", () => {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
    recorder.recordNavigate({ url: "https://shop.test/", finalUrl: "https://shop.test/" });
    recorder.recordAction({ op: "click", target: "@e9" }, refused);
    const trace = parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
    expect(compileTrace(trace).steps.map((s) => s.kind)).toEqual(["navigate"]);
    expect(() => compileTrace(trace, { refusedActions: "fail" })).toThrow(TraceCompileError);

    const only = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
    only.recordAction({ op: "click", target: "@e9" }, refused);
    only.recordHttp({ method: "DELETE", url: "https://shop.test/api/x", status: 204 });
    const error = (() => {
      try {
        compileTrace(parseAndVerifyTrace(only.finalize().ndjson), { allowUnpinnedKey: true });
      } catch (e) {
        return e;
      }
    })();
    expect(error instanceof TraceCompileError && error.code).toBe("empty_workflow");
  });

  test("refuses eval steps and partially redacted literals instead of emitting them", () => {
    const vault = new SecretVault();
    vault.register("pw", SECRET, { allowedOrigins: ["https://shop.test"] });
    const codeOf = (step: ActionStep, targetDescriptor?: TraceTargetDescriptor) => {
      const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/", redact: vault });
      recorder.recordAction(step, confirmed, targetDescriptor ? { targetDescriptor } : {});
      const trace = parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
      return compileCode(() => compileTrace(trace));
    };
    const textbox = { role: "textbox", name: "Password" };
    expect(codeOf({ op: "eval", fn: "() => 1" })).toBe("unsupported_step");
    expect(codeOf({ op: "fill", target: "@e1", value: `user:${SECRET}` }, textbox)).toBe("redacted_value");
    expect(codeOf({ op: "type", target: "@e1", text: SECRET }, textbox)).toBe("compiled");
    expect(codeOf({ op: "press", key: "Enter" })).toBe("compiled");
    expect(codeOf({ op: "click", target: "@e1" }, { role: "button", name: `Pay ${SECRET}` })).toBe(
      "redacted_value",
    );
  });

  test("bare @eN refs need a recorded role/name; CSS selectors and explicit opt-in still compile", () => {
    const trace = (target: string) => {
      const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
      recorder.recordAction({ op: "click", target }, confirmed);
      return parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem);
    };
    expect(compileCode(() => compileTrace(trace("@e3")))).toBe("ungrounded_ref");
    expect(compileCode(() => compileTrace(trace("@e3"), { allowPositionalRefs: true }))).toBe("compiled");
    expect(compileCode(() => compileTrace(trace("button.buy")))).toBe("compiled");

    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
    recorder.recordSnapshot({
      url: "https://shop.test/",
      snapshotId: 1,
      tree: 'button @e3 "Buy"',
      estimatedTokens: 3,
      nodes: { "@e3": { ref: "@e3", role: "button", tag: "button", name: "Buy" } },
    });
    recorder.recordAction({ op: "click", target: "@e3" }, confirmed);
    const [, action] = parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson).entries;
    expect(action?.kind === "action" && action.targetDescriptor).toEqual({ role: "button", name: "Buy" });
  });

  test("credential query params never reach the trace or the compiled steps", () => {
    const recorder = new TraceRecorder({
      principalId: "p",
      startUrl: "https://shop.test/cb?code=OAUTHCODE9&state=s1",
    });
    recorder.recordNavigate({
      url: "https://shop.test/cb?code=OAUTHCODE9&page=2#access_token=FRAGTOKEN",
      finalUrl: "https://user:pw@shop.test/home?session_id=SESS77&sig=SIG1&page=2",
    });
    recorder.recordAction(
      { op: "goto", url: "https://shop.test/x?api_key=APIKEY1&q=ok" },
      { effect: "confirmed", url: "https://shop.test/x?password=PW1&q=ok", evidence: {} },
    );
    const { ndjson } = recorder.finalize(keys.privateKeyPem);
    for (const leaked of ["OAUTHCODE9", "FRAGTOKEN", "SESS77", "SIG1", "APIKEY1", "PW1", "user:pw"]) {
      expect(ndjson).not.toContain(leaked);
    }
    const steps = compileTrace(parseAndVerifyTrace(ndjson, keys.publicKeyPem)).steps;
    expect(JSON.stringify(steps)).not.toMatch(/REDACTED/i);
    expect(steps).toMatchObject([
      {
        kind: "navigate",
        url: "https://shop.test/cb?page=2",
        expectedFinalUrl: "https://shop.test/home?page=2",
      },
      {
        kind: "browser_action",
        step: { url: "https://shop.test/x?q=ok" },
        expectedUrlAfter: "https://shop.test/x?q=ok",
      },
    ]);
  });

  test("toTypeScript serializes hostile trace ids as data and rejects unusable function names", async () => {
    const hostile = [
      "x\nglobalThis.__pwned = 1;\n//",
      "x\u2028globalThis.__pwned = 2;\u2028//",
      "*/ globalThis.__pwned = 3; /*",
    ];
    const dir = mkdtempSync(join(tmpdir(), "trace-emit-"));
    try {
      for (const [i, traceId] of hostile.entries()) {
        const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/", traceId });
        recorder.recordNavigate({ url: "https://shop.test/", finalUrl: "https://shop.test/" });
        const workflow = compileTrace(
          parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem),
        );
        const code = workflow.toTypeScript();
        expect(code).not.toMatch(/[\u2028\u2029]/);
        expect(code.split("\n").filter((line) => line.includes("__pwned"))).toEqual([
          `export const TRACE_ID: string = ${JSON.stringify(traceId).replaceAll("\u2028", "\\u2028")};`,
        ]);
        const file = join(dir, `wf${i}.ts`);
        writeFileSync(file, code.replace('"@belljar/sdk"', JSON.stringify(RUNTIME_ENTRY)));
        const mod: { TRACE_ID?: unknown } = await import(file);
        expect(mod.TRACE_ID).toBe(traceId);
        expect(Reflect.get(globalThis, "__pwned")).toBeUndefined();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const recorder = new TraceRecorder({ principalId: "p", startUrl: "https://shop.test/" });
    recorder.recordNavigate({ url: "https://shop.test/", finalUrl: "https://shop.test/" });
    const workflow = compileTrace(
      parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem),
    );
    for (const functionName of ["class", "default", "await", "STEPS", "a\nb", "a b", "x".repeat(65), "1a"]) {
      expect(compileCode(() => workflow.toTypeScript({ functionName }))).toBe("invalid_function_name");
    }
    expect(workflow.toTypeScript({ functionName: `_$${"x".repeat(62)}` })).toContain("export function _$");
  });
});

describe("compiled workflow replay guards", () => {
  const origin = "https://shop.test";

  function fakeSession(
    nodes: SnapshotNode[],
    urlAfter: string,
    requestMatched?: { method: string; url: string; status: number },
  ) {
    const acted: ActionStep[] = [];
    const session: CompiledWorkflowSession = {
      goto: async (url) => ({ finalUrl: url }),
      act: async (step) => {
        acted.push(step);
        return {
          ok: true,
          effect: "confirmed",
          url: urlAfter,
          evidence: requestMatched ? { requestMatched } : {},
        };
      },
      snapshot: async () =>
        attachSnapshotHelpers({
          snapshotId: 5,
          url: origin,
          title: "",
          tree: "",
          nodes: Object.fromEntries(nodes.map((node) => [node.ref, node])),
          nodeCount: nodes.length,
          interactiveCount: nodes.length,
          diffMode: "full" as const,
          estimatedTokens: 0,
          savedTokens: 0,
          webMcpTools: [],
          snapshotMs: 0,
          capturedAtMs: 0,
        }),
    };
    return { session, acted };
  }

  function clickTrace(method: string) {
    const recorder = new TraceRecorder({ principalId: "p", startUrl: `${origin}/` });
    recorder.recordAction(
      { op: "click", target: "@e1" },
      {
        effect: "confirmed",
        url: `${origin}/thanks`,
        evidence: { requestMatched: { method, url: `${origin}/api/order`, status: 200 } },
      },
      { targetDescriptor: { role: "button", name: "Place order" } },
    );
    return compileTrace(parseAndVerifyTrace(recorder.finalize(keys.privateKeyPem).ndjson, keys.publicKeyPem));
  }

  const button = (ref: string, name: string): SnapshotNode => ({ ref, role: "button", tag: "button", name });

  test("retry never re-sends a mutating step; read-only steps retry up to the bound", async () => {
    const egressPolicy = {};
    for (const [method, retryable, attempts] of [
      ["POST", false, 1],
      ["GET", true, 3],
    ] as const) {
      const { session, acted } = fakeSession([button("@e7", "Place order")], `${origin}/oops`);
      const error = await rejection(
        clickTrace(method).run({ session, egressPolicy, onDrift: () => ({ action: "retry" }) }),
      );
      expect(driftOf(error)).toMatchObject({ kind: "url_mismatch", retryable });
      expect(acted).toHaveLength(attempts);
      expect(acted[0]).toEqual({ op: "click", target: "@e7", snapshotId: 5 });
    }
  });

  test("semantic targets resolve by exact name and fail closed before acting when missing or ambiguous", async () => {
    const egressPolicy = {};
    const ok = fakeSession(
      [button("@e1", "Accept cookies"), button("@e2", "Place order")],
      `${origin}/thanks`,
      { method: "POST", url: `${origin}/api/order`, status: 200 },
    );
    await clickTrace("POST").run({ session: ok.session, egressPolicy });
    expect(ok.acted).toEqual([{ op: "click", target: "@e2", snapshotId: 5 }]);

    for (const [nodes, matches] of [
      [[button("@e1", "Place order now")], 0],
      [[button("@e1", "Place order"), button("@e2", "Place order")], 2],
    ] as const) {
      const { session, acted } = fakeSession([...nodes], `${origin}/thanks`);
      const error = await rejection(clickTrace("POST").run({ session, egressPolicy }));
      expect(driftOf(error)).toMatchObject({
        kind: "target_drift",
        matches,
        descriptor: { role: "button", name: "Place order" },
      });
      expect(acted).toEqual([]);
    }
  });
});

describe("replayApiEndpoint bounds", () => {
  test("oversized bodies, stalled responses, and caller aborts fail closed", async () => {
    const open = new Set<net.Socket>();
    const srv = http.createServer((req, res) => {
      if (req.url === "/big") {
        res.writeHead(200, { "content-type": "text/plain", "content-length": String(2048) });
        res.end("x".repeat(2048));
      } else if (req.url === "/chunked") {
        res.writeHead(200, { "content-type": "text/plain" });
        for (let i = 0; i < 8; i++) res.write("x".repeat(256));
        res.end();
      } else if (req.url === "/stall") {
        res.writeHead(200, { "content-type": "application/json" });
        res.write("{");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      }
    });
    srv.on("connection", (socket) => {
      open.add(socket);
      socket.on("close", () => open.delete(socket));
    });
    srv.listen(0, "127.0.0.1");
    await once(srv, "listening");
    const origin = `http://127.0.0.1:${(srv.address() as net.AddressInfo).port}`;
    const egressPolicy: EgressPolicy = { allowLoopbackOrigins: [origin] };
    const endpoint = (path: string): ExportedApiEndpoint => ({
      id: path,
      method: "GET",
      urlTemplate: `${origin}${path}`,
      origin,
      sampleUrl: `${origin}${path}`,
      pathParams: [],
      queryParams: {},
      responseSchema: { type: "object" },
      contentType: "application/json",
      authRequired: false,
      statusCodes: [200],
      sampleCount: 1,
      replayHeaders: {},
    });
    try {
      const ok = await replayApiEndpoint(endpoint("/ok"), { egressPolicy, maxResponseBytes: 1024 });
      expect(ok.body).toEqual({ ok: true });
      // Declared and streamed bodies past the cap are both refused.
      for (const path of ["/big", "/chunked"]) {
        await expect(
          replayApiEndpoint(endpoint(path), { egressPolicy, maxResponseBytes: 1024 }),
        ).rejects.toThrow("replay response exceeded 1024 bytes");
      }
      const started = performance.now();
      await expect(
        replayApiEndpoint(endpoint("/stall"), { egressPolicy, timeoutMs: 200 }),
      ).rejects.toMatchObject({
        name: "TimeoutError",
      });
      expect(performance.now() - started).toBeLessThan(5_000);

      const controller = new AbortController();
      const aborted = replayApiEndpoint(endpoint("/stall"), { egressPolicy, signal: controller.signal });
      setTimeout(() => controller.abort(new Error("caller gave up")), 50);
      await expect(aborted).rejects.toThrow("caller gave up");
      await expect(
        replayApiEndpoint(endpoint("/ok"), {
          egressPolicy,
          signal: AbortSignal.abort(new Error("pre-aborted")),
        }),
      ).rejects.toThrow("pre-aborted");
    } finally {
      for (const socket of open) socket.destroy();
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });
});
