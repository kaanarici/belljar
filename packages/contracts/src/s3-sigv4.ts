// SPDX-License-Identifier: Apache-2.0
// AWS Signature Version 4 for S3 and the S3 XML replies Belljar reads. Zero dependencies.
import { createHash, createHmac } from "node:crypto";

export interface S3SigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
}

export type S3Method = "GET" | "HEAD" | "PUT" | "DELETE";

export interface S3SignParams {
  readonly method: S3Method;
  readonly url: URL;
  readonly region: string;
  readonly credentials: S3SigV4Credentials;
  /** Extra headers to send; every one is signed. Do not pass `host` or `content-length`. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Hex SHA-256 of the body (`sha256Hex(new Uint8Array())` for none), or `UNSIGNED-PAYLOAD`. */
  readonly payloadHash: string;
  readonly now?: Date;
}

const ALGORITHM = "AWS4-HMAC-SHA256";
const SERVICE = "s3";

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

const hmac = (key: Uint8Array | string, data: string): Buffer =>
  createHmac("sha256", key).update(data, "utf8").digest();

/** RFC 3986 percent-encoding: only `A-Z a-z 0-9 - _ . ~` stay literal. */
export function rfc3986Encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Each path segment decoded once, then RFC 3986 encoded; `/` between segments is kept. */
export function canonicalS3Uri(pathname: string): string {
  const path = pathname === "" ? "/" : pathname;
  return path
    .split("/")
    .map((segment) => rfc3986Encode(decodeURIComponent(segment)))
    .join("/");
}

/** Query pairs RFC 3986 encoded and sorted by key, then value; `?uploads` signs as `uploads=`. */
export function canonicalS3Query(search: string): string {
  const raw = search.startsWith("?") ? search.slice(1) : search;
  if (raw === "") return "";
  const pairs = raw.split("&").map((part) => {
    const eq = part.indexOf("=");
    const key = eq < 0 ? part : part.slice(0, eq);
    const value = eq < 0 ? "" : part.slice(eq + 1);
    return [rfc3986Encode(decodeURIComponent(key)), rfc3986Encode(decodeURIComponent(value))] as const;
  });
  pairs.sort(([ak, av], [bk, bv]) => (ak < bk ? -1 : ak > bk ? 1 : av < bv ? -1 : av > bv ? 1 : 0));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/** `20130524T000000Z` and `20130524` for a timestamp. */
export function amzDate(now: Date): { readonly dateTime: string; readonly date: string } {
  const dateTime = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return { dateTime, date: dateTime.slice(0, 8) };
}

export function s3SigningKey(secretAccessKey: string, date: string, region: string): Buffer {
  return hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, date), region), SERVICE), "aws4_request");
}

export interface S3CanonicalRequest {
  readonly canonicalRequest: string;
  readonly signedHeaders: string;
}

/** The SigV4 canonical request over `headers` (lowercase names, trimmed and space-collapsed values). */
export function canonicalS3Request(
  method: string,
  url: URL,
  headers: Readonly<Record<string, string>>,
  payloadHash: string,
): S3CanonicalRequest {
  const normalized = new Map<string, string>();
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    const clean = value.trim().replace(/\s+/g, " ");
    const prior = normalized.get(lower);
    normalized.set(lower, prior === undefined ? clean : `${prior},${clean}`);
  }
  const names = [...normalized.keys()].sort();
  const signedHeaders = names.join(";");
  const canonicalHeaders = names.map((n) => `${n}:${normalized.get(n) ?? ""}\n`).join("");
  const canonicalRequest = [
    method,
    canonicalS3Uri(url.pathname),
    canonicalS3Query(url.search),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");
  return { canonicalRequest, signedHeaders };
}

/** Hex SigV4 signature of a canonical request for `date` (YYYYMMDD) and `dateTime`. */
export function s3Signature(
  canonicalRequest: string,
  secretAccessKey: string,
  region: string,
  dateTime: string,
): string {
  const date = dateTime.slice(0, 8);
  const scope = `${date}/${region}/${SERVICE}/aws4_request`;
  const stringToSign = [ALGORITHM, dateTime, scope, sha256Hex(canonicalRequest)].join("\n");
  return createHmac("sha256", s3SigningKey(secretAccessKey, date, region))
    .update(stringToSign, "utf8")
    .digest("hex");
}

/**
 * Signs one S3 request. Returns every header to send (lowercase names): the caller's headers plus
 * `x-amz-date`, `x-amz-content-sha256`, `x-amz-security-token` when a session token is set, and
 * `authorization`. `host` is signed from `url.host` and left for `fetch` to send.
 */
