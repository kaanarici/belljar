// SPDX-License-Identifier: Apache-2.0
// Probes every declared session feature against real Chrome so `capabilities()` cannot drift from behavior.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { describeSessionCapabilities } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { EncryptedProfileStore, generateProfileMasterKey } from "@belljar/runtime";
import {
  type BelljarBrowser,
  type BrowserSession,
  createBrowser,
  SESSION_FEATURES,
  type SessionFeature,
} from "../src/index.ts";
import { type SpawnedDaemon, spawnTestDaemon } from "./test-daemon.ts";

const PAGES: Record<string, string> = {
  "/": `<title>Home</title><input id="name" aria-label="Name" /><button id="go" type="button">Go</button>
    <input id="file" type="file" aria-label="File" />`,
  "/dialog": `<title>Dialog</title><script>setTimeout(() => alert("hi"), 20)</script>`,
  "/dl": `<title>Download</title><a id="dl" href="/report.txt" download>Get report</a>`,
};
const REPORT = "capabilities report\n";

interface Fixture {
  origin: string;
  browser: BelljarBrowser;
  uploadFile: string;
  store: EncryptedProfileStore;
}

/** Bridge endpoints are page-scoped: send one CDP command and return its reply. */
async function cdpSend(
  ep: { wsEndpoint: string; headers: Readonly<Record<string, string>> },
  method: string,
) {
  const ws = new WebSocket(ep.wsEndpoint, { headers: { ...ep.headers } } as unknown as string[]);
  await once(ws as unknown as EventTarget, "open");
  try {
    const reply = new Promise<{ error?: { message: string } }>((resolve) => {
      ws.addEventListener("message", (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id === 1) resolve(msg);
      });
    });
    ws.send(JSON.stringify({ id: 1, method, params: {} }));
    const msg = await reply;
    if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
  } finally {
    ws.close();
  }
}

