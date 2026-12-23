// SPDX-License-Identifier: Apache-2.0
import { describe, expect, setSystemTime, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describeSessionCapabilities } from "@belljar/contracts";
import { type ActionStep, type BelljarBrowser, createOpenAICompatibleModel } from "@belljar/sdk";
import { serveHttp } from "../src/mcp-transport.ts";
import { harness, type Reply } from "./mcp-harness.ts";
import "./mcp-tool-cases.ts";
import "./mcp-lifecycle-cases.ts";
import "./mcp-agent-cases.ts";

/** A fake browser with downloads and PDF; `race` names a path the fake fills just before returning. */
function fileBrowser(race: { path?: string }): () => BelljarBrowser {
  const data = new TextEncoder().encode("%PDF-1.4 fake");
  return () =>
    ({
      async open() {
        return {
          lease: { deadlineMs: Date.now() + 60_000 },
          capabilities: () =>
            describeSessionCapabilities({ transport: "local", role: "owner", capability: "full" }),
          goto: async (url: string) => ({ url, status: 200, receipt: { outcome: "ok" } }),
          snapshot: async () => ({
            snapshotId: 1,
            url: "https://a.test/",
            title: "Files",
            diffMode: "full",
            tree: 'button @e1 "Go"',
            nodes: { "@e1": { ref: "@e1", role: "button", tag: "button", name: "Go" } },
            webMcpTools: [],
          }),
          apiExchanges: () => [],
          exportApiSpec: async () => ({ endpoints: [] }),
          armedOneShotDialogGen: () => null,
          expireOneShotDialog: async () => {},
          detectHandoff: async () => ({ needed: false, url: "https://a.test/" }),
          act: async (step: ActionStep) => ({
            ok: true,
            effect: "confirmed",
            op: step.op,
            url: "https://a.test/",
            evidence: {},
          }),
          tabs: async () => [],
          listDownloads: async () => [],
          downloadFile: async (filename: string, dest: string) => {
            writeFileSync(dest, `bytes of ${filename}`);
            if (race.path) writeFileSync(race.path, "raced");
            return { filename, path: dest, bytes: 9 + filename.length, sha256: "f".repeat(64) };
          },
          pdf: async () => {
            if (race.path) writeFileSync(race.path, "raced");
            return {
              data,
              pageCount: 1,
              bytes: data.byteLength,
              sha256: "e".repeat(64),
              mimeType: "application/pdf",
            };
          },
          isOver: async () => false,
          close: async () => ({ outcome: "ok" }),
        };
      },
      close: async () => {},
    }) as unknown as BelljarBrowser;
}

