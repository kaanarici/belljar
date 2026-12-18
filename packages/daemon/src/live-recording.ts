// SPDX-License-Identifier: Apache-2.0
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { RecordingExportError, type RecordingExportErrorCode, type RuntimeSession } from "@belljar/runtime";
import { extractBearerToken } from "./auth.ts";
import { makeJsonResponse, readBoundedJson } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

const START_BODY_MAX_BYTES = 4 * 1024;
// Upper bounds keep one caller from filling the daemon's disk; the recorder's own defaults are lower.
const OPTION_MAX = {
  quality: 100,
  maxWidth: 4096,
  maxHeight: 4096,
  everyNthFrame: 60,
  maxFrames: 20_000,
  maxBytes: 256 * 1024 * 1024,
} as const;

const EXPORT_ERRORS: Record<RecordingExportErrorCode, [number, Contracts.WireErrorCode]> = {
  recording_not_enabled: [422, "bad_request"],
  recording_in_progress: [409, "bad_request"],
  recording_tab_not_found: [404, "not_found"],
  recording_empty: [422, "bad_request"],
  ffmpeg_unavailable: [503, "service_unavailable"],
  ffmpeg_failed: [500, "internal_error"],
};

/** Daemon-local paths stay on the daemon: callers get offsets, hashes and tab spans. */
function publicManifest(manifest: Contracts.RecordingManifest): Contracts.RecordingManifest {
  const { exportedDir: _dir, ...rest } = manifest;
  return { ...rest, tempDir: "", frames: manifest.frames.map((f) => ({ ...f, filePath: "" })) };
}

function decodeStartOptions(body: unknown): Contracts.ScreencastRecordingOptions {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new DaemonHttpError(400, "bad_request", "invalid_recording_options");
  }
  const options: Contracts.ScreencastRecordingOptions = {};
  for (const [key, value] of Object.entries(body)) {
    const known = (Object.keys(OPTION_MAX) as Array<keyof typeof OPTION_MAX>).find((k) => k === key);
    if (!known) throw new DaemonHttpError(400, "bad_request", `unknown_field:${key}`);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > OPTION_MAX[known]) {
      throw new DaemonHttpError(400, "bad_request", `invalid_${key}`);
    }
    options[known] = value;
  }
  return options;
}

async function exportVideo(
  runtime: RuntimeSession,
  tabId: string | null,
  requestId: string,
): Promise<Response> {
  const dir = mkdtempSync(join(tmpdir(), "belljar-rec-export-"));
  try {
    const video = await runtime.exportRecordingVideo(join(dir, "recording.mp4"), tabId ? { tabId } : {});
    const bytes = readFileSync(video.path);
    const meta: Contracts.RecordingVideoExport = { ...video, path: "" };
    return new Response(bytes, {
      status: 200,
      headers: {
        "content-type": "video/mp4",
        "cache-control": "no-store",
        "x-request-id": requestId,
        "x-belljar-recording": JSON.stringify(meta),
      },
    });
  } catch (error) {
    if (!(error instanceof RecordingExportError)) throw error;
    const [status, code] = EXPORT_ERRORS[error.code];
    throw new DaemonHttpError(status, code, error.code);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `/live/recording*`: start, stop, status and on-demand MP4 export of the lease's screencast recording.
 * Recording only observes (like live view), so any session grant on the lease may use every route.
 */
export async function handleRecordingRoute(
  req: Request,
  subPath: string,
  leaseId: string,
  manager: DaemonLeaseManager,
  requestId: string,
): Promise<Response> {
  const route = `${req.method} ${subPath.slice("/live/recording".length)}`;
  if (!["GET ", "GET /export", "POST /start", "POST /stop"].includes(route)) {
    throw new DaemonHttpError(405, "bad_request", "method_not_allowed");
  }
  const { runtime } = manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), "read");
  if (route === "GET /export")
    return exportVideo(runtime, new URL(req.url).searchParams.get("tab"), requestId);
  const manifest =
    route === "POST /start"
      ? await runtime.startRecording(decodeStartOptions(await readBoundedJson(req, START_BODY_MAX_BYTES)))
      : route === "POST /stop"
        ? await runtime.stopRecording()
        : runtime.recordingManifest();
  return makeJsonResponse(200, publicManifest(manifest), requestId);
}