async function until(check: () => boolean | Promise<boolean>, label: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`${label} never happened`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Each probe resolves only when the feature really works on `s`; any throw counts as unsupported. */
const PROBES: Record<SessionFeature, (s: BrowserSession, fx: Fixture) => Promise<unknown>> = {
  watch: async (s) => {
    for await (const ev of s.watch({ maxEvents: 1, pollIntervalMs: 50 })) return ev;
    throw new Error("watch yielded nothing");
  },
  traceRecording: (s) => s.startTraceRecording().stop(),
  screencastRecording: async (s) => {
    await s.startRecording({ maxFrames: 2 });
    return s.stopRecording();
  },
  downloads: async (s, fx) => {
    // Local sessions opt in; the daemon routes every owner action's downloads into the lease directory.
    if (s.capabilities().transport === "local" && !(await s.enableDownloads()))
      throw new Error("no download dir");
    await s.goto(`${fx.origin}/dl`);
    await s.act({ op: "click", target: "#dl" }, { throwOnRefusal: true });
    await until(async () => (await s.listDownloads()).length > 0, "download listing");
    const [entry] = await s.listDownloads();
    const file = await s.downloadFile(entry?.filename ?? "");
    if (Buffer.from(file.data ?? []).toString() !== REPORT) throw new Error("download bytes differ");
  },
  uploads: async (s, fx) => {
    const staged = await s.uploadFile("note.txt", Buffer.from("hello"));
    await s.goto(`${fx.origin}/`);
    return s.act({ op: "upload", target: "#file", files: [staged.path] }, { throwOnRefusal: true });
  },
  pdf: async (s, fx) => {
    await s.goto(`${fx.origin}/`).catch(() => {});
    const pdf = await s.pdf();
    if (Buffer.from(pdf.data.subarray(0, 5)).toString() !== "%PDF-" || pdf.pageCount !== 1) {
      throw new Error(`bad pdf: ${pdf.pageCount} pages`);
    }
  },
  dialogs: async (s, fx) => {
    await s.goto(`${fx.origin}/dialog`);
    await until(async () => (await s.dialogs()).length > 0, "dialog capture");
  },
  cookies: async (s, fx) => {
    await s.goto(`${fx.origin}/`).catch(() => {});
    return s.cookieHeader(`${fx.origin}/`);
  },
  rawCdp: async (s) => {
    const ep = await s.openCdpEndpoint({ role: "observer" });
    try {
      await cdpSend(ep, "Page.getFrameTree");
    } finally {
      await ep.close();
    }
  },
  playwrightMode: async (s) => {
    const ep = await s.openCdpEndpoint({ compatibility: "playwright" });
    try {
      await cdpSend(ep, "Runtime.enable");
    } finally {
      await ep.close();
    }
  },
  liveView: async (s) => {
    const view = await s.openLiveView();
    await view.close();
  },
  handoff: async (s) => {
    await s.handoff().pause("manual");
    await s.handoff().resume();
  },
  profiles: async (s, fx) => {
    await s.goto(`${fx.origin}/`).catch(() => {});
    return s.saveProfile(fx.store, { profileId: `p-${s.lease.leaseId}` });
  },
  tabs: async (s) => {
    const tab = await s.newTab();
    await s.closeTab(tab.targetId);
  },
  fork: async (s, fx) => {
    await s.goto(`${fx.origin}/`).catch(() => {});
    if (!(await s.handoff().exportState()).cookies.length) throw new Error("parent has no state to fork");
    const clones = await s.fork(1);
    await Promise.all(clones.map((c) => c.close()));
  },
  humanize: async (s, fx) => {
    await s.goto(`${fx.origin}/`);
    return s.act({ op: "click", target: "#go" }, { humanize: { speed: 4 }, throwOnRefusal: true });
  },
  requestHook: async (s) => {
    const off = s.use({ onRequest: () => undefined });
    try {
      await s.whenHooksReady();
    } finally {
      off();
    }
  },
  secrets: async (s, fx) => {
    const name = `pw_${s.lease.leaseId.slice(0, 8)}`;
    await s.registerSecret(name, "s3cret-value", { allowedOrigins: [fx.origin] });
    await s.goto(`${fx.origin}/`);
    return s.fillSecret("#name", name, { throwOnRefusal: true });
  },
};

/**
 * Local provider whose sessions get a restricted control (`observer` role or `read` capability). The lease is
 * first driven to the fixture by its owner control, so the restricted session starts on a page with cookies.
 */
function restrictedProvider(origin: string, role: Contracts.ControlRole): Contracts.LeaseProvider {
  const local = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 4 });
  return {
    acquire: (...a) => local.acquire(...a),
    ready: (...a) => local.ready(...a),
    end: (...a) => local.end(...a),
    issueControlToken: (...a) => local.issueControlToken(...a),
    revokeControlToken: (...a) => local.revokeControlToken(...a),
    async openControl(lease, capability, options) {
      // Only the session's own control is restricted; endpoint controls (explicit role) pass through.
      if (options?.role) return local.openControl(lease, capability, options);
      const owner = await local.openControl(lease, "full", options);
      await owner.navigate(`${origin}/`);
      await owner.close();
      const token = local.issueControlToken(lease.leaseId, lease.generation, { role, capability: "read" });
      return local.openControl(lease, "read", { token: token.token, role });
    },
    close: () => local.close(),
  } as Contracts.LeaseProvider & { close(): Promise<void> };
}

