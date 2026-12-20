// SPDX-License-Identifier: Apache-2.0
// BYO S3, Cloudflare R2 or MinIO artifact store over SigV4-signed fetch.
import { debuglog } from "node:util";
import {
  ArtifactConflictError,
  type ArtifactListOptions,
  type ArtifactListResult,
  type ArtifactMeta,
  type ArtifactObject,
  type ArtifactPutOptions,
  type ArtifactStore,
  ArtifactStoreError,
  contentMeta,
  listLimit,
  normalizeArtifactKey,
  normalizeArtifactPrefix,
  validatePutOptions,
} from "./artifact-types.ts";
import { isLoopbackHost } from "./http-security.ts";
import * as SigV4 from "./s3-sigv4.ts";

const log = debuglog("belljar");

export interface S3ArtifactStoreOptions {
  readonly bucket: string;
  /** Default `us-east-1`; R2 uses `auto`. */
  readonly region?: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  /** R2, MinIO or another S3-compatible origin. Default `https://s3.<region>.amazonaws.com`. */
  readonly endpoint?: string;
  /** Default `true` with a custom `endpoint`, otherwise `false`. */
  readonly forcePathStyle?: boolean;
  readonly prefix?: string;
  readonly serverSideEncryption?: "AES256" | "aws:kms";
  readonly kmsKeyId?: string;
  /** Allow `http://` to a loopback host (MinIO in tests). Non-loopback `http://` is always refused. */
  readonly allowLoopbackHttp?: boolean;
  readonly timeoutMs?: number;
  readonly maxRetries?: number;
  readonly fetch?: typeof globalThis.fetch;
}

const RETRY_STATUSES = new Set([429, 500, 502, 503, 504]);
const EMPTY_SHA256 = SigV4.sha256Hex("");
const SHA_META = "x-amz-meta-belljar-sha256";

interface S3Call {
  readonly method: SigV4.S3Method;
  readonly key?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  /** Retry after a network error. False for conditional writes, where a lost reply makes a retry lie. */
  readonly retryNetwork: boolean;
}

/** BYO S3, Cloudflare R2 or MinIO over signed `fetch`, with SSE and `If-None-Match` / `If-Match` CAS. */
export class S3ArtifactStore implements ArtifactStore {
  readonly kind = "s3" as const;
  readonly #o: S3ArtifactStoreOptions & { readonly region: string };
  readonly #base: URL;
  readonly #pathStyle: boolean;
  readonly #prefix: string;
  readonly #fetch: typeof globalThis.fetch;