export function signS3Request(params: S3SignParams): Record<string, string> {
  const { dateTime, date } = amzDate(params.now ?? new Date());
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(params.headers ?? {})) out[name.toLowerCase()] = value;
  out["x-amz-date"] = dateTime;
  out["x-amz-content-sha256"] = params.payloadHash;
  if (params.credentials.sessionToken) out["x-amz-security-token"] = params.credentials.sessionToken;
  const { canonicalRequest, signedHeaders } = canonicalS3Request(
    params.method,
    params.url,
    { ...out, host: params.url.host },
    params.payloadHash,
  );
  const signature = s3Signature(
    canonicalRequest,
    params.credentials.secretAccessKey,
    params.region,
    dateTime,
  );
  const scope = `${date}/${params.region}/${SERVICE}/aws4_request`;
  out.authorization =
    `${ALGORITHM} Credential=${params.credentials.accessKeyId}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return out;
}

export interface S3ParsedAuthorization {
  readonly accessKeyId: string;
  readonly date: string;
  readonly region: string;
  readonly signedHeaders: readonly string[];
  readonly signature: string;
}

/** Parses an `AWS4-HMAC-SHA256 Credential=..., SignedHeaders=..., Signature=...` header, or `null`. */
export function parseS3Authorization(header: string | null | undefined): S3ParsedAuthorization | null {
  const match =
    /^AWS4-HMAC-SHA256 Credential=([^/,\s]+)\/(\d{8})\/([^/,\s]+)\/s3\/aws4_request, ?SignedHeaders=([a-z0-9;-]+), ?Signature=([0-9a-f]{64})$/.exec(
      header ?? "",
    );
  if (!match) return null;
  const [, accessKeyId = "", date = "", region = "", signed = "", signature = ""] = match;
  return { accessKeyId, date, region, signedHeaders: signed.split(";"), signature };
}

const XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/** Decodes the five predefined XML entities and numeric `&#N;` / `&#xH;` references; rejects others. */
export function decodeXmlEntities(text: string): string {
  return text.replace(/&([^;&\s]{1,10});/g, (whole, name: string) => {
    const named = XML_ENTITIES[name];
    if (named !== undefined) return named;
    const code = /^#x[0-9a-fA-F]{1,6}$/.test(name)
      ? Number.parseInt(name.slice(2), 16)
      : /^#\d{1,7}$/.test(name)
        ? Number.parseInt(name.slice(1), 10)
        : Number.NaN;
    if (!Number.isInteger(code) || code > 0x10ffff) throw new TypeError(`s3_xml: bad entity ${whole}`);
    return String.fromCodePoint(code);
  });
}

function xmlTag(block: string, name: string): string | undefined {
  const match = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(block);
  return match ? decodeXmlEntities(match[1] ?? "") : undefined;
}

/** Strips one pair of surrounding quotes (and a weak `W/` marker) from an ETag. */
export function normalizeEtag(etag: string): string {
  const trimmed = etag.trim().replace(/^W\//, "");
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed;
}

export interface S3ListedObject {
  readonly key: string;
  readonly bytes: number;
  readonly etag: string;
  readonly updatedAtMs: number;
}

export interface S3ListPage {
  readonly items: S3ListedObject[];
  readonly nextCursor?: string;
}

/** Strict `ListObjectsV2` reply parser; throws `TypeError` on a malformed document or entry. */
export function parseS3ListObjectsV2Xml(xml: string): S3ListPage {
  if (!/<ListBucketResult[\s>]/.test(xml)) throw new TypeError("s3_xml: missing ListBucketResult");
  const items: S3ListedObject[] = [];
  for (const match of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const block = match[1] ?? "";
    const key = xmlTag(block, "Key");
    const size = xmlTag(block, "Size");
    const etag = xmlTag(block, "ETag");
    const lastModified = xmlTag(block, "LastModified");
    const updatedAtMs = lastModified === undefined ? Number.NaN : Date.parse(lastModified);
    if (
      !key ||
      size === undefined ||
      !/^\d+$/.test(size) ||
      etag === undefined ||
      Number.isNaN(updatedAtMs)
    ) {
      throw new TypeError("s3_xml: malformed Contents entry");
    }
    items.push({ key, bytes: Number(size), etag: normalizeEtag(etag), updatedAtMs });
  }
  const truncated = xmlTag(xml, "IsTruncated") === "true";
  const token = xmlTag(xml, "NextContinuationToken");
  if (truncated && !token) throw new TypeError("s3_xml: truncated without NextContinuationToken");
  return truncated && token ? { items, nextCursor: token } : { items };
}

/** The `<Code>` of an S3 `<Error>` body, if any. */
export function parseS3ErrorCode(xml: string): string | undefined {
  return /<Error[\s>]/.test(xml) ? xmlTag(xml, "Code") : undefined;
}
