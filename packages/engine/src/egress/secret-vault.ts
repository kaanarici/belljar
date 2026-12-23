// SPDX-License-Identifier: Apache-2.0
import { setImmediate as nextLoop } from "node:timers/promises";
import type * as Contracts from "@belljar/contracts";
import { isValidSecretName, SecretVaultError } from "@belljar/contracts";
import { dense, densePlaces, Needles } from "../needles.ts";
import { CopyFinder, copiesOf, remainsOf, STEP, written } from "./secret-copies.ts";
import { decodeBase32, generateTotp, TOTP_PERIOD_MS } from "./totp.ts";

export const SECRET_SCAN_BODY_LIMIT = 256 * 1024;
const DEFAULT_MIN_LENGTH = 6;
/** Without what a reader skips, a shorter secret is too common to look for. */
const MIN_DENSE_LENGTH = 6;
const MIN_TOTP_KEY_BYTES = 10;
/** A code still works in the window after its own. */
const TOTP_GUARDED_WINDOWS = 2;
const TOTP_CODES_REMEMBERED = 16;
const EMPTY = Buffer.alloc(0);

/** One session's secret, with its value. It never leaves the process that has the session. */
export interface StoredSecret {
  readonly handle: Contracts.SecretHandle;
  readonly value: string;
  /** What must not leave: of a TOTP seed also what it is without spaces. */
  readonly guarded: readonly string[];
  /** Set for TOTP, whose `value` is the seed. */
  readonly totpKey?: Buffer;
  /** Codes handed out, newest last. */
  readonly issued: Array<{ code: string; guardedUntilMs: number }>;
}

/** Whose copy something is. A code may leave once it no longer works. */
interface Guarded {
  readonly secret: StoredSecret;
  readonly untilMs: number;
}

export interface OutboundRequest {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: string | Uint8Array;
}

/** Scans a body as it streams, holding back enough bytes that no part of a secret is ever forwarded. */
export interface BodyScanner {
  push(chunk: Uint8Array): { readonly forward: Buffer; readonly exfil: Contracts.ExfilAttemptEvent | null };
  /** The held-back bytes, once the body has ended cleanly. */
  end(): Buffer;
}

/** Headers a page cannot write, or only as text that Chrome reports whole. */
const WRITTEN_BY_CHROME = /^(?:sec-.*|user-agent|origin|referer|cookie|host|date)$/i;

let lastTurn: Promise<unknown> = Promise.resolve();
/** Resolves once everything else has had a turn. Scans queue here together, so many at once delay it no more than one. */
function turn(): Promise<unknown> {
  lastTurn = lastTurn.then(() => nextLoop());
  return lastTurn;
}

/** `scanner.push` for a chunk of any size, with a turn for everything else before each step. */
export async function pushInTurns(
  scanner: BodyScanner,
  chunk: Uint8Array,
): Promise<ReturnType<BodyScanner["push"]>> {
  const forward: Buffer[] = [];
  for (let from = 0; from < chunk.length; from += STEP) {
    await turn();
    const scanned = scanner.push(chunk.subarray(from, from + STEP));
    if (scanned.exfil) return scanned;
    forward.push(scanned.forward);
  }
  return { forward: Buffer.concat(forward), exfil: null };
}

/**
 * The bytes a text from Chrome or Node may stand for. Node gives a header one character per byte; Chrome has
 * decoded it as UTF-8 already. The text does not say which, so both count.
 */
const charsetsOf = (text: string): ("utf8" | "latin1")[] =>
  /[\x80-\xff]/.test(text) && !/[^\0-\xff]/.test(text) ? ["utf8", "latin1"] : ["utf8"];

function counted(exposed: readonly StoredSecret[]): (whose: Guarded) => boolean {
  const now = Date.now();
  return ({ secret, untilMs }) => untilMs > now && exposed.includes(secret);
}

function httpOrigin(raw: string): string | undefined {
  const url = raw.includes("*") ? null : URL.parse(raw);
  return url && /^https?:$/.test(url.protocol) ? url.origin : undefined;
}

