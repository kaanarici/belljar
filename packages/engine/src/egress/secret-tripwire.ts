// SPDX-License-Identifier: Apache-2.0
import { setImmediate as nextLoop } from "node:timers/promises";
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { isLoopbackHost, SecretVaultError } from "@belljar/contracts";
import {
  type SecretInjectionRule,
  validateBlindInjectValue,
  validateSecretInjectionRule,
} from "@belljar/contracts/secrets";
import { type BlindInjectionEntry, matchesBlindRule } from "./blind-injection.ts";
import { copiesOf, remainsOf, SecretMatcher, stringCharsets } from "./secret-needles.ts";
import { decodeBase32, generateTotp, TOTP_PERIOD_MS } from "./totp.ts";

const DEFAULT_MIN_LENGTH = 6;
const SECRET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** Registration handle returned by `registerWithRestore` for safe commit or rollback. */
export interface SecretRegistrationTx {
  readonly handle: Contracts.SecretHandle;
  commit(): void;
  rollback(): void;
}
export const SECRET_SCAN_BODY_LIMIT = 256 * 1024;
/** What is scanned of a body before anything else gets a turn; at most a few milliseconds of work. */
const SCAN_STEP = 16 * 1024;
/** A copy may take this many bytes, or this many times its secret's length. No more than that is held back. */
const MAX_COPY = 64 * 1024;
const MAX_STRETCH = 16;
const TRUNCATED_PREFIX_MIN = 6;
const EMPTY = Buffer.alloc(0);
const TOTP_MIN_KEY_BYTES = 10;
const TOTP_TRIPWIRE_WINDOWS = 2;
const TOTP_REDACTION_KEEP = 16;

export interface OutboundRequest {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: string | Uint8Array;
}

let lastTurn: Promise<unknown> = Promise.resolve();
/** Resolves once everything else has had a turn. Scans queue here together, so many at once hold up no more than one. */
function turn(): Promise<unknown> {
  lastTurn = lastTurn.then(() => nextLoop());
  return lastTurn;
}

/** Streaming body scan for one request, holding back what could still become a copy. */
export interface BodyScanner {
  /** Scans `chunk` with the held-back tail; returns the bytes now safe to forward, or the hit. */
  push(chunk: Uint8Array): { readonly forward: Buffer; readonly exfil: Contracts.ExfilAttemptEvent | null };
  /** Releases the held-back tail once the body has ended cleanly. */
  end(): Buffer;
}

/** `scanner.push` for a chunk of any size: everything else has a turn before each step. */
export async function pushInTurns(
  scanner: BodyScanner,
  chunk: Uint8Array,
): Promise<ReturnType<BodyScanner["push"]>> {
  const forward: Buffer[] = [];
  for (let from = 0; from < chunk.length; from += SCAN_STEP) {
    await turn();
    const scanned = scanner.push(chunk.subarray(from, from + SCAN_STEP));
    if (scanned.exfil) return scanned;
    forward.push(scanned.forward);
  }
  return { forward: Buffer.concat(forward), exfil: null };
}

interface StoredSecret {
  readonly handle: Contracts.SecretHandle;
  readonly value: string;
  /** The value as a snapshot renders it (whitespace collapsed), for truncated-prefix redaction. */
  readonly rendered: string;
  /** TOTP key bytes; `value` is then the base32 seed, which is guarded like a literal secret. */
  readonly totpKey?: Buffer;
  /** Every value that must not leave: a TOTP seed counts without its spaces too. */
  readonly guarded: readonly string[];
  /** TOTP codes handed out, newest last, and the time each leaves the tripwire. */
  readonly issued: Array<{ readonly code: string; readonly tripwireUntilMs: number }>;
}

/** Whose copy a match is. TOTP codes leave the tripwire before their secret does. */
interface Guarded {
  readonly secret: StoredSecret;
  readonly untilMs: number;
}

