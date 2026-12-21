import type http from "node:http";
import type net from "node:net";
import { type ExfilAttemptEvent, READ_ONLY_EGRESS_METHODS } from "@belljar/contracts";
import type { SecretVaultLike } from "./vault-compose.ts";
export interface BodyPrefix {
  readonly chunks: Buffer[];
  readonly ended: boolean;
  readonly aborted: boolean;
}

/** Buffers up to `limit` bytes of a request body, leaving the stream paused when more remains. */
export function readBodyPrefix(req: http.IncomingMessage, limit: number): Promise<BodyPrefix> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    if (req.readableEnded) {
      resolve({ chunks, ended: true, aborted: false });
      return;
    }
    let size = 0;
    const finish = (ended: boolean, aborted: boolean): void => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("close", onClose);
      resolve({ chunks, ended, aborted });
    };
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= limit) {
        req.pause();
        finish(false, false);
      }
    };
    const onEnd = (): void => finish(true, false);
    const onClose = (): void => finish(false, true);
    req.on("data", onData);
    req.once("end", onEnd);
    req.once("close", onClose);
  });
}

/** WebSocket (or plaintext tunnel) refused because a registered secret is out of scope for its origin. */
export const SECRET_WEBSOCKET_BLOCKED = "secret_websocket_blocked";
const TUNNEL_SNIFF_LIMIT = 16 * 1024;

/**
 * Waits for the first client bytes in a fresh tunnel: a TLS record (`0x16`) is released to `onTls`; anything
 * else is plaintext, buffered up to the end of its request head and handed to `onPlaintext`.
 */
export function gatePlaintextTunnel(
  client: net.Socket,
  head: Buffer,
  onTls: (first: Buffer) => void,
  onPlaintext: (first: Buffer) => void,
): void {
  let buffered = head;
  const decide = (): boolean => {
    if (buffered.length === 0) return false;
    if (buffered[0] === 0x16) onTls(buffered);
    else if (buffered.includes("\r\n\r\n") || buffered.length >= TUNNEL_SNIFF_LIMIT) onPlaintext(buffered);
    else return false;
    return true;
  };
  if (decide()) return;
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    if (!decide()) return;
    client.off("data", onData);
  };
  client.on("data", onData);
}

/** Scans a plaintext request tunnelled to `authority` (e.g. a `ws://` handshake) for out-of-scope secrets. */
export function inspectTunnelledRequest(
  vault: SecretVaultLike,
  authority: string,
  bytes: Buffer,
): ExfilAttemptEvent | null {
  const [requestLine = "", ...headerLines] =
    bytes.toString("latin1").split("\r\n\r\n")[0]?.split("\r\n") ?? [];
  const path = requestLine.split(" ")[1] ?? "/";
  const headers: Record<string, string> = {};
  for (const line of headerLines) {
    const colon = line.indexOf(":");
    if (colon > 0) headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
  }
  const url = `http://${authority}${path.startsWith("/") ? path : "/"}`;
  return vault.inspectOutbound({ url, headers, body: bytes });
}

/** True when a plaintext request head (absolute-form proxy request or tunnelled `ws://`) would write under `readOnly`. */
export function isReadOnlyViolation(method: string, upgrade: string | undefined): boolean {
  return !READ_ONLY_EGRESS_METHODS.has(method.toUpperCase()) || /websocket/i.test(upgrade ?? "");
}

export function tunnelledRequestHead(bytes: Buffer): { method: string; upgrade?: string } {
  const [requestLine = "", ...headerLines] =
    bytes.toString("latin1").split("\r\n\r\n")[0]?.split("\r\n") ?? [];
  const upgrade = headerLines
    .find((line) => /^upgrade\s*:/i.test(line))
    ?.replace(/^upgrade\s*:/i, "")
    .trim();
  return { method: requestLine.split(" ")[0] ?? "", ...(upgrade ? { upgrade } : {}) };
}

import type { ResourceType, StrippableResourceType } from "@belljar/contracts";

const IMAGE_EXT = /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp)(?:$|\?)/i;
const FONT_EXT = /\.(?:woff2?|ttf|otf|eot)(?:$|\?)/i;
const MEDIA_EXT = /\.(?:mp4|webm|ogg|mp3|wav|m4a|m4v|m3u8|ts)(?:$|\?)/i;
const SCRIPT_EXT = /\.(?:m?js|cjs)(?:$|\?)/i;
const STYLE_EXT = /\.css(?:$|\?)/i;

export function inferHttpResourceType(urlPath: string, headers: http.IncomingHttpHeaders): ResourceType {
  const secDest = String(headers["sec-fetch-dest"] ?? "").toLowerCase();
  if (secDest === "document" || secDest === "iframe") return "document";
  if (secDest === "image") return "image";
  if (secDest === "font") return "font";
  if (secDest === "audio" || secDest === "video") return "media";
  if (secDest === "script") return "script";
  if (secDest === "style") return "stylesheet";

  if (IMAGE_EXT.test(urlPath)) return "image";
  if (FONT_EXT.test(urlPath)) return "font";
  if (MEDIA_EXT.test(urlPath)) return "media";
  if (SCRIPT_EXT.test(urlPath)) return "script";
  if (STYLE_EXT.test(urlPath)) return "stylesheet";

  const accept = String(headers.accept ?? "").toLowerCase();
  if (accept.startsWith("image/")) return "image";
  if (accept.startsWith("video/") || accept.startsWith("audio/")) return "media";
  if (accept.includes("text/html")) return "document";
  if (accept.includes("application/json")) return "fetch";
  return "other";
}

export function isStrippedType(resourceType: ResourceType, strip?: StrippableResourceType[]): boolean {
  if (!strip || strip.length === 0) return false;
  return (
    (resourceType === "image" || resourceType === "media" || resourceType === "font") &&
    strip.includes(resourceType)
  );
}
