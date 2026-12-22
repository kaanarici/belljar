import { DEFAULT_NAVIGATION_TIMEOUT_MS } from "@belljar/contracts";
import { createBrowser, EgressRefusedError } from "@belljar/sdk";
import { parseAllowList } from "./allow.ts";
import { emitError, getStringList, type ParsedCliArgs, parsePositiveIntOption } from "./args.ts";
import { extractUpstreamProxyError } from "./doctor.ts";
import { parseSessionStealthFlags } from "./stealth-flags.ts";

export const parseIntFlag = (parsed: ParsedCliArgs, name: string) =>
  parsePositiveIntOption(
    `--${name}`,
    typeof parsed.values[name] === "string" ? parsed.values[name] : undefined,
  );

export async function runOpenCommand(parsed: ParsedCliArgs, usageText: string): Promise<number> {
  const jsonOnly = parsed.values.json === true;
  const allowCheck = parseAllowList(getStringList(parsed.values.allow), {
    allowLoopback: true,
    flagName: "--allow",
  });
  if (!allowCheck.ok) return emitError(jsonOnly, "bad_request", allowCheck.message, 1);
  const allow = allowCheck.value.entries;
  const timeoutCheck = parseIntFlag(parsed, "timeout-ms");
  if (!timeoutCheck.ok) return emitError(jsonOnly, "bad_request", timeoutCheck.error, 1);
  const timeoutMs = timeoutCheck.value ?? DEFAULT_NAVIGATION_TIMEOUT_MS;
  const stealthCheck = parseSessionStealthFlags(parsed.values);
  if (!stealthCheck.ok) return emitError(jsonOnly, "bad_request", stealthCheck.error, 1);

  if (parsed.positionals.length > 1) {
    return emitError(
      jsonOnly,
      "bad_request",
      `Unexpected extra argument(s): ${parsed.positionals.slice(1).join(" ")}\n\n${usageText}`,
      1,
    );
  }
  const targetUrl = parsed.positionals[0];
  if (!targetUrl) {
    return emitError(jsonOnly, "bad_request", `Missing <url>.\n\n${usageText}`, 1);
  }

  const browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
  try {
    const session = await browser.open({
      ...(allow.length > 0 ? { allow: [...allow] } : {}),
      ...stealthCheck.value,
      ttlMs: Math.max(30_000, timeoutMs * 2),
    });
    try {
      const nav = await session.goto(targetUrl, { waitUntil: "load", timeoutMs });
      const snap = await session.snapshot({ diff: false });
      const upstreamErr =
        nav.status === 502 || nav.status === 504 ? extractUpstreamProxyError(snap.tree) : null;
      const isChromeErrorPage =
        nav.url.startsWith("chrome-error://") || snap.url.startsWith("chrome-error://");
      const navOk = nav.receipt.outcome === "ok" && upstreamErr === null && !isChromeErrorPage;
      const failureReason = !navOk
        ? (upstreamErr ??
          nav.receipt.detail ??
          (isChromeErrorPage
            ? `Navigation failed: browser error page (${nav.url})`
            : `Navigation failed (${nav.receipt.outcome}, status=${nav.status ?? "n/a"})`))
        : undefined;

      if (jsonOnly) {
        console.log(
          JSON.stringify(
            {
              ok: navOk,
              url: nav.url,
              status: nav.status,
              navMs: nav.navMs,
              ...(session.persona ? { persona: session.persona } : {}),
              ...(failureReason ? { error: failureReason } : {}),
              snapshot: snap,
            },
            null,
            2,
          ),
        );
      } else if (navOk) {
        console.log(snap.tree);
      } else {
        console.error(failureReason);
      }
      return navOk ? 0 : 1;
    } finally {
      await session.close("completed");
    }
  } catch (error) {
    if (error instanceof EgressRefusedError && error.reason === "origin_not_allowed" && allow.length === 0) {
      const origin = URL.parse(error.url)?.origin ?? error.url;
      const hint = `${origin} is not allowed (origin_not_allowed); pass --allow ${origin} or --allow "*" for public internet`;
      return emitError(jsonOnly, "open_failed", hint, 1);
    }
    const msg = error instanceof Error ? error.message : String(error);
    return emitError(jsonOnly, "open_failed", msg, 1);
  } finally {
    await browser.close();
  }
}