/** Headers a page cannot write, or only as text that Chrome reports whole. */
const WRITTEN_BY_CHROME = /^(?:sec-.*|user-agent|origin|referer|cookie|host|date)$/i;

function counted(exposed: ReadonlySet<StoredSecret>): (owner: Guarded) => boolean {
  const now = Date.now();
  return ({ secret, untilMs }) => exposed.has(secret) && untilMs > now;
}

function canonicalOrigin(raw: string): string | null {
  return raw.includes("*") ? null : httpOrigin(raw);
}

function httpOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** `ws:`/`wss:` URLs compare against their `http:`/`https:` origin. */
function websocketHttpOrigin(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol === "ws:") url.protocol = "http:";
    else if (url.protocol === "wss:") url.protocol = "https:";
    return httpOrigin(url.href);
  } catch {
    return null;
  }
}

function visibleTo(secret: StoredSecret, principalId: string | undefined): boolean {
  return secret.handle.principalId === undefined || secret.handle.principalId === principalId;
}

function validateInjection(
  name: string,
  type: Contracts.SecretType,
  value: string,
  inject: SecretInjectionRule,
  allowedOrigins: readonly string[],
): SecretInjectionRule {
  if (type === "totp")
    throw new SecretVaultError("invalid_secret", "TOTP secrets cannot use blind injection");
  for (const origin of allowedOrigins) {
    const parsed = URL.parse(origin);
    if (parsed?.protocol === "http:" && !isLoopbackHost(parsed.hostname)) {
      throw new SecretVaultError(
        "invalid_secret",
        `${name} blind injection requires https for non-loopback origins`,
      );
    }
  }
  const rule = validateSecretInjectionRule(inject);
  if (!rule.ok)
    throw new SecretVaultError("invalid_secret", `${name} has an invalid inject rule: ${rule.reason}`);
  const bad = validateBlindInjectValue(value, rule.value.target);
  if (bad) throw new SecretVaultError("invalid_secret", `${name} value cannot be blind-injected: ${bad}`);
  return rule.value;
}

export class SecretVault implements Contracts.SecretResolver {
  readonly #secrets = new Map<string, StoredSecret>();
  readonly #registerListeners = new Set<() => void>();
  #sealed = false;
  /** Finds every secret at once; built when first needed after a change. */
  #matcher: SecretMatcher<Guarded> | undefined;
  /** Finds what Chrome's report of a header leaves of a copy it does not show whole. */
  #remains: SecretMatcher<Guarded> | undefined;

  register(name: string, value: string, options: Contracts.SecretScopeOptions): Contracts.SecretHandle {
    const tx = this.registerWithRestore(name, value, options);
    tx.commit();
    return tx.handle;
  }

