// SPDX-License-Identifier: Apache-2.0
import type * as Contracts from "@belljar/contracts";
import { isValidSecretName, SecretVaultError } from "@belljar/contracts";
import { decodeBase32, generateTotp, TOTP_PERIOD_MS } from "./totp.ts";

export const SECRET_SCAN_BODY_LIMIT = 256 * 1024;
const DEFAULT_MIN_LENGTH = 6;
/** Shorter cuts of a secret are too common to redact. */
const MIN_CUT_LENGTH = 6;
const MIN_TOTP_KEY_BYTES = 10;
/** A code still works in the window after its own. */
const TOTP_GUARDED_WINDOWS = 2;
const TOTP_CODES_REMEMBERED = 16;
const EMPTY = Buffer.alloc(0);

/** One written form of a secret, as text and as bytes. */
interface Needle {
  readonly text: string;
  readonly bytes: Buffer;
  readonly encoding: Contracts.ExfilEncoding;
}

interface StoredSecret {
  readonly handle: Contracts.SecretHandle;
  readonly value: string;
  readonly needles: readonly Needle[];
  /** Set for TOTP, whose `value` is the seed. */
  readonly totpKey?: Buffer;
  /** Codes handed out, newest last. */
  readonly issued: Array<{ code: string; needles: readonly Needle[]; guardedUntilMs: number }>;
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

function httpOrigin(raw: string): string | undefined {
  const url = raw.includes("*") ? null : URL.parse(raw);
  return url && /^https?:$/.test(url.protocol) ? url.origin : undefined;
}

/**
 * Named secrets and the guard around them: a value resolves only on its own origins, requests carrying it
 * (or a common encoding of it) anywhere else are caught, and text that leaves the browser is redacted.
 * A lease's vault stands on the browser's: the lease wins on names, and both guard and redact.
 */
export class SecretVault implements Contracts.SecretResolver {
  readonly #secrets = new Map<string, StoredSecret>();
  readonly #listeners = new Set<() => void>();
  #redactions: ReadonlyArray<readonly [needle: string, replacement: string]> = [];
  #sealed = false;

  constructor(
    private readonly parent?: SecretVault,
    private readonly limit = Number.POSITIVE_INFINITY,
  ) {}

  /** Registered secrets, the parent's included. */
  get size(): number {
    return this.#secrets.size + (this.parent?.size ?? 0);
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
    const spellings = totpKey ? [value, value.replace(/[\s=-]/g, "").toUpperCase()] : [value];
    this.#secrets.set(name, { handle, value, needles: spellings.flatMap(buildNeedles), totpKey, issued: [] });
    this.#rebuildRedactions();
    for (const listener of this.#listeners) listener();
    return handle;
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
        this.#rebuildRedactions();
      }
      throw error;
    }
  }

  /** Runs `listener` after every registration here or in the parent; returns how to stop. */
  onRegister(listener: () => void): () => void {
    this.#listeners.add(listener);
    const offParent = this.parent?.onRegister(listener);
    return () => {
      this.#listeners.delete(listener);
      offParent?.();
    };
  }

  delete(name: string): boolean {
    const deleted = this.#secrets.delete(name);
    this.#rebuildRedactions();
    return deleted;
  }

