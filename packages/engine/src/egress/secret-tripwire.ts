// SPDX-License-Identifier: Apache-2.0
import { debuglog } from "node:util";
import type * as Contracts from "@belljar/contracts";
import { SecretVaultError } from "@belljar/contracts";
import {
  type SecretInjectionRule,
  validateBlindInjectValue,
  validateSecretInjectionRule,
} from "@belljar/contracts/secrets";
import { type BlindInjectionEntry, matchesBlindRule } from "./blind-injection.ts";
import { decodeBase32, generateTotp, TOTP_PERIOD_MS } from "./totp.ts";

const DEFAULT_MIN_LENGTH = 6;
const SECRET_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
/** Bytes the broker buffers (and scans) before dialing; the rest of a body is scanned as it streams. */
export const SECRET_SCAN_BODY_LIMIT = 256 * 1024;
/** Shortest secret prefix redacted when a renderer truncated the value with `…`. */
const TRUNCATED_PREFIX_MIN = 6;
const EMPTY = Buffer.alloc(0);
/** A seed under 80 bits is too weak to be a real TOTP key (RFC 4226 asks for 128, recommends 160). */
const TOTP_MIN_KEY_BYTES = 10;
/** Issued codes stay on the tripwire for their own window plus one (clock skew), then only redaction keeps them. */
const TOTP_TRIPWIRE_WINDOWS = 2;
const TOTP_REDACTION_KEEP = 16;

export interface OutboundRequest {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body?: string | Uint8Array;
}

/** Streaming body scan for one request, bounded to one chunk plus the longest needle. */
export interface BodyScanner {
  /** Scans `chunk` with the held-back tail; returns the bytes now safe to forward, or the hit. */
  push(chunk: Uint8Array): { readonly forward: Buffer; readonly exfil: Contracts.ExfilAttemptEvent | null };
  /** Releases the held-back tail once the body has ended cleanly. */
  end(): Buffer;
}