  /** Registers `name` and returns a commit/rollback handle that restores any prior entry safely on failure. */
  registerWithRestore(
    name: string,
    value: string,
    options: Contracts.SecretScopeOptions,
  ): SecretRegistrationTx {
    if (this.#sealed) {
      throw new SecretVaultError("invalid_secret", "secret vault sealed for lease teardown");
    }
    if (!SECRET_NAME.test(name)) {
      throw new SecretVaultError("invalid_secret", "name must be 1-64 chars of [A-Za-z0-9_.-]");
    }
    const type = options.type ?? "literal";
    if (type !== "literal" && type !== "totp") {
      throw new SecretVaultError("invalid_secret", `${name} has an unknown type`);
    }
    const totpKey = type === "totp" ? decodeBase32(value) : undefined;
    if (totpKey && totpKey.length < TOTP_MIN_KEY_BYTES) {
      throw new SecretVaultError("invalid_secret", `${name} TOTP seed is shorter than 80 bits`);
    }
    const minLength = Math.max(1, options.minLength ?? DEFAULT_MIN_LENGTH);
    if (value.length < minLength) {
      throw new SecretVaultError("invalid_secret", `${name} is shorter than ${minLength} chars`);
    }
    if (options.allowedOrigins.length === 0) {
      throw new SecretVaultError("invalid_secret", `${name} needs at least one allowed origin`);
    }
    const allowedOrigins: string[] = [];
    for (const raw of options.allowedOrigins) {
      const origin = canonicalOrigin(raw);
      if (origin === null) {
        throw new SecretVaultError("invalid_secret", `${name} has an invalid or wildcard origin`);
      }
      if (!allowedOrigins.includes(origin)) allowedOrigins.push(origin);
    }
    const inject = options.inject
      ? validateInjection(name, type, value, options.inject, allowedOrigins)
      : undefined;
    const principalId = options.principalId?.trim();
    if (options.principalId !== undefined && !principalId) {
      throw new SecretVaultError("invalid_secret", `${name} has an empty principalId`);
    }
    const handle: Contracts.SecretHandle = Object.freeze({
      name,
      allowedOrigins: Object.freeze(allowedOrigins),
      ...(principalId ? { principalId } : {}),
      ...(totpKey ? { type: "totp" as const } : {}),
      ...(inject ? { inject } : {}),
      ...(inject && options.allowDomFill !== true ? { blindOnly: true } : {}),
    });
    const rendered = value.replace(/\s+/g, " ").trim();
    const prior = this.#secrets.get(name);
    const next: StoredSecret = {
      handle,
      value,
      guarded: totpKey ? [value, value.replace(/[\s=-]/g, "").toUpperCase()] : [value],
      rendered,
      ...(totpKey ? { totpKey } : {}),
      issued: [],
    };
    this.#secrets.set(name, next);
    this.#changed();
    for (const listener of [...this.#registerListeners]) {
      try {
        listener();
      } catch (error) {
        debuglog("belljar")(`secret-tripwire: register listener failed: ${String(error)}`);
      }
    }
    let settled = false;
    return {
      handle,
      commit: () => {
        if (settled) return;
        settled = true;
        prior?.totpKey?.fill(0);
      },
      rollback: () => {
        if (settled) return;
        settled = true;
        if (this.#secrets.get(name) !== next) return;
        next.totpKey?.fill(0);
        if (prior) this.#secrets.set(name, prior);
        else this.#secrets.delete(name);
        this.#changed();
      },
    };
  }

  /** Runs `listener` synchronously after every successful `register`; returns an idempotent unsubscribe. */
  onRegister(listener: () => void): () => void {
    const entry = () => listener();
    this.#registerListeners.add(entry);
    return () => {
      this.#registerListeners.delete(entry);
    };
  }

  /** Metadata for `name`; a secret scoped to another principal is indistinguishable from a missing one. */
  getHandle(name: string, principalId?: string): Contracts.SecretHandle | undefined {
    const secret = this.#secrets.get(name);
    return secret && visibleTo(secret, principalId) ? secret.handle : undefined;
  }

  resolveForOrigin(name: string, currentOrigin: string, principalId?: string): string {
    if (this.#sealed) {
      throw new SecretVaultError("unknown_secret", "secret vault sealed for lease teardown");
    }
    const secret = this.#secrets.get(name);
    if (!secret || !visibleTo(secret, principalId)) {
      throw new SecretVaultError("unknown_secret", `no secret named ${name}`);
    }
    if (secret.handle.blindOnly === true) {
      throw new SecretVaultError(
        "blind_only_secret",
        `${name} is blind-inject only and cannot be filled into page DOM`,
      );
    }
    const origin = httpOrigin(currentOrigin);
    if (origin === null || !secret.handle.allowedOrigins.includes(origin)) {
      throw new SecretVaultError("origin_not_allowed", `${name} is not allowed on ${origin ?? "this page"}`);
    }
    if (!secret.totpKey) return secret.value;
    const now = Date.now();
    const code = generateTotp(secret.totpKey, now);
    const tripwireUntilMs = (Math.floor(now / TOTP_PERIOD_MS) + TOTP_TRIPWIRE_WINDOWS) * TOTP_PERIOD_MS;
    const existing = secret.issued.findIndex((i) => i.code === code);
    if (existing !== -1) secret.issued.splice(existing, 1);
    secret.issued.push({ code, tripwireUntilMs });
    if (secret.issued.length > TOTP_REDACTION_KEEP) secret.issued.shift();
    this.#changed();
    return code;
  }

  /** Blind injections whose origin, path, and method match `url`/`method`, for `principalId`'s session. */
  resolveBlindInjections(url: string, method: string, principalId?: string): BlindInjectionEntry[] {
    if (this.#sealed) return [];
    const parsed = URL.parse(url);
    if (!parsed) return [];
    const out: BlindInjectionEntry[] = [];
    for (const secret of this.#secrets.values()) {
      const { handle } = secret;
      if (!handle.inject || !visibleTo(secret, principalId)) continue;
      const entry: BlindInjectionEntry = {
        secretName: handle.name,
        value: secret.value,
        rule: handle.inject,
        allowedOrigins: handle.allowedOrigins,
        ...(handle.principalId ? { principalId: handle.principalId } : {}),
      };
      if (matchesBlindRule(parsed, method, entry)) out.push(entry);
    }
    return out;
  }

  /** First secret found (URL, headers, then the whole body) in a request bound outside its scope, or `null`. */
  inspectOutbound(request: OutboundRequest): Contracts.ExfilAttemptEvent | null {
    const steps = this.#inspect(request);
    let step = steps.next();
    while (!step.done) step = steps.next();
    return step.value;
  }

  /** The same for a request whose body may be large: other work goes on while it is scanned. */
  async inspectInTurns(request: OutboundRequest): Promise<Contracts.ExfilAttemptEvent | null> {
    const steps = this.#inspect(request);
    let step = steps.next();
    for (; !step.done; step = steps.next()) await turn();
    return step.value;
  }

  *#inspect({
    url,
    headers = {},
    body = EMPTY,
  }: OutboundRequest): Generator<void, Contracts.ExfilAttemptEvent | null> {
    const exposed = this.#exposedTo(httpOrigin(url) ?? "");
    if (exposed.size === 0) return null;
    const inUrl = this.#scanString(exposed, url, url, "url");
    if (inUrl) return inUrl;
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      const line = `${key}: ${typeof value === "string" ? value : value.join(", ")}`;
      const inHeader = this.#scanString(exposed, line, url, "header");
      if (inHeader) return inHeader;
    }
    const readings =
      typeof body === "string" ? stringCharsets(body).map((c) => Buffer.from(body, c)) : [body];
    for (const bytes of readings) {
      const scanner = this.bodyScanner(url);
      for (let from = 0; scanner && from < bytes.length; from += SCAN_STEP) {
        if (from > 0) yield;
        const { exfil } = scanner.push(bytes.subarray(from, from + SCAN_STEP));
        if (exfil) return exfil;
      }
    }
    return null;
  }

