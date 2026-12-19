// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { CatalogOpError, countPdfPages, decodePdfOptions, isPdf, WIRE_LIMITS } from "@belljar/contracts";
import type { ControlState } from "./control-state.ts";

const READ_CHUNK_BYTES = 1024 * 1024;

type PdfState = Pick<ControlState, "cdp" | "sessionId" | "ensureOpen">;

/**
 * Prints the active tab with `Page.printToPDF`, streamed through `IO.read` so output past `MAX_PDF_BYTES`
 * is refused (`payload_too_large`) without Chrome ever sending it in one frame.
 */
export async function printPdf(
  state: PdfState,
  options: Contracts.PdfOptions = {},
): Promise<Contracts.PdfResult> {
  state.ensureOpen();
  const decoded = decodePdfOptions(options);
  if (!decoded.ok) throw new CatalogOpError("invalid_argument", decoded.reason);
  const sessionId = state.sessionId;
  const { stream } = await state.cdp.send<{ stream?: string }>(
    "Page.printToPDF",
    { ...decoded.value, transferMode: "ReturnAsStream" },
    sessionId,
  );
  if (!stream) throw new CatalogOpError("internal_error", "pdf_stream_missing");
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const read = await state.cdp.send<{ data: string; base64Encoded?: boolean; eof: boolean }>(
        "IO.read",
        { handle: stream, size: READ_CHUNK_BYTES },
        sessionId,
      );
      const chunk = Buffer.from(read.data, read.base64Encoded ? "base64" : "latin1");
      bytes += chunk.byteLength;
      if (bytes > WIRE_LIMITS.MAX_PDF_BYTES) throw new CatalogOpError("payload_too_large", "pdf_too_large");
      chunks.push(chunk);
      if (read.eof) break;
    }
  } finally {
    await state.cdp
      .send("IO.close", { handle: stream }, sessionId)
      .catch((error: unknown) => debuglog("belljar")(`pdf: IO.close failed: ${String(error)}`));
  }
  const pdf = Buffer.concat(chunks, bytes);
  if (!isPdf(pdf)) throw new CatalogOpError("internal_error", "pdf_invalid_output");
  return {
    dataBase64: pdf.toString("base64"),
    bytes,
    sha256: createHash("sha256").update(pdf).digest("hex"),
    pageCount: countPdfPages(pdf),
    mimeType: "application/pdf",
  };
}