/**
 * Named secrets and the guard around them: a value resolves only on its own origins, requests carrying it
 * (or a common encoding of it) anywhere else are caught, and text that leaves the browser is redacted.
 */
export class SecretVault implements Contracts.SecretResolver {
  readonly #secrets = new Map<string, StoredSecret>();
  readonly #listeners = new Set<() => void>();
  /** What was made for the secrets there were at this version, each part when it was first needed. */
  #made = { version: 0, parts: new Map<string, unknown>() };
  #changes = 0;
  #sealed = false;

  constructor(private readonly limit = Number.POSITIVE_INFINITY) {}

  get size(): number {
    return this.#secrets.size;
  }

  register(name: string, value: string, options: Contracts.SecretScopeOptions): Contracts.SecretHandle {
    const invalid = (detail: string) => new SecretVaultError("invalid_secret", detail);
    if (this.#sealed) throw invalid("the session is closing");
    if (!isValidSecretName(name)) throw invalid("name must be 1-64 chars of [A-Za-z0-9_.-]");
    if (this.#secrets.size >= this.limit && !this.#secrets.has(name)) {
      throw new SecretVaultError("secret_limit_exceeded", `a lease holds at most ${this.limit} secrets`);
    }
    const { type = "literal" } = options;
    if (type !== "literal" && type !== "totp") throw invalid(`${name} has an unknown type`);
    const totpKey = type === "totp" ? decodeBase32(value) : undefined;
    if (totpKey && totpKey.length < MIN_TOTP_KEY_BYTES) {
      throw invalid(`${name} TOTP seed is shorter than 80 bits`);
    }
    const minLength = Math.max(1, options.minLength ?? DEFAULT_MIN_LENGTH);
    if (value.length < minLength) throw invalid(`${name} is shorter than ${minLength} chars`);
    const allowedOrigins = new Set<string>();
    for (const raw of options.allowedOrigins) {
      const origin = httpOrigin(raw);
      if (!origin) throw invalid(`${name} has an invalid or wildcard origin`);
      allowedOrigins.add(origin);
    }
    if (allowedOrigins.size === 0) throw invalid(`${name} needs at least one allowed origin`);
    const principalId = options.principalId?.trim();
    if (principalId === "") throw invalid(`${name} has an empty principalId`);

    const handle = Object.freeze({
      name,
      allowedOrigins: Object.freeze([...allowedOrigins]),
      ...(principalId ? { principalId } : {}),
      ...(totpKey ? { type: "totp" as const } : {}),
    });
    const guarded = totpKey ? [value, value.replace(/[\s=-]/g, "").toUpperCase()] : [value];
    this.#secrets.set(name, { handle, value, guarded, totpKey, issued: [] });
    this.#hasMore();
    return handle;
  }
  #hasMore(): void {
    this.#changes += 1;
    for (const listener of this.#listeners) listener();
  }

  /** For `copyFrom` of a copy of this session. */
  contents(): readonly StoredSecret[] {
    return this.#all();
  }
  /**
   * Guards and fills what the session it is a copy of does, also the codes handed out there. For a session that has
   * had no page yet.
   */
  async copyFrom(secrets: readonly StoredSecret[], arm: () => Promise<unknown>): Promise<void> {
    if (!secrets.length) return;
    for (const secret of secrets)
      this.#secrets.set(secret.handle.name, { ...secret, issued: [...secret.issued] });
    this.#hasMore();
    await arm();
  }

  /** Registers, then waits for `arm`; if that fails, `name` means again whatever it meant before. */
  async registerArmed(
    name: string,
    value: string,
    options: Contracts.SecretScopeOptions,
    arm: () => Promise<unknown> | undefined,
  ): Promise<Contracts.SecretHandle> {
    const before = this.#secrets.get(name);
    const handle = this.register(name, value, options);
    try {
      await arm();
      return handle;
    } catch (error) {
      if (this.#secrets.get(name)?.handle === handle) {
        if (before) this.#secrets.set(name, before);
        else this.#secrets.delete(name);
        this.#changes += 1;
      }
      throw error;
    }
  }

  /** Runs `listener` after every registration; returns how to stop. */
  onRegister(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => void this.#listeners.delete(listener);
  }

  delete(name: string): boolean {
    this.#changes += 1;
    return this.#secrets.delete(name);
  }

  list(): Contracts.SecretHandle[] {
    return this.#all().map((secret) => secret.handle);
  }

  /** A secret scoped to another principal looks the same as a missing one. */
  getHandle(name: string, principalId?: string): Contracts.SecretHandle | undefined {
    return this.#visible(name, principalId)?.handle;
  }

  resolveForOrigin(name: string, currentOrigin: string, principalId?: string): string {
    const secret = this.#sealed ? undefined : this.#visible(name, principalId);
    if (!secret) throw new SecretVaultError("unknown_secret", `no secret named ${name}`);
    const origin = httpOrigin(currentOrigin);
    if (!origin || !secret.handle.allowedOrigins.includes(origin)) {
      throw new SecretVaultError("origin_not_allowed", `${name} is not allowed on ${origin ?? "this page"}`);
    }
    return secret.totpKey ? this.#issueCode(secret, secret.totpKey) : secret.value;
  }

  #visible(name: string, principalId: string | undefined): StoredSecret | undefined {
    const secret = this.#secrets.get(name);
    const owner = secret?.handle.principalId;
    return owner === undefined || owner === principalId ? secret : undefined;
  }

