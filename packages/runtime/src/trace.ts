// SPDX-License-Identifier: Apache-2.0
// What an agent did in a session, as a file: one JSON line for each thing that happened, and a signature.
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomUUID,
  sign,
  verify,
} from "node:crypto";
import {
  type ActionEffect,
  type ActionStep,
  type ActionTarget,
  type ActiveLeaseTraceSummary,
  type ActReceipt,
  BelljarError,
  type CapturedApiExchange,
  type LeaseTraceSummary,
  MAX_LEASE_TRACE_BYTES,
  MAX_TRACE_BYTES,
  MAX_TRACES_PER_LEASE,
  type ObservedActionRequest,
  type PageSnapshot,
  type SecretResolver,
  type SnapshotNode,
  type StartLeaseTraceRequest,
  TraceRefusedError,
} from "@belljar/contracts";
import { isCredentialHeader, redactUrl } from "@belljar/engine";
import { refOf } from "./executor/place.ts";
import { mapStrings } from "./redaction.ts";
import type { Traffic } from "./traffic.ts";

const TRACE_FORMAT = "belljar-trace/v2";
const MAX_BODY_CHARS = 64 * 1024;
/** Kept free for the last entry and the signature. */
const CLOSING_BYTES = 2_048;

/** An element by what it is, so that a replay finds it again wherever it moved. */
export interface TraceTargetDescriptor {
  readonly role: string;
  readonly name?: string;
}

export interface TraceHeader {
  readonly kind: "header";
  readonly format: typeof TRACE_FORMAT;
  readonly traceId: string;
  readonly principalId: string;
  readonly createdAtMs: number;
  readonly startUrl: string;
}

type Entry =
  | { readonly kind: "navigate"; readonly url: string; readonly finalUrl: string; readonly status?: number }
  | ({ readonly kind: "snapshot" } & Pick<PageSnapshot, "url" | "snapshotId" | "tree" | "estimatedTokens">)
  | {
      readonly kind: "action";
      /** As JSON: patterns are `/source/flags`. */
      readonly step: ActionStep;
      readonly effect: ActionEffect;
      readonly refusalReason?: string;
      readonly urlAfter: string;
      readonly requestMatched?: ObservedActionRequest;
      readonly targetDescriptor?: TraceTargetDescriptor;
      /** Where a drag ended. */
      readonly toDescriptor?: TraceTargetDescriptor;
    }
  | {
      readonly kind: "http";
      readonly method: string;
      readonly url: string;
      readonly status: number;
      readonly contentType?: string;
      readonly requestHeaders?: Readonly<Record<string, string>>;
      readonly responseHeaders?: Readonly<Record<string, string>>;
      readonly responseBody?: unknown;
      readonly responseBodyTruncated?: boolean;
      /** The page sent cookies or a login with it. */
      readonly credentialed?: boolean;
    }
  | {
      readonly kind: "gap";
      /** `size_limit`: the recording was full, and everything after this is missing. */
      readonly reason: "http_ring_overrun" | "size_limit";
      readonly dropped: number;
    };
export type TraceEntry = Entry & { readonly seq: number; readonly timestampMs: number };
type EntryOf<Kind> = Extract<TraceEntry, { kind: Kind }>;
export type TraceActionEntry = EntryOf<"action">;
export type TraceHttpEntry = EntryOf<"http">;

export interface SignedTrace {
  readonly ndjson: string;
  readonly traceId: string;
  readonly entryCount: number;
  readonly sha256: string;
  readonly publicKeyPem: string;
  /** Calls of the page that were gone before they could be recorded. */
  readonly droppedExchanges?: number;
  /** Entries left out because the recording was full. */
  readonly droppedEntries?: number;
}

export interface VerifiedTrace {
  readonly header: TraceHeader;
  readonly entries: readonly TraceEntry[];
  readonly sha256: string;
  readonly publicKeyPem: string;
  /** Whether the caller said whose signature it has to be. If not, it only shows that the file is whole. */
  readonly keyPinned: boolean;
}

export type TraceVerificationCode = "invalid_format" | "signature_invalid" | "missing_signature";

export class TraceVerificationError extends BelljarError {
  constructor(
    readonly code: TraceVerificationCode,
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "TraceVerificationError";
  }
}

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");
const pemOf = (key: KeyObject) => key.export({ type: "spki", format: "pem" }).toString();

