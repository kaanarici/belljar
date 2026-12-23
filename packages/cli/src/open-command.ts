// SPDX-License-Identifier: Apache-2.0
// `belljar open`: one page in a browser that is gone afterwards.
import { messageOf } from "@belljar/contracts";
import { createBrowser, EgressRefusedError } from "@belljar/sdk";
import { parseAllow } from "./allow.ts";
import { CliError, type Command, EXIT_ERROR, flag, option, repeated } from "./command.ts";
import { looksFrom, STEALTH_OPTIONS } from "./looks.ts";

const DEFAULT_TIMEOUT_MS = 15_000;

export const OPEN: Command = {
  usage: "open <url> --allow <origin> [options]",
  summary: "Open a URL in a single-use browser and print its accessibility snapshot.",
  takes: [1, 1],
  options: {
    allow: repeated("<origin>", "Allowed egress origin (repeatable; use '*' for public internet)"),
    "timeout-ms": option("<ms>", "Navigation timeout in milliseconds (default: 15000)"),
    ...STEALTH_OPTIONS,
    json: flag("Emit JSON output"),
  },
  async run([target = ""], flags) {
    const allow = parseAllow(flags.list("allow"), { isLoopbackAllowed: true });
    const timeoutMs = flags.whole("timeout-ms") ?? DEFAULT_TIMEOUT_MS;
    const looks = looksFrom(flags);
    try {
      await using browser = createBrowser({ endpoint: "", warmPoolSize: 0, maxConcurrent: 1 });
      const ttlMs = Math.max(30_000, timeoutMs * 2);
      await using session = await browser.open({ allow, ...looks, ttlMs });
      const { url, status, navMs, receipt } = await session.goto(target, { waitUntil: "load", timeoutMs });
      const snapshot = await session.snapshot({ diff: false });
      const about = { url, status, navMs, persona: session.persona, snapshot };
      if (receipt.outcome === "ok") return { payload: { ok: true, ...about }, text: snapshot.tree };
      const why = receipt.detail ?? `Navigation failed (${receipt.outcome}, status=${status ?? "n/a"})`;
      throw new CliError("navigation_failed", why, EXIT_ERROR, about);
    } catch (error) {
      if (error instanceof CliError) throw error;
      const isUnlisted = error instanceof EgressRefusedError && error.reason === "origin_not_allowed";
      if (!isUnlisted || allow.length) throw new CliError("open_failed", messageOf(error));
      const origin = URL.parse(error.url)?.origin ?? error.url;
      throw new CliError(
        "open_failed",
        `${origin} is not allowed (origin_not_allowed); pass --allow ${origin} or --allow "*" for public internet`,
      );
    }
  },
};