  constructor(options: S3ArtifactStoreOptions) {
    const region = options.region ?? "us-east-1";
    const { bucket } = options;
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket) || /\.\.|^\d+\.\d+\.\d+\.\d+$/.test(bucket)) {
      throw new ArtifactStoreError("invalid_bucket");
    }
    if (!/^[a-z0-9-]{1,32}$/.test(region)) throw new ArtifactStoreError("invalid_region");
    if (!options.accessKeyId || !options.secretAccessKey) throw new ArtifactStoreError("missing_credentials");
    if (options.kmsKeyId !== undefined && options.serverSideEncryption !== "aws:kms") {
      throw new ArtifactStoreError("kms_key_requires_aws_kms");
    }
    const base = new URL(options.endpoint ?? `https://s3.${region}.amazonaws.com`);
    const loopbackHttp =
      base.protocol === "http:" && options.allowLoopbackHttp === true && isLoopbackHost(base.hostname);
    if (base.protocol !== "https:" && !loopbackHttp) throw new ArtifactStoreError("insecure_endpoint");
    if (base.pathname !== "/" || base.search || base.hash || base.username || base.password) {
      throw new ArtifactStoreError("invalid_endpoint");
    }
    for (const [name, value] of [
      ["timeoutMs", options.timeoutMs],
      ["maxRetries", options.maxRetries],
    ] as const) {
      if (value !== undefined && (!Number.isInteger(value) || value < 0))
        throw new ArtifactStoreError(`invalid_${name}`);
    }
    this.#o = { ...options, region };
    this.#base = base;
    this.#pathStyle = options.forcePathStyle ?? options.endpoint !== undefined;
    this.#prefix = options.prefix
      ? normalizeArtifactPrefix(`${options.prefix.replace(/^\/+|\/+$/g, "")}/`)
      : "";
    this.#fetch = options.fetch ?? globalThis.fetch;
  }

  #url(key: string | undefined, query: Readonly<Record<string, string>> = {}): URL {
    const encodedKey =
      key === undefined ? "" : `${this.#prefix}${key}`.split("/").map(SigV4.rfc3986Encode).join("/");
    const host = this.#pathStyle ? this.#base.host : `${this.#o.bucket}.${this.#base.host}`;
    const path = this.#pathStyle
      ? `/${this.#o.bucket}${key === undefined ? "" : `/${encodedKey}`}`
      : `/${encodedKey}`;
    const url = new URL(`${this.#base.protocol}//${host}${path}`);
    const search = Object.entries(query).map(
      ([k, v]) => `${SigV4.rfc3986Encode(k)}=${SigV4.rfc3986Encode(v)}`,
    );
    url.search = search.length ? `?${search.join("&")}` : "";
    return url;
  }

  async #send(call: S3Call): Promise<Response> {
    const url = this.#url(call.key, call.query);
    const payloadHash = call.body ? SigV4.sha256Hex(call.body) : EMPTY_SHA256;
    const maxRetries = this.#o.maxRetries ?? 2;
    for (let attempt = 0; ; attempt++) {
      const headers = signS3(this.#o, call, url, payloadHash);
      const backoff = () => new Promise((r) => setTimeout(r, 50 * 2 ** attempt + Math.random() * 50));
      let res: Response;
      try {
        res = await this.#fetch(url, {
          method: call.method,
          headers,
          ...(call.body ? { body: call.body as Uint8Array<ArrayBuffer> } : {}),
          redirect: "manual",
          signal: AbortSignal.timeout(this.#o.timeoutMs ?? 30_000),
        });
      } catch (error) {
        if (call.retryNetwork && attempt < maxRetries) {
          log(`artifact-store: s3 ${call.method} network error, retrying: ${String(error)}`);
          await backoff();
          continue;
        }
        throw new ArtifactStoreError(`s3_${call.method.toLowerCase()}_network_error`, undefined, {
          retryable: true,
          cause: error,
        });
      }
      // Conditional PUTs (!retryNetwork) retry only 429; 5xx may have already committed and would falsely 412.
      const canRetryStatus = call.retryNetwork ? RETRY_STATUSES.has(res.status) : res.status === 429;
      if (!canRetryStatus || attempt >= maxRetries) return res;
      log(`artifact-store: s3 ${call.method} HTTP ${res.status}, retrying`);
      await res.body?.cancel();
      await backoff();
    }
  }

  async #fail(res: Response, op: string): Promise<never> {
    const code = SigV4.parseS3ErrorCode(await res.text());
    throw new ArtifactStoreError(`s3_${op}_failed${code ? `:${code}` : ""}`, res.status, {
      retryable: RETRY_STATUSES.has(res.status),
    });
  }

  #meta(key: string, headers: Headers, bytes?: number): ArtifactMeta {
    const metadata: Record<string, string> = {};
    for (const [name, value] of headers) {
      if (name.startsWith("x-amz-meta-") && name !== SHA_META) metadata[name.slice(11)] = value;
    }
    const modified = Date.parse(headers.get("last-modified") ?? "");
    const contentType = headers.get("content-type");
    const sha256 = headers.get(SHA_META);
    return {
      key,
      bytes: bytes ?? Number(headers.get("content-length") ?? 0),
      etag: SigV4.normalizeEtag(headers.get("etag") ?? ""),
      updatedAtMs: Number.isNaN(modified) ? 0 : modified,
      ...(contentType ? { contentType } : {}),
      ...(sha256 ? { sha256 } : {}),
      ...(Object.keys(metadata).length ? { metadata } : {}),
    };
  }

  async get(key: string): Promise<ArtifactObject | null> {
    const k = normalizeArtifactKey(key);
    const res = await this.#send({ method: "GET", key: k, retryNetwork: true });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (res.status !== 200) return this.#fail(res, "get");
    const body = new Uint8Array(await res.arrayBuffer());
    const meta = this.#meta(k, res.headers, body.byteLength);
    if (meta.sha256 && SigV4.sha256Hex(body) !== meta.sha256) {
      throw new ArtifactStoreError("integrity_mismatch");
    }
    return { ...meta, body };
  }
  async head(key: string): Promise<ArtifactMeta | null> {
    const k = normalizeArtifactKey(key);
    const res = await this.#send({ method: "HEAD", key: k, retryNetwork: true });
    if (res.status === 404) return null;
    if (res.status !== 200) return this.#fail(res, "head");
    return this.#meta(k, res.headers);
  }
  async put(key: string, body: Uint8Array, options: ArtifactPutOptions = {}): Promise<ArtifactMeta> {
    const k = normalizeArtifactKey(key);
    validatePutOptions(options);
    const sha256 = SigV4.sha256Hex(body);
    const headers: Record<string, string> = {
      "content-type": options.contentType ?? "application/octet-stream",
      [SHA_META]: sha256,
    };
    for (const [name, value] of Object.entries(options.metadata ?? {})) headers[`x-amz-meta-${name}`] = value;
    if (this.#o.serverSideEncryption) headers["x-amz-server-side-encryption"] = this.#o.serverSideEncryption;
    if (this.#o.kmsKeyId) headers["x-amz-server-side-encryption-aws-kms-key-id"] = this.#o.kmsKeyId;
    if (options.ifNoneMatch === "*") headers["if-none-match"] = "*";
    if (options.ifMatch !== undefined) headers["if-match"] = `"${SigV4.normalizeEtag(options.ifMatch)}"`;
    const conditional = options.ifNoneMatch !== undefined || options.ifMatch !== undefined;
    const res = await this.#send({ method: "PUT", key: k, headers, body, retryNetwork: !conditional });
    const lostRace =
      res.status === 412 || res.status === 409 || (res.status === 404 && options.ifMatch !== undefined);
    if (conditional && lostRace) {
      await res.body?.cancel();
      throw new ArtifactConflictError(k, options.ifNoneMatch === "*" ? "already_exists" : "etag_mismatch");
    }
    if (res.status !== 200) return this.#fail(res, "put");
    await res.body?.cancel();
    const meta = contentMeta(k, body, options);
    return { ...meta, etag: SigV4.normalizeEtag(res.headers.get("etag") ?? sha256) };
  }
  async delete(key: string): Promise<boolean> {
    const res = await this.#send({ method: "DELETE", key: normalizeArtifactKey(key), retryNetwork: true });
    if (res.status === 404) {
      await res.body?.cancel();
      return false;
    }
    if (res.status !== 204 && res.status !== 200) return this.#fail(res, "delete");
    await res.body?.cancel();
    return true;
  }
  async list(prefix: string, options: ArtifactListOptions = {}): Promise<ArtifactListResult> {
    const query: Record<string, string> = {
      "list-type": "2",
      prefix: `${this.#prefix}${normalizeArtifactPrefix(prefix)}`,
      "max-keys": String(listLimit(options)),
      ...(options.cursor !== undefined ? { "continuation-token": options.cursor } : {}),
    };
    const res = await this.#send({ method: "GET", query, retryNetwork: true });
    if (res.status !== 200) return this.#fail(res, "list");
    const parsed = SigV4.parseS3ListObjectsV2Xml(await res.text());
    const items = parsed.items
      .filter((item) => item.key.startsWith(this.#prefix))
      .map((item) => ({ ...item, key: item.key.slice(this.#prefix.length) }));
    return parsed.nextCursor === undefined ? { items } : { items, nextCursor: parsed.nextCursor };
  }
}

function signS3(o: S3ArtifactStoreOptions & { region: string }, call: S3Call, url: URL, payloadHash: string) {
  return SigV4.signS3Request({
    method: call.method,
    url,
    region: o.region,
    credentials: {
      accessKeyId: o.accessKeyId,
      secretAccessKey: o.secretAccessKey,
      ...(o.sessionToken ? { sessionToken: o.sessionToken } : {}),
    },
    ...(call.headers ? { headers: call.headers } : {}),
    payloadHash,
  });
}
