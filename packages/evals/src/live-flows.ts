import { debuglog } from "node:util";
import type { PageSnapshot, SnapshotNode } from "@belljar/contracts";
import { redactUrl } from "@belljar/engine";
import { type LiveFlowSpec, readPageTextProbe } from "./live-diagnostics.ts";

function findFirstMatchingNode(
  snap: PageSnapshot,
  predicate: (node: SnapshotNode) => boolean,
): SnapshotNode | undefined {
  for (const node of Object.values(snap.nodes)) {
    if (predicate(node)) return node;
  }
  return undefined;
}

interface LinkStep {
  maxNodes: number;
  find: (snap: PageSnapshot) => SnapshotNode | undefined;
  snapshotStep: string;
  missing: string;
  missingError: string;
  clickStep: string;
  failure: string;
  settleMaxMs?: number;
  maxName?: number;
}

async function clickLink(
  session: Parameters<LiveFlowSpec["run"]>[0],
  timeoutMs: number,
  steps: Parameters<LiveFlowSpec["run"]>[2],
  link: LinkStep,
) {
  const start = performance.now();
  const snap = await session.snapshot({ maxNodes: link.maxNodes });
  const target = link.find(snap);
  steps.push({
    step: link.snapshotStep,
    ok: Boolean(target),
    durationMs: Math.max(1, Math.round(performance.now() - start)),
    url: redactUrl(snap.url),
    detail: target
      ? `${target.ref} "${(target.name ?? "").slice(0, link.maxName)}" (${target.href ?? ""})`
      : link.missing,
  });
  if (!target) throw new Error(link.missingError);
  const clickedAt = performance.now();
  const receipt = await session.act(
    { op: "click", target: target.ref, snapshotId: snap.snapshotId, timeoutMs: Math.min(timeoutMs, 10_000) },
    { settle: true, ...(link.settleMaxMs === undefined ? {} : { settleMaxMs: link.settleMaxMs }) },
  );
  steps.push({
    step: link.clickStep,
    ok: receipt.ok,
    durationMs: Math.max(1, Math.round(performance.now() - clickedAt)),
    url: redactUrl(receipt.url),
    effect: receipt.effect,
    ...(receipt.error ? { error: receipt.error } : {}),
  });
  if (!receipt.ok) throw new Error(receipt.error ?? `${link.failure} (${receipt.effect})`);
}