  #issueCode({ issued }: StoredSecret, key: Buffer): string {
    const now = Date.now();
    const code = generateTotp(key, now);
    const guardedUntilMs = (Math.floor(now / TOTP_PERIOD_MS) + TOTP_GUARDED_WINDOWS) * TOTP_PERIOD_MS;
    if (!issued.some((earlier) => earlier.code === code && earlier.guardedUntilMs === guardedUntilMs)) {
      issued.push({ code, guardedUntilMs });
      if (issued.length > TOTP_CODES_REMEMBERED) issued.shift();
      this.#changes += 1;
    }
    return code;
  }

  /** The first secret found leaving for an origin outside its scope: in the URL, a header, or the body. */
  inspectOutbound(request: OutboundRequest): Contracts.ExfilAttemptEvent | null {
    const steps = this.#inspect(request);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  /** The same for a body that may be long: everything else goes on while it is scanned. */
  async inspectInTurns(request: OutboundRequest): Promise<Contracts.ExfilAttemptEvent | null> {
    const steps = this.#inspect(request);
    let step = steps.next();
    for (; !step.done; step = steps.next()) await turn();
    return step.value;
  }

  *#inspect({
    url,
    headers = {},
    body = "",
  }: OutboundRequest): Generator<void, Contracts.ExfilAttemptEvent | null> {
    if (!this.guards(url)) return null;
    const parts: [Contracts.ExfilAttemptEvent["location"], string | Uint8Array][] = [
      ["url", url],
      ...Object.entries(headers).map(([name, value]): ["header", string] => ["header", `${name}: ${value}`]),
      ["body", body],
    ];
    for (const [location, part] of parts)
      for (const bytes of typeof part === "string"
        ? charsetsOf(part).map((c) => Buffer.from(part, c))
        : [part]) {
        const scanner = this.#scanner(url, location);
        for (let from = 0; scanner && from < bytes.length; from += STEP) {
          if (from > 0) yield;
          const { exfil } = scanner.push(bytes.subarray(from, from + STEP));
          if (exfil) return exfil;
        }
      }
    return null;
  }

  /** Whether any secret must not go to `url`. */
  guards(url: string): boolean {
    return this.#exposedTo(url).length > 0;
  }

  /** The refusal for a body nobody could read; null when no secret is exposed to that origin anyway. */
  unscannableBody(url: string): Contracts.ExfilAttemptEvent | null {
    const [first] = this.#exposedTo(url);
    return first ? this.#event(first, url, "body", "unscannable") : null;
  }

  /**
   * The refusal for a request whose `headers`, as Chrome reports them when it pauses one, may leave a copy out: null
   * when nothing in them is what would be left of one.
   */
  hiddenCopy(url: string, headers: Readonly<Record<string, string>>): Contracts.ExfilAttemptEvent | null {
    const counts = counted(this.#exposedTo(url));
    for (const [name, value] of Object.entries(headers)) {
      const secret = this.#partIn(name, value, counts);
      if (secret) return this.#event(secret, url, "header", "unscannable");
    }
    return null;
  }
  /** Whether a header, as Chrome reports it, holds what may be left of any secret. */
  showsPart(name: string, value: string): boolean {
    return this.#partIn(name, value, () => true) !== undefined;
  }
  #partIn(name: string, value: string, counts: (whose: Guarded) => boolean): StoredSecret | undefined {
    if (!this.size || WRITTEN_BY_CHROME.test(name)) return undefined;
    return this.#remains.find(Buffer.from(value), counts)[0]?.owner.secret;
  }

  /** Null when no secret is exposed to the origin of `url`. */
  bodyScanner(url: string): BodyScanner | null {
    return this.#scanner(url, "body");
  }
  #scanner(url: string, location: Contracts.ExfilAttemptEvent["location"]): BodyScanner | null {
    const exposed = this.#exposedTo(url);
    if (!exposed.length) return null;
    const search = this.#copies.search(counted(exposed));
    return {
      push: (chunk) => {
        const { copies, clear } = search.push(chunk);
        const [copy] = copies;
        if (!copy) return { forward: clear, exfil: null };
        return { forward: EMPTY, exfil: this.#event(copy.owner.secret, url, location, copy.encoding) };
      },
      end: search.end,
    };
  }

  /** Socket frames cannot be scanned, so a WebSocket may only go where every secret may go. */
  allowsWebSocket(url: string): boolean {
    return !this.guards(url.replace(/^ws/i, "http"));
  }

  /** The origins every secret allows. */
  sharedOrigins(): string[] {
    const [first, ...rest] = this.#all().map((secret) => secret.handle.allowedOrigins);
    return (first ?? []).filter((origin) => rest.every((origins) => origins.includes(origin)));
  }

  redact(text: string): string {
    if (!this.size) return text;
    let out = text;
    for (const charset of charsetsOf(text)) out = this.#redactCopies(out, charset);
    // What was just written is no text of the page.
    return out
      .split(this.#tags)
      .map((part, i) => (i % 2 ? part : this.#redactReadable(part)))
      .join("");
  }
  /** For texts that stand beside each other, such as fields for one digit each: a secret may take up several. */
  redactRow(texts: readonly string[]): string[] {
    const out = texts.map((text) => this.redact(text));
    if (!this.size || texts.length < 2) return out;
    const parts = texts.map(dense);
    const starts = new Map<number, number>();
    let length = 0;
    for (const [i, part] of parts.entries()) {
      if (part) starts.set(length, i);
      length += part.length;
    }
    for (const { name, needles } of this.#readable)
      for (const [from, to] of needles.find(parts.join(""))) {
        const first = starts.get(from);
        const next = to === length ? parts.length : starts.get(to);
        // Where it takes up only a part of a text, the rest is about something else.
        if (first === undefined || next === undefined || next - first < 2) continue;
        for (let i = first; i < next; i++) if (parts[i]) out[i] = `[REDACTED:${name}]`;
      }
    return out;
  }
  /** Copies that are not exact, but that a person or a model still reads as the secret. */
  #redactReadable(text: string): string {
    const compact = dense(text);
    if (compact.length < MIN_DENSE_LENGTH) return text;
    const found = this.#readable.flatMap(({ name, needles }) =>
      needles.find(compact).map(([from, to]) => ({ name, from, to })),
    );
    if (!found.length) return text;
    const places = densePlaces(text);
    const isDigit = (at: number) => /\d/.test(text.charAt(at));
    found.sort((a, b) => a.from - b.from || b.to - a.to);
    let [out, done] = ["", 0];
    for (const { name, from, to } of found) {
      const [start = 0, last = 0] = [places[from], places[to - 1]];
      const end = last + String.fromCodePoint(text.codePointAt(last) ?? 0).length;
      if (start < done) continue;
      // A code is not a part of a longer number.
      if ((isDigit(start) && isDigit(start - 1)) || (isDigit(last) && isDigit(end))) continue;
      out += `${text.slice(done, start)}[REDACTED:${name}]`;
      done = text.charAt(end) === "…" ? end + 1 : end;
    }
    return out + text.slice(done);
  }
  #redactCopies(text: string, charset: "utf8" | "latin1"): string {
    const bytes = Buffer.from(text, charset);
    const copies = this.#copies.find(bytes, () => true);
    copies.sort((a, b) => a.start - b.start || b.end - a.end);
    let [out, from] = ["", 0];
    for (const { start, end, owner } of copies) {
      if (start >= from)
        out += `${bytes.toString(charset, from, start)}[REDACTED:${owner.secret.handle.name}]`;
      from = Math.max(from, end);
    }
    return copies.length ? out + bytes.toString(charset, from) : text;
  }

  /** What each secret looks like where somebody shows it. */
  spellings(): readonly string[] {
    return this.#once("spellings", () => [...new Set(this.#all().flatMap(spellingsOf))]);
  }
  get #readable(): readonly { readonly name: string; readonly needles: Needles }[] {
    return this.#once("readable", () =>
      this.#all().map((secret) => ({
        name: secret.handle.name,
        needles: new Needles(spellingsOf(secret).filter((text) => dense(text).length >= MIN_DENSE_LENGTH)),
      })),
    );
  }
  get #tags(): RegExp {
    return this.#once("tags", () => {
      const names = this.#all().map(({ handle }) => handle.name.replaceAll(".", "\\."));
      return new RegExp(`(\\[REDACTED:(?:${names.join("|")})\\])`);
    });
  }

  /** Stops filling and registering while the session closes; guarding and redaction go on. */
  seal(): void {
    this.#sealed = true;
  }

  clear(): void {
    this.seal();
    this.#secrets.clear();
    this.#changes += 1;
  }

  #all(): StoredSecret[] {
    return [...this.#secrets.values()];
  }

  /** The secrets that may not go to `url`. */
  #exposedTo(url: string): StoredSecret[] {
    const origin = httpOrigin(url);
    return this.#all().filter(({ handle }) => !origin || !handle.allowedOrigins.includes(origin));
  }

  #once<T>(part: string, make: () => T): T {
    if (this.#made.version !== this.#changes) this.#made = { version: this.#changes, parts: new Map() };
    const { parts } = this.#made;
    if (!parts.has(part)) parts.set(part, make());
    return parts.get(part) as T;
  }
  get #copies(): CopyFinder<Guarded> {
    return this.#once("copies", () => new CopyFinder(this.#guarded(copiesOf)));
  }
  get #remains(): CopyFinder<Guarded> {
    return this.#once("remains", () => new CopyFinder(this.#guarded(remainsOf)));
  }
  *#guarded(sought: typeof copiesOf<Guarded>): ReturnType<typeof copiesOf<Guarded>> {
    for (const secret of this.#all()) {
      yield* sought({ secret, untilMs: Number.POSITIVE_INFINITY }, secret.guarded);
      for (const { code, guardedUntilMs } of secret.issued)
        yield* sought({ secret, untilMs: guardedUntilMs }, [code]);
    }
  }

  #event(
    secret: StoredSecret,
    url: string,
    location: Contracts.ExfilAttemptEvent["location"],
    encoding: Contracts.ExfilEncoding,
  ): Contracts.ExfilAttemptEvent {
    return {
      secretName: secret.handle.name,
      targetOrigin: this.redact(httpOrigin(url) ?? ""),
      url: this.redact(url),
      location,
      encoding,
      timestampMs: Date.now(),
    };
  }
}

const spellingsOf = ({ value, guarded, issued }: StoredSecret): string[] => [
  value,
  ...written([...guarded, ...issued.map(({ code }) => code)]).map(({ bytes }) => bytes.toString()),
];

/** Header values with every secret redacted. */
export function scrubHeaderValues(
  headers: Record<string, string>,
  vault: Contracts.SecretResolver | undefined,
): Record<string, string> {
  if (!vault?.size) return headers;
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, vault.redact(value)]));
}