describe("MCP file outputs stay inside the output dir (fake browser)", () => {
  test("browser_download and browser_pdf refuse host paths, .. and symlink escapes, and never overwrite", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "belljar-mcp-out-unit-")));
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "belljar-mcp-outside-")));
    symlinkSync(outside, join(root, "link"));
    const race: { path?: string } = {};
    const h = { ...harness({ createBrowser: fileBrowser(race), outputDir: root }) };
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const fresh = h.meta(await h.call("browser_download", { sessionId, filename: "a.txt" }));
      expect(String(fresh.path).startsWith(`${root}/out-`)).toBe(true);
      expect(readFileSync(String(fresh.path), "utf8")).toBe("bytes of a.txt");
      const nested = h.meta(
        await h.call("browser_download", { sessionId, filename: "a.txt", outPath: "sub/a.txt" }),
      );
      expect(nested.path).toBe(join(root, "sub", "a.txt"));
      const absolute = h.meta(await h.call("browser_pdf", { sessionId, outPath: join(root, "page.pdf") }));
      expect([absolute.path, readFileSync(join(root, "page.pdf"), "utf8")]).toEqual([
        join(root, "page.pdf"),
        "%PDF-1.4 fake",
      ]);

      const escapes = [
        "/tmp/outside.pdf",
        join(outside, "x.pdf"),
        join(homedir(), ".ssh", "authorized_keys"),
        "../escape.pdf",
        "sub/../../escape.pdf",
        join(root, "sub", "..", "..", "escape.pdf"),
        "link/x.pdf",
        "link/deeper/x.pdf",
        root,
      ];
      for (const outPath of escapes) {
        for (const tool of ["browser_pdf", "browser_download"]) {
          const args =
            tool === "browser_pdf" ? { sessionId, outPath } : { sessionId, filename: "a.txt", outPath };
          expect([tool, outPath, h.err(await h.call(tool, args)).code]).toEqual([
            tool,
            outPath,
            "out_path_outside_root",
          ]);
        }
      }
      expect(readdirSync(outside)).toEqual([]);

      writeFileSync(join(root, "taken.pdf"), "keep");
      expect(h.err(await h.call("browser_pdf", { sessionId, outPath: "taken.pdf" })).code).toBe(
        "out_path_exists",
      );
      // A file created after the existence check is not replaced either (the final step is link, not rename).
      for (const tool of ["browser_pdf", "browser_download"]) {
        race.path = join(root, `${tool}-race.bin`);
        const args = {
          sessionId,
          outPath: race.path,
          ...(tool === "browser_pdf" ? {} : { filename: "a.txt" }),
        };
        expect(h.err(await h.call(tool, args)).code).toBe("out_path_exists");
        expect(readFileSync(race.path, "utf8")).toBe("raced");
      }
      race.path = undefined;
      expect(readFileSync(join(root, "taken.pdf"), "utf8")).toBe("keep");
      expect(readdirSync(root).filter((n) => n.startsWith(".stage-") || n.endsWith(".partial"))).toEqual([]);
    } finally {
      await h.handler.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test("without --output-dir, outputs land in one private temp dir and absolute host paths are refused", async () => {
    const h = harness({ createBrowser: fileBrowser({}) });
    try {
      const sessionId = String(
        h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] })).sessionId,
      );
      const first = String(h.meta(await h.call("browser_pdf", { sessionId })).path);
      const second = String(h.meta(await h.call("browser_pdf", { sessionId })).path);
      const dir = join(first, "..", "..");
      expect(join(second, "..", "..")).toBe(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      const target = join(tmpdir(), `belljar-mcp-host-${process.pid}.pdf`);
      expect(h.err(await h.call("browser_pdf", { sessionId, outPath: target })).code).toBe(
        "out_path_outside_root",
      );
      rmSync(dir, { recursive: true, force: true });
    } finally {
      await h.handler.close();
    }
  });
});

describe("MCP cancellation is scoped per client", () => {
  test("client A cancelling JSON-RPC id 7 cannot stop client B's id 7", async () => {
    const started: string[] = [];
    const tool = (scope: string) => ({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "browser_agent_run", arguments: { sessionId: scope, goal: "g" } },
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        await req.text();
        started.push("call");
        await Bun.sleep(300);
        return Response.json({ choices: [{ message: { content: '{"done":true,"summary":"ok"}' } }] });
      },
    });
    const model = createOpenAICompatibleModel({ baseUrl: `http://127.0.0.1:${server.port}/v1`, model: "m" });
    const h = harness({ createBrowser: fileBrowser({}), model, env: {} });
    try {
      const open = async (scope: string) =>
        JSON.parse(
          (
            (await h.handler.handle(
              {
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: "browser_open", arguments: { url: "https://a.test/", allow: ["*"] } },
              },
              scope,
            )) as Reply
          ).result?.content?.[0]?.text ?? "{}",
        ).sessionId as string;
      const [sa, sb] = [await open("A"), await open("B")];
      const runA = h.handler.handle(
        { ...tool("A"), params: { name: "browser_agent_run", arguments: { sessionId: sa, goal: "g" } } },
        "A",
      ) as Promise<Reply>;
      const runB = h.handler.handle(
        { ...tool("B"), params: { name: "browser_agent_run", arguments: { sessionId: sb, goal: "g" } } },
        "B",
      ) as Promise<Reply>;
      while (started.length < 2) await Bun.sleep(10);
      await h.handler.handle(
        {
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 7, reason: "a_cancelled" },
        },
        "A",
      );
      const status = async (p: Promise<Reply>) =>
        JSON.parse((await p).result?.content?.[0]?.text ?? "{}").status;
      expect([await status(runA), await status(runB)]).toEqual(["stopped", "completed"]);
    } finally {
      await h.handler.close();
      server.stop(true);
    }
  });
});

