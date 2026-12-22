// SPDX-License-Identifier: Apache-2.0
// Downloads, streamed uploads and Page.printToPDF against one real daemon + Chrome, driven from other
// processes (CLI, MCP) and a remote SDK client. Leases run one at a time, so one Chrome is alive at once.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type * as Contracts from "@belljar/contracts";
import { createBrowser } from "@belljar/sdk";

const API_KEY = "belljar_sk_files_and_pdf_acceptance_0123456789";
const PROXY_VARS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY", "all_proxy"];
const CLI_ENTRY = resolve(import.meta.dir, "../../packages/cli/src/cli.ts");
const REPORT_V1 = "report version one\n";
const REPORT_V2 = "report version two, a different body\n";
const FIXTURE_PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n",
);
const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
const EXPECTED = new Map([
  ["report.txt", new Set([sha(REPORT_V1), sha(REPORT_V2)])],
  ["doc.pdf", new Set([sha(FIXTURE_PDF)])],
]);

const PAGES: Record<string, string> = {
  "/": `<title>Files</title>
    <a id="v1" href="/report/v1" download="report.txt">Report v1</a>
    <a id="v2" href="/report/v2" download="report.txt">Report v2</a>
    <a id="pdf" href="/doc.pdf">Document</a>`,
  "/form": `<title>Upload</title><input id="f" type="file" aria-label="File" />
    <button id="send" type="button">Send</button><p id="status">idle</p>
    <script>document.getElementById("send").addEventListener("click", async () => {
      const file = document.getElementById("f").files[0];
      const res = await fetch("/receive?name=" + encodeURIComponent(file.name), { method: "POST", body: file });
      document.getElementById("status").textContent = await res.text();
    });</script>`,
  "/pages": `<title>Three pages</title><style>.p { break-after: page; } p { font: 24px serif; }</style>
    <div class="p"><p>Page one</p></div><div class="p"><p>Page two</p></div><div><p>Page three</p></div>`,
};

function cleanEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_PROXY: "127.0.0.1,localhost", ...extra };
  for (const key of PROXY_VARS) delete env[key];
  return env;
}

async function spawnDaemon(workDir: string): Promise<{ origin: string; stop(): Promise<void> }> {
  const keyFile = join(workDir, "api.key");
  const locatorFile = join(workDir, "locator.json");
  writeFileSync(keyFile, `${API_KEY}\n`, { mode: 0o600 });
  const proc: ChildProcess = spawn(
    process.execPath,
    [
      resolve(import.meta.dir, "../../packages/daemon/src/main.ts"),
      ...["--node-id", "files-node", "--host", "127.0.0.1", "--port", "0", "--backend", "local"],
      ...["--max-concurrent", "1", "--warm-pool", "0", "--allow-loopback-egress"],
      ...["--api-key-file", keyFile, "--locator-file", locatorFile],
      ...["--journal-db", join(workDir, "journal.sqlite")],
    ],
    { stdio: ["ignore", "ignore", "pipe"], env: cleanEnv({ HOME: join(workDir, "home") }) },
  );
  let stderr = "";
  proc.stderr?.on("data", (d: Buffer) => {
    stderr += d.toString("utf8");
  });
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  const stop = async () => {
    if (proc.exitCode !== null) return;
    proc.kill("SIGTERM");
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5_000))]);
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await exited;
  };
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const { url } = JSON.parse(readFileSync(locatorFile, "utf8")) as { url?: string };
      if (url && (await fetch(`${url}/v1/health`).catch(() => null))?.ok) return { origin: url, stop };
    } catch {
      // daemon still starting
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  await stop();
  throw new Error(`daemon failed to start: ${stderr}`);
}

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, label: string): Promise<T> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${label}: ${JSON.stringify(value)}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Every listed download must carry the sha of a fixture body served under its suggested filename. */
function checkListing(downloads: readonly Contracts.LeaseDownloadEntry[]): void {
  expect(downloads.map((d) => d.suggestedFilename).sort()).toEqual(["doc.pdf", "report.txt", "report.txt"]);
  const reports = downloads.filter((d) => d.suggestedFilename === "report.txt").map((d) => d.sha256);
  expect(new Set(reports)).toEqual(EXPECTED.get("report.txt") as Set<string>);
  expect(new Set(downloads.map((d) => d.filename)).size).toBe(3);
  for (const d of downloads) expect(EXPECTED.get(d.suggestedFilename ?? "")?.has(d.sha256)).toBe(true);
}

