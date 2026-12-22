// SPDX-License-Identifier: Apache-2.0
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type net from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Readable, Writable } from "node:stream";
import { runCli } from "@belljar/cli";
import {
  type ControlAttachReply,
  type CreateReply,
  formatGenerationEtag,
  type LeaseStatus,
  type OpReply,
} from "@belljar/contracts";
import { startDaemon } from "@belljar/daemon";
import {
  createPipeTransport,
  inspectChromeBinary,
  isProcessGroupAlive,
  LocalLeaseProvider,
  QuietCdpClient,
  signalProcessGroup,
} from "@belljar/engine";
import { EncryptedProfileStore, FileProfileStorage } from "@belljar/sdk";

const API_KEY = "belljar_sk_n6_profile_import_0123456789";
const CAP_KEY = "belljar_cap_n6_profile_import_0123456789";

function hashDirectoryTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      const st = statSync(full);
      const rel = relative(root, full);
      if (st.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(full);
      } else if (st.isFile()) {
        out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
      }
    }
  };
  walk(root);
  return out;
}

async function seedMockChromeProfile(
  chromePath: string,
  userDataDir: string,
  fakeHome: string,
  urls: readonly string[],
  hostRules?: string,
): Promise<void> {
  // On Linux, Chrome persists session cookies (is_persistent=0) to Default/Cookies only when
  // restore_on_startup=1 ("Continue where you left off"); drive navigation via CDP + Browser.close
  // rather than --dump-dom, which hangs on Linux when session restore is enabled.
  const defDir = join(userDataDir, "Default");
  mkdirSync(defDir, { recursive: true });
  const prefsPath = join(defDir, "Preferences");
  if (!existsSync(prefsPath)) {
    writeFileSync(prefsPath, JSON.stringify({ session: { restore_on_startup: 1 } }));
  }
  const keychainFlags =
    process.platform === "darwin"
      ? ["--use-mock-keychain"]
      : process.platform === "linux"
        ? ["--password-store=basic"]
        : [];
  const child = spawn(
    chromePath,
    [
      "--headless=new",
      "--remote-debugging-pipe",
      ...keychainFlags,
      `--user-data-dir=${userDataDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-sync",
      "--disable-background-networking",
      ...(hostRules ? [`--host-resolver-rules=${hostRules}`] : []),
      "about:blank",
    ],
    {
      env: { ...process.env, HOME: fakeHome },
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      detached: true,
    },
  );
  const writePipe = child.stdio[3] as Writable | null;
  const readPipe = child.stdio[4] as Readable | null;
  const pid = child.pid;
  let stderrTail = "";
  child.stderr?.on("data", (d: Buffer | string) => {
    stderrTail = `${stderrTail}${typeof d === "string" ? d : d.toString("utf8")}`.slice(-2048);
  });
  child.stderr?.resume();
  const exited = once(child, "exit").then(
    ([code]) => (typeof code === "number" ? code : null),
    () => null,
  );
  if (!writePipe || !readPipe || pid === undefined) {
    if (pid !== undefined) signalProcessGroup(pid, "SIGKILL");
    throw new Error(`Chrome seed failed to open CDP pipes (stderr: ${stderrTail.trim()})`);
  }
  const cdp = new QuietCdpClient(createPipeTransport(writePipe, readPipe));
  try {
    const { targetId } = await cdp.send<{ targetId: string }>(
      "Target.createTarget",
      { url: "about:blank" },
      { timeoutMs: 15_000 },
    );
    const { sessionId } = await cdp.send<{ sessionId: string }>(
      "Target.attachToTarget",
      { targetId, flatten: true },
      { timeoutMs: 15_000 },
    );
    await cdp.send("Page.enable", {}, { sessionId, timeoutMs: 15_000 });
    for (const url of urls) {
      let loadTimer: ReturnType<typeof setTimeout> | undefined;
      let offLoad: (() => void) | undefined;
      const loaded = new Promise<void>((resolveLoad, rejectLoad) => {
        offLoad = cdp.on("Page.loadEventFired", (_params, sid) => {
          if (sid === sessionId) {
            offLoad?.();
            resolveLoad();
          }
        });
        loadTimer = setTimeout(() => {
          offLoad?.();
          rejectLoad(new Error(`Timed out waiting for loadEventFired on ${url}`));
        }, 15_000);
      });
      try {
        const nav = await cdp.send<{ errorText?: string }>(
          "Page.navigate",
          { url },
          { sessionId, timeoutMs: 15_000 },
        );
        if (nav.errorText) throw new Error(`Navigation error for ${url}: ${nav.errorText}`);
        await loaded;
      } finally {
        offLoad?.();
        if (loadTimer !== undefined) clearTimeout(loadTimer);
      }
    }
    await cdp.send("Browser.close", {}, { timeoutMs: 10_000 });
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    const code = await Promise.race([
      exited,
      new Promise<"timeout">((resolveExit) => {
        exitTimer = setTimeout(() => resolveExit("timeout"), 10_000);
      }),
    ]);
    if (exitTimer !== undefined) clearTimeout(exitTimer);
    if (code !== 0) {
      throw new Error(
        `Chrome seed exit failed (rc=${String(code)}, stderr=${stderrTail.trim().slice(-400)})`,
      );
    }
  } finally {
    cdp.close();
    writePipe.destroy();
    readPipe.destroy();
    child.stderr?.destroy();
    if (isProcessGroupAlive(pid)) {
      signalProcessGroup(pid, "SIGKILL");
      await exited;
    }
  }
}

async function captureCliJson(
  argv: readonly string[],
): Promise<{ code: number; json: Record<string, unknown> }> {
  const lines: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => lines.push(args.map(String).join(" "));
  try {
    const code = await runCli(argv);
    return { code, json: JSON.parse(lines.join("\n")) as Record<string, unknown> };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

async function openRemoteSession(origin: string, fixtureOrigin: string, idem: string, profileId?: string) {
  const res = await fetch(`${origin}/v1/leases?waitMs=15000`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${API_KEY}`,
      "content-type": "application/json",
      "idempotency-key": idem,
    },
    body: JSON.stringify({
      ttlMs: 60_000,
      egress: { allowLoopbackOrigins: [fixtureOrigin] },
      ...(profileId ? { profileId } : {}),
    }),
  });
  if (res.status !== 201 && res.status !== 202) throw new Error(`create ${res.status}: ${await res.text()}`);
  const created = (await res.json()) as CreateReply;
  let status: LeaseStatus = created.status;
  for (let i = 0; i < 15 && !(status.ready && status.owner); i++) {
    const st = await fetch(
      `${origin}/v1/leases/${encodeURIComponent(created.handle)}?waitMs=2000&include=owner`,
      {
        headers: { authorization: `Bearer ${API_KEY}` },
      },
    );
    status = (await st.json()) as LeaseStatus;
  }
  const owner = status.owner?.token;
  if (!status.ready || !owner) throw new Error(`lease not ready: ${JSON.stringify(status)}`);
  const attachRes = await fetch(`${origin}/v1/leases/${encodeURIComponent(created.handle)}/control`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${owner}`,
      "if-match": formatGenerationEtag(status.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify({ op: "attach", capability: "full" }),
  });
  if (!attachRes.ok) throw new Error(`attach ${attachRes.status}: ${await attachRes.text()}`);
  const session = ((await attachRes.json()) as ControlAttachReply).grant.token;
  return { handle: created.handle, generation: status.generation, session };
}

async function runRemoteOp<T>(
  origin: string,
  lease: { handle: string; generation: number; session: string },
  body: Record<string, unknown>,
): Promise<T> {
  const res = await fetch(`${origin}/v1/leases/${encodeURIComponent(lease.handle)}/ops`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${lease.session}`,
      "if-match": formatGenerationEtag(lease.generation),
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`op ${res.status}: ${await res.text()}`);
  return ((await res.json()) as OpReply & { value: T }).value;
}