/** Opens a recording, or throws. Pass the signer's public key; without it anyone could have signed the file. */
export function parseAndVerifyTrace(ndjson: string, publicKeyPem?: string): VerifiedTrace {
  const signatureAt = ndjson.lastIndexOf("\n", ndjson.length - 2) + 1;
  let lines: Array<Partial<Record<string, unknown>> | null>;
  try {
    lines = (ndjson.endsWith("\n") ? ndjson.slice(0, -1) : "").split("\n").map((line) => JSON.parse(line));
  } catch {
    throw new TraceVerificationError("invalid_format", "a line is not JSON");
  }
  const [header, ...entries] = lines;
  const footer = entries.pop();
  if (header?.kind !== "header" || header.format !== TRACE_FORMAT)
    throw new TraceVerificationError("invalid_format", `not a ${TRACE_FORMAT} file`);
  if (footer?.kind !== "signature")
    throw new TraceVerificationError("missing_signature", "the last line is not a signature");
  const signature = Buffer.from(String(footer.signature), "base64");
  let signer = "";
  try {
    const key = createPublicKey(publicKeyPem ?? String(footer.publicKeyPem));
    const isValid =
      key.asymmetricKeyType === "ed25519" &&
      pemOf(key) === footer.publicKeyPem &&
      signature.toString("base64") === footer.signature &&
      verify(null, Buffer.from(ndjson.slice(0, signatureAt)), key, signature);
    if (isValid) signer = pemOf(key);
  } catch (error) {
    throw new TraceVerificationError("signature_invalid", (error as Error).message);
  }
  if (!signer) throw new TraceVerificationError("signature_invalid", "changed, or signed with another key");
  return {
    header: header as unknown as TraceHeader,
    entries: entries as unknown as TraceEntry[],
    sha256: sha256(ndjson),
    publicKeyPem: signer,
    keyPinned: publicKeyPem !== undefined,
  };
}

/** Recordings whose signer this process knows, because it signed them or the daemon it asked did. */
const KNOWN = new WeakSet<SignedTrace>();
export const isKnownTrace = (trace: SignedTrace): boolean => KNOWN.has(trace);

/** A finished recording as `stop()` returns it. `compileTrace` takes it without being told the key. */
export function signedTrace(ndjson: string, summary: LeaseTraceSummary): SignedTrace {
  const { traceId, entryCount, sha256, publicKeyPem, droppedExchanges, droppedEntries } = summary;
  const trace: SignedTrace = {
    ndjson,
    traceId,
    entryCount,
    sha256,
    publicKeyPem,
    ...(droppedExchanges ? { droppedExchanges } : {}),
    ...(droppedEntries ? { droppedEntries } : {}),
  };
  KNOWN.add(trace);
  return trace;
}

/** Credentials in a URL's query or fragment: tokens, codes, signatures, session ids, keys. */
const SECRET_PARAM =
  /token|secret|passw(?:or)?d|session|(?:api|access)[-_]?key|credential|signature|^(?:key|auth|authorization|code|sig)$|[-_]sig$/i;

function scrubParams(params: string, isStripped: boolean): string | undefined {
  const all = [...new URLSearchParams(params)];
  if (!all.some(([name]) => SECRET_PARAM.test(name))) return undefined;
  const kept = all.flatMap(([name, value]) => {
    if (!SECRET_PARAM.test(name)) return [[name, value]];
    return isStripped ? [] : [[name, "[REDACTED]"]];
  });
  return new URLSearchParams(kept).toString();
}

/** Redacts the credentials in a URL, or strips them. A URL without any stays exactly as it is. */
export function scrubTraceUrl(raw: string, mode: "redact" | "strip" = "redact"): string {
  const url = URL.parse(raw);
  if (!url) return raw;
  const search = scrubParams(url.search.slice(1), mode === "strip");
  const hash = url.hash.includes("=") ? scrubParams(url.hash.slice(1), mode === "strip") : undefined;
  if (search === undefined && hash === undefined && !url.username && !url.password) return raw;
  if (search !== undefined) url.search = search;
  if (hash !== undefined) url.hash = hash;
  url.username = "";
  url.password = "";
  return url.href;
}

const EMBEDDED_URL = /https?:\/\/[^\s"'<>]*[^\s"'<>).,;]/g;
/** An address on the page's own site, as snapshots write it. */
const EMBEDDED_PATH = /(?<=[\s"'(=])[/#][^\s"'<>\]]*=[^\s"'<>\])]*/g;
const ANY_SITE = "http://site.invalid";
function scrubPath(path: string): string {
  const url = ANY_SITE + (path.startsWith("#") ? `/${path}` : path);
  const scrubbed = scrubTraceUrl(url);
  return scrubbed === url ? path : scrubbed.slice(ANY_SITE.length + Number(path.startsWith("#")));
}

/** Without credential headers, names in lower case. */
const plainHeaders = (headers: Readonly<Record<string, string>>) =>
  Object.fromEntries(
    Object.entries(headers).flatMap(([name, value]) =>
      isCredentialHeader(name) ? [] : [[name.toLowerCase(), value]],
    ),
  );

