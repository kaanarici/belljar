// SPDX-License-Identifier: Apache-2.0
import { bool, type DecodeResult, decode, num, object, text } from "./shape.ts";

/** `Page.printToPDF` output on every surface: its base64 plus reply metadata fits one 8 MiB op reply. */
export const MAX_PDF_BYTES = 5.75 * 1024 * 1024;

/** `Page.printToPDF` options; lengths are inches, `scale` is 0.1..2. */
export interface PdfOptions {
  landscape?: boolean;
  displayHeaderFooter?: boolean;
  printBackground?: boolean;
  scale?: number;
  paperWidth?: number;
  paperHeight?: number;
  marginTop?: number;
  marginBottom?: number;
  marginLeft?: number;
  marginRight?: number;
  /** Chrome page ranges such as `"1-3, 5"`. */
  pageRanges?: string;
  preferCSSPageSize?: boolean;
}

export interface PdfResult {
  dataBase64: string;
  bytes: number;
  sha256: string;
  pageCount: number;
  mimeType: "application/pdf";
}

/** How a download is saved on the caller's machine. */
export interface SaveOptions {
  /** Without it, a file that is there already is an error, since a website may have chosen the name. */
  readonly replace?: boolean;
}

/** One file in a lease's download directories. */
export interface LeaseDownloadEntry {
  /** What the site called it. A second file of that name is "name (1).ext". `downloadFile` takes it. */
  filename: string;
  bytes: number;
  sha256: string;
  /** Where it came from, without what may be a credential. Empty when Chrome did not say. */
  url: string;
}

/** The longest one `waitForDownload` may take. */
export const MAX_DOWNLOAD_WAIT_MS = 10 * 60_000;

/** A file staged where `upload` steps can reach it. */
export interface LeaseUploadReceipt {
  uploadId: string;
  filename: string;
  path: string;
  bytes: number;
  sha256: string;
}

/** A fetched download: bytes in memory, or the path it was saved to. */
export interface DownloadedFile {
  filename: string;
  bytes: number;
  sha256: string;
  data?: Uint8Array;
  path?: string;
}

const length = num(0.1, 200);
const margin = num(0, 100);
export const pdfOptions = object<PdfOptions>({
  landscape: bool,
  displayHeaderFooter: bool,
  printBackground: bool,
  preferCSSPageSize: bool,
  scale: num(0.1, 2),
  paperWidth: length,
  paperHeight: length,
  marginTop: margin,
  marginBottom: margin,
  marginLeft: margin,
  marginRight: margin,
  pageRanges: text(256, /^\s*\d+(\s*-\s*\d*)?(\s*,\s*\d+(\s*-\s*\d*)?)*\s*$/),
});

export const decodePdfOptions = (raw: unknown): DecodeResult<PdfOptions> =>
  decode(pdfOptions, raw ?? {}, "invalid_pdf_options");

/**
 * Page count of a PDF: the page-tree root's `/Count` (the largest one), or the number of `/Type /Page`
 * leaf objects when no page tree is readable (e.g. it sits in a compressed object stream).
 */
export function countPdfPages(pdf: Uint8Array): number {
  const text = Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength).toString("latin1");
  let rootCount = 0;
  for (const m of text.matchAll(
    /\/Type\s*\/Pages\b[^>]*?\/Count\s+(\d+)|\/Count\s+(\d+)[^>]*?\/Type\s*\/Pages\b/g,
  )) {
    rootCount = Math.max(rootCount, Number(m[1] ?? m[2]));
  }
  return rootCount || (text.match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0);
}

export const isPdf = (bytes: Uint8Array): boolean =>
  bytes.byteLength >= 5 && Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-";
