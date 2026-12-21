// SPDX-License-Identifier: Apache-2.0

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { RecordingExportError, type RecordingExportErrorCode, type RuntimeSession } from "@belljar/runtime";
import { extractBearerToken } from "./auth.ts";
import { makeJsonResponse, readBoundedJson } from "./http-request.ts";
import type { DaemonLeaseManager } from "./leases.ts";
import { DaemonHttpError } from "./ops.ts";

const START_BODY_MAX_BYTES = 4 * 1024;
// Upper bounds keep one caller from filling the daemon's disk; the recorder's own defaults are lower.
const OPTION_MAX = { maxFrames: 20_000, maxBytes: 256 * 1024 * 1024 } as const;
/** Validated by the contract but not applied by the recorder: refused rather than silently ignored. */
const UNSUPPORTED_OPTIONS = new Set(["quality", "maxWidth", "maxHeight", "everyNthFrame"]);
/** libx264 encodes are CPU-bound: one per lease, two per daemon; more get `429 capacity_refused`. */
const MAX_NODE_EXPORTS = 2;
const EXPORT_RETRY_AFTER_MS = 1_000;
const activeExports = new Set<string>();

const EXPORT_ERRORS: Record<RecordingExportErrorCode, [number, Contracts.WireErrorCode]> = {
  recording_not_enabled: [422, "bad_request"],
  recording_in_progress: [409, "bad_request"],
  recording_tab_not_found: [404, "not_found"],
  recording_empty: [422, "bad_request"],
  recording_too_long: [422, "bad_request"],
  recording_export_in_progress: [409, "operation_busy"],
  // The caller disconnected; nobody reads this reply.
  recording_export_aborted: [499, "bad_request"],
  recording_subscriber_limit: [429, "capacity_refused"],
  recording_closed: [409, "bad_request"],
  recording_export_invalid: [502, "internal_error"],
  ffmpeg_unavailable: [503, "service_unavailable"],
  ffmpeg_failed: [500, "internal_error"],
};

function httpError(error: unknown): unknown {
  if (!(error instanceof RecordingExportError)) return error;
  const [status, code] = EXPORT_ERRORS[error.code];
  return new DaemonHttpError(status, code, error.code);
}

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
    if (UNSUPPORTED_OPTIONS.has(key))
      throw new DaemonHttpError(400, "bad_request", `unsupported_field:${key}`);
    const known = (Object.keys(OPTION_MAX) as Array<keyof typeof OPTION_MAX>).find((k) => k === key);
    if (!known) throw new DaemonHttpError(400, "bad_request", `unknown_field:${key}`);
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > OPTION_MAX[known]) {
      throw new DaemonHttpError(400, "bad_request", `invalid_${key}`);
    }
    options[known] = value;
  }
  return options;
}

/** Streams the MP4 from disk and removes its temp dir once the body ends, errors or is cancelled. */
function streamThenRemove(path: string, dir: string): ReadableStream<Uint8Array> {
  const reader = Bun.file(path).stream().getReader();
  const remove = () => rmSync(dir, { recursive: true, force: true });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) return controller.enqueue(value);
        remove();
        controller.close();
      } catch (error) {
        remove();
        controller.error(error);
      }
    },
    async cancel(reason) {
      remove();
      await reader
        .cancel(reason)
        .catch((error: unknown) =>
          debuglog("belljar")(`recording: export stream cancel failed: ${String(error)}`),
        );
    },
  });
}

async function exportVideo(
  req: Request,
  leaseId: string,
  manager: DaemonLeaseManager,
  runtime: RuntimeSession,
  requestId: string,
): Promise<Response> {
  if (activeExports.has(leaseId) || activeExports.size >= MAX_NODE_EXPORTS) {
    throw new DaemonHttpError(429, "capacity_refused", "recording_export_busy", EXPORT_RETRY_AFTER_MS, {
      retryable: true,
    });
  }
  const tabId = new URL(req.url).searchParams.get("tab");
  activeExports.add(leaseId);
  const dir = mkdtempSync(join(tmpdir(), "belljar-rec-export-"));
  let video: Contracts.RecordingVideoExport;
  try {
    video = await runtime.exportRecordingVideo(join(dir, "recording.mp4"), {
      ...(tabId ? { tabId } : {}),
      signal: req.signal,
    });
    // The encode can outlast the grant or the lease: check again before handing out the frames.
    manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), "read");
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw httpError(error);
  } finally {
    activeExports.delete(leaseId);
  }
  const meta: Contracts.RecordingVideoExport = { ...video, path: "" };
  return new Response(streamThenRemove(video.path, dir), {
    status: 200,
    headers: {
      "content-type": "video/mp4",
      "content-length": String(video.bytes),
      "cache-control": "no-store",
      "x-request-id": requestId,
      "x-belljar-recording": JSON.stringify(meta),
    },
  });
}

/**
 * `/live/recording*`: start, stop, status and on-demand MP4 export of the lease's screencast recording.
 * Status and export only read, so any session grant may call them. Start wipes the previous recording
 * and stop cuts the current one short, so both need a `full` grant on a `full` lease, like uploads.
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
  const need = route.startsWith("POST ") ? "full" : "read";
  const { managed, runtime } = manager.access.authorizeLeaseFiles(leaseId, extractBearerToken(req), need);
  if (route === "GET /export") return exportVideo(req, leaseId, manager, runtime, requestId);
  let manifest: Contracts.RecordingManifest;
  try {
    manifest =
      route === "POST /start"
        ? await runtime.startRecording(decodeStartOptions(await readBoundedJson(req, START_BODY_MAX_BYTES)))
        : route === "POST /stop"
          ? await runtime.stopRecording()
          : runtime.recordingManifest();
  } catch (error) {
    throw httpError(error);
  }
  // An empty recording has nothing to export. The header lets a fleet router forward the event too.
  const ready = route === "POST /stop" && manifest.frameCount > 0;
  if (ready) manager.webhooks.emit(managed.principalId, "recording.ready", leaseId);
  const headers: Record<string, string> = ready ? { "x-belljar-recording-event": "recording.ready" } : {};
  return makeJsonResponse(200, publicManifest(manifest), requestId, headers);
}