  list(): Contracts.SecretHandle[] {
    const inherited = (this.parent?.list() ?? []).filter((handle) => !this.#secrets.has(handle.name));
    return [...inherited, ...[...this.#secrets.values()].map((secret) => secret.handle)];
  }

  /** A secret scoped to another principal looks the same as a missing one. */
  getHandle(name: string, principalId?: string): Contracts.SecretHandle | undefined {
    return this.#visible(name, principalId)?.handle ?? this.parent?.getHandle(name, principalId);
  }

  resolveForOrigin(name: string, currentOrigin: string, principalId?: string): string {
    const secret = this.#sealed ? undefined : this.#visible(name, principalId);
    if (!secret && this.parent && !this.#sealed) {
      return this.parent.resolveForOrigin(name, currentOrigin, principalId);
    }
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
      issued.push({ code, needles: buildNeedles(code), guardedUntilMs });
      if (issued.length > TOTP_CODES_REMEMBERED) issued.shift();
      this.#rebuildRedactions();
    }
    return code;
  }

  /** The first secret found leaving for an origin outside its scope: in the URL, a header, or the body. */
  inspectOutbound({ url, headers = {}, body = EMPTY }: OutboundRequest): Contracts.ExfilAttemptEvent | null {
    const exposed = this.#exposedTo(httpOrigin(url));
    if (exposed.length === 0) return null;
    const headerText = Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
    return (
      this.#scan(exposed, url, "url", Buffer.from(url)) ??
      this.#scan(exposed, url, "header", Buffer.from(headerText.join("\n"))) ??
      this.#scan(exposed, url, "body", asBuffer(body))
    );
  }

  /** The refusal for a body nobody could read; null when no secret is exposed to that origin anyway. */
  unscannableBody(url: string): Contracts.ExfilAttemptEvent | null {
    const [first] = this.#exposedTo(httpOrigin(url));
    return first ? this.#event(first, url, "body", "unscannable") : null;
  }

  /** Null when no secret is exposed to the origin of `url`. */
  bodyScanner(url: string): BodyScanner | null {
    const exposed = this.#exposedTo(httpOrigin(url));
    if (exposed.length === 0) return null;
    const longest = Math.max(...exposed.flatMap(guardedNeedles).map((needle) => needle.bytes.length));
    let tail: Buffer = EMPTY;
    return {
      push: (chunk) => {
        const window = Buffer.concat([tail, chunk]);
        const exfil = this.#scan(exposed, url, "body", window);
        const cut = exfil ? window.length : Math.max(0, window.length - longest + 1);
        tail = window.subarray(cut);
        return { forward: exfil ? EMPTY : window.subarray(0, cut), exfil };
      },
      end: () => tail,
    };
  }

  /** Socket frames cannot be scanned, so a WebSocket may only go where every secret may go. */
  allowsWebSocket(url: string): boolean {
    const origin = httpOrigin(url.replace(/^ws/i, "http"));
    return origin !== undefined && this.#exposedTo(origin).length === 0;
  }

  /** The origins every secret allows. */
  sharedOrigins(): string[] {
    const [first, ...rest] = this.#all().map((secret) => secret.handle.allowedOrigins);
    return (first ?? []).filter((origin) => rest.every((origins) => origins.includes(origin)));
  }

  redact(text: string): string {
    let out = text;
    for (const [needle, replacement] of this.#redactions) out = out.replaceAll(needle, () => replacement);
    const beforeEllipses = out.split("…");
    const rest = beforeEllipses.pop() ?? "";
    out = beforeEllipses.map((part) => this.#redactCut(part)).join("") + rest;
    return this.parent?.redact(out) ?? out;
  }

  /** Every form of every secret that `redact` takes out, the parent's included. */
  spellings(): string[] {
    return [...this.#redactions.map(([needle]) => needle), ...(this.parent?.spellings() ?? [])];
  }

  /** A snapshot shows a long value as `<start of value>…`, which no whole needle matches. */
  #redactCut(beforeEllipsis: string): string {
    for (const { value, handle } of this.#secrets.values()) {
      const shown = asShown(value);
      for (let length = Math.min(shown.length, beforeEllipsis.length); length >= MIN_CUT_LENGTH; length--) {
        if (beforeEllipsis.endsWith(shown.slice(0, length))) {
          return `${beforeEllipsis.slice(0, -length)}[REDACTED:${handle.name}]`;
        }
      }
    }
    return `${beforeEllipsis}…`;
  }

  /** Stops filling and registering while the session closes; guarding and redaction go on. */
  seal(): void {
    this.#sealed = true;
  }

  clear(): void {
    this.seal();
    this.#secrets.clear();
    this.#redactions = [];
  }

  #all(): StoredSecret[] {
    return [...this.#secrets.values(), ...(this.parent ? this.parent.#all() : [])];
  }

  #exposedTo(origin: string | undefined): StoredSecret[] {
    return this.#all().filter((secret) => !origin || !secret.handle.allowedOrigins.includes(origin));
  }

  #scan(
    exposed: readonly StoredSecret[],
    url: string,
    location: Contracts.ExfilAttemptEvent["location"],
    bytes: Buffer,
  ): Contracts.ExfilAttemptEvent | null {
    for (const secret of exposed) {
      const found = guardedNeedles(secret).find((needle) => bytes.includes(needle.bytes));
      if (found) return this.#event(secret, url, location, found.encoding);
    }
    return null;
  }

  #event(
    secret: StoredSecret,
    url: string,
    location: Contracts.ExfilAttemptEvent["location"],
    encoding: Contracts.ExfilEncoding,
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

  /** Longest first, so a secret that contains another is replaced whole. */
  #rebuildRedactions(): void {
    this.#redactions = [...this.#secrets.values()]
      .flatMap(({ handle, value, needles, issued }) =>
        [
          asShown(value),
          ...[...needles, ...issued.flatMap((code) => code.needles)].map((needle) => needle.text),
        ].map((text) => [text, `[REDACTED:${handle.name}]`] as const),
      )
      .filter(([text]) => text !== "")
      .sort(([a], [b]) => b.length - a.length);
  }
}

/** How a snapshot renders the value. */
const asShown = (value: string) => value.replace(/\s+/g, " ").trim();

const asBuffer = (body: string | Uint8Array): Buffer =>
  typeof body === "string" ? Buffer.from(body) : Buffer.from(body.buffer, body.byteOffset, body.byteLength);

/** Every form of the secret, plus its TOTP codes that still work. */
function guardedNeedles({ needles, issued }: StoredSecret): readonly Needle[] {
  const now = Date.now();
  return [...needles, ...issued.filter((code) => code.guardedUntilMs > now).flatMap((code) => code.needles)];
}

/** Header values with every secret redacted. */
export function scrubHeaderValues(
  headers: Record<string, string>,
  vault: Contracts.SecretResolver | undefined,
): Record<string, string> {
  if (!vault?.size) return headers;
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, vault.redact(value)]));
}