describe("profile import end-to-end into remote signed-in session", () => {
  let fixture: http.Server;
  let port: number;
  let chromePath: string;

  beforeAll(async () => {
    chromePath = inspectChromeBinary().executablePath;
    fixture = http.createServer((req, res) => {
      res.setHeader("connection", "close");
      const cookieHeader = req.headers.cookie ?? "";
      if (req.url === "/login-v1") {
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": [
            "sid=signed_in_alice_v1; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax",
            "csrf=ephemeral_csrf_1; Path=/",
          ],
        });
        res.end("<html><body>logged in v1</body></html>");
        return;
      }
      if (req.url === "/login-v2") {
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": [
            "sid=conflicting_bob_v2; Path=/; HttpOnly; Max-Age=3600; SameSite=Lax",
            "theme=dark; Path=/; Max-Age=3600",
          ],
        });
        res.end("<html><body>logged in v2</body></html>");
        return;
      }
      if (req.url === "/other-login") {
        res.writeHead(200, {
          "content-type": "text/html",
          "set-cookie": ["foreign_tok=never_import_me; Path=/; HttpOnly; Max-Age=3600"],
        });
        res.end("<html><body>other app</body></html>");
        return;
      }
      if (req.url === "/me") {
        const signedIn = cookieHeader.includes("sid=signed_in_alice_v1");
        res.writeHead(signedIn ? 200 : 401, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(
          `<!doctype html><html><body><div id="status">${signedIn ? "SIGNED_IN:alice" : "SIGNED_OUT"}</div></body></html>`,
        );
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    // Listen on loopback for both IPv4/IPv6 (localhost / *.localhost resolves to ::1 or 127.0.0.1).
    fixture.listen(0);
    await once(fixture, "listening");
    port = (fixture.address() as net.AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => fixture.close(() => r()));
  });

  test("belljar profile import brings Chrome login into encrypted profile, remote session opens signed in, conflicts reported not overwritten", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "belljar-n6-e2e-"));
    const fakeHome = join(scratch, "home");
    const chromeV1 = join(scratch, "chrome-v1");
    const chromeV2 = join(scratch, "chrome-v2");
    const storeDir = join(scratch, "profiles");
    const keyFile = join(scratch, "master.key");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(chromeV1, { recursive: true });
    mkdirSync(chromeV2, { recursive: true });

    const fixtureOrigin = `http://localhost:${port}`;
    const otherOrigin = `http://127.0.0.1:${port}`;

    let daemon: ReturnType<typeof startDaemon> | undefined;
    try {
      await seedMockChromeProfile(chromePath, chromeV1, fakeHome, [
        `${otherOrigin}/other-login`,
        `${fixtureOrigin}/login-v1`,
      ]);
      const beforeTree = hashDirectoryTree(chromeV1);

      // A folder and a key that someone names must be there already.
      const missing = await captureCliJson([
        "profile",
        "import",
        "--from-chrome",
        chromeV1,
        "--domain",
        "localhost",
        "--store-dir",
        storeDir,
        "--key-file",
        keyFile,
        "--chrome-path",
        chromePath,
        "--json",
      ]);
      expect([missing.code, missing.json.code]).toEqual([1, "folder_missing"]);
      mkdirSync(storeDir);
      writeFileSync(keyFile, `${"5a".repeat(32)}\n`, { mode: 0o600 });
      const first = await captureCliJson([
        "profile",
        "import",
        "--from-chrome",
        chromeV1,
        "--domain",
        "localhost",
        "--profile",
        "desktop-acct",
        "--principal",
        "tenant-n6",
        "--store-dir",
        storeDir,
        "--key-file",
        keyFile,
        "--chrome-path",
        chromePath,
        "--json",
      ]);

      expect(first.code).toBe(0);
      expect(first.json).toMatchObject({
        ok: true,
        profileId: "desktop-acct",
        principalId: "tenant-n6",
        version: 1,
        imported: 2,
        filteredOut: 1,
        conflicts: [],
      });
      // Source profile stayed byte-identical.
      expect(hashDirectoryTree(chromeV1)).toEqual(beforeTree);
      // Key file is 0600 and stored ciphertext does not contain plaintext secret.
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);
      const profileFiles = readdirSync(storeDir).filter((f) => f.endsWith(".json"));
      expect(profileFiles).toHaveLength(1);
      const encryptedRaw = readFileSync(join(storeDir, profileFiles[0] as string), "utf8");
      expect(encryptedRaw).not.toContain("signed_in_alice_v1");
      expect(encryptedRaw).not.toContain("never_import_me");

      // Second import with conflicting sid + new non-conflicting cookie reports conflict and does not overwrite.
      await seedMockChromeProfile(chromePath, chromeV2, fakeHome, [`${fixtureOrigin}/login-v2`]);
      const second = await captureCliJson([
        "profile",
        "import",
        "--from-chrome",
        chromeV2,
        "--domain",
        "localhost",
        "--profile",
        "desktop-acct",
        "--principal",
        "tenant-n6",
        "--store-dir",
        storeDir,
        "--key-file",
        keyFile,
        "--chrome-path",
        chromePath,
        "--json",
      ]);
      expect(second.code).toBe(0);
      expect(second.json).toMatchObject({
        ok: true,
        version: 2,
        imported: 1,
        conflicts: [
          {
            name: "sid",
            domain: "localhost",
            path: "/",
            kind: "existing_conflict",
            reason: "value_mismatch",
          },
        ],
      });
      expect(JSON.stringify(second.json)).not.toContain("signed_in_alice_v1");
      expect(JSON.stringify(second.json)).not.toContain("conflicting_bob_v2");

      // Open a remote session against a daemon sharing the encrypted FileProfileStorage.
      const masterKey = Buffer.from(readFileSync(keyFile, "utf8").trim(), "hex");
      const profileStore = new EncryptedProfileStore({
        masterKey,
        storage: new FileProfileStorage(storeDir),
      });
      const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 2 });
      daemon = startDaemon({
        nodeId: "node-n6",
        bootId: `boot-n6-${Date.now()}`,
        hostname: "127.0.0.1",
        port: 0,
        customBackend: {
          provider,
          status: (id) => provider.getLeaseStatus(id),
          capacity: () => provider.getCapacity("node-n6", "boot-n6"),
          stopRefill: () => provider.stopRefill(),
          evictRetired: (older, max) => provider.evictRetiredLeases(older, max),
          close: () => provider.close(),
        },
        apiKeys: [
          {
            keyId: "key-n6",
            key: API_KEY,
            principalId: "tenant-n6",
            allowLoopbackOrigins: [fixtureOrigin],
          },
        ],
        capacityReaderKeys: [CAP_KEY],
        profileStore,
      });

      // Control: remote session without profile is signed out.
      const unauth = await openRemoteSession(daemon.origin, fixtureOrigin, "n6-control");
      await runRemoteOp(daemon.origin, unauth, {
        op: "goto",
        args: { url: `${fixtureOrigin}/me`, options: { waitUntil: "load" } },
      });
      const unauthText = await runRemoteOp<string>(daemon.origin, unauth, {
        op: "controlEvaluateIsolated",
        args: { expression: "document.getElementById('status')?.textContent ?? ''" },
      });
      expect(unauthText).toBe("SIGNED_OUT");
      await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(unauth.handle)}?sync=1`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "if-match": formatGenerationEtag(unauth.generation),
        },
      });

      // Remote session opened with imported encrypted profile is signed in as alice (and kept v1 sid, not v2!).
      const authed = await openRemoteSession(daemon.origin, fixtureOrigin, "n6-authed", "desktop-acct");
      await runRemoteOp(daemon.origin, authed, {
        op: "goto",
        args: { url: `${fixtureOrigin}/me`, options: { waitUntil: "load" } },
      });
      const authedState = await runRemoteOp<string>(daemon.origin, authed, {
        op: "controlEvaluateIsolated",
        args: {
          expression: "(document.getElementById('status')?.textContent ?? '') + '|' + document.cookie",
        },
      });
      expect(authedState).toStartWith("SIGNED_IN:alice|");
      expect(authedState).toContain("theme=dark");
      expect(authedState).toContain("csrf=ephemeral_csrf_1");
      expect(authedState).not.toContain("never_import_me");
      await fetch(`${daemon.origin}/v1/leases/${encodeURIComponent(authed.handle)}?sync=1`, {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${API_KEY}`,
          "if-match": formatGenerationEtag(authed.generation),
        },
      });
    } finally {
      await daemon?.close();
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 90_000);

  test("belljar profile validates subcommands, flags, and minimal default invocation", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "belljar-n6-cli-"));
    const prevBelljarHome = process.env.BELLJAR_HOME;
    try {
      expect(await runCli(["profile", "--help"])).toBe(0);
      expect(await runCli(["profile", "import", "--help"])).toBe(0);

      const unknown = await captureCliJson(["profile", "nope", "--json"]);
      expect(unknown.code).toBe(1);
      expect(unknown.json.code).toBe("bad_request");

      const missingDomain = await captureCliJson(["profile", "import", "--from-chrome", scratch, "--json"]);
      expect(missingDomain.code).toBe(1);
      expect(missingDomain.json.code).toBe("bad_request");

      const badProfile = await captureCliJson([
        "profile",
        "import",
        "--from-chrome",
        scratch,
        "--domain",
        "fixture.test",
        "--profile",
        "../escape",
        "--json",
      ]);
      expect(badProfile.code).toBe(1);
      expect(badProfile.json.code).toBe("invalid_profile_id");

      const missingSrc = await captureCliJson([
        "profile",
        "import",
        "--from-chrome",
        join(scratch, "does-not-exist"),
        "--domain",
        "fixture.test",
        "--store-dir",
        join(scratch, "store"),
        "--json",
      ]);
      expect(missingSrc.code).toBe(1);
      expect(missingSrc.json.code).toBe("source_not_found");

      // Minimal invocation using default store/key under BELLJAR_HOME with a seeded fixture.test Chrome profile.
      const fakeHome = join(scratch, "home");
      const chromeDir = join(scratch, "chrome-min");
      const belljarHome = join(scratch, "belljar-home");
      mkdirSync(fakeHome, { recursive: true });
      mkdirSync(chromeDir, { recursive: true });
      await seedMockChromeProfile(
        chromePath,
        chromeDir,
        fakeHome,
        [`http://fixture.test:${port}/login-v1`],
        "MAP fixture.test 127.0.0.1",
      );

      process.env.BELLJAR_HOME = belljarHome;
      const before = hashDirectoryTree(chromeDir);
      const minimal = await captureCliJson([
        "profile",
        "import",
        "--from-chrome",
        chromeDir,
        "--domain",
        "fixture.test",
        "--json",
      ]);
      expect(minimal.code).toBe(0);
      expect(minimal.json).toMatchObject({
        ok: true,
        profileId: "default",
        principalId: "local-user",
        version: 1,
        imported: 2,
        domains: ["fixture.test"],
        conflicts: [],
      });
      // An import that would sign nobody in: a partial address, and a site this Chrome holds no cookies for.
      for (const [args, code] of [
        [["--domain", "fixture.test", "--origin", "127.0.0.1:60088"], "invalid_origin"],
        [["--domain", "elsewhere.test", "--profile", "new"], "empty"],
      ] as const)
        expect(
          (await captureCliJson(["profile", "import", "--from-chrome", chromeDir, ...args, "--json"])).json,
        ).toMatchObject({
          ok: false,
          code,
        });
      expect(hashDirectoryTree(chromeDir)).toEqual(before);
    } finally {
      if (prevBelljarHome === undefined) delete process.env.BELLJAR_HOME;
      else process.env.BELLJAR_HOME = prevBelljarHome;
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 45_000);
});
