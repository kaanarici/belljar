// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { saveAtomically, WIRE_LIMITS } from "@belljar/contracts";
import { bool, readOnly, sessionSchema } from "./mcp-actions.ts";
import type { SessionRegistry } from "./mcp-registry.ts";
import { str, type ToolDef, ToolError, textResult } from "./mcp-tools.ts";

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const outPathSchema = str(
  "Absolute path for a new file (never overwritten); default: a fresh private temp dir",
);

/** An absolute path that does not exist yet, or a new file in a fresh 0700 temp dir. */
function outputPath(raw: string | undefined, fallbackName: string): string {
  if (raw === undefined) return join(mkdtempSync(join(tmpdir(), "belljar-mcp-")), fallbackName);
  if (!isAbsolute(raw)) throw new ToolError("outPath must be absolute");
  if (existsSync(raw)) throw new ToolError("outPath already exists", "out_path_exists");
  return raw;
}

/**
 * Downloads, uploads and PDF tools. Files land only where the caller names a new absolute path (or a fresh
 * temp dir), and uploads take caller-supplied bytes, never a host path, so a page cannot pull host files.
 */
export function fileTools(reg: SessionRegistry): ToolDef[] {
  return [
    {
      name: "browser_downloads",
      description:
        "List files the session downloaded with filename, bytes, sha256 and the page's suggested filename. Two same-name downloads are two entries.",
      inputSchema: sessionSchema(),
      annotations: readOnly("List downloads"),
      run: reg.withSession(async (session) => textResult({ downloads: await session.listDownloads() })),
    },
    {
      name: "browser_download",
      description:
        "Save one download (by filename or a unique suggested filename) to a new file and return its path, bytes and sha256.",
      inputSchema: sessionSchema(
        { filename: str("Filename from browser_downloads"), outPath: outPathSchema },
        "filename",
      ),
      annotations: {
        title: "Save download",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      run: reg.withSession(async (session, args) => {
        const filename = args.need("filename");
        const file = await session.downloadFile(filename, outputPath(args.str("outPath"), filename));
        return textResult({
          filename: file.filename,
          path: file.path,
          bytes: file.bytes,
          sha256: file.sha256,
        });
      }),
    },
    {
      name: "browser_upload",
      description: `Stage base64 bytes (up to ${WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES} bytes) as a file for an upload step; pass the returned path as files[] of an {op:"upload"} step.`,
      inputSchema: sessionSchema(
        { filename: str("File name the page will see"), contentBase64: str("File content, base64") },
        "filename",
        "contentBase64",
      ),
      annotations: {
        title: "Stage upload",
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      run: reg.withSession(async (session, args) => {
        const content = args.need("contentBase64");
        if (content.length % 4 !== 0 || !BASE64_RE.test(content))
          throw new ToolError("contentBase64 is not base64");
        if ((content.length / 4) * 3 > WIRE_LIMITS.MAX_JSON_UPLOAD_BYTES + 2) {
          throw new ToolError("contentBase64 exceeds the upload limit", "payload_too_large");
        }
        return textResult(await session.uploadFile(args.need("filename"), Buffer.from(content, "base64")));
      }),
    },
    {
      name: "browser_pdf",
      description:
        "Print the current page to PDF (Page.printToPDF), save it to a new file and return path, pageCount, bytes and sha256.",
      inputSchema: sessionSchema({
        outPath: outPathSchema,
        landscape: bool("Landscape orientation"),
        printBackground: bool("Print CSS backgrounds"),
        pageRanges: str('Pages to print, e.g. "1-3, 5"'),
      }),
      annotations: { title: "Print PDF", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      run: reg.withSession(async (session, args) => {
        const path = outputPath(args.str("outPath"), "page.pdf");
        const pdf = await session.pdf({
          ...(args.bool("landscape") !== undefined ? { landscape: args.bool("landscape") } : {}),
          ...(args.bool("printBackground") !== undefined
            ? { printBackground: args.bool("printBackground") }
            : {}),
          ...(args.str("pageRanges") !== undefined ? { pageRanges: args.str("pageRanges") } : {}),
        });
        await saveAtomically(path, pdf.data, WIRE_LIMITS.MAX_PDF_BYTES);
        return textResult({
          path,
          pageCount: pdf.pageCount,
          bytes: pdf.bytes,
          sha256: pdf.sha256,
          mimeType: pdf.mimeType,
        });
      }),
    },
  ];
}
