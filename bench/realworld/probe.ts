// SPDX-License-Identifier: Apache-2.0
import { join } from "node:path";
import { check, extract, Failure, type Fault, screen, type Task } from "./tasks.ts";

type Reply = {
  ok: boolean;
  code?: string;
  error?: string;
  status?: number;
  url?: string;
  finalUrl?: string;
  content?: string;
  contentType?: string;
  bytes?: number;
  title?: string;
  headers?: Record<string, string>;
  snapshot?: { tree: string; url: string };
  downloads?: { filename: string; suggestedFilename?: string; sha256: string; bytes: number }[];
  pdf?: { pageCount: number; sha256: string };
  pid?: number;
};
export type Call = (...args: string[]) => Promise<Reply>;
export type Evidence = {
  steps: string[];
  status?: number;
  chars?: number;
  bodyBytes?: number;
  before?: number;
  after?: number;
  sha256?: string;
  fileBytes?: number;
  submitted?: boolean;
  clickWarning?: string;
  snapshotHash?: string;
};
function digest(data: string | Uint8Array) {
  return new Bun.CryptoHasher("sha256").update(data).digest("hex");
}
function verifyPdf(data: string) {
  check(data.startsWith("%PDF-") && data.trimEnd().endsWith("%%EOF"), "missing PDF header or EOF");
}

export async function fetchTask(call: Call, task: Task, e: Evidence, fault?: Fault) {
  const raw = task.kind === "pdf" || task.kind === "download";
  const result = await call("fetch", task.url, "--allow", "*", "--format", raw ? "html" : "text");
  const text = result.content ?? "";
  e.status = result.status;
  e.bodyBytes = result.bytes;
  e.chars = text.length;
  e.snapshotHash = digest(text);
  if (result.headers?.["cf-mitigated"] === "challenge")
    throw new Failure("blocked_by_challenge", "cf-mitigated");
  screen([result.title, result.finalUrl, raw && text.startsWith("%PDF-") ? "" : text].join("\n"), e.status);
  check(e.status !== undefined, "missing HTTP status");
  if (task.kind === "pdf") {
    check(result.contentType?.includes("application/pdf"), "expected application/pdf");
    verifyPdf(text);
    return;
  }
  verifyView(task, text, e, fault);
}

function verifyView(task: Task, text: string, e: Evidence, fault?: Fault) {
  if (task.kind === "frame") check(/^\s+(?:iframe\[|frame ")/m.test(text), "missing child frame");
  if (task.kind === "shadow") check(/^\s+shadow\[/m.test(text), "missing shadow root");
  if (task.kind === "scroll")
    check(e.before !== undefined && e.after !== undefined && e.after > e.before, "missing list growth");
  extract(task, text.replace(/\[href=[^\]]*\]/g, ""), fault);
}

function verifyFile(data: Uint8Array, sha: string | undefined, e: Evidence) {
  e.fileBytes = data.length;
  e.sha256 = digest(data);
  check(e.sha256 === sha, "saved file SHA-256 mismatch");
  return new TextDecoder().decode(data);
}

async function download(
  task: Task,
  browse: Call,
  snapshot: Snapshot,
  e: Evidence,
  file: string,
  fault?: Fault,
) {
  const link = task.download;
  if (!link) throw new Error("missing download description");
  if (fault !== "drop-download") {
    try {
      await browse("click", link.selector);
    } catch (error) {
      // A download can finish without a page mutation. Only independent file readback can confirm it.
      if (
        !(error instanceof Failure) ||
        !error.message.startsWith("browse click: unconfirmed_handler_activity ")
      )
        throw error;
      e.clickWarning = error.message;
    }
  }
  const items = (await browse("downloads")).downloads ?? [];
  const item = items.find((d) => d.suggestedFilename === link.name || d.filename === link.name);
  if (!item) await snapshot();
  check(item, `no download named ${link.name}`);
  await browse("download", item.filename, "--out", file);
  const data = await Bun.file(file).bytes();
  check(item.bytes === data.length, "download length mismatch");
  extract(task, verifyFile(data, item.sha256, e), fault);
}

type Snapshot = () => Promise<string>;
async function login(task: Task, browse: Call, snapshot: Snapshot, e: Evidence) {
  const demo = task.id === "login";
  // The Internet publishes this demonstration pair on the page. Quotes accepts synthetic values.
  await browse("fill", "#username", demo ? "tomsmith" : "demo");
  await snapshot();
  await browse("fill", "#password", demo ? "SuperSecretPassword!" : "demo");
  await snapshot();
  await browse("click", demo ? 'button[type="submit"]' : 'input[type="submit"]');
  e.submitted = true;
  return snapshot();
}

async function scroll(
  task: Task,
  browse: Call,
  snapshot: Snapshot,
  initial: string,
  e: Evidence,
  fault?: Fault,
) {
  const quotes = task.id === "scroll";
  const size = (text: string) =>
    quotes
      ? (text.match(/text "by"/g)?.length ?? 0)
      : text.split("\n").filter((line) => line.includes('text "') && line.length > 100).length;
  let text = initial;
  for (let n = 0; n < 6 && size(text) < (quotes ? 10 : 1); n++) text = await snapshot();
  const before = size(text);
  e.before = before;
  check(before >= (quotes ? 10 : 1), "initial list not rendered");
  if (fault !== "break-scroll") await browse("scroll", "9000");
  for (let n = 0; n < 8; n++) {
    text = await snapshot();
    e.after = size(text);
    if (e.after > before) return text;
  }
  throw new Failure("assertion_failed", `no list growth (${before} -> ${e.after})`);
}

export async function browseTask(call: Call, task: Task, e: Evidence, home: string, fault?: Fault) {
  const start = task.download?.from ?? task.url;
  const opened = await call(
    "browse",
    "open",
    start,
    "--allow",
    task.kind === "login" ? new URL(start).origin : "*",
    ...(task.kind === "login" ? [] : ["--read-only"]),
  );
  e.status = opened.status;
  const browse: Call = (...args) => call("browse", ...args);
  const snapshot = async () => {
    const result = (await browse("snapshot", "--reset-diff")).snapshot;
    if (!result) throw new Error("missing snapshot");
    screen(result.tree, e.status);
    if (new URL(result.url).origin !== new URL(start).origin && (task.kind === "login" || task.download)) {
      throw new Failure("assertion_failed", "unexpected form or file origin");
    }
    e.snapshotHash = digest(result.tree);
    e.chars = result.tree.length;
    return result.tree.replaceAll('\\"', '"');
  };
  let text = await snapshot();
  check(e.status !== undefined && e.status !== null, "missing navigation status");
  const file = join(home, "artifact");
  if (task.kind === "download") return download(task, browse, snapshot, e, file, fault);
  if (task.kind === "login") text = await login(task, browse, snapshot, e);
  if (task.kind === "scroll") text = await scroll(task, browse, snapshot, text, e, fault);
  if (task.kind === "spa" || task.kind === "shadow") {
    for (let n = 0; n < 5 && !task.expect.every((p) => p.test(text)); n++) text = await snapshot();
  }
  verifyView(task, text, e, fault);
  if (task.kind === "print") {
    const pdf = (await browse("pdf", "--out", file)).pdf;
    check(pdf && pdf.pageCount > 0, "no printed pages");
    verifyPdf(verifyFile(await Bun.file(file).bytes(), pdf.sha256, e));
  }
}
