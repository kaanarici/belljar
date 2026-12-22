import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ActionStep, EgressPolicy, ExportedApiEndpoint } from "@belljar/contracts";
import { LocalLeaseProvider, SecretVault } from "@belljar/engine";
import { replayApiEndpoint } from "../src/api-spec.ts";
import { generateReceiptSigningKeyPair } from "../src/receipts.ts";
import { RuntimeSession } from "../src/session.ts";
import { parseAndVerifyTrace } from "../src/trace.ts";
import { CompiledWorkflowDriftError, compileTrace } from "../src/workflow.ts";
import { handmade, node } from "./trace-fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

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

describe("compileTrace", () => {
  let srv: http.Server;
  let origin: string;
  let egressPolicy: EgressPolicy;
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
        const items = [
          { id: 1, name: "Kettle", tags: ["home"] },
          { id: 2, name: "Lamp", tags: [] },
        ];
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

  function recordRealFlow(): Promise<string> {
    return withSession(async (session) => {
      const recording = session.startTraceRecording();
      await session.goto(`${origin}/`, { waitUntil: "load" });
      const snapshot = await session.snapshot();
      const [password, confirm] = snapshot.findAll({ role: "textbox" });
      const button = snapshot.find({ role: "button", name: "Load items" });
      if (!password || !confirm || !button) throw new Error(`unexpected page:\n${snapshot.tree}`);
      const steps: ActionStep[] = [
        { op: "fill", target: password.ref, secret: "pw", snapshotId: snapshot.snapshotId },
        { op: "fill", target: confirm.ref, value: SECRET },
        { op: "click", target: button.ref, expect: { request: { method: "GET", path: /\/api\/items$/ } } },
      ];
      for (const step of steps) expect((await session.act(step)).effect).not.toBe("refused");
      return (await recording.stop(keys.privateKeyPem)).ndjson;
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
      const error = await withSession((session) => rejection(workflow.run({ session, egressPolicy })));
      expect(error instanceof CompiledWorkflowDriftError && error.drift).toMatchObject({
        ...{ kind: "target_drift", matches, stepIndex: 1 },
      });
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

  test("generated TypeScript with network expectations passes strict tsc --noEmit", async () => {
    const recording = handmade();
    recording.went(`${origin}/`);
    recording.saw([node("@e4", "button", "Place order")]);
    const requestMatched = { method: "POST", url: `${origin}/api/orders`, status: 201 };
    recording.did(
      {
        op: "click",
        target: "@e4",
        expect: { request: { method: "POST", path: /\/api\/orders$/, status: "2xx" } },
      },
      { url: `${origin}/done`, evidence: { requestMatched } },
    );
    recording.did({ op: "fill", target: "#email", secret: "pw" }, { url: `${origin}/done` });
    recording.asked(`${origin}/api/items`, { responseBody: { items: [{ id: 1, next: null }] } });
    const workflow = compileTrace(await recording.sign());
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
        ).rejects.toThrow("response_too_large");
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