export const LIVE_INTERACTIVE_FLOWS: readonly LiveFlowSpec[] = [
  {
    flowId: "hacker-news-navigate",
    name: "Hacker News: front page -> comments/next",
    startUrl: "https://news.ycombinator.com/",
    async run(session, timeoutMs, steps) {
      await clickLink(session, timeoutMs, steps, {
        maxNodes: 300,
        find: (snap) =>
          findFirstMatchingNode(
            snap,
            (n) =>
              n.role === "link" &&
              typeof n.href === "string" &&
              /^item\?id=\d+/.test(n.href) &&
              /comment|discuss/i.test(n.name ?? ""),
          ) ??
          findFirstMatchingNode(
            snap,
            (n) => n.role === "link" && (n.name === "More" || (n.href ?? "").includes("?p=2")),
          ),
        snapshotStep: "snapshot_find_link",
        missing: "no HN link found",
        missingError: "Could not find Hacker News comments or More link in snapshot",
        clickStep: "click_link",
        failure: "Click failed",
      });

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const afterSnap = await session.snapshot({ maxNodes: 150 });
      const navigated =
        /item\?id=\d+|\?p=2/.test(probe.url || afterSnap.url) && probe.len >= 120 && afterSnap.nodeCount >= 8;
      steps.push({
        step: "verify_destination",
        ok: navigated,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url || afterSnap.url),
        detail: `textLen=${probe.len} nodes=${afterSnap.nodeCount}`,
        ...(!navigated ? { error: `Expected HN item or page 2, got ${redactUrl(probe.url)}` } : {}),
      });
      if (!navigated) {
        throw new Error(`HN navigation verification failed (url=${redactUrl(probe.url)}, len=${probe.len})`);
      }
    },
  },
  {
    flowId: "mdn-api-nav",
    name: "MDN Web Docs: /Web/API -> API reference page",
    startUrl: "https://developer.mozilla.org/en-US/docs/Web/API",
    async run(session, timeoutMs, steps) {
      await clickLink(session, timeoutMs, steps, {
        maxNodes: 350,
        find: (snap) =>
          findFirstMatchingNode(
            snap,
            (n) =>
              n.role === "link" &&
              typeof n.href === "string" &&
              /^\/en-US\/docs\/Web\/API\/[A-Za-z0-9_]+$/.test(n.href) &&
              (n.rect?.width ?? 0) > 0 &&
              (n.rect?.height ?? 0) > 0,
          ),
        snapshotStep: "snapshot_find_api_link",
        missing: "no API link found",
        missingError: "Could not find a visible MDN Web API link in snapshot",
        clickStep: "click_api_link",
        failure: "MDN click failed",
      });

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const navigated =
        /\/docs\/Web\/API\/.+/.test(probe.url) &&
        probe.url !== "https://developer.mozilla.org/en-US/docs/Web/API" &&
        probe.len >= 200;
      steps.push({
        step: "verify_api_page",
        ok: navigated,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `title="${probe.title.slice(0, 60)}" textLen=${probe.len}`,
        ...(!navigated ? { error: `Expected MDN API page, got ${redactUrl(probe.url)}` } : {}),
      });
      if (!navigated) {
        throw new Error(
          `MDN destination verification failed (url=${redactUrl(probe.url)}, len=${probe.len})`,
        );
      }
    },
  },
  {
    flowId: "pypi-release-history",
    name: "PyPI: requests -> release history",
    startUrl: "https://pypi.org/project/requests/",
    async run(session, timeoutMs, steps) {
      await clickLink(session, timeoutMs, steps, {
        maxNodes: 250,
        find: (snap) =>
          findFirstMatchingNode(
            snap,
            (n) =>
              (n.role === "link" || n.role === "tab") &&
              (/release history/i.test(n.name ?? "") || (n.href ?? "").includes("#history")) &&
              (n.rect?.width ?? 0) > 0 &&
              (n.rect?.height ?? 0) > 0,
          ) ??
          findFirstMatchingNode(
            snap,
            (n) =>
              (n.role === "link" || n.role === "tab") &&
              (/download files|release files/i.test(n.name ?? "") || (n.href ?? "").includes("#files")) &&
              (n.rect?.width ?? 0) > 0,
          ),
        snapshotStep: "snapshot_find_history_link",
        missing: "no Release history link found",
        missingError: "Could not find PyPI Release history link in snapshot",
        clickStep: "click_release_history",
        failure: "PyPI click failed",
      });

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const hasHistory =
        (probe.url.includes("#history") ||
          probe.url.includes("#files") ||
          /release history/i.test(probe.sample)) &&
        probe.len >= 200;
      steps.push({
        step: "verify_release_history",
        ok: hasHistory,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `textLen=${probe.len}`,
        ...(!hasHistory ? { error: "Release history section not verified" } : {}),
      });
      if (!hasHistory) {
        throw new Error(`PyPI release history verification failed (url=${redactUrl(probe.url)})`);
      }
    },
  },
  {
    flowId: "wikipedia-search",
    name: "Wikipedia: Main Page -> Vector 2022 search -> article",
    startUrl: "https://en.wikipedia.org/wiki/Main_Page",
    async run(session, timeoutMs, steps) {
      const tSnap = performance.now();
      const snap = await session.snapshot({ maxNodes: 250 });
      const searchBox =
        findFirstMatchingNode(
          snap,
          (n) =>
            n.tag === "input" &&
            (n.role === "searchbox" || n.role === "combobox" || n.role === "textbox") &&
            /search/i.test(`${n.name ?? ""} ${n.placeholder ?? ""}`) &&
            (n.rect?.width ?? 0) > 0 &&
            (n.rect?.height ?? 0) > 0,
        ) ??
        findFirstMatchingNode(
          snap,
          (n) => n.tag === "input" && (n.role === "searchbox" || n.role === "combobox"),
        );
      steps.push({
        step: "snapshot_find_search",
        ok: Boolean(searchBox),
        durationMs: Math.max(1, Math.round(performance.now() - tSnap)),
        url: redactUrl(snap.url),
        detail: searchBox
          ? `${searchBox.ref} role=${searchBox.role} "${searchBox.name ?? searchBox.placeholder ?? ""}"`
          : "no Wikipedia search input found",
      });
      if (!searchBox) {
        throw new Error("Could not find Wikipedia search input in snapshot");
      }

      const tSubmit = performance.now();
      const batch = await session.run(
        [
          { op: "fill", target: searchBox.ref, value: "HTTP/2", timeoutMs: Math.min(timeoutMs, 10_000) },
          { op: "press", key: "Enter", target: searchBox.ref, timeoutMs: Math.min(timeoutMs, 10_000) },
        ],
        { snapshotId: snap.snapshotId, settle: true, settleMaxMs: 4_000 },
      );
      steps.push({
        step: "fill_and_submit_search",
        ok: batch.ok,
        durationMs: Math.max(1, Math.round(performance.now() - tSubmit)),
        url: redactUrl(batch.url),
        effect: batch.effect,
        detail: batch.steps.map((s) => `${s.op}:${s.effect ?? (s.ok ? "ok" : "fail")}`).join(", "),
        ...(!batch.ok ? { error: batch.steps.find((s) => !s.ok)?.error ?? "search batch failed" } : {}),
      });
      if (!batch.ok) {
        throw new Error(batch.steps.find((s) => !s.ok)?.error ?? "Wikipedia fill+Enter batch failed");
      }

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const articleEval = await session
        .act({
          op: "eval",
          fn: `(() => {
            const heading = (document.querySelector("#firstHeading")?.textContent || "").trim();
            const contentRoot = document.querySelector("#mw-content-text .mw-parser-output") || document.querySelector("#mw-content-text");
            const articleTextLen = ((contentRoot?.innerText || "").replace(/\\s+/g, " ").trim()).length;
            const isSearchResults = Boolean(document.querySelector(".searchresults, .mw-search-results")) || /Special:Search/i.test(location.href);
            return { heading, articleTextLen, isSearchResults };
          })()`,
        })
        .catch(() => ({ value: undefined }));
      const articleInfo = articleEval.value as
        | { heading?: string; articleTextLen?: number; isSearchResults?: boolean }
        | undefined;
      const heading = articleInfo?.heading ?? "";
      const articleTextLen = articleInfo?.articleTextLen ?? 0;
      const isSearchResults = Boolean(articleInfo?.isSearchResults);
      const loadedArticle =
        Boolean(probe.url) &&
        !probe.url.endsWith("/wiki/Main_Page") &&
        !isSearchResults &&
        /http\/2/i.test(heading) &&
        articleTextLen >= 300;
      steps.push({
        step: "verify_article_loaded",
        ok: loadedArticle,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `heading="${heading.slice(0, 60)}" articleLen=${articleTextLen} isSearch=${isSearchResults}`,
        ...(!loadedArticle
          ? {
              error: `Did not load HTTP/2 article (url=${redactUrl(probe.url)}, heading="${heading}", articleLen=${articleTextLen}, isSearch=${isSearchResults})`,
            }
          : {}),
      });
      if (!loadedArticle) {
        throw new Error(
          `Wikipedia search did not load HTTP/2 article (url=${redactUrl(probe.url)}, heading="${heading}", isSearch=${isSearchResults})`,
        );
      }
    },
  },
  {
    flowId: "github-issues",
    name: "GitHub: firecracker -> /issues -> open issue",
    startUrl: "https://github.com/firecracker-microvm/firecracker",
    async run(session, timeoutMs, steps) {
      await clickLink(session, timeoutMs, steps, {
        maxNodes: 300,
        find: (snap) =>
          findFirstMatchingNode(
            snap,
            (n) =>
              n.role === "link" &&
              typeof n.href === "string" &&
              /\/firecracker-microvm\/firecracker\/issues\/?$/.test(n.href) &&
              (n.rect?.width ?? 0) > 0 &&
              (n.rect?.height ?? 0) > 0,
          ),
        snapshotStep: "snapshot_find_issues_tab",
        missing: "no Issues tab found",
        missingError: "Could not find GitHub Issues link in snapshot",
        clickStep: "click_issues_tab",
        failure: "GitHub Issues click failed",
        settleMaxMs: 4000,
      });

      // Wait briefly for GitHub's SPA issues list to render links if needed
      await session
        .act({
          op: "waitFor",
          selector: 'a[href*="/firecracker-microvm/firecracker/issues/"]',
          timeoutMs: Math.min(timeoutMs, 6_000),
        })
        .catch(() => debuglog("belljar")("live-flows: Optional flow action failed"));

      await clickLink(session, timeoutMs, steps, {
        maxNodes: 350,
        find: (snap) =>
          findFirstMatchingNode(
            snap,
            (n) =>
              n.role === "link" &&
              typeof n.href === "string" &&
              /\/firecracker-microvm\/firecracker\/issues\/\d+$/.test(n.href) &&
              (n.rect?.width ?? 0) > 0 &&
              (n.rect?.height ?? 0) > 0,
          ),
        snapshotStep: "snapshot_find_issue_item",
        missing: "no issue item link found",
        missingError: "Could not find an individual GitHub issue link in /issues snapshot",
        clickStep: "click_issue_item",
        failure: "GitHub issue click failed",
        settleMaxMs: 4000,
        maxName: 60,
      });

      const tVerify = performance.now();
      const probe = await readPageTextProbe(session);
      const onIssueDetail =
        /\/firecracker-microvm\/firecracker\/issues\/\d+/.test(probe.url) && probe.len >= 200;
      steps.push({
        step: "verify_issue_detail",
        ok: onIssueDetail,
        durationMs: Math.max(1, Math.round(performance.now() - tVerify)),
        url: redactUrl(probe.url),
        detail: `title="${probe.title.slice(0, 60)}" textLen=${probe.len}`,
        ...(!onIssueDetail ? { error: `Expected issue detail page, got ${redactUrl(probe.url)}` } : {}),
      });
      if (!onIssueDetail) {
        throw new Error(`GitHub issue detail verification failed (url=${redactUrl(probe.url)})`);
      }
    },
  },
];
