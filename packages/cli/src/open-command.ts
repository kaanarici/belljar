// SPDX-License-Identifier: Apache-2.0
// `belljar open`: one page in a browser that is gone afterwards.
import { NAVIGATION_TIMEOUT_MS } from "@belljar/contracts";
import { createBrowser, EgressRefusedError } from "@belljar/sdk";
import { pageUrl, parseAllow } from "./allow.ts";
import { stillLoading } from "./browse-session.ts";
import { CliError, type Command, EXIT_ERROR, endOf, flag, option, repeated } from "./command.ts";
import { looksFrom, STEALTH_OPTIONS } from "./looks.ts";
import { profileFrom } from "./profile-option.ts";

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
    profile: option("<name>", "With the login that belljar browse save-profile saved under this name"),
    "timeout-ms": option("<ms>", "Navigation timeout in milliseconds (default: 30000)"),
    ...STEALTH_OPTIONS,
    json: flag("Emit JSON output"),
  },
  async run([target = ""], flags) {
    const given = flags.list("allow");
    const allow = parseAllow(given.length ? given : [pageUrl(target)], { isLoopbackAllowed: true });
    const timeoutMs = flags.whole("timeout-ms") ?? NAVIGATION_TIMEOUT_MS;
    const looks = looksFrom(flags);
    const profile = profileFrom(flags);
    try {
      await using browser = createBrowser({ endpoint: "", warmPoolSize: 0, maxConcurrent: 1 });
      const ttlMs = Math.max(30_000, timeoutMs * 2);
      await using session = await browser.open({ allow, ...looks, ttlMs, profile });
      if (session.profile?.isNew)
        throw new CliError(
          "profile_not_found",
          `Nothing is saved as "${profile}" yet. To sign in and save it: belljar browse open ${target} --profile ${profile}`,
        );
      const { url, status, navMs, receipt, isLoading } = await session.goto(target, { timeoutMs });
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
