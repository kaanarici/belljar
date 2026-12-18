// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