function boundBody(body: unknown) {
  const text = typeof body === "string" ? body : (JSON.stringify(body) ?? "");
  if (text.length <= MAX_BODY_CHARS) return { responseBody: body };
  return { responseBody: text.slice(0, MAX_BODY_CHARS), responseBodyTruncated: true };
}

/** The element a step acted on, from the page as it was last seen. */
function targetNode(target: ActionTarget | undefined, page?: PageSnapshot): SnapshotNode | undefined {
  if (typeof target === "object" && "tag" in target) return target;
  return page?.nodes?.[(target && refOf(target)) ?? ""];
}

/** One recording while it runs. */
class Recording {
  readonly startedAtMs = Date.now();
  droppedExchanges = 0;
  #droppedEntries = 0;
  readonly #lines: string[] = [];
  #bytes = 0;

  constructor(
    readonly traceId: string,
    readonly recordCredentialedGets: boolean,
    /** Calls of the page before this one are not in the recording. */
    public cursor: number,
    private readonly redact: (text: string) => string,
    header: Pick<TraceHeader, "principalId" | "startUrl">,
    /** The page that the refs of the next actions are on. */
    public page?: PageSnapshot,
  ) {
    this.#write({ kind: "header", format: TRACE_FORMAT, traceId, createdAtMs: this.startedAtMs, ...header });
  }

