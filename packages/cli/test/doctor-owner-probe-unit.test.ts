// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runDoctor } from "../src/doctor.ts";
import { probeOwnerState } from "../src/doctor-probes.ts";

describe("probeOwnerState read-only doctor check (Chrome-free)", () => {
  test("reports healthy when owner dir is absent or contains only live owners and fresh tombstones", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-doc-owner-"));
    try {
      const absent = probeOwnerState(dir);
      expect(absent.name).toBe("owner_state");
      expect(absent.ok).toBe(true);
      expect(absent.detail).toContain("absent");

      const ownerDir = join(dir, "o");
      mkdirSync(ownerDir, { mode: 0o700 });
      const now = 1_700_000_000_000;
      writeFileSync(join(ownerDir, "agent.json"), JSON.stringify({ pid: 99999999 }));
      writeFileSync(
        join(ownerDir, "a1b2c3d4.json"),
        JSON.stringify({ slot: "a1b2c3d4", pid: 4242, incarnation: "inc-1", origin: "http://127.0.0.1:9" }),
      );
      writeFileSync(
        join(ownerDir, "deadbeef.tomb"),
        JSON.stringify({ slot: "deadbeef", leaseId: "l_1", reason: "ended", atMs: now - 60_000 }),
      );

      const healthy = probeOwnerState(dir, { nowMs: now, isPidAlive: (pid) => pid === 4242 });
      expect(healthy.ok).toBe(true);
      expect(healthy.detail).toContain("1 live owner(s)");
      expect(healthy.detail).toContain("0 orphaned");
      expect(healthy.detail).toContain("1 active tombstone(s)");
      expect(healthy.detail).toContain("0 stale");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("flags orphaned owner records (dead PID or corrupt JSON) and stale tombstones without mutating files", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-doc-owner-orph-"));
    try {
      const ownerDir = join(dir, "o");
      mkdirSync(ownerDir, { mode: 0o700 });
      const now = 1_700_000_000_000;
      const ttl = 24 * 60 * 60 * 1000;

      // Dead owner + corrupt owner record + expired tombstone
      writeFileSync(join(ownerDir, "slot1.json"), JSON.stringify({ slot: "slot1", pid: 77777 }));
      writeFileSync(join(ownerDir, "slot2.json"), "{not-valid-json");
      writeFileSync(
        join(ownerDir, "slot3.tomb"),
        JSON.stringify({ slot: "slot3", leaseId: "l_old", reason: "lost", atMs: now - ttl - 1_000 }),
      );

      const beforeFiles = readdirSync(ownerDir).sort();
      const failed = probeOwnerState(dir, { nowMs: now, tombstoneTtlMs: ttl, isPidAlive: () => false });
      expect(failed.ok).toBe(false);
      expect(failed.reason).toBe("orphaned_owner_records");
      expect(failed.detail).toContain("2 orphaned");
      expect(failed.detail).toContain("1 stale");
      expect(failed.hint).toContain("belljar daemon stop");

      // Read-only guarantee: no files deleted or added.
      expect(readdirSync(ownerDir).sort()).toEqual(beforeFiles);
      expect(existsSync(join(ownerDir, "slot1.json"))).toBe(true);
      expect(existsSync(join(ownerDir, "slot3.tomb"))).toBe(true);

      // Stale tombstones alone report stale_owner_tombstones.
      rmSync(join(ownerDir, "slot1.json"));
      rmSync(join(ownerDir, "slot2.json"));
      const staleOnly = probeOwnerState(dir, { nowMs: now, tombstoneTtlMs: ttl, isPidAlive: () => false });
      expect(staleOnly.ok).toBe(false);
      expect(staleOnly.reason).toBe("stale_owner_tombstones");
      expect(staleOnly.detail).toContain("0 orphaned");
      expect(staleOnly.detail).toContain("1 stale");
      expect(staleOnly.hint).toContain(ownerDir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("reports owner_dir_unreadable when <stateDir>/o is not a directory", () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-doc-owner-file-"));
    try {
      writeFileSync(join(dir, "o"), "not-a-directory");
      const check = probeOwnerState(dir);
      expect(check.ok).toBe(false);
      expect(check.reason).toBe("owner_dir_unreadable");
      expect(check.hint).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R6 P2-11: runDoctor reports owner_state; orphans fail, stale tombstones alone only warn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "belljar-doc-wired-"));
    const saved = { runtime: process.env.BELLJAR_RUNTIME_DIR, chrome: process.env.BELLJAR_CHROME_PATH };
    const origLog = console.log;
    const run = async () => {
      const out: string[] = [];
      console.log = (...a: unknown[]) => out.push(a.map(String).join(" "));
      try {
        const code = await runDoctor({ jsonOnly: true });
        const payload = JSON.parse(out.join("\n")) as {
          checks: { name: string; ok: boolean; reason?: string }[];
          warnings: string[];
        };
        return {
          code,
          owner: payload.checks.find((c) => c.name === "owner_state"),
          warnings: payload.warnings,
        };
      } finally {
        console.log = origLog;
      }
    };
    try {
      // A missing Chrome keeps doctor from launching a browser; only the cheap probes run.
      process.env.BELLJAR_RUNTIME_DIR = dir;
      process.env.BELLJAR_CHROME_PATH = join(dir, "no-chrome");
      const ownerDir = join(dir, "o");
      mkdirSync(ownerDir, { mode: 0o700 });
      writeFileSync(join(ownerDir, "slot1.json"), JSON.stringify({ slot: "slot1", pid: 2_147_483_000 }));
      const orphaned = await run();
      expect(orphaned.code).toBe(1);
      expect(orphaned.owner).toMatchObject({ ok: false, reason: "orphaned_owner_records" });

      rmSync(join(ownerDir, "slot1.json"));
      writeFileSync(join(ownerDir, "slot3.tomb"), JSON.stringify({ slot: "slot3", atMs: 0 }));
      const stale = await run();
      expect(stale.owner?.ok).toBe(true);
      expect(stale.warnings.some((w) => w.startsWith("owner_state:"))).toBe(true);
    } finally {
      console.log = origLog;
      for (const [k, v] of [
        ["BELLJAR_RUNTIME_DIR", saved.runtime],
        ["BELLJAR_CHROME_PATH", saved.chrome],
      ] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
