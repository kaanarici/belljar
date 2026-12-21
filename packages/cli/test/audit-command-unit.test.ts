// SPDX-License-Identifier: Apache-2.0
// `belljar audit ls|export|verify` unit tests with a Bun.serve AuditHttp stub (no Chrome).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { MemoryArtifactStore } from "@belljar/contracts";
import { AuditHttp, AuditService, exportAuditLogsToArtifactStore } from "@belljar/contracts/audit";
import { runAuditCommand } from "../src/audit-command.ts";
import { runCli } from "../src/cli.ts";

const TENANT_KEY = "belljar_sk_audit_cli_tenant_12345";
const ADMIN_TOKEN = "belljar_adm_audit_cli_admin_67890";

async function runAudit(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => err.push(a.map(String).join(" "));
  try {
    const code = await runAuditCommand(args, env);
    return { code, stdout: out.join("\n"), stderr: err.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}

describe("belljar audit ls|export|verify (no Chrome)", () => {
  let artifactStore: MemoryArtifactStore;
  let auditService: AuditService;
  let server: ReturnType<typeof Bun.serve>;
  let origin = "";
  let dir = "";
  let archivePath = "";
  let manifestPath = "";
  let validArchiveBytes: Uint8Array = new Uint8Array(0);
  let validManifestJson = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "belljar-audit-cli-"));
    artifactStore = new MemoryArtifactStore();
    auditService = new AuditService({ nodeId: "node-audit-cli", artifactStore });
    await auditService.record({
      event: "lease.created",
      principalId: "tenant-cli",
      leaseId: "lease-1",
      outcome: "ok",
      tsMs: Date.parse("2026-12-21T00:00:01.000Z"),
    });
    await auditService.record({
      event: "egress.blocked",
      principalId: "tenant-cli",
      leaseId: "lease-1",
      outcome: "denied",
      reason: "metadata_ip",
      tsMs: Date.parse("2026-12-21T00:00:02.000Z"),
    });
    await auditService.record({
      event: "lease.ended",
      principalId: "tenant-cli",
      leaseId: "lease-1",
      outcome: "ok",
      tsMs: Date.parse("2026-12-21T00:00:03.000Z"),
    });

    const exported = await exportAuditLogsToArtifactStore({
      nodeId: "node-audit-cli",
      store: auditService.store,
      artifactStore,
      nowMs: Date.parse("2026-12-21T00:01:00.000Z"),
    });
    if (!exported.exported) throw new Error("expected exported=true");
    const obj = await artifactStore.get(exported.manifest.archiveKey);
    if (!obj) throw new Error("missing exported archive");
    validArchiveBytes = obj.body;
    validManifestJson = JSON.stringify(exported.manifest, null, 2);
    archivePath = join(dir, "audit.jsonl.gz");
    manifestPath = join(dir, "audit.manifest.json");
    writeFileSync(archivePath, validArchiveBytes);
    writeFileSync(manifestPath, validManifestJson);

    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization") ?? "";
        const isAdmin = auth === `Bearer ${ADMIN_TOKEN}`;
        const principalId = auth === `Bearer ${TENANT_KEY}` ? "tenant-cli" : undefined;
        return AuditHttp.serveAuditRoute(req, url, {
          service: auditService,
          principalId,
          isAdmin,
          adminConfigured: true,
          requestId: randomUUID(),
        });
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  });

  afterAll(async () => {
    await server?.stop(true);
    await auditService?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("runCli exposes audit help lazily", async () => {
    const out: string[] = [];
    const { log } = console;
    console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
    try {
      expect(await runCli(["audit", "--help"])).toBe(0);
    } finally {
      console.log = log;
    }
    expect(out.join("\n")).toContain("audit <ls|export|verify>");
  });

  test("audit ls supports table, --json, ISO dates, epoch ms, cursor, and rejects invalid flags", async () => {
    const table = await runAudit([
      "audit",
      "ls",
      "--daemon",
      origin,
      "--api-key",
      TENANT_KEY,
      "--limit",
      "2",
    ]);
    // runAuditCommand expects subcommand directly without leading "audit"
    expect(table.code).toBe(1);

    const page1 = await runAudit(["ls", "--daemon", origin, "--api-key", TENANT_KEY, "--limit", "2"]);
    expect(page1.code).toBe(0);
    expect(page1.stdout).toContain("seq");
    expect(page1.stdout).toContain("lease.created");
    expect(page1.stdout).toContain("Next cursor:");
    const cursor = page1.stdout.match(/Next cursor:\s+(\S+)/)?.[1];
    expect(cursor).toBeDefined();

    const page2 = await runAudit(["ls", "--cursor", cursor ?? "", "--json"], {
      BELLJAR_DAEMON_URL: origin,
      BELLJAR_API_KEY: TENANT_KEY,
    });
    expect(page2.code).toBe(0);
    const parsedPage2 = JSON.parse(page2.stdout) as { ok: boolean; events: Array<{ event: string }> };
    expect(parsedPage2.ok).toBe(true);
    expect(parsedPage2.events).toHaveLength(1);
    expect(parsedPage2.events[0]?.event).toBe("lease.ended");

    const isoFiltered = await runAudit([
      "ls",
      "--daemon",
      origin,
      "--api-key",
      TENANT_KEY,
      "--since",
      "2026-12-21T00:00:01.500Z",
      "--until",
      String(Date.parse("2026-12-21T00:00:02.500Z")),
      "--json",
    ]);
    expect(isoFiltered.code).toBe(0);
    const parsedIso = JSON.parse(isoFiltered.stdout) as { events: Array<{ event: string; reason?: string }> };
    expect(parsedIso.events).toHaveLength(1);
    expect(parsedIso.events[0]?.reason).toBe("metadata_ip");

    expect((await runAudit(["ls", "--daemon", origin, "--api-key", TENANT_KEY, "--since", "bad"])).code).toBe(
      1,
    );
    expect(
      (await runAudit(["ls", "--daemon", origin, "--api-key", TENANT_KEY, "--event", "no.such"])).code,
    ).toBe(1);
    expect((await runAudit(["ls", "--daemon", origin, "--api-key", TENANT_KEY, "--limit", "0"])).code).toBe(
      1,
    );
  });

  test("audit export succeeds with admin token and fails without admin token", async () => {
    const missing = await runAudit(["export", "--daemon", origin]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("admin-token");

    const ok = await runAudit(["export", "--from-seq", "1", "--max-events", "100"], {
      BELLJAR_DAEMON_URL: origin,
      BELLJAR_ADMIN_TOKEN: ADMIN_TOKEN,
    });
    expect(ok.code).toBe(0);
    expect(ok.stdout).toContain("Exported 3 audit events (1..3)");
    expect(ok.stdout).toContain("archiveKey:");
    expect(ok.stdout).toContain("sha256:");

    const empty = await runAudit([
      "export",
      "--daemon",
      origin,
      "--admin-token",
      ADMIN_TOKEN,
      "--since",
      "2035-01-01T00:00:00Z",
      "--json",
    ]);
    expect(empty.code).toBe(0);
    expect(JSON.parse(empty.stdout)).toEqual({ ok: true, exported: false, count: 0 });
  });

  test("audit verify passes valid archive and fails on tampered bytes, hash chain break, or manifest mismatch", async () => {
    const pass = await runAudit(["verify", archivePath, "--manifest", manifestPath]);
    expect(pass.code).toBe(0);
    expect(pass.stdout).toContain("PASS:");
    expect(pass.stdout).toContain("count=3");
    expect(pass.stdout).toContain("seq=1..3");

    const passJson = await runAudit(["verify", archivePath, "--manifest", manifestPath, "--json"]);
    expect(passJson.code).toBe(0);
    expect(JSON.parse(passJson.stdout)).toMatchObject({ ok: true, count: 3, fromSeq: 1, toSeq: 3 });

    // 1. Single-byte tamper in gzipped archive
    const flipped = Uint8Array.from(validArchiveBytes);
    flipped[Math.floor(flipped.length / 2)] = (flipped[Math.floor(flipped.length / 2)] ?? 0) ^ 0xff;
    const flippedPath = join(dir, "flipped.jsonl.gz");
    writeFileSync(flippedPath, flipped);
    const flippedRes = await runAudit(["verify", flippedPath, "--manifest", manifestPath]);
    expect(flippedRes.code).toBe(1);
    expect(flippedRes.stderr).toContain("FAIL:");
    expect(flippedRes.stderr).toContain("archive_sha256_mismatch");

    // 2. Modified JSONL event field inside a re-gzipped archive (hash chain break)
    const lines = gunzipSync(validArchiveBytes).toString("utf8").trim().split("\n");
    const tampered = JSON.parse(lines[1] ?? "{}") as Record<string, unknown>;
    tampered.reason = "forged_reason";
    lines[1] = JSON.stringify(tampered);
    const regzippedPath = join(dir, "chain-broken.jsonl.gz");
    writeFileSync(regzippedPath, gzipSync(Buffer.from(`${lines.join("\n")}\n`)));
    const chainRes = await runAudit(["verify", regzippedPath, "--json"]);
    expect(chainRes.code).toBe(1);
    expect(JSON.parse(chainRes.stdout)).toMatchObject({
      ok: false,
      index: 1,
      seq: 2,
      reason: "chain_hash_mismatch:1",
    });

    // 3. Manifest archiveSha256 mismatch
    const badManifest = JSON.parse(validManifestJson) as Record<string, unknown>;
    badManifest.archiveSha256 = "f".repeat(64);
    const badManifestPath = join(dir, "bad.manifest.json");
    writeFileSync(badManifestPath, JSON.stringify(badManifest));
    const manifestRes = await runAudit(["verify", archivePath, "--manifest", badManifestPath]);
    expect(manifestRes.code).toBe(1);
    expect(manifestRes.stderr).toContain("archive_sha256_mismatch");

    // 4. Missing archive file
    expect((await runAudit(["verify", join(dir, "missing.jsonl.gz")])).code).toBe(1);
  });
});
