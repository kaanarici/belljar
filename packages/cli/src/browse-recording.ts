// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
    const outPath =
      getTrimmedString(values.out) ??
      join(mkdtempSync(join(tmpdir(), "belljar-recording-")), `${sessionName}-${tab ?? "session"}.mp4`);
    const bytes = new Uint8Array(await res.res.arrayBuffer());
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, bytes, { mode: 0o600 });
    const meta = JSON.parse(
      res.res.headers.get("x-belljar-recording") ?? "{}",
    ) as Contracts.RecordingVideoExport;
    return success({ video: { ...meta, path: outPath, bytes: bytes.byteLength } }, outPath);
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