  #write(line: object, maxBytes = Number.POSITIVE_INFINITY): boolean {
    const scrub = (text: string) =>
      this.redact(text)
        .replace(EMBEDDED_URL, (url) => scrubTraceUrl(url))
        .replace(EMBEDDED_PATH, scrubPath);
    const text = JSON.stringify(mapStrings(line, scrub));
    const bytes = this.#bytes + Buffer.byteLength(text) + 1;
    if (bytes > maxBytes) return false;
    this.#lines.push(text);
    this.#bytes = bytes;
    return true;
  }

  add(entry: Entry, maxBytes = MAX_TRACE_BYTES - CLOSING_BYTES): void {
    const line = { ...entry, seq: this.#lines.length, timestampMs: Date.now() };
    // Once one entry is left out, so is every later one: a recording has no holes, only an end.
    if (this.#droppedEntries || !this.#write(line, maxBytes)) this.#droppedEntries += 1;
  }

  finish(privateKeyPem?: string): FinishedTrace {
    const droppedEntries = this.#droppedEntries;
    this.#droppedEntries = 0;
    if (droppedEntries)
      this.add({ kind: "gap", reason: "size_limit", dropped: droppedEntries }, MAX_TRACE_BYTES);
    const key =
      privateKeyPem ?? generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" });
    const publicKeyPem = pemOf(createPublicKey(key));
    const body = Buffer.from(`${this.#lines.join("\n")}\n`);
    const signature = sign(null, body, key).toString("base64");
    const footer = `${JSON.stringify({ kind: "signature", signature, publicKeyPem })}\n`;
    const file = new Uint8Array(Buffer.concat([body, Buffer.from(footer)]));
    const { traceId, startedAtMs, droppedExchanges } = this;
    return {
      file,
      summary: {
        traceId,
        sha256: sha256(file),
        bytes: file.byteLength,
        entryCount: this.#lines.length,
        publicKeyPem,
        droppedExchanges,
        droppedEntries,
        startedAtMs,
        stoppedAtMs: Date.now(),
        archived: false,
      },
    };
  }
}

export type SessionTraceOptions = StartLeaseTraceRequest;

export interface SessionTraceHandle {
  readonly traceId: string;
  readonly startedAtMs: number;
  /** On a daemon: settles once it has started recording. */
  readonly ready?: Promise<void>;
  /** Ends the recording and signs it, with a key made for it when none is given. */
  stop(privateKeyPem?: string): Promise<SignedTrace>;
}

export interface FinishedTrace {
  readonly summary: LeaseTraceSummary;
  /** The file the summary describes. */
  readonly file: Uint8Array<ArrayBuffer>;
}

/** A session's recordings: the one that runs, and the finished ones, which are never dropped for room. */
export class SessionTracer {
  #running?: Recording;
  #finished: FinishedTrace[] = [];
  #found: { target?: SnapshotNode; to?: SnapshotNode } = {};

  constructor(private readonly traffic: Pick<Traffic, "cursor" | "exchangesSince" | "settleCalls">) {}

  get active(): ActiveLeaseTraceSummary | undefined {
    if (!this.#running) return undefined;
    const { traceId, startedAtMs, droppedExchanges, recordCredentialedGets } = this.#running;
    return { traceId, startedAtMs, droppedExchanges, recordCredentialedGets };
  }
  get finished(): readonly FinishedTrace[] {
    return this.#finished;
  }
  find(traceId: string): FinishedTrace | undefined {
    return this.#finished.find(({ summary }) => summary.traceId === traceId);
  }
  releaseFinished(): void {
    this.#finished = [];
  }

  start(
    { traceId = randomUUID(), recordCredentialedGets = false }: SessionTraceOptions,
    {
      vault,
      page,
      ...header
    }: Pick<TraceHeader, "principalId" | "startUrl"> & { vault?: SecretResolver; page?: PageSnapshot },
  ): { readonly traceId: string; readonly startedAtMs: number } {
    if (this.#running) throw new TraceRefusedError("trace_already_active");
    if (this.find(traceId)) throw new TraceRefusedError("trace_already_exists");
    const heldBytes = this.#finished.reduce((sum, { file }) => sum + file.byteLength, 0);
    if (this.#finished.length >= MAX_TRACES_PER_LEASE || heldBytes + MAX_TRACE_BYTES > MAX_LEASE_TRACE_BYTES)
      throw new TraceRefusedError("trace_limit_exceeded");
    const redact = (text: string) => vault?.redact(text) ?? text;
    const cursor = this.traffic.cursor;
    this.#running = new Recording(traceId, recordCredentialedGets, cursor, redact, header, page);
    return this.#running;
  }

  async stop(privateKeyPem?: string, traceId = this.#running?.traceId): Promise<FinishedTrace> {
    if (!this.#running || this.#running.traceId !== traceId)
      throw new Error("Trace recording already stopped");
    await this.traffic.settleCalls();
    this.flush();
    const finished = this.#running.finish(privateKeyPem);
    this.#running = undefined;
    this.#finished.push(finished);
    return finished;
  }

  navigated(url: string, finalUrl: string, status?: number): void {
    if (this.#running) this.#running.page = undefined;
    this.#running?.add({ kind: "navigate", url, finalUrl, status });
  }

  saw(page: PageSnapshot): void {
    if (this.#running) this.#running.page = page;
    const { url, snapshotId, tree, estimatedTokens } = page;
    this.#running?.add({ kind: "snapshot", url, snapshotId, tree, estimatedTokens });
  }

  /** The control that the step under way has named. */
  found(node: SnapshotNode, as: "target" | "to" = "target"): void {
    this.#found[as] = node;
  }

  acted(step: ActionStep, { effect, url, evidence }: Pick<ActReceipt, "effect" | "url" | "evidence">): void {
    const found = this.#found;
    this.#found = {};
    const { page } = this.#running ?? {};
    if (!this.#running) return;
    const describe = (as: "target" | "to") => {
      const target = (step as Partial<Record<typeof as, ActionTarget>>)[as];
      const node = found[as] ?? targetNode(target, page);
      return node && { role: node.role, name: node.label ?? (node.name || undefined) };
    };
    const asJson = (key: string, value: unknown) => {
      if (key === "target" || key === "to") return refOf(value as ActionTarget) ?? value;
      return value instanceof RegExp ? String(value) : value;
    };
    this.#running.add({
      kind: "action",
      step: JSON.parse(JSON.stringify(step, asJson)),
      effect,
      refusalReason: effect === "refused" ? evidence.reason : undefined,
      urlAfter: url,
      requestMatched: evidence.requestMatched,
      targetDescriptor: describe("target"),
      toDescriptor: describe("to"),
    });
    if (step.op === "goto") this.#running.page = undefined;
  }

  /** Records what the page fetched since the last call, after the step that caused it. */
  flush(): void {
    const running = this.#running;
    if (!running) return;
    const { exchanges, nextCursor, dropped } = this.traffic.exchangesSince(running.cursor);
    running.cursor = nextCursor;
    running.droppedExchanges += dropped;
    if (dropped) running.add({ kind: "gap", reason: "http_ring_overrun", dropped });
    // Only what a replay can ask for again without the page; with a login only when that was wanted.
    const isReplayable = ({ method, contentType, authRequired }: CapturedApiExchange) =>
      method === "GET" && /json/i.test(contentType) && (!authRequired || running.recordCredentialedGets);
    for (const { method, url, status, contentType, authRequired, ...exchange } of exchanges.filter(
      isReplayable,
    ))
      running.add({
        kind: "http",
        method,
        url: redactUrl(url),
        status,
        contentType,
        requestHeaders: plainHeaders(exchange.requestHeaders),
        responseHeaders: plainHeaders(exchange.responseHeaders),
        ...boundBody(exchange.responseBody),
        ...(authRequired ? { credentialed: true } : {}),
      });
  }

  /** Tab changes are not in the format, so a replay would act on the wrong page. */
  assertOff(op: string): void {
    if (this.#running) throw new Error(`${op}() is not recorded into traces; stop the trace recording first`);
  }
}