const isThreePagePdf = (bytes: Uint8Array) =>
  Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-";

describe("downloads, uploads and PDF across SDK, CLI and MCP (real daemon + Chrome)", () => {
  let fixture: http.Server;
  let origin = "";
  let workDir = "";
  let daemon: { origin: string; stop(): Promise<void> };
  const received = new Map<string, string>();

  beforeAll(async () => {
    fixture = http.createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://x");
      if (url.pathname.startsWith("/report/")) {
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end(url.pathname.endsWith("v1") ? REPORT_V1 : REPORT_V2);
        return;
      }
      if (url.pathname === "/doc.pdf") {
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="doc.pdf"',
        });
        res.end(FIXTURE_PDF);
        return;
      }
      if (url.pathname === "/receive" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          const digest = sha(Buffer.concat(chunks));
          received.set(url.searchParams.get("name") ?? "", digest);
          res.writeHead(200, { "content-type": "text/plain" });
          res.end(`received ${digest}`);
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(`<!doctype html><html><body>${PAGES[url.pathname] ?? PAGES["/"]}</body></html>`);
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    origin = `http://127.0.0.1:${(fixture.address() as net.AddressInfo).port}`;
    workDir = mkdtempSync(join(tmpdir(), "belljar-files-pdf-"));
    mkdirSync(join(workDir, "home"), { recursive: true });
    daemon = await spawnDaemon(workDir);
  }, 30_000);

  afterAll(async () => {
    await daemon?.stop();
    await new Promise<void>((r) => fixture?.close(() => r()));
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  }, 30_000);

  test("SDK remote: same-name downloads, a PDF download, an upload into <input type=file>, and printToPDF", async () => {
    const browser = createBrowser({ endpoint: daemon.origin, apiKey: API_KEY });
    try {
      const session = await browser.open({ allow: [origin], ttlMs: 120_000 });
      await session.goto(`${origin}/`);
      for (const target of ["#v1", "#v2", "#pdf"]) await session.act({ op: "click", target });
      const downloads = await until(
        () => session.listDownloads(),
        (d) => d.length === 3,
        "three downloads",
      );
      checkListing(downloads);
      for (const d of downloads) {
        const file = await session.downloadFile(d.filename);
        expect([file.bytes, file.sha256, sha(file.data ?? new Uint8Array())]).toEqual([
          d.bytes,
          d.sha256,
          d.sha256,
        ]);
      }
      const ambiguous = await session.downloadFile("report.txt").catch((e: { reason?: string }) => e);
      expect((ambiguous as { reason?: string }).reason).toBe("download_ambiguous");
      const saved = await session.downloadFile("doc.pdf", join(workDir, "sdk-doc.pdf"));
      expect(sha(readFileSync(join(workDir, "sdk-doc.pdf")))).toBe(sha(FIXTURE_PDF));
      expect(saved.sha256).toBe(sha(FIXTURE_PDF));

      const payload = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7 + 3) % 256));
      const staged = await session.uploadFile("sdk-upload.bin", payload);
      expect([staged.bytes, staged.sha256]).toEqual([payload.byteLength, sha(payload)]);
      await session.goto(`${origin}/form`);
      await session.act({ op: "upload", target: "#f", files: [staged.path] }, { throwOnRefusal: true });
      await session.act({ op: "click", target: "#send" });
      await until(
        async () => received.get("sdk-upload.bin"),
        (v) => v !== undefined,
        "sdk upload",
      );
      expect(received.get("sdk-upload.bin")).toBe(sha(payload));

      await session.goto(`${origin}/pages`);
      const pdf = await session.pdf();
      expect([isThreePagePdf(pdf.data), pdf.pageCount, pdf.mimeType, pdf.sha256]).toEqual([
        true,
        3,
        "application/pdf",
        sha(pdf.data),
      ]);
      await session.close();
    } finally {
      await browser.close();
    }
  }, 120_000);

  test.each([
    ["Browser", false],
    ["Page", false],
    ["Page", true],
  ] as const)(
    "a driver's plain `allow` via %s.setDownloadBehavior (own context: %p) cannot make a second report.txt overwrite the first",
    async (domain, reusePrincipalSlot) => {
      const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
      try {
        const session = await browser.open({ allow: [origin], enableDownloads: true, reusePrincipalSlot });
        const ep = await session.openCdpEndpoint({ compatibility: "playwright" });
        const ws = new WebSocket(ep.wsEndpoint, { headers: { ...ep.headers } } as unknown as string[]);
        await once(ws as unknown as EventTarget, "open");
        const reply = new Promise<string>((r) => ws.addEventListener("message", (e) => r(String(e.data))));
        // Puppeteer's default: save under the suggested name in its own path (clamped into the lease dir).
        const params = { behavior: "allow", downloadPath: join(workDir, "driver"), eventsEnabled: true };
        ws.send(JSON.stringify({ id: 1, method: `${domain}.setDownloadBehavior`, params }));
        expect(JSON.parse(await reply)).not.toHaveProperty("error");
        ws.close();
        await ep.close();
        // A driver write leaves automation fenced until a reviewed take-back; with none, there is nothing to resume.
        await session
          .handoff()
          .resume(undefined, { reviewed: true })
          .catch((e: { reason?: string }) => expect(e.reason).toBe("controller_busy"));
        await session.goto(`${origin}/`);
        await session.act({ op: "click", target: "#v1" });
        await session.waitForDownload(10_000);
        await session.act({ op: "click", target: "#v2" });
        const listed = await until(
          () => session.listDownloads(),
          (d) => d.length === 2,
          "two same-name files on disk",
        );
        expect(new Set(listed.map((d) => d.sha256))).toEqual(EXPECTED.get("report.txt") as Set<string>);
        expect(new Set(session.downloads().map((r) => r.sha256))).toEqual(
          EXPECTED.get("report.txt") as Set<string>,
        );
        await session.close();
      } finally {
        await browser.close();
      }
    },
    60_000,
  );

  test("CLI browse downloads/download/upload/pdf from a separate process", async () => {
    const runtimeDir = mkdtempSync(join(workDir, "cli-"));
    const env = cleanEnv({ BELLJAR_RUNTIME_DIR: runtimeDir, HOME: join(workDir, "home") });
    const cli = async (args: string[]) => {
      const child = spawn(process.execPath, [CLI_ENTRY, "browse", ...args, "--session", "files", "--json"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (d: Buffer) => {
        stdout += d.toString("utf8");
      });
      child.stderr?.on("data", (d: Buffer) => {
        stderr += d.toString("utf8");
      });
      const [status] = (await once(child, "exit")) as [number | null];
      const json = JSON.parse(stdout.trim() || "{}") as Record<string, unknown>;
      expect(status, `${args.join(" ")}: ${stdout} ${stderr}`).toBe(0);
      return json;
    };
    const keyFile = join(workDir, "api.key");
    await cli([
      "open",
      `${origin}/`,
      "--endpoint",
      daemon.origin,
      "--api-key-file",
      keyFile,
      "--allow",
      origin,
    ]);
    for (const target of ["#v1", "#v2", "#pdf"]) await cli(["click", target]);
    const listed = await until(
      async () => (await cli(["downloads"])).downloads as Contracts.LeaseDownloadEntry[],
      (d) => d.length === 3,
      "cli downloads",
    );
    checkListing(listed);
    for (const d of listed) {
      const out = join(workDir, `cli-${d.filename}`);
      const got = (await cli(["download", d.filename, "--out", out])).download as {
        sha256: string;
        path: string;
      };
      expect([got.path, got.sha256, sha(readFileSync(out))]).toEqual([out, d.sha256, d.sha256]);
    }

    const local = join(workDir, "cli-upload.txt");
    writeFileSync(local, "uploaded from the CLI\n".repeat(1000));
    const upload = (await cli(["upload", local])).upload as Contracts.LeaseUploadReceipt;
    expect(upload.sha256).toBe(sha(readFileSync(local)));
    await cli(["goto", `${origin}/form`]);
    await cli(["act", JSON.stringify({ op: "upload", target: "#f", files: [upload.path] })]);
    await cli(["click", "#send"]);
    await until(
      async () => received.get("cli-upload.txt"),
      (v) => v !== undefined,
      "cli upload",
    );
    expect(received.get("cli-upload.txt")).toBe(sha(readFileSync(local)));

    await cli(["goto", `${origin}/pages`]);
    const out = join(workDir, "cli-pages.pdf");
    const pdf = (await cli(["pdf", "--out", out])).pdf as Contracts.PdfResult & { path: string };
    expect([pdf.pageCount, pdf.path, isThreePagePdf(readFileSync(out)), sha(readFileSync(out))]).toEqual([
      3,
      out,
      true,
      pdf.sha256,
    ]);
    await cli(["close", "--api-key-file", keyFile]);
  }, 180_000);

  test("MCP browser_downloads/download/upload/pdf over stdio against the daemon", async () => {
    const mcpOut = realpathSync(mkdtempSync(join(workDir, "mcp-out-")));
    const child = spawn(
      process.execPath,
      [
        CLI_ENTRY,
        "mcp",
        "--endpoint",
        daemon.origin,
        "--allow",
        origin,
        "--allow-loopback-egress",
        "--output-dir",
        mcpOut,
      ],
      {
        env: cleanEnv({ BELLJAR_API_KEY_FILE: join(workDir, "api.key"), HOME: join(workDir, "home") }),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let stderr = "";
    child.stderr?.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const pending = new Map<number, (msg: { result?: unknown; error?: unknown }) => void>();
    createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
      const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: unknown };
      if (typeof msg.id === "number") pending.get(msg.id)?.(msg);
    });
    let nextId = 0;
    const rpc = (method: string, params: unknown) =>
      new Promise<{ result?: unknown; error?: unknown }>((r) => {
        const id = ++nextId;
        pending.set(id, r);
        child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await rpc("tools/call", { name, arguments: args });
      const result = reply.result as { content: Array<{ text?: string }>; isError?: boolean };
      expect(result.isError ?? false, `${name}: ${result.content[0]?.text} ${stderr}`).toBe(false);
      return JSON.parse(result.content[0]?.text ?? "{}") as Record<string, unknown>;
    };
    try {
      await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t" } });
      const opened = await call("browser_open", { url: `${origin}/` });
      const sessionId = String(opened.sessionId);
      const steps = ["#v1", "#v2", "#pdf"].map((target) => ({ op: "click", target }));
      await call("browser_act", { sessionId, steps });
      const downloads = await until(
        async () =>
          (await call("browser_downloads", { sessionId })).downloads as Contracts.LeaseDownloadEntry[],
        (d) => d.length === 3,
        "mcp downloads",
      );
      checkListing(downloads);
      for (const d of downloads) {
        const outPath = join(mcpOut, `mcp-${d.filename}`);
        const got = await call("browser_download", { sessionId, filename: d.filename, outPath });
        expect([got.path, got.sha256, sha(readFileSync(outPath))]).toEqual([outPath, d.sha256, d.sha256]);
      }

      const payload = Buffer.from("staged through MCP\n".repeat(500));
      const staged = await call("browser_upload", {
        sessionId,
        filename: "mcp-upload.txt",
        contentBase64: payload.toString("base64"),
      });
      expect(staged.sha256).toBe(sha(payload));
      await call("browser_act", {
        sessionId,
        gotoUrl: `${origin}/form`,
        steps: [
          { op: "upload", target: "#f", files: [staged.path] },
          { op: "click", target: "#send" },
        ],
      });
      await until(
        async () => received.get("mcp-upload.txt"),
        (v) => v !== undefined,
        "mcp upload",
      );
      expect(received.get("mcp-upload.txt")).toBe(sha(payload));

      await call("browser_act", { sessionId, gotoUrl: `${origin}/pages` });
      const outPath = join(mcpOut, "mcp-pages.pdf");
      const pdf = await call("browser_pdf", { sessionId, outPath });
      // Outside the output dir is refused, and an existing file is never replaced.
      const refused = await rpc("tools/call", {
        name: "browser_pdf",
        arguments: { sessionId, outPath: join(workDir, "outside.pdf") },
      });
      expect(JSON.stringify(refused.result)).toContain("out_path_outside_root");
      const again = await rpc("tools/call", { name: "browser_pdf", arguments: { sessionId, outPath } });
      expect(JSON.stringify(again.result)).toContain("out_path_exists");
      expect([pdf.pageCount, isThreePagePdf(readFileSync(outPath)), sha(readFileSync(outPath))]).toEqual([
        3,
        true,
        pdf.sha256,
      ]);
      await call("browser_close", { sessionId });
    } finally {
      child.stdin?.end();
      child.kill("SIGTERM");
      if (child.exitCode === null) await once(child, "exit");
    }
  }, 180_000);
});
