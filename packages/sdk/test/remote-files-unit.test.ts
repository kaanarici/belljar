// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { CatalogOpError, WIRE_LIMITS } from "@belljar/contracts";
import type { RemoteBrowserControl } from "../src/remote-control.ts";
import { downloadRemoteFile } from "../src/remote-files.ts";

const MIB = 1024 * 1024;

/** A lease whose download is a chunked body (no Content-Length) of `total` bytes, counting what was pulled. */
function chunkedLease(total: number) {
  const pulled = { bytes: 0, cancelled: false };
  const chunk = new Uint8Array(MIB).fill(7);
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled.bytes >= total) return controller.close();
      const n = Math.min(MIB, total - pulled.bytes);
      pulled.bytes += n;
      controller.enqueue(n === MIB ? chunk : chunk.subarray(0, n));
    },
    cancel() {
      pulled.cancelled = true;
    },
  });
  const control = {
    leaseRequest: async () => new Response(body, { headers: { "content-type": "application/octet-stream" } }),
  } as unknown as RemoteBrowserControl;
  return { control, pulled };
}

test("an in-memory remote download over the limit with no Content-Length is cut off at the limit", async () => {
  const { control, pulled } = chunkedLease(WIRE_LIMITS.MAX_UPLOAD_BYTES * 4);
  const error = await downloadRemoteFile(control, "huge.bin").catch((e: unknown) => e);
  expect(error).toBeInstanceOf(CatalogOpError);
  expect((error as CatalogOpError).reason).toBe("download_too_large");
  expect(pulled.cancelled).toBe(true);
  // Reading stops within a chunk or two of the limit; the other 300 MiB are never pulled.
  expect(pulled.bytes).toBeLessThanOrEqual(WIRE_LIMITS.MAX_UPLOAD_BYTES + 2 * MIB);
});

test("an in-memory remote download under the limit keeps its bytes and sha256", async () => {
  const { control } = chunkedLease(3 * MIB + 5);
  const file = await downloadRemoteFile(control, "ok.bin");
  const expected = new Uint8Array(3 * MIB + 5).fill(7);
  expect(file.bytes).toBe(expected.byteLength);
  expect(file.sha256).toBe(createHash("sha256").update(expected).digest("hex"));
  expect(Buffer.from(file.data ?? new Uint8Array()).equals(Buffer.from(expected))).toBe(true);
});
