// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import {
  CatalogOpError,
  countPdfPages,
  decodePdfOptions,
  ignored,
  isPdf,
  sha256Hex,
  WIRE_LIMITS,
} from "@belljar/contracts";
import type { QuietCdpClient } from "./cdp.ts";

const CHUNK_BYTES = 1024 * 1024;

/** Prints a tab. Read in pieces, so that a file over the limit is refused before Chrome has sent it all. */
export async function printPdf(
  cdp: QuietCdpClient,
  sessionId: string,
  options: Contracts.PdfOptions = {},
): Promise<Contracts.PdfResult> {
  const decoded = decodePdfOptions(options);
  if (!decoded.ok) throw new CatalogOpError("invalid_argument", decoded.reason);
  const print = { ...decoded.value, transferMode: "ReturnAsStream" };
  const { stream: handle } = await cdp.send<{ stream: string }>("Page.printToPDF", print, sessionId);
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (let isLast = false; !isLast; ) {
      const params = { handle, size: CHUNK_BYTES };
      const { data, base64Encoded, eof } = await cdp.send<{
        data: string;
        base64Encoded?: boolean;
        eof: boolean;
      }>("IO.read", params, sessionId);
      const chunk = Buffer.from(data, base64Encoded ? "base64" : "latin1");
      bytes += chunk.byteLength;
      if (bytes > WIRE_LIMITS.MAX_PDF_BYTES) throw new CatalogOpError("payload_too_large", "pdf_too_large");
      chunks.push(chunk);
      isLast = eof;
    }
  } finally {
    await cdp.send("IO.close", { handle }, sessionId).catch(ignored("pdf: close"));
  }
  const pdf = Buffer.concat(chunks);
  if (!isPdf(pdf)) throw new CatalogOpError("internal_error", "pdf_invalid_output");
  return {
    dataBase64: pdf.toString("base64"),
    bytes,
    sha256: sha256Hex(pdf),
    pageCount: countPdfPages(pdf),
    mimeType: "application/pdf",
  };
}
