// SPDX-License-Identifier: Apache-2.0
import { type FetchOutputFormat, fetchPage, MAX_FETCH_MAX_BYTES, type RemoteFetchReply } from "@belljar/sdk";
import { parseAllowList } from "./allow.ts";
import { bool, enumStr, integer } from "./mcp-actions.ts";
import type * as McpRegistry from "./mcp-registry.ts";
import { objectSchema, opt, str, type ToolDef, ToolError, type ToolResult } from "./mcp-tools.ts";

const FETCH_FORMATS: readonly FetchOutputFormat[] = ["markdown", "text", "html", "json"];

function formatFetchResult(result: RemoteFetchReply): ToolResult {
  const meta: Record<string, unknown> = {
    url: result.url,
    finalUrl: result.finalUrl,
    status: result.status,
    contentType: result.contentType,
    format: result.format,
    ...opt("title", result.title),
    bytes: result.bytes,
    truncated: result.truncated,
    durationMs: result.durationMs,
    redirectCount: result.redirectCount,
    ...opt("policyName", result.policyName),
    ...opt("egressMeteringStats", result.egressMeteringStats),
    contentChars: result.content.length,
  };
  return {
    content: [
      { type: "text", text: JSON.stringify(meta) },
      { type: "text", text: result.content },
    ],
  };
}

export function fetchTool(reg: McpRegistry.SessionRegistry): ToolDef {
  const { ceiling } = reg;
  return {
    name: "browser_fetch",
    description: `Fetch a URL directly to markdown, text, html, or json without launching Chrome, enforcing SSRF guards and egress allow-lists. ${
      ceiling
        ? `allow defaults to the operator ceiling (${ceiling.join(", ")}) and may only narrow it.`
        : 'allow must list origins (or "*" for public internet).'
    } Returns metadata JSON followed by the raw fetched content as a second text block.`,
    inputSchema: objectSchema(
      {
        url: str("Absolute http(s) URL"),
        allow: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: 'Allowed origins, or ["*"]',
        },
        format: enumStr(FETCH_FORMATS, "Output format (default: markdown)"),
        readOnly: bool("Refuse non-GET/HEAD HTTP methods"),
        profileId: str("Remote encrypted profile id for cookie injection (requires remote endpoint)"),
        maxBytes: integer(1, MAX_FETCH_MAX_BYTES, "Maximum response body size in bytes"),
        timeoutMs: integer(1, 120_000, "Request timeout in milliseconds"),
      },
      ceiling ? ["url"] : ["url", "allow"],
    ),
    annotations: {
      title: "Fetch URL without browser",
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    run: async (args) => {
      const url = args.need("url");
      const target = URL.parse(url);
      if (!target || (target.protocol !== "http:" && target.protocol !== "https:") || !target.hostname) {
        throw new ToolError(`url must be an absolute http(s) URL: ${url}`);
      }
      const allowCheck = parseAllowList((args.list("allow") ?? []).map(String), {
        allowLoopback: reg.allowLoopbackEgress,
        requireNonEmpty: true,
        ...(reg.ceiling ? { ceiling: reg.ceiling } : {}),
        flagName: "allow",
        loopbackHint: "start the server with --allow-loopback-egress",
      });
      if (!allowCheck.ok) throw new ToolError(allowCheck.message, allowCheck.code);
      const allow = allowCheck.value;
      const format = (args.str("format") ?? "markdown") as FetchOutputFormat;
      const readOnly = args.bool("readOnly");
      const profileId = args.str("profileId");
      const maxBytes = args.num("maxBytes");
      const timeoutMs = args.num("timeoutMs");

      if (reg.isRemote) {
        const result = await reg.getBrowser().fetch(url, {
          format,
          ...(allow.allowedOrigins.length > 0 ? { allowedOrigins: allow.allowedOrigins } : {}),
          ...(allow.allowLoopbackOrigins.length > 0
            ? { allowLoopbackOrigins: allow.allowLoopbackOrigins }
            : {}),
          ...(allow.allowPublicInternet ? { allowPublicInternet: true } : {}),
          ...opt("readOnly", readOnly),
          ...opt("profileId", profileId),
          ...opt("maxBytes", maxBytes),
          ...opt("timeoutMs", timeoutMs),
        });
        return formatFetchResult(result);
      }

      if (profileId !== undefined) {
        throw new ToolError(
          "profileId requires a remote endpoint or configured profile store",
          "profile_store_unavailable",
        );
      }
      const allowedOrigins = [...allow.allowedOrigins, ...(allow.allowPublicInternet ? ["*"] : [])];
      const result = await fetchPage(url, {
        useEgressBroker: true,
        format,
        ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
        ...(allow.allowLoopbackOrigins.length > 0
          ? { allowLoopbackOrigins: allow.allowLoopbackOrigins }
          : {}),
        ...opt("readOnly", readOnly),
        ...opt("maxBytes", maxBytes),
        ...opt("timeoutMs", timeoutMs),
      });
      return formatFetchResult(result);
    },
  };
}
