// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { type CreateLeaseEgress, decodeCreateLease } from "../src/http-v1.ts";
import { type EgressPolicy, narrowEgressPolicy } from "../src/types.ts";

// Compile-time barrier: every key added to EgressPolicy MUST be explicitly classified
// as either part of the remote HTTP wire contract (CreateLeaseEgress) or local-only.
// Adding a field to EgressPolicy without updating CreateLeaseEgress / decodeCreateLease
// fails `bun run type-check` immediately.
type LocalOnlyEgressKey = "allowedHosts" | "allowPrivateIps" | "spkiPins";
type WireEgressKey = keyof CreateLeaseEgress;
type UnclassifiedEgressKey = Exclude<keyof EgressPolicy, WireEgressKey | LocalOnlyEgressKey>;
const _everyEgressKeyClassified: UnclassifiedEgressKey extends never ? true : never = true;

describe("EgressPolicy wire parity contract", () => {
  test("every CreateLeaseEgress field survives decodeCreateLease without being dropped", () => {
    expect(_everyEgressKeyClassified).toBe(true);

    const fullWireEgress: Required<CreateLeaseEgress> = {
      allowedOrigins: ["https://example.com"],
      allowPublicInternet: true,
      allowLoopbackOrigins: ["http://127.0.0.1:8080"],
      followOffsiteRedirects: false,
      stripResourceTypes: ["image", "font"],
      maxBytes: 2_000_000,
      readOnly: true,
    };

    const decoded = decodeCreateLease({
      ttlMs: 60_000,
      egress: fullWireEgress,
    });

    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.value.egress).toEqual(fullWireEgress);
  });
});

describe("narrowEgressPolicy", () => {
  test("refuses spkiPins the parent does not already trust (pins skip certificate errors)", () => {
    const pin = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
    expect(() => narrowEgressPolicy({ allowPublicInternet: true }, { spkiPins: [pin] })).toThrow(/spkiPins/);
    expect(() =>
      narrowEgressPolicy({ allowPublicInternet: true, spkiPins: [] }, { spkiPins: [pin] }),
    ).toThrow(/spkiPins/);
    expect(() =>
      narrowEgressPolicy({ allowPublicInternet: true, spkiPins: [pin] }, { spkiPins: [pin, "other"] }),
    ).toThrow(/spkiPins/);
    expect(
      narrowEgressPolicy({ allowPublicInternet: true, spkiPins: [pin] }, { spkiPins: [pin] }).spkiPins,
    ).toEqual([pin]);
  });

  test("a read-only parent stays read-only; a writable parent may narrow to read-only", () => {
    expect(narrowEgressPolicy({ readOnly: true }, { maxBytes: 10 }).readOnly).toBe(true);
    expect(() => narrowEgressPolicy({ readOnly: true }, { readOnly: false })).toThrow(/readOnly/);
    expect(narrowEgressPolicy({ readOnly: true }, { readOnly: true }).readOnly).toBe(true);
    expect(narrowEgressPolicy({ readOnly: true }).readOnly).toBe(true);
    expect(narrowEgressPolicy({ allowPublicInternet: true }, { readOnly: true }).readOnly).toBe(true);
  });

  test("a parent that refuses off-site redirects keeps refusing them; any other parent may be narrowed to it", () => {
    const strict: EgressPolicy = { allowPublicInternet: true, followOffsiteRedirects: false };
    expect(narrowEgressPolicy(strict, { maxBytes: 10 }).followOffsiteRedirects).toBe(false);
    expect(narrowEgressPolicy(strict).followOffsiteRedirects).toBe(false);
    expect(() => narrowEgressPolicy(strict, { followOffsiteRedirects: true })).toThrow(
      /followOffsiteRedirects/,
    );
    for (const parent of [{}, { followOffsiteRedirects: true }]) {
      expect(narrowEgressPolicy(parent, { followOffsiteRedirects: true }).followOffsiteRedirects).toBe(true);
      expect(narrowEgressPolicy(parent, { followOffsiteRedirects: false }).followOffsiteRedirects).toBe(
        false,
      );
      expect(narrowEgressPolicy(parent, {}).followOffsiteRedirects).toBeUndefined();
    }
  });
});