interface Needle {
  readonly text: string;
  readonly bytes: Buffer;
  readonly encoding: Contracts.ExfilEncoding;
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

function lowerHex(text: string): string {
  return text.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
}

/** Percent-encodes non-printable/non-ASCII bytes and `reserved`, as a browser serializes a URL part. */
function percentEncode(value: string, reserved: string): string {
  let out = "";
  for (const byte of Buffer.from(value, "utf8")) {
    const ch = String.fromCharCode(byte);
    out +=
      byte < 0x21 || byte > 0x7e || reserved.includes(ch)
        ? `%${byte.toString(16).toUpperCase().padStart(2, "0")}`
        : ch;
  }
  return out;
}

/**
 * Base64 of the secret at each of the three byte alignments it can take inside a larger encoded blob
 * (e.g. `Basic base64(user:secret)`), keeping only the characters derived from secret bytes alone.
 */
function base64Windows(bytes: Buffer, encoding: "base64" | "base64url"): string[] {
  const windows: string[] = [];
  for (let pad = 0; pad < 3; pad++) {
    const encoded = Buffer.concat([Buffer.alloc(pad), bytes]).toString(encoding);
    windows.push(encoded.slice(Math.ceil((pad * 8) / 6), Math.floor(((pad + bytes.length) * 8) / 6)));
  }
  return windows;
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

function buildNeedles(value: string): Needle[] {
  const needles: Needle[] = [];
  const add = (text: string, encoding: Contracts.ExfilEncoding): void => {
    if (text.length > 0 && !needles.some((n) => n.text === text))
      needles.push({ text, bytes: Buffer.from(text, "utf8"), encoding });
  };
  add(value, "raw");
  const once = encodeURIComponent(value);
  add(once, "url_encoded");
  add(lowerHex(once), "url_encoded");
  add(new URLSearchParams({ v: value }).toString().slice(2), "url_encoded");
  // WHATWG URL path and special-scheme query serializations: what Chrome actually puts on the wire.
  add(percentEncode(value, '"#<>?`{}'), "url_encoded");
  add(percentEncode(value, `"#<>'`), "url_encoded");
  const twice = encodeURIComponent(once);
  add(twice, "double_url_encoded");
  add(lowerHex(twice), "double_url_encoded");
  const bytes = Buffer.from(value, "utf8");
  for (const window of base64Windows(bytes, "base64")) add(window, "base64");
  for (const window of base64Windows(bytes, "base64url")) add(window, "base64url");
  return needles;
}

function visibleTo(secret: StoredSecret, principalId: string | undefined): boolean {
  return secret.handle.principalId === undefined || secret.handle.principalId === principalId;
}

/** Refuses TOTP blind injection, unsafe rules, and values that would break the target header or cookie. */
function validateInjection(
  name: string,
  type: Contracts.SecretType,
  value: string,
  inject: SecretInjectionRule,
): SecretInjectionRule {
  if (type === "totp")
    throw new SecretVaultError("invalid_secret", "TOTP secrets cannot use blind injection");
  const rule = validateSecretInjectionRule(inject);
  if (!rule.ok)
    throw new SecretVaultError("invalid_secret", `${name} has an invalid inject rule: ${rule.reason}`);
  const bad = validateBlindInjectValue(value, rule.value.target);
  if (bad) throw new SecretVaultError("invalid_secret", `${name} value cannot be blind-injected: ${bad}`);
  return rule.value;
}

/**
 * Holds secrets by name, hands plaintext only to pages on allowed origins, and flags outbound requests
 * that carry a secret (raw or commonly encoded) to any other origin. Defense in depth, not taint tracking.
 */
export class SecretVault implements Contracts.SecretResolver {
  readonly #secrets = new Map<string, StoredSecret>();
  readonly #registerListeners = new Set<() => void>();
  #redactionOrder: ReadonlyArray<{ readonly text: string; readonly replacement: string }> = [];

  register(name: string, value: string, options: Contracts.SecretScopeOptions): Contracts.SecretHandle {
    if (!SECRET_NAME.test(name)) {
      throw new SecretVaultError("invalid_secret", "name must be 1-64 chars of [A-Za-z0-9_.-]");
    }
    const type = options.type ?? "literal";
    if (type !== "literal" && type !== "totp") {
      throw new SecretVaultError("invalid_secret", `${name} has an unknown type`);
    }
    const inject = options.inject ? validateInjection(name, type, value, options.inject) : undefined;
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
    const needles = buildNeedles(value);
    if (totpKey) {
      // Authenticator apps show seeds grouped and lowercased; guard the canonical form too.
      const canonical = value.replace(/[\s=-]/g, "").toUpperCase();
      for (const extra of buildNeedles(canonical)) {
        if (!needles.some((n) => n.text === extra.text)) needles.push(extra);
      }
    }
    this.#secrets.get(name)?.totpKey?.fill(0);
    this.#secrets.set(name, {
      handle,
      value,
      needles,
      rendered,
      ...(totpKey ? { totpKey } : {}),
      issued: [],
    });
    this.#rebuildRedaction();
    for (const listener of [...this.#registerListeners]) {
      try {
        listener();
      } catch (error) {
        debuglog("belljar")(`secret-tripwire: register listener failed: ${String(error)}`);
      }
    }
    return handle;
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
    const targetOrigin = httpOrigin(request.url) ?? "";
    const exposed = this.#exposedTo(targetOrigin);
    if (exposed.length === 0) return null;
    const sources: Array<[Contracts.ExfilAttemptEvent["location"], string]> = [["url", request.url]];
    for (const [key, value] of Object.entries(request.headers ?? {})) {
      if (value !== undefined)
        sources.push(["header", `${key}: ${typeof value === "string" ? value : value.join(", ")}`]);
    }
    for (const [location, text] of sources) {
      for (const secret of exposed) {
        const needle = this.#tripwireNeedles(secret).find((n) => text.includes(n.text));
        if (needle) return this.#event(secret, needle, request.url, targetOrigin, location);
      }
    }
    if (request.body === undefined || request.body.length === 0) return null;
    const body = typeof request.body === "string" ? Buffer.from(request.body, "utf8") : request.body;
    return this.#scanBytes(exposed, Buffer.from(body.buffer, body.byteOffset, body.byteLength), request.url);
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
   * Streaming scanner for a body bound to `url`, or `null` when no secret is exposed there. Holds back
   * `longestNeedle - 1` bytes between chunks so neither a whole secret nor a prefix of one is forwarded.
   */
  bodyScanner(url: string): BodyScanner | null {
    const exposed = this.#exposedTo(httpOrigin(url) ?? "");
    if (exposed.length === 0) return null;
    const keep = Math.max(...exposed.flatMap((s) => this.#tripwireNeedles(s).map((n) => n.bytes.length))) - 1;
    let tail: Buffer = EMPTY;
    return {
      push: (chunk) => {
        const window = tail.length > 0 ? Buffer.concat([tail, chunk]) : Buffer.from(chunk);
        const exfil = this.#scanBytes(exposed, window, url);
        if (exfil) {
          tail = EMPTY;
          return { forward: EMPTY, exfil };
        }
        const cut = Math.max(0, window.length - keep);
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

  clear(): void {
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

  #scanBytes(
    exposed: readonly StoredSecret[],
    bytes: Buffer,
    url: string,
  ): Contracts.ExfilAttemptEvent | null {
    for (const secret of exposed) {
      const needle = this.#tripwireNeedles(secret).find((n) => bytes.includes(n.bytes));
      if (needle) return this.#event(secret, needle, url, httpOrigin(url) ?? "", "body");
    }
    return null;
  }

  #event(
    secret: StoredSecret,
    needle: Needle,
    url: string,
    targetOrigin: string,
    location: Contracts.ExfilAttemptEvent["location"],
  ): Contracts.ExfilAttemptEvent {
    return {
      secretName: secret.handle.name,
      targetOrigin,
      url: this.redact(url),
      location,
      encoding: needle.encoding,
      timestampMs: Date.now(),
    };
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
          ...s.needles.map((n) => n.text),
          ...s.issued.flatMap((i) => i.needles.map((n) => n.text)),
          s.rendered,
        ].map((text) => ({
          text,
          replacement: `[REDACTED:${s.handle.name}]`,
        })),
      )
      .filter((n) => n.text.length > 0)
      .sort((a, b) => b.text.length - a.text.length);
  }
}