test("both absolute output root spellings create nested files and refuse replacements and escapes", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "mcp-alias-")));
  const root = join(base, "real");
  const alias = join(base, "alias");
  const outside = join(base, "outside");
  mkdirSync(root);
  mkdirSync(outside);
  symlinkSync(root, alias);
  symlinkSync(root, join(root, "internal"));
  symlinkSync(outside, join(root, "link"));
  const h = harness({ createBrowser: fileBrowser({}), outputDir: alias });
  try {
    const { sessionId } = h.meta(await h.call("browser_open", { url: "https://a.test/", allow: ["*"] }));
    for (const [index, spelling] of [alias, root].entries()) {
      for (const tool of ["browser_download", "browser_pdf"]) {
        const save = (outPath: string) =>
          h.call(tool, { sessionId, outPath, ...(tool === "browser_download" ? { filename: "a.txt" } : {}) });
        const name = join(String(index), tool, "file");
        const path = join(spelling, name);
        expect(h.meta(await save(path)).path).toBe(join(root, name));
        expect(h.err(await save(path)).code).toBe("out_path_exists");
        expect(readFileSync(path, "utf8")).toBe(
          tool === "browser_download" ? "bytes of a.txt" : "%PDF-1.4 fake",
        );
        for (const link of ["link", "internal"]) {
          expect(h.err(await save(join(spelling, link, "fresh", name))).code).toBe("out_path_outside_root");
        }
      }
    }
    expect(readdirSync(outside)).toEqual([]);
  } finally {
    await h.handler.close();
    rmSync(base, { recursive: true, force: true });
  }
});

const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};
const ping = { jsonrpc: "2.0", id: 7, method: "ping" };
const cancel = {
  jsonrpc: "2.0",
  method: "notifications/cancelled",
  params: { requestId: 7, reason: "client_cancelled" },
};

async function loopback() {
  const ready = Promise.withResolvers<number>();
  const stop = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  let started = Promise.withResolvers<void>();
  const h = harness({
    createBrowser: fileBrowser({}),
    env: {},
    model: {
      id: "waiting",
      async complete(_messages, signal) {
        if (!signal) throw new Error("missing model cancellation signal");
        signals.push(signal);
        started.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        throw new Error("interrupted");
      },
    },
  });
  const done = serveHttp(
    h.handler,
    { host: "127.0.0.1", port: 0, allowedHosts: [], token: null, onListening: ready.resolve },
    stop.promise,
  );
  const port = await Promise.race([
    ready.promise,
    done.then(() => {
      throw new Error("server stopped before listening");
    }),
  ]);
  const request = (message: unknown, scope?: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: message === null ? "DELETE" : "POST",
      headers: {
        "content-type": "application/json",
        ...(scope !== undefined ? { "Mcp-Session-Id": scope } : {}),
      },
      body: message === null ? undefined : JSON.stringify(message),
      signal: AbortSignal.timeout(3000),
    });
  const init = async () => {
    const response = await request(initialize);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: 1, result: { protocolVersion: "2025-03-26" } });
    const id = response.headers.get("Mcp-Session-Id");
    if (!id) throw new Error("initialize returned no session");
    return id;
  };
  const run = async (scope: string) => {
    const tool = (id: number, name: string, args: unknown) =>
      request({ jsonrpc: "2.0", method: "tools/call", id, params: { name, arguments: args } }, scope);
    const open = await tool(2, "browser_open", { url: "https://a.test/", allow: ["*"] });
    const { sessionId } = h.meta((await open.json()) as Reply);
    started = Promise.withResolvers<void>();
    const result = tool(7, "browser_agent_run", { sessionId, goal: "wait" }).then(async (r) =>
      h.meta((await r.json()) as Reply),
    );
    const settled = result.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    await Promise.race([
      started.promise,
      settled.then(() => {
        throw new Error("agent exited before model call");
      }),
    ]);
    return { result, settled };
  };
  const shutdown = async () => {
    stop.resolve();
    await done;
  };
  return {
    request,
    init,
    run,
    signals,
    shutdown,
    close: async () => {
      await shutdown();
      await h.handler.close();
    },
  };
}

