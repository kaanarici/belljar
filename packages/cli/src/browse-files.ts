// SPDX-License-Identifier: Apache-2.0
import { existsSync, mkdtempSync, openAsBlob, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { downloadSaveName, isSafeBasename, saveAtomically, WIRE_LIMITS } from "@belljar/contracts";
import { getTrimmedString } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import type { BrowseSessionCursor } from "./browse-state.ts";
import { parseJson, type WireFailure, wireExit, wireRequest } from "./browse-wire.ts";

export const FILE_SUBCOMMANDS = new Set(["downloads", "download", "upload", "pdf"]);

type OpRunner = (
  op: "controlPdf",
  args: Contracts.PdfOptions,
  isMutation: boolean,
) => Promise<{ ok: true; reply: Contracts.OpReply<"controlPdf"> } | { ok: false; exitCode: number }>;

async function failure(res: Response): Promise<WireFailure> {
  const error = (parseJson(await res.text()) ?? null) as Contracts.WireErrorBody | null;
  const message = error?.error ? `${error.error.code}: ${error.error.reason ?? ""}` : `HTTP ${res.status}`;
  return { ok: false, status: res.status, error, message };
}

async function send(url: string, bearer: string, init: RequestInit = {}): Promise<Response | WireFailure> {
  try {
    const res = await fetch(url, {
      ...init,
      redirect: "error",
      headers: { authorization: `Bearer ${bearer}`, ...(init.headers as Record<string, string>) },
    });
    return res.ok ? res : await failure(res);
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: null,
      message: err instanceof Error ? err.message : "network_error",
    };
  }
}

const describeEntry = (d: Contracts.LeaseDownloadEntry) =>
  `${d.filename}  ${d.bytes}B  sha256=${d.sha256}${d.suggestedFilename ? `  (${d.suggestedFilename})` : ""}`;

/** `browse downloads | download <name> [--out P] | upload <path> [--name N] | pdf [--out P] [--landscape] [--background]`. */
export async function runFilesCommand(
  { sub, pos, values, sessionName, fail, success, badRequest }: BrowseRequest,
  cursor: BrowseSessionCursor,
  bearer: string,
  endpoint: string,
  runOp: OpRunner,
): Promise<number> {
  const base = `${endpoint}/v1/leases/${encodeURIComponent(cursor.handle)}`;
  const failed = (res: WireFailure) =>
    fail(res.error?.error.reason ?? res.error?.error.code ?? "op_failed", res.message, wireExit(res));
  const outPath = getTrimmedString(values.out);

  if (sub === "downloads") {
    if (pos.length > 0) return badRequest("Usage: belljar browse downloads");
    const res = await wireRequest<{ downloads: Contracts.LeaseDownloadEntry[] }>(`${base}/downloads`, {
      method: "GET",
      bearer,
    });
    if (!res.ok) return failed(res);
    const { downloads } = res.data;
    return success(
      { downloads },
      downloads.length > 0 ? downloads.map(describeEntry).join("\n") : "No downloads",
    );
  }

  if (sub === "download") {
    const [name] = pos;
    if (!name || pos.length > 1)
      return badRequest("Usage: belljar browse download <filename> [--out <path>]");
    if (!isSafeBasename(name)) return badRequest(`Invalid filename: ${JSON.stringify(name)}`);
    const intoFolder = outPath === undefined || statSync(outPath, { throwIfNoEntry: false })?.isDirectory();
    let path = outPath ?? mkdtempSync(join(tmpdir(), "belljar-download-"));
    if (intoFolder) {
      const listed = await wireRequest<{ downloads: Contracts.LeaseDownloadEntry[] }>(`${base}/downloads`, {
        method: "GET",
        bearer,
      });
      if (!listed.ok) return failed(listed);
      path = join(path, downloadSaveName(listed.data.downloads, name));
    }
    const exists = () => fail("file_exists", `${path} already exists; choose another --out`);
    if (existsSync(path)) return exists();
    const res = await send(`${base}/downloads/${encodeURIComponent(name)}`, bearer);
    if (!(res instanceof Response)) return failed(res);
    try {
      const body = res.body ?? new Uint8Array(0);
      const written = await saveAtomically(path, body, Number.POSITIVE_INFINITY, { exclusive: true });
      return success({ download: { filename: name, path, ...written } }, path);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return exists();
      throw err;
    }
  }

  if (sub === "upload") {
    const [localPath] = pos;
    if (!localPath || pos.length > 1)
      return badRequest("Usage: belljar browse upload <localPath> [--name <filename>]");
    const name = getTrimmedString(values.name) ?? basename(localPath);
    if (!isSafeBasename(name)) return badRequest(`Invalid filename: ${JSON.stringify(name)}`);
    let size: number;
    try {
      size = statSync(localPath).size;
    } catch (err) {
      return badRequest(`Cannot read ${localPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (size > WIRE_LIMITS.MAX_UPLOAD_BYTES) {
      return fail(
        "upload_too_large",
        `${localPath} is ${size} bytes (limit ${WIRE_LIMITS.MAX_UPLOAD_BYTES})`,
      );
    }
    const res = await send(`${base}/uploads?filename=${encodeURIComponent(name)}`, bearer, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: await openAsBlob(localPath),
    });
    if (!(res instanceof Response)) return failed(res);
    const upload = (await res.json()) as Contracts.LeaseUploadReceipt;
    return success({ upload }, `${upload.path}  sha256=${upload.sha256}`);
  }

  if (pos.length > 0)
    return badRequest("Usage: belljar browse pdf [--out <path>] [--landscape] [--background]");
  const options: Contracts.PdfOptions = {
    ...(values.landscape === true ? { landscape: true } : {}),
    ...(values.background === true ? { printBackground: true } : {}),
  };
  const res = await runOp("controlPdf", options, false);
  if (!res.ok) return res.exitCode;
  const { dataBase64, ...pdf } = res.reply.value;
  const path =
    outPath ??
    join(mkdtempSync(join(tmpdir(), "belljar-pdf-")), `${sessionName.replace(/[^\w.-]/g, "_")}.pdf`);
  await saveAtomically(path, Buffer.from(dataBase64, "base64"), WIRE_LIMITS.MAX_PDF_BYTES);
  return success({ pdf: { ...pdf, path } }, `${path}  pages=${pdf.pageCount}  sha256=${pdf.sha256}`);
}
