// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { getTrimmedString } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import type { BrowseSessionCursor } from "./browse-state.ts";
import { parseJson, type WireFailure, wireExit, wireRequest } from "./browse-wire.ts";

const USAGE = "recording start [--max-frames N] | stop | status | export [--tab <targetId>] [--out <path>]";

function describe(m: Contracts.RecordingManifest): string {
  const state = m.stoppedAtMs === undefined ? "recording" : "stopped";
  const tabs = (m.tabs ?? []).map(
    (t) => `\n  ${t.tabId}  frames=${t.frameCount}  ${t.firstOffsetMs}-${t.endOffsetMs ?? "?"}ms`,
  );
  return `Recording ${m.recordingId || "(none)"} ${state} frames=${m.frameCount}${m.cappedBy ? ` capped=${m.cappedBy}` : ""}${tabs.join("")}`;
}

/** A session name or tab id as one safe filename part. */
const filePart = (raw: string) => raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);

/** The export's metadata, or undefined when the reply is not an MP4 carrying a well-formed header. */
function exportMetadata(res: Response): Contracts.RecordingVideoExport | undefined {
  if (!(res.headers.get("content-type") ?? "").startsWith("video/mp4")) return undefined;
  const meta = parseJson(res.headers.get("x-belljar-recording") ?? "") as Record<string, unknown> | undefined;
  const numbers = ["startOffsetMs", "endOffsetMs", "durationMs", "frameCount"];
  if (
    typeof meta?.recordingId !== "string" ||
    meta.codec !== "h264" ||
    !numbers.every((k) => typeof meta[k] === "number")
  )
    return undefined;
  return meta as unknown as Contracts.RecordingVideoExport;
}

/** Streams the body to a private `.partial` beside `outPath`, then renames it into place. */
async function saveVideo(res: Response, outPath: string): Promise<number> {
  mkdirSync(dirname(outPath), { recursive: true });
  const partial = `${outPath}.${randomUUID()}.partial`;
  const file = await open(partial, "wx", 0o600);
  let bytes = 0;
  try {
    for await (const chunk of res.body ?? []) {
      await file.write(chunk);
      bytes += chunk.byteLength;
    }
    await file.close();
    renameSync(partial, outPath);
    return bytes;
  } catch (error) {
    await file
      .close()
      .catch((error: unknown) => debuglog("belljar")(`recording: partial close failed: ${String(error)}`));
    rmSync(partial, { force: true });
    throw error;
  }
}

async function exportMp4(url: string, bearer: string): Promise<{ ok: true; res: Response } | WireFailure> {
  let res: Response;
  try {
    res = await fetch(url, { headers: { authorization: `Bearer ${bearer}` }, redirect: "error" });
  } catch (err) {
    return {
      ok: false,
      status: 503,
      error: null,
      message: err instanceof Error ? err.message : "network_error",
    };
  }
  if (res.ok) return { ok: true, res };
  const error = (parseJson(await res.text()) ?? null) as Contracts.WireErrorBody | null;
  const message = error?.error ? `${error.error.code}: ${error.error.reason ?? ""}` : `HTTP ${res.status}`;
  return { ok: false, status: res.status, error, message };
}

/** `browse recording start|stop|status|export`: the lease's screencast recording and its MP4 export. */
export async function runRecordingCommand(
  { pos, values, sessionName, fail, success, badRequest }: BrowseRequest,
  cursor: BrowseSessionCursor,
  bearer: string,
  endpoint: string,
): Promise<number> {
  const [action] = pos;
  if (pos.length !== 1) return badRequest(`Usage: belljar browse ${USAGE}`);
  const base = `${endpoint}/v1/leases/${encodeURIComponent(cursor.handle)}/live/recording`;
  const failed = (res: WireFailure) =>
    fail(res.error?.error.reason ?? res.error?.error.code ?? "op_failed", res.message, wireExit(res));

  if (action === "export") {
    const tab = getTrimmedString(values.tab);
    const res = await exportMp4(`${base}/export${tab ? `?tab=${encodeURIComponent(tab)}` : ""}`, bearer);
    if (!res.ok) return failed(res);
    const meta = exportMetadata(res.res);
    if (!meta) {
      await res.res.body
        ?.cancel()
        .catch((error: unknown) => debuglog("belljar")(`recording: body cancel failed: ${String(error)}`));
      return fail("recording_export_invalid", "Export reply is not an MP4 with recording metadata");
    }
    const outPath =
      getTrimmedString(values.out) ??
      join(
        mkdtempSync(join(tmpdir(), "belljar-recording-")),
        `${filePart(sessionName)}-${filePart(tab ?? "session")}.mp4`,
      );
    const bytes = await saveVideo(res.res, outPath);
    return success({ video: { ...meta, path: outPath, bytes } }, outPath);
  }

  let res: Awaited<ReturnType<typeof wireRequest<Contracts.RecordingManifest>>>;
  if (action === "status") {
    res = await wireRequest<Contracts.RecordingManifest>(base, { method: "GET", bearer });
  } else if (action === "start" || action === "stop") {
    const raw = getTrimmedString(values["max-frames"]);
    const maxFrames = raw === undefined ? undefined : Number(raw);
    if (maxFrames !== undefined && (!Number.isSafeInteger(maxFrames) || maxFrames < 1)) {
      return badRequest("--max-frames must be a positive integer");
    }
    const body = action === "start" && maxFrames !== undefined ? { maxFrames } : {};
    res = await wireRequest<Contracts.RecordingManifest>(`${base}/${action}`, {
      method: "POST",
      bearer,
      body,
    });
  } else {
    return badRequest(`Usage: belljar browse ${USAGE}`);
  }
  if (!res.ok) return failed(res);
  return success({ recording: res.data }, describe(res.data));
}