  /**
   * The refusal for a request to `url` whose body could not be read: `null` when no secret is exposed to
   * that origin (nothing to protect), otherwise an `unscannable` event naming the first exposed secret.
   */
  unscannableBody(url: string): Contracts.ExfilAttemptEvent | null {
    const [first] = this.#exposedTo(httpOrigin(url) ?? "");
    return first ? this.#event(first, "unscannable", url, "body") : null;
  }

  /** Whether any secret must not go to `url`. */
  guards(url: string): boolean {
    return this.#exposedTo(httpOrigin(url) ?? "").size > 0;
  }

  /**
   * The refusal for a request to `url` whose `headers`, as Chrome reports them when it pauses one, may leave a copy
   * out: `null` when nothing in them is what would be left of one.
   */
  hiddenCopy(url: string, headers: Readonly<Record<string, string>>): Contracts.ExfilAttemptEvent | null {
    const exposed = this.#exposedTo(httpOrigin(url) ?? "");
    if (exposed.size === 0) return null;
    for (const [name, value] of Object.entries(headers)) {
      const secret = this.#partIn(name, value, counted(exposed));
      if (secret) return this.#event(secret, "unscannable", url, "header");
    }
    return null;
  }

  /** Whether a header, as Chrome reports it, holds what may be left of any secret. */
  showsPart(name: string, value: string): boolean {
    return this.#partIn(name, value, () => true) !== undefined;
  }

