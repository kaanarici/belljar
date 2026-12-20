// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { decodeCreateLease } from "../src/http-v1.ts";

describe("enablePdfViewer decoding (top-level CreateLease and renderProfile)", () => {
  test("keeps an explicit boolean and leaves it absent when omitted", () => {
    for (const enablePdfViewer of [true, false]) {
      const top = decodeCreateLease({ ttlMs: 60_000, enablePdfViewer });
      expect(top.ok && top.value.enablePdfViewer).toBe(enablePdfViewer);
      expect(top.ok && top.value.renderProfile).toBeUndefined();

      const decoded = decodeCreateLease({
        ttlMs: 60_000,
        renderProfile: { mode: "headless-new", enablePdfViewer },
      });
      expect(decoded.ok && decoded.value.renderProfile).toEqual({ mode: "headless-new", enablePdfViewer });
    }
    const omitted = decodeCreateLease({ ttlMs: 60_000, renderProfile: { mode: "headless-new" } });
    expect(omitted.ok && omitted.value.renderProfile).toEqual({ mode: "headless-new" });
    expect(omitted.ok && omitted.value.enablePdfViewer).toBeUndefined();
  });

  test("refuses non-boolean values", () => {
    for (const enablePdfViewer of ["false", 0, 1, null, {}, []]) {
      const top = decodeCreateLease({ ttlMs: 60_000, enablePdfViewer });
      expect(top).toEqual({ ok: false, reason: "invalid_enablePdfViewer" });

      const decoded = decodeCreateLease({
        ttlMs: 60_000,
        renderProfile: { mode: "headless-new", enablePdfViewer },
      });
      expect(decoded).toEqual({ ok: false, reason: "invalid_enablePdfViewer" });
    }
  });
});
