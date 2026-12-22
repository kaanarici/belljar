// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { isLoopbackHost, SecretVaultError } from "@belljar/contracts";
import {
  type SecretInjectionRule,
  validateBlindInjectValue,
  validateSecretInjectionRule,
} from "@belljar/contracts/secrets";
import { type BlindInjectionEntry, matchesBlindRule } from "./blind-injection.ts";
import {
  buildNeedles,
  copyEncoding,
  type Layer,
  type Needle,
  originalOffset,
  unescapeLayers,
} from "./secret-needles.ts";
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
/** Held back on top of the longest needle, so an escape cut off by a chunk boundary stays whole. */
const ESCAPE_SLACK = 64;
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

/** Streaming body scan for one request, bounded to one chunk plus the longest escaped needle. */
export interface BodyScanner {
  /** Scans `chunk` with the held-back tail; returns the bytes now safe to forward, or the hit. */
  push(chunk: Uint8Array): { readonly forward: Buffer; readonly exfil: Contracts.ExfilAttemptEvent | null };
  /** Releases the held-back tail once the body has ended cleanly. */
  end(): Buffer;
}

interface StoredSecret {
  readonly handle: Contracts.SecretHandle;
  readonly value: string;
  readonly needles: readonly Needle[];
  /** The value as a snapshot renders it (whitespace collapsed), for truncated-prefix redaction. */
  readonly rendered: string;
  /** TOTP key bytes; `value` is then the base32 seed, which is guarded like a literal secret. */
  readonly totpKey?: Buffer;
  /** TOTP codes handed out, newest last, with their encoded needles and the time each leaves the tripwire. */
  readonly issued: Array<{
    readonly code: string;
    readonly needles: readonly Needle[];
    readonly tripwireUntilMs: number;
  }>;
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
  #redactionOrder: ReadonlyArray<{
    readonly text: string;
    readonly bytes: Buffer;
    readonly replacement: string;
  }> = [];
  #sealed = false;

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
    const needles = totpKey
      ? buildNeedles(value, value.replace(/[\s=-]/g, "").toUpperCase())
      : buildNeedles(value);
    const prior = this.#secrets.get(name);
    const next: StoredSecret = {
      handle,
      value,
      needles,
      rendered,
      ...(totpKey ? { totpKey } : {}),
      issued: [],
    };
    this.#secrets.set(name, next);
    this.#rebuildRedaction();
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
        this.#rebuildRedaction();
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
    secret.issued.push({ code, needles: buildNeedles(code), tripwireUntilMs });
    if (secret.issued.length > TOTP_REDACTION_KEEP) secret.issued.shift();
    this.#rebuildRedaction();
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
    const exposed = this.#exposedTo(httpOrigin(request.url) ?? "");
    if (exposed.length === 0) return null;
    const inUrl = this.#scan(exposed, unescapeLayers(Buffer.from(request.url)), request.url, "url");
    if (inUrl) return inUrl;
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      if (value === undefined) continue;
      // Header values are byte strings: one character per byte on the wire.
      const line = Buffer.from(`${key}: ${typeof value === "string" ? value : value.join(", ")}`, "latin1");
      const inHeader = this.#scan(exposed, unescapeLayers(line), request.url, "header");
      if (inHeader) return inHeader;
    }
    if (request.body === undefined) return null;
    const body = typeof request.body === "string" ? Buffer.from(request.body) : request.body;
    const scanner = this.bodyScanner(request.url);
    for (let from = 0; scanner && from < body.length; from += SECRET_SCAN_BODY_LIMIT) {
      const { exfil } = scanner.push(body.subarray(from, from + SECRET_SCAN_BODY_LIMIT));
      if (exfil) return exfil;
    }
    return null;
  }

  /**
   * The refusal for a request to `url` whose body could not be read: `null` when no secret is exposed to
   * that origin (nothing to protect), otherwise an `unscannable` event naming the first exposed secret.
   */
  unscannableBody(url: string): Contracts.ExfilAttemptEvent | null {
    const targetOrigin = httpOrigin(url) ?? "";
    const [first] = this.#exposedTo(targetOrigin);
    if (!first) return null;
    return {
      secretName: first.handle.name,
      targetOrigin,
      url: this.redact(url),
      location: "body",
      encoding: "unscannable",
      timestampMs: Date.now(),
    };
  }

  /**
   * Streaming scanner for a body bound to `url`, or `null` when no secret is exposed there. Holds back as
   * many unescaped bytes as the longest needle, so neither a whole secret nor a prefix of one is forwarded.
   */
  bodyScanner(url: string): BodyScanner | null {
    const exposed = this.#exposedTo(httpOrigin(url) ?? "");
    if (exposed.length === 0) return null;
    const keep =
      Math.max(...exposed.flatMap((s) => this.#tripwireNeedles(s).map((n) => n.bytes.length))) + ESCAPE_SLACK;
    let tail: Buffer = EMPTY;
    return {
      push: (chunk) => {
        const window = tail.length > 0 ? Buffer.concat([tail, chunk]) : Buffer.from(chunk);
        const layers = unescapeLayers(window);
        const exfil = this.#scan(exposed, layers, url, "body");
        if (exfil) {
          tail = EMPTY;
          return { forward: EMPTY, exfil };
        }
        const deepest = layers.at(-1) as Layer;
        const cut = originalOffset(deepest, Math.max(0, deepest.bytes.length - keep));
        tail = Buffer.from(window.subarray(cut));
        return { forward: window.subarray(0, cut), exfil: null };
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
    return origin !== null && this.#exposedTo(origin).length === 0;
  }

  /** Origins every registered secret allows; the only WebSocket targets permitted while secrets exist. */
  sharedOrigins(): string[] {
    const [first, ...rest] = [...this.#secrets.values()];
    if (!first) return [];
    return first.handle.allowedOrigins.filter((o) => rest.every((s) => s.handle.allowedOrigins.includes(o)));
  }

  redact(text: string): string {
    let out = text;
    for (const { text: needle, replacement } of this.#redactionOrder) {
      if (out.includes(needle)) out = out.split(needle).join(replacement);
    }
    if (out.includes("%") || out.includes("\\")) out = this.#redactEscaped(out);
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
    const deleted = this.#secrets.delete(name);
    if (deleted) this.#rebuildRedaction();
    return deleted;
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
    this.#redactionOrder = [];
  }

  /** Static needles plus any TOTP code still inside its tripwire window. */
  #tripwireNeedles(secret: StoredSecret): readonly Needle[] {
    if (secret.issued.length === 0) return secret.needles;
    const now = Date.now();
    const live = secret.issued.filter((i) => i.tripwireUntilMs > now).flatMap((i) => i.needles);
    return live.length === 0 ? secret.needles : [...secret.needles, ...live];
  }

  #exposedTo(targetOrigin: string): StoredSecret[] {
    return [...this.#secrets.values()].filter((s) => !s.handle.allowedOrigins.includes(targetOrigin));
  }

  /** First copy of an exposed secret in any of `layers`, or `null`. */
  #scan(
    exposed: readonly StoredSecret[],
    layers: readonly Layer[],
    url: string,
    location: Contracts.ExfilAttemptEvent["location"],
  ): Contracts.ExfilAttemptEvent | null {
    const original = (layers[0] as Layer).bytes;
    for (const [rounds, layer] of layers.entries()) {
      for (const secret of exposed) {
        for (const needle of this.#tripwireNeedles(secret)) {
          const start = layer.bytes.indexOf(needle.bytes);
          if (start === -1) continue;
          const copy = original.subarray(
            originalOffset(layer, start),
            originalOffset(layer, start + needle.bytes.length),
          );
          return this.#event(secret, copyEncoding(needle, rounds, copy), url, location);
        }
      }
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
      targetOrigin: httpOrigin(url) ?? "",
      url: this.redact(url),
      location,
      encoding,
      timestampMs: Date.now(),
    };
  }

  /** Redacts copies that only show once escapes are undone, replacing them as they were written. */
  #redactEscaped(text: string): string {
    const layers = unescapeLayers(Buffer.from(text));
    const original = (layers[0] as Layer).bytes;
    const hits: Array<{ start: number; end: number; replacement: string }> = [];
    for (const layer of layers.slice(1)) {
      for (const { bytes, replacement } of this.#redactionOrder) {
        for (let i = layer.bytes.indexOf(bytes); i !== -1; i = layer.bytes.indexOf(bytes, i + bytes.length))
          hits.push({
            start: originalOffset(layer, i),
            end: originalOffset(layer, i + bytes.length),
            replacement,
          });
      }
    }
    if (hits.length === 0) return text;
    hits.sort((a, b) => a.start - b.start || b.end - a.end);
    let out = "";
    let from = 0;
    for (const { start, end, replacement } of hits) {
      if (start >= from) out += original.toString("utf8", from, start) + replacement;
      from = Math.max(from, end);
    }
    return out + original.toString("utf8", from);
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

  #rebuildRedaction(): void {
    this.#redactionOrder = [...this.#secrets.values()]
      .flatMap((s) =>
        [
          ...s.needles.map((n) => n.bytes),
          ...s.issued.flatMap((i) => i.needles.map((n) => n.bytes)),
          Buffer.from(s.rendered),
        ].map((bytes) => ({
          text: bytes.toString(),
          bytes,
          replacement: `[REDACTED:${s.handle.name}]`,
        })),
      )
      .filter((n) => n.bytes.length > 0)
      .sort((a, b) => b.text.length - a.text.length);
  }
}
