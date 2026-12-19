// SPDX-License-Identifier: Apache-2.0
type Decoded<T> = { ok: true; value: T } | { ok: false; reason: string };
const fail = (reason: string): Decoded<never> => ({ ok: false, reason });
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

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

/** One file in a lease's download directories. */
export interface LeaseDownloadEntry {
  filename: string;
  bytes: number;
  sha256: string;
  suggestedFilename?: string;
}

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

const BOOL_KEYS = ["landscape", "displayHeaderFooter", "printBackground", "preferCSSPageSize"] as const;
const LENGTH_KEYS = ["paperWidth", "paperHeight"] as const;
const MARGIN_KEYS = ["marginTop", "marginBottom", "marginLeft", "marginRight"] as const;
const PDF_KEYS = new Set<string>([...BOOL_KEYS, ...LENGTH_KEYS, ...MARGIN_KEYS, "scale", "pageRanges"]);
const PAGE_RANGES_RE = /^\s*\d+(\s*-\s*\d*)?(\s*,\s*\d+(\s*-\s*\d*)?)*\s*$/;
const finiteIn = (v: unknown, min: number, max: number): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;

/** Strict `PdfOptions` decoder shared by the SDK, daemon, CLI and MCP. */
export function decodePdfOptions(raw: unknown): Decoded<PdfOptions> {
  if (raw === undefined) return { ok: true, value: {} };
  if (!isPlainObject(raw)) return fail("invalid_pdf_options");
  for (const key of Object.keys(raw)) if (!PDF_KEYS.has(key)) return fail(`unknown_field:${key}`);
  for (const key of BOOL_KEYS) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") return fail(`invalid_${key}`);
  }
  for (const key of LENGTH_KEYS) {
    if (raw[key] !== undefined && !finiteIn(raw[key], 0.1, 200)) return fail(`invalid_${key}`);
  }
  for (const key of MARGIN_KEYS) {
    if (raw[key] !== undefined && !finiteIn(raw[key], 0, 100)) return fail(`invalid_${key}`);
  }
  if (raw.scale !== undefined && !finiteIn(raw.scale, 0.1, 2)) return fail("invalid_scale");
  const ranges = raw.pageRanges;
  if (
    ranges !== undefined &&
    (typeof ranges !== "string" || ranges.length > 256 || !PAGE_RANGES_RE.test(ranges))
  )
    return fail("invalid_pageRanges");
  return { ok: true, value: raw as PdfOptions };
}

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