  #partIn(name: string, value: string, counts: (owner: Guarded) => boolean): StoredSecret | undefined {
    if (WRITTEN_BY_CHROME.test(name)) return undefined;
    this.#remains ??= new SecretMatcher(this.#guarded(remainsOf));
    // An escape begun before the bytes Chrome drops takes the next digits for its own, so look without its start too:
    // without any escape, and without those of four digits, which leave others in the copy to be undone.
    for (const text of new Set([value, value.replace(/[%\\]/g, ""), value.replace(/[%\\]u/g, "")])) {
      const [copy] = this.#remains.find(Buffer.from(text), counts, true).copies;
      if (copy) return copy.owner.secret;
    }
    return undefined;
  }

  /**
   * Streaming scanner for a body bound to `url`, or `null` when no secret is exposed there. Holds back
   * whatever could still become a copy, so neither a whole secret nor a prefix of one is forwarded.
   */
  bodyScanner(url: string): BodyScanner | null {
    const exposed = this.#exposedTo(httpOrigin(url) ?? "");
    if (exposed.size === 0) return null;
    const longest = Math.max(...[...exposed].map((secret) => secret.value.length));
    const mostHeld = Math.max(MAX_COPY, longest * MAX_STRETCH);
    let tail: Buffer = EMPTY;
    let exfil: Contracts.ExfilAttemptEvent | null = null;
    return {
      push: (chunk) => {
        if (exfil) return { forward: EMPTY, exfil };
        const window = tail.length > 0 ? Buffer.concat([tail, chunk]) : Buffer.from(chunk);
        const { copies, settled } = this.#matches(window, exposed, true);
        const [copy] = copies;
        exfil = copy ? this.#event(copy.owner.secret, copy.encoding, url, "body") : null;
        if (exfil) {
          tail = EMPTY;
          return { forward: EMPTY, exfil };
        }
        const forwarded = Math.max(settled, window.length - mostHeld);
        tail = Buffer.from(window.subarray(forwarded));
        return { forward: window.subarray(0, forwarded), exfil: null };
      },
      end: () => {
        const rest = tail;
        tail = EMPTY;
        return rest;
      },
    };
  }

  /** Whether a WebSocket to `url` is safe: no registered secret is out of scope for its origin. */
  allowsWebSocket(url: string): boolean {
    const origin = websocketHttpOrigin(url);
    return origin !== null && this.#exposedTo(origin).size === 0;
  }

  /** Origins every registered secret allows; the only WebSocket targets permitted while secrets exist. */
  sharedOrigins(): string[] {
    const [first, ...rest] = [...this.#secrets.values()];
    if (!first) return [];
    return first.handle.allowedOrigins.filter((o) => rest.every((s) => s.handle.allowedOrigins.includes(o)));
  }

  redact(text: string): string {
    if (this.#secrets.size === 0) return text;
    let out = text;
    for (const charset of stringCharsets(text)) out = this.#redactCopies(out, charset);
    return out.includes("…") ? this.#redactTruncated(out) : out;
  }

  list(): Contracts.SecretHandle[] {
    return [...this.#secrets.values()].map((s) => s.handle);
  }

  get size(): number {
    return this.#secrets.size;
  }

  delete(name: string): boolean {
    this.#secrets.get(name)?.totpKey?.fill(0);
    this.#changed();
    return this.#secrets.delete(name);
  }

  /** Disables further fill/inject/register while keeping redaction and outbound tripwires active for teardown. */
  sealForTeardown(): void {
    this.#sealed = true;
    for (const secret of this.#secrets.values()) secret.totpKey?.fill(0);
  }

  clear(): void {
    this.#sealed = true;
    for (const secret of this.#secrets.values()) secret.totpKey?.fill(0);
    this.#secrets.clear();
    this.#changed();
  }

  #exposedTo(targetOrigin: string): Set<StoredSecret> {
    return new Set(
      [...this.#secrets.values()].filter((s) => !s.handle.allowedOrigins.includes(targetOrigin)),
    );
  }

  /** Copies in `bytes` of the `exposed` secrets, or of every secret and every TOTP code handed out. */
  #matches(bytes: Uint8Array, exposed?: ReadonlySet<StoredSecret>, onlyFirst = false) {
    this.#matcher ??= new SecretMatcher(this.#guarded(copiesOf));
    return this.#matcher.find(bytes, exposed ? counted(exposed) : () => true, onlyFirst);
  }

  *#guarded(needles: typeof copiesOf<Guarded>): ReturnType<typeof copiesOf<Guarded>> {
    for (const secret of this.#secrets.values()) {
      yield* needles({ secret, untilMs: Number.POSITIVE_INFINITY }, secret.guarded);
      for (const { code, tripwireUntilMs } of secret.issued)
        yield* needles({ secret, untilMs: tripwireUntilMs }, [code]);
    }
  }

  #changed(): void {
    this.#matcher = undefined;
    this.#remains = undefined;
  }

  #scanString(
    exposed: ReadonlySet<StoredSecret>,
    text: string,
    url: string,
    location: Contracts.ExfilAttemptEvent["location"],
  ): Contracts.ExfilAttemptEvent | null {
    for (const charset of stringCharsets(text)) {
      const [copy] = this.#matches(Buffer.from(text, charset), exposed, true).copies;
      if (copy) return this.#event(copy.owner.secret, copy.encoding, url, location);
    }
    return null;
  }

  #event(
    secret: StoredSecret,
    encoding: Contracts.ExfilEncoding,
    url: string,
    location: Contracts.ExfilAttemptEvent["location"],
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

  /** Replaces every copy the tripwire would block, for every secret and every TOTP code handed out. */
  #redactCopies(text: string, charset: "utf8" | "latin1"): string {
    const bytes = Buffer.from(text, charset);
    const hits = this.#matches(bytes).copies.map(({ start, end, owner }) => ({
      start,
      end,
      name: owner.secret.handle.name,
    }));
    if (hits.length === 0) return text;
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = "";
    let from = 0;
    for (const { start, end, name } of hits) {
      if (start >= from) out += `${bytes.toString(charset, from, start)}[REDACTED:${name}]`;
      from = Math.max(from, end);
    }
    return out + bytes.toString(charset, from);
  }

  /** Redacts `<secret prefix>…`, which is how a snapshot renders a value longer than its text limit. */
  #redactTruncated(text: string): string {
    let out = "";
    let from = 0;
    for (let i = text.indexOf("…"); i !== -1; i = text.indexOf("…", i + 1)) {
      let start = -1;
      let name = "";
      for (const secret of this.#secrets.values()) {
        const value = secret.rendered;
        for (let j = Math.max(from, i - value.length + 1); j <= i - TRUNCATED_PREFIX_MIN; j++) {
          if (start !== -1 && j >= start) break;
          if (text.charCodeAt(j) === value.charCodeAt(0) && value.startsWith(text.slice(j, i))) {
            start = j;
            name = secret.handle.name;
            break;
          }
        }
      }
      if (start === -1) continue;
      out += `${text.slice(from, start)}[REDACTED:${name}]`;
      from = i + 1;
    }
    return out + text.slice(from);
  }
}