const lowerHex = (text: string) => text.replace(/%[0-9A-F]{2}/g, (hex) => hex.toLowerCase());

/** Percent-encodes as a browser does: everything outside printable ASCII, and `reserved`. */
function percentEncode(value: string, reserved: string): string {
  return [...Buffer.from(value)]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      const plain = byte > 0x20 && byte < 0x7f && !reserved.includes(char);
      return plain ? char : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

/**
 * Base64 of the secret at each of the three offsets it can have inside a larger encoded text, such as
 * `Basic base64(user:secret)`: only the characters that depend on the secret alone.
 */
function base64Forms(bytes: Buffer, encoding: "base64" | "base64url"): string[] {
  return [0, 1, 2].map((offset) =>
    Buffer.concat([Buffer.alloc(offset), bytes])
      .toString(encoding)
      .slice(Math.ceil((offset * 8) / 6), Math.floor(((offset + bytes.length) * 8) / 6)),
  );
}

function buildNeedles(value: string): Needle[] {
  const bytes = Buffer.from(value);
  const once = encodeURIComponent(value);
  const twice = encodeURIComponent(once);
  const forms: Array<[Contracts.ExfilEncoding, string[]]> = [
    ["raw", [value]],
    [
      "url_encoded",
      [
        once,
        lowerHex(once),
        new URLSearchParams({ v: value }).toString().slice(2),
        // What Chrome itself writes into a URL's path and query.
        percentEncode(value, '"#<>?`{}'),
        percentEncode(value, `"#<>'`),
      ],
    ],
    ["double_url_encoded", [twice, lowerHex(twice)]],
    ["base64", base64Forms(bytes, "base64")],
    ["base64url", base64Forms(bytes, "base64url")],
  ];
  const needles = new Map<string, Needle>();
  for (const [encoding, texts] of forms) {
    for (const text of texts) {
      if (text && !needles.has(text)) needles.set(text, { text, bytes: Buffer.from(text), encoding });
    }
  }
  return [...needles.values()];
}
