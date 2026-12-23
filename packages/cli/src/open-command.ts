// SPDX-License-Identifier: Apache-2.0
// `belljar open`: one page in a browser that is gone afterwards.

import { createBrowser, EgressRefusedError } from "@belljar/sdk";
import { pageUrl, parseAllow } from "./allow.ts";
import { stillLoading } from "./browse-session.ts";
import { CliError, type Command, EXIT_ERROR, endOf, flag, option, repeated } from "./command.ts";
import { looksFrom, STEALTH_OPTIONS } from "./looks.ts";

const DEFAULT_TIMEOUT_MS = 15_000;

export const OPEN: Command = {
  usage: "open <url> [options]",
  summary:
    "Print a page as text, from a browser that is gone afterwards. To click or fill in, use belljar browse open.",
  takes: [1, 1],
  options: {
    allow: repeated(
      "<origin>",
      "Site it may reach (repeatable; default: the one of <url>; '*' = all public sites)",
    ),
    "timeout-ms": option("<ms>", "Navigation timeout in milliseconds (default: 15000)"),
    ...STEALTH_OPTIONS,
    json: flag("Emit JSON output"),
  },
  async run([target = ""], flags) {
    const given = flags.list("allow");
    const allow = parseAllow(given.length ? given : [pageUrl(target)], { isLoopbackAllowed: true });
    const timeoutMs = flags.whole("timeout-ms") ?? DEFAULT_TIMEOUT_MS;
    const looks = looksFrom(flags);
    try {
      await using browser = createBrowser({ warmPoolSize: 0, maxConcurrent: 1 });
      const ttlMs = Math.max(30_000, timeoutMs * 2);
      await using session = await browser.open({ allow, ...looks, ttlMs });
      const { url, status, navMs, receipt, isLoading } = await session.goto(target, {
        waitUntil: "load",
        timeoutMs,
      });
      const snapshot = await session.snapshot({ diff: false });
      const about = { url, status, navMs, isLoading, persona: session.persona, snapshot };
      if (receipt.outcome === "ok")
        return { payload: { ok: true, ...about }, text: snapshot.tree + stillLoading({ isLoading }) };
      const why = receipt.detail ?? `Navigation failed (${receipt.outcome}, status=${status ?? "n/a"})`;
      throw new CliError("navigation_failed", why, EXIT_ERROR, about);
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (!(error instanceof EgressRefusedError) || error.reason !== "origin_not_allowed")
        throw endOf(error, "open_failed");
      // The list is replaced by the flag, so the site itself has to be named again.
      const all = [...allow, URL.parse(error.url)?.origin ?? error.url].map((origin) => `--allow ${origin}`);
      throw new CliError("origin_not_allowed", `${error.detail}. To allow it: ${all.join(" ")}`);
    }
  },
};