describe("session capabilities match real behavior (real Chrome)", () => {
  let server: http.Server;
  let origin = "";
  let workDir = "";
  let daemon: SpawnedDaemon;
  const apiKey = "belljar_sk_capabilities_conformance_0123456789";
  const browsers: BelljarBrowser[] = [];
  const providers: Array<{ close(): Promise<void> }> = [];

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "belljar-caps-"));
    server = http.createServer((req, res) => {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/report.txt") {
        res.writeHead(200, {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="report.txt"',
        });
        res.end(REPORT);
        return;
      }
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("set-cookie", "sid=abc123; Path=/");
      res.end(`<!doctype html><html><body>${PAGES[path] ?? PAGES["/"]}</body></html>`);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
    daemon = await spawnTestDaemon(apiKey, workDir);
  });

  afterAll(async () => {
    await Promise.allSettled(browsers.map((b) => b.close()));
    await Promise.allSettled(providers.map((p) => p.close()));
    await daemon?.stop();
    await new Promise((r) => server.close(r));
    rmSync(workDir, { recursive: true, force: true });
  });

  const uploadRoot = () => {
    const dir = mkdtempSync(join(workDir, "up-"));
    writeFileSync(join(dir, "note.txt"), "hello");
    return dir;
  };

  const modes: Array<{
    name: string;
    browser: () => BelljarBrowser;
    open?: Parameters<BelljarBrowser["open"]>[0];
    expectMode: Partial<Contracts.SessionCapabilities>;
  }> = [
    {
      name: "local owner",
      browser: () => createBrowser({ warmPoolSize: 0, maxConcurrent: 4 }),
      expectMode: { transport: "local", role: "owner", capability: "full", readOnly: false },
    },
    {
      name: "local read-only egress",
      browser: () => createBrowser({ warmPoolSize: 0, maxConcurrent: 4 }),
      open: { egressPolicy: { readOnly: true } },
      expectMode: { transport: "local", role: "owner", readOnly: true },
    },
    {
      name: "local interact capability",
      browser: () => createBrowser({ warmPoolSize: 0, maxConcurrent: 4 }),
      open: { capability: "interact" },
      expectMode: { transport: "local", role: "owner", capability: "interact" },
    },
    {
      name: "local custom provider without a shared secret vault",
      browser: () => {
        const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 4 });
        providers.push(provider);
        return createBrowser({ provider });
      },
      expectMode: { transport: "local", role: "owner", capability: "full" },
    },
    {
      name: "local read capability",
      browser: () => {
        const provider = restrictedProvider(origin, "owner");
        providers.push(provider as unknown as { close(): Promise<void> });
        return createBrowser({ provider });
      },
      expectMode: { transport: "local", role: "owner", capability: "read" },
    },
    {
      name: "local observer",
      browser: () => {
        const provider = restrictedProvider(origin, "observer");
        providers.push(provider as unknown as { close(): Promise<void> });
        return createBrowser({ provider });
      },
      expectMode: { transport: "local", role: "observer", capability: "read" },
    },
    {
      name: "remote owner",
      browser: () => createBrowser({ endpoint: daemon.origin, apiKey }),
      expectMode: { transport: "remote", role: "owner", capability: "full" },
    },
    {
      name: "remote interact capability",
      browser: () => createBrowser({ endpoint: daemon.origin, apiKey }),
      open: { capability: "interact" },
      expectMode: { transport: "remote", capability: "interact" },
    },
    {
      name: "remote read capability",
      browser: () => createBrowser({ endpoint: daemon.origin, apiKey }),
      open: { capability: "read" },
      expectMode: { transport: "remote", capability: "read" },
    },
  ];

  for (const mode of modes) {
    test(`${mode.name}: every feature's declared support matches a live probe`, async () => {
      const browser = mode.browser();
      browsers.push(browser);
      const fx: Fixture = {
        origin,
        browser,
        uploadFile: "",
        store: new EncryptedProfileStore({ masterKey: generateProfileMasterKey() }),
      };
      const mismatches: string[] = [];
      const working = new Set<SessionFeature>();
      let declaredCaps: Contracts.SessionCapabilities | undefined;
      for (const feature of SESSION_FEATURES) {
        const root = uploadRoot();
        fx.uploadFile = join(root, "note.txt");
        const remote = mode.expectMode.transport === "remote";
        const session = await browser.open({
          allow: [origin],
          ...(remote ? {} : { principalId: "caps", uploadRoots: [root] }),
          ...mode.open,
        });
        try {
          const caps = session.capabilities();
          declaredCaps = caps;
          expect(caps).toMatchObject(mode.expectMode);
          const declared = caps.features[feature];
          const probe = await Promise.resolve()
            .then(() => PROBES[feature](session, fx))
            .then(
              () => "ok",
              (e: unknown) => (e instanceof Error ? e.message : String(e)),
            );
          if (probe === "ok") working.add(feature);
          if (declared.supported !== (probe === "ok")) {
            mismatches.push(
              `${feature}: declared ${declared.supported ? "supported" : `unsupported (${declared.reason})`}, probe ${probe === "ok" ? "succeeded" : `failed: ${probe}`}`,
            );
          }
        } finally {
          await session.close().catch(() => {});
        }
      }
      expect(mismatches).toEqual([]);
      // CLI and MCP narrow the same rules to what their commands and tools invoke, never past the SDK.
      if (!declaredCaps) throw new Error("no session reported capabilities");
      for (const surface of ["cli", "mcp"] as const) {
        const secretTripwire =
          declaredCaps.features.secrets.supported ||
          declaredCaps.features.secrets.reason !== "secret_tripwire_unwired";
        const narrowed = describeSessionCapabilities({ ...declaredCaps, secretTripwire, surface });
        const overclaimed = SESSION_FEATURES.filter((f) => narrowed.features[f].supported && !working.has(f));
        expect(`${surface}: ${overclaimed.join(",")}`).toBe(`${surface}: `);
      }
    }, 240_000);
  }
});
