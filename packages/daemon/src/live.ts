// SPDX-License-Identifier: Apache-2.0
// The live view (a page, its frames, a person's input) and screencast recordings.
import { rmSync } from "node:fs";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import {
  badRequest,
  decode,
  HttpError,
  int,
  jsonReply,
  liveStreamBody,
  object,
  readJson,
} from "@belljar/contracts";
import { createSessionDir } from "@belljar/engine/internal";
import * as Live from "@belljar/runtime";
import { RecordingExportError, type RecordingExportErrorCode } from "@belljar/runtime";
import type { LeaseManager } from "./leases.ts";

/** A request about a session. */
export interface SessionCall {
  readonly manager: LeaseManager;
  readonly req: Request;
  readonly url: URL;
  readonly requestId: string;
  readonly leaseId: string;
  readonly token: string | undefined;
}

/** The live view a token opens. To the page every refusal of its token is the same: the link is no good. */
const viewed = ({ req, requestId, manager, token, leaseId }: SessionCall) => ({
  req,
  requestId,
  open() {
    try {
      const { grant, runtime } = manager.open(token, leaseId, ["live_view"]);
      const { grantId: id, capability, expiresAtMs, fps } = grant;
      return { viewer: { id, isInteractive: capability !== "read", expiresAtMs, fps }, runtime };
    } catch (error) {
      if (!(error instanceof HttpError) || ![403, 404].includes(error.status)) throw error;
      throw new HttpError(401, "unauthorized", error.reason, undefined, error.extra);
    }
  },
});
export const livePage = (): Response => Live.livePage();
export const liveFrame = (call: SessionCall): Promise<Response> => Live.liveFrame(viewed(call));
export const liveInput = (call: SessionCall, isReturn: boolean): Promise<Response> =>
  Live.liveInput(viewed(call), isReturn);
export async function liveStream(call: SessionCall): Promise<Response> {
  const { body, headers } = await Live.liveStream(viewed(call));
  return new Response(body && liveStreamBody(body), { headers });
}

// Recordings

const EXPORT_ERRORS: Record<RecordingExportErrorCode, [number, Contracts.WireErrorCode]> = {
  recording_not_enabled: [422, "bad_request"],
  recording_in_progress: [409, "bad_request"],
  recording_tab_not_found: [404, "not_found"],
  recording_empty: [422, "bad_request"],
  recording_too_long: [422, "bad_request"],
  recording_export_in_progress: [409, "operation_busy"],
  // The caller is gone and nobody reads this one.
  recording_export_aborted: [499, "bad_request"],
  recording_subscriber_limit: [429, "capacity_refused"],
  recording_closed: [409, "bad_request"],
  recording_export_invalid: [502, "internal_error"],
  ffmpeg_unavailable: [503, "service_unavailable"],
  ffmpeg_failed: [500, "internal_error"],
};
const recordingRefusal = (error: unknown) =>
  error instanceof RecordingExportError ? new HttpError(...EXPORT_ERRORS[error.code], error.code) : error;

const recordingOptions = object<Contracts.ScreencastRecordingOptions>({
  maxFrames: int(1, 20_000),
  maxBytes: int(1, 256 * 1024 * 1024),
} as never);
/** Encoding keeps a core busy: one export per session and two per daemon at a time. */
const MAX_EXPORTS = 2;
const exporting = new Set<string>();

export async function recording(call: SessionCall, action: "status" | "start" | "stop"): Promise<Response> {
  const { manager, leaseId, requestId, req } = call;
  const { runtime, managed } = openFiles(call, action !== "status");
  const options = action === "start" ? decode(recordingOptions, await readJson(req, 4 * 1024)) : undefined;
  if (options && !options.ok) throw badRequest(options.reason);
  const work = {
    status: async () => runtime.recordingManifest(),
    start: () => runtime.startRecording(options?.ok ? options.value : {}),
    stop: () => runtime.stopRecording(),
  };
  const manifest = await work[action]().catch((error: unknown) => {
    throw recordingRefusal(error);
  });
  const isReady = action === "stop" && manifest.frameCount > 0;
  if (isReady) manager.options.webhooks.emit(managed.principalId, "recording.ready", leaseId);
  // Paths on this machine are nobody else's business.
  const { exportedDir: _dir, ...rest } = manifest;
  const shown = {
    ...rest,
    tempDir: "",
    frames: manifest.frames.map((frame) => ({ ...frame, filePath: "" })),
  };
  return jsonReply(200, shown, requestId, isReady ? { "x-belljar-event": "recording.ready" } : {});
}

export const openFiles = (
  { manager, token, leaseId }: SessionCall,
  needsFull: boolean,
): ReturnType<LeaseManager["open"]> =>
  manager.open(token, leaseId, ["owner_bootstrap", "session"], needsFull);

export async function exportRecording(call: SessionCall): Promise<Response> {
  const { req, url, leaseId, requestId } = call;
  const { runtime } = openFiles(call, false);
  if (exporting.has(leaseId) || exporting.size >= MAX_EXPORTS)
    throw new HttpError(429, "capacity_refused", "recording_export_busy", 1_000, { retryable: true });
  exporting.add(leaseId);
  const dir = createSessionDir("export");
  const remove = () => rmSync(dir, { recursive: true, force: true });
  try {
    const tabId = url.searchParams.get("tab") ?? undefined;
    const video = await runtime.exportRecordingVideo(join(dir, "recording.mp4"), {
      tabId,
      signal: req.signal,
    });
    // Encoding can take longer than the token lives.
    openFiles(call, false);
    const file = Bun.file(video.path).stream();
    const body = file.pipeThrough(new TransformStream({ flush: remove, cancel: remove } as Transformer));
    return new Response(body, {
      headers: {
        "content-type": "video/mp4",
        "content-length": String(video.bytes),
        "cache-control": "no-store",
        "x-request-id": requestId,
        "x-belljar-recording": JSON.stringify({ ...video, path: "" }),
      },
    });
  } catch (error) {
    remove();
    throw recordingRefusal(error);
  } finally {
    exporting.delete(leaseId);
  }
}
