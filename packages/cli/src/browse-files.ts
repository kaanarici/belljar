// SPDX-License-Identifier: Apache-2.0
// `browse` commands that save something: downloads, pictures, recordings and traces.
import { existsSync, mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type * as Contracts from "@belljar/contracts";
import { downloadName, MAX_TRACE_BYTES, saveAtomically, WIRE_LIMITS } from "@belljar/contracts";
import type { OpenSession, SessionVerb } from "./browse-session.ts";
import { type Answer, badRequest, CliError, type Flags, flag, option } from "./command.ts";
import { arriving } from "./downloads.ts";

const filePart = (name: string) => name.replace(/[^\w.-]/g, "_").slice(0, 64);
const freshFolder = (kind: string) => mkdtempSync(join(tmpdir(), `belljar-${kind}-`));
/** Where `--out` says, or a private folder of its own. */
const placeFor = (flags: Flags, kind: string, filename: string) =>
  flags.text("out") ?? join(freshFolder(kind), filename);
const OUT = option("<path>", "Where to save it (default: a new private folder)");
const noneOr = (lines: readonly string[], none: string) => lines.join("\n") || none;

async function record(session: OpenSession, [action]: readonly string[], flags: Flags): Promise<Answer> {
  if (action === "export") {
    const tabId = flags.text("tab");
    const name = `${filePart(session.name)}-${filePart(tabId ?? "session")}.mp4`;
    const video = await session.files.recordingVideo(placeFor(flags, "recording", name), { tabId });
    return { payload: { video }, text: video.path };
  }
  const path = "/live/recording";
  let recording: Contracts.RecordingManifest;
  if (action === "start" || action === "stop")
    recording = await session.post(`${path}/${action}`, { maxFrames: flags.whole("max-frames") });
  else if (action === "status") recording = await session.request(path);
  else throw badRequest(`Usage: belljar browse ${RECORDING}`);
  const { recordingId, stoppedAtMs, frameCount, cappedBy, tabs = [], gaps = [] } = recording;
  const lines = tabs.map(
    (tab) => `\n  ${tab.tabId}  frames=${tab.frameCount}  ${tab.firstOffsetMs}-${tab.endOffsetMs ?? "?"}ms`,
  );
  for (const { reason, startOffsetMs, endOffsetMs = "?" } of gaps)
    lines.push(`\n  missing ${startOffsetMs}-${endOffsetMs}ms (${reason})`);
  const state = stoppedAtMs === undefined ? "recording" : "stopped";
  const capped = cappedBy ? ` capped=${cappedBy}` : "";
  const text = `Recording ${recordingId || "(none)"} ${state} frames=${frameCount}${capped}${lines.join("")}`;
  return { payload: { recording }, text };
}
const RECORDING =
  "recording start [--max-frames N] | stop | status | export [--tab <targetId>] [--out <path>]";

async function trace(session: OpenSession, [action, id]: readonly string[], flags: Flags): Promise<Answer> {
  /** Written only once its signature holds. */
  const save = async (traceId: string, publicKeyPem?: string) => {
    const file = await session.files.trace(traceId, undefined, { publicKeyPem });
    const path = placeFor(flags, "trace", `${traceId}.belljartrace`);
    await saveAtomically(path, Buffer.from(file.ndjson), MAX_TRACE_BYTES);
    return { path, bytes: file.bytes, sha256: file.sha256, publicKeyPem: file.publicKeyPem };
  };
  if (action === "download" && id) {
    const saved = await save(id);
    return { payload: { trace: { traceId: id, ...saved } }, text: saved.path };
  }
  if (id === undefined && action === "start") {
    const asked = { traceId: flags.text("id"), recordCredentialedGets: flags.on("credentialed-gets") };
    const started = await session.post<Contracts.StartLeaseTraceReply>("/traces/start", asked);
    return { payload: { trace: started }, text: `Trace ${started.traceId} started` };
  }
  if (id === undefined && action === "stop") {
    const stopped = await session.post<Contracts.StopLeaseTraceReply>("/traces/stop");
    const { traceId, entryCount, bytes } = stopped;
    const text = `Trace ${traceId} stopped (${entryCount} entries, ${bytes} bytes)`;
    if (!flags.text("out")) return { payload: { trace: stopped }, text };
    const { path } = await save(traceId, stopped.publicKeyPem);
    return { payload: { trace: { ...stopped, path } }, text: path };
  }
  if (id !== undefined || (action !== "status" && action !== "list"))
    throw badRequest(`Usage: belljar browse ${TRACE}`);
  const { active, traces } = await session.files.traces();
  const lines = traces.map((one) => {
    const missing = one.droppedEntries ? `  incomplete=${one.droppedEntries}` : "";
    const sha256 = one.sha256.slice(0, 12);
    return `${one.traceId}  entries=${one.entryCount}  bytes=${one.bytes}  sha256=${sha256}  archived=${one.archived}${missing}`;
  });
  if (active)
    lines.unshift(
      `active ${active.traceId} startedAt=${active.startedAtMs} dropped=${active.droppedExchanges}`,
    );
  return { payload: { active, traces }, text: noneOr(lines, "No traces recorded.") };
}
const TRACE =
  "trace start [--id <traceId>] [--credentialed-gets] | stop [--out <path>] | status | list | download <traceId> [--out <path>]";

export const FILE_VERBS: Readonly<Record<string, SessionVerb>> = {
  downloads: {
    usage: "downloads",
    async run({ files }) {
      const downloads = await files.downloads();
      const lines = downloads.map(({ filename, bytes, sha256, suggestedFilename }) => {
        const suggested = suggestedFilename ? `  (${suggestedFilename})` : "";
        return `${filename}  ${bytes}B  sha256=${sha256}${suggested}`;
      });
      return { payload: { downloads }, text: noneOr(lines, "No downloads") };
    },
  },
  download: {
    usage: "download <filename> [--out <path>]",
    takes: [1, 1],
    options: { out: OUT },
    async run({ files }, [filename = ""], flags) {
      const out = flags.text("out") ?? freshFolder("download");
      const list = () => files.downloads();
      const save = async () => {
        const isFolder = statSync(out, { throwIfNoEntry: false })?.isDirectory();
        const path = isFolder ? join(out, basename(downloadName(await list(), filename))) : out;
        const exists = () => new CliError("file_exists", `${path} already exists; choose another --out`);
        if (existsSync(path)) throw exists();
        try {
          const { bytes, sha256 } = await files.download(filename, path, { isNew: true });
          return { payload: { download: { filename, path, bytes, sha256 } }, text: path };
        } catch (error) {
          throw (error as NodeJS.ErrnoException).code === "EEXIST" ? exists() : error;
        }
      };
      return arriving(filename, save, list);
    },
  },
  upload: {
    usage: "upload <localPath> [--name <filename>]",
    takes: [1, 1],
    options: { name: option("<file>", "What the page will see it called") },
    async run({ files }, [path = ""], flags) {
      if (!existsSync(path)) throw badRequest(`Cannot read ${path}: no such file`);
      const upload = await files.upload(flags.text("name") ?? basename(path), path);
      return { payload: { upload }, text: `${upload.path}  sha256=${upload.sha256}` };
    },
  },
  pdf: {
    usage: "pdf [--out <path>] [--landscape] [--background]",
    options: { out: OUT, landscape: flag("Sideways"), background: flag("With the backgrounds of the page") },
    async run(session, _args, flags) {
      const { value } = await session.call("controlPdf", {
        landscape: flags.on("landscape"),
        printBackground: flags.on("background"),
      });
      const { dataBase64, ...pdf } = value;
      const path = placeFor(flags, "pdf", `${filePart(session.name)}.pdf`);
      await saveAtomically(path, Buffer.from(dataBase64, "base64"), WIRE_LIMITS.MAX_PDF_BYTES);
      return {
        payload: { pdf: { ...pdf, path } },
        text: `${path}  pages=${pdf.pageCount}  sha256=${pdf.sha256}`,
      };
    },
  },
  screenshot: {
    usage: "screenshot [--out <path>]",
    options: { out: OUT },
    async run(session, _args, flags) {
      const { value } = await session.call("controlScreenshot", {});
      const outPath = placeFor(flags, "screenshot", `${filePart(session.name)}.png`);
      const png = Buffer.from(value.base64, "base64");
      const { bytes } = await saveAtomically(outPath, png, Number.POSITIVE_INFINITY);
      return { payload: { outPath, bytes }, text: outPath };
    },
  },
  "export-api": {
    usage: "export-api --out <path>",
    options: { out: OUT },
    async run(session, _args, flags) {
      const outPath = flags.text("out");
      if (!outPath) throw badRequest("Usage: belljar browse export-api --out <path>");
      const { value: spec } = await session.call("exportApiSpec", {});
      const json = Buffer.from(`${JSON.stringify(spec, null, 2)}\n`);
      await saveAtomically(outPath, json, Number.POSITIVE_INFINITY);
      const endpointCount = spec.endpoints.length;
      return {
        payload: { outPath, endpointCount },
        text: `Exported ${endpointCount} API endpoint(s) to ${outPath}`,
      };
    },
  },
  recording: {
    usage: RECORDING,
    takes: [1, 1],
    options: {
      tab: option("<targetId>", "export: only this tab"),
      out: OUT,
      "max-frames": option("<n>", "start: stop after so many pictures"),
    },
    run: record,
  },
  trace: {
    usage: TRACE,
    takes: [1, 2],
    options: {
      id: option("<id>", "start: what to call it"),
      "credentialed-gets": flag("start: also what JSON GETs with a login answered"),
      out: OUT,
    },
    run: trace,
  },
};