test("HTTP issues a session only for successful initialization and refuses missing, stale and unknown IDs", async () => {
  const server = await loopback();
  let id: string;
  try {
    const { request } = server;
    for (const message of [
      { ...initialize, jsonrpc: "1.0" },
      { ...initialize, id: null },
      { jsonrpc: "2.0", method: "initialize" },
      [initialize, ping],
    ]) {
      const invalid = await request(message);
      expect(invalid.headers.has("Mcp-Session-Id")).toBe(false);
      expect(invalid.status).toBe(400);
    }
    expect((await request(ping, "unknown")).status).toBe(404);
    expect((await request({ ...ping, method: "tools/call" })).status).toBe(400);
    expect((await request(cancel)).status).toBe(400);
    expect((await request(null)).status).toBe(400);
    id = await server.init();
    expect((await request(initialize, id)).status).toBe(400);
    expect((await request(ping, id)).status).toBe(200);
    expect((await request(null, id)).status).toBe(204);
    expect((await request(ping, id)).status).toBe(404);
    expect((await request(null, id)).status).toBe(404);
    id = await server.init();
  } finally {
    await server.close();
  }
  const restarted = await loopback();
  try {
    expect((await restarted.request(ping, id)).status).toBe(404);
  } finally {
    await restarted.close();
  }
});

test("HTTP rejects duplicate active IDs and cancels the two clients' id 7 independently", async () => {
  const server = await loopback();
  try {
    const [a, b] = await Promise.all([server.init(), server.init()]);
    expect(a).not.toBe(b);
    const first = await server.run(a);
    const second = await server.run(b);
    const duplicate = await server.request(
      { ...ping, method: "tools/call", params: { name: "browser_sessions", arguments: {} } },
      a,
    );
    expect(await duplicate.json()).toMatchObject({ id: 7, error: { code: -32600 } });
    expect((await server.request(cancel, a)).status).toBe(202);
    expect(await first.result).toMatchObject({ status: "stopped", error: { message: "client_cancelled" } });
    expect(server.signals.map((s) => s.aborted)).toEqual([true, false]);
    expect(await (await server.request(ping, a)).json()).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect((await server.request(cancel, b)).status).toBe(202);
    expect(await second.result).toMatchObject({ status: "stopped", error: { message: "client_cancelled" } });
  } finally {
    await server.close();
  }
});

test("HTTP DELETE aborts only its scope and transport shutdown aborts outstanding work", async () => {
  const server = await loopback();
  try {
    const [a, b] = await Promise.all([server.init(), server.init()]);
    const first = await server.run(a);
    const second = await server.run(b);
    expect((await server.request(null, a)).status).toBe(204);
    expect(await first.result).toMatchObject({ status: "stopped", error: { message: "session_closed" } });
    expect(server.signals.map((s) => s.aborted)).toEqual([true, false]);
    expect((await server.request(cancel, a)).status).toBe(404);
    await server.shutdown();
    expect(server.signals.map((s) => s.aborted)).toEqual([true, true]);
    await second.settled;
  } finally {
    await server.close();
  }
});

test("HTTP keeps an idle client for as long as a session can last, and a running request for longer", async () => {
  const server = await loopback();
  try {
    const idle = await server.init();
    const active = await server.init();
    const run = await server.run(active);
    const start = Date.now();
    // A review can keep a session a little longer than a day.
    setSystemTime(new Date(start + 24 * 60 * 60_000 + 30_000));
    expect((await server.request(ping, idle)).status).toBe(200);
    setSystemTime(new Date(start + 49 * 60 * 60_000));
    expect((await server.request(ping, idle)).status).toBe(404);
    expect((await server.request(cancel, active)).status).toBe(202);
    expect(await run.result).toMatchObject({ status: "stopped" });
  } finally {
    setSystemTime();
    await server.close();
  }
});
