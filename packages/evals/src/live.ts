// SPDX-License-Identifier: Apache-2.0

import type { HandoffDetection, SnapshotNode } from "@belljar/contracts";
import { messageOf } from "@belljar/contracts";
import { type BelljarBrowser, type BrowserSession, createBrowser } from "@belljar/sdk";
import { closeAndFindLeaks } from "./torture.ts";

export type LiveCohort = "direct" | "isp" | "residential";

export type VisitClass =
  | "usable_content"
  | "challenge_gated"
  | "http_429_rate_limit"
  | "http_403_block"
  | "http_error"
  | "empty_hydration"
  | "error";

/** Six sites per kind; the first 15 are three of each, so `--sites 15` stays balanced. */
export const LIVE_SITES: ReadonlyArray<readonly [category: string, url: string]> = [
  ["docs", "https://docs.python.org/3/"],
  ["docs", "https://developer.mozilla.org/en-US/docs/Web/HTTP"],
  ["docs", "https://bun.sh/docs"],
  ["pricing", "https://stripe.com/pricing"],
  ["pricing", "https://vercel.com/pricing"],
  ["pricing", "https://www.cloudflare.com/plans/"],
  ["directory", "https://news.ycombinator.com/"],
  ["directory", "https://www.npmjs.com/package/typescript"],
  ["directory", "https://pypi.org/project/requests/"],
  ["news", "https://en.wikipedia.org/wiki/HTTP/2"],
  ["news", "https://www.bbc.com/news"],
  ["news", "https://techcrunch.com/"],
  ["ecommerce", "https://books.toscrape.com/"],
  ["ecommerce", "https://www.etsy.com/"],
  ["ecommerce", "https://www.target.com/"],
  ["docs", "https://doc.rust-lang.org/book/"],
  ["docs", "https://go.dev/doc/"],
  ["docs", "https://github.com/firecracker-microvm/firecracker"],
  ["pricing", "https://linear.app/pricing"],
  ["pricing", "https://supabase.com/pricing"],
  ["pricing", "https://www.datadoghq.com/pricing/"],
  ["directory", "https://crates.io/crates/serde"],
  ["directory", "https://pkg.go.dev/net/http"],
  ["directory", "https://lobste.rs/"],
  ["news", "https://www.npr.org/sections/news/"],
  ["news", "https://www.theguardian.com/us/technology"],
  ["news", "https://arstechnica.com/"],
  ["ecommerce", "https://www.bestbuy.com/"],
  ["ecommerce", "https://www.ikea.com/us/en/"],
  ["ecommerce", "https://www.airbnb.com/"],
];

const CHALLENGE =
  /\b(?:just a moment|checking your browser|attention required|access to this page has been denied|enable javascript and cookies to continue|verify you are human|captcha)\b/i;
const LOADING_SHELL = /^(?:loading|please wait|initializing|redirecting)[\s.!…-]*$/i;

export interface VisitEvidence {
  error?: string;
  httpStatus?: number;
  title: string;
  text: string;
  handoff?: Pick<HandoffDetection, "needed" | "reason" | "kind">;
}

/** Page access only: a page is usable when it answered 2xx with real, unchallenged text. */
export function classifyVisit({ error, httpStatus = 0, title, text, handoff }: VisitEvidence): VisitClass {
  if (error) return "error";
  if (handoff?.needed && handoff.reason === "interactive_challenge") return "challenge_gated";
  if (httpStatus === 429 || handoff?.kind === "rate_limited") return "http_429_rate_limit";
  if (httpStatus === 403 || httpStatus === 451 || handoff?.reason === "security_block")
    return "http_403_block";
  if (httpStatus < 200 || httpStatus > 299) return "http_error";
  // A long page may discuss captchas; a short one that mentions them is one.
  if (CHALLENGE.test(title) || (text.length < 1_200 && CHALLENGE.test(text))) return "challenge_gated";
  return text.length < 80 || LOADING_SHELL.test(text) ? "empty_hydration" : "usable_content";
}

/** Proxy URLs and exit addresses never reach a report. */
export const redactLiveError = (error: unknown) =>
  messageOf(error)
    .replace(/\w+:\/\/[^@\s]+@\S+/g, "[proxy]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[ip]")
    .slice(0, 240);

export function liveProxy(cohort: LiveCohort, env: Record<string, string | undefined> = process.env) {
  if (cohort === "direct") return undefined;
  const url = env.BELLJAR_LIVE_PROXY_URL?.trim();
  if (!url) throw new Error(`Set BELLJAR_LIVE_PROXY_URL to run the ${cohort} cohort`);
  return { url, tier: cohort, allowUpstreamHostnameResolution: true };
}

export interface LiveVisit {
  url: string;
  category: string;
  assetStrip: boolean;
  classification: VisitClass;
  httpStatus?: number;
  durationMs: number;
  billedBytes: number;
  snapshotTokens: number;
  error?: string;
}

interface LiveFlow {
  id: string;
  url: string;
  /** Links to follow, or text to search for, in order. */
  steps: ReadonlyArray<((node: SnapshotNode) => boolean) | string>;
  /** The address that shows the flow arrived. */
  arrives: RegExp;
}

const linkTo = (href: RegExp) => (node: SnapshotNode) =>
  node.role === "link" && href.test(node.href ?? "") && (node.rect?.width ?? 0) > 0;

export const LIVE_FLOWS: readonly LiveFlow[] = [
  {
    id: "hacker-news-comments",
    url: "https://news.ycombinator.com/",
    steps: [(node) => linkTo(/^item\?id=\d+/)(node) && /comment|discuss/.test(node.name ?? "")],
    arrives: /item\?id=\d+/,
  },
  {
    id: "mdn-api-page",
    url: "https://developer.mozilla.org/en-US/docs/Web/API",
    steps: [linkTo(/^\/en-US\/docs\/Web\/API\/\w+$/)],
    arrives: /\/docs\/Web\/API\/\w+/,
  },
  {
    id: "pypi-release-history",
    url: "https://pypi.org/project/requests/",
    steps: [(node) => /release history/i.test(node.name ?? "") && (node.rect?.width ?? 0) > 0],
    arrives: /#history/,
  },
  {
    id: "wikipedia-search",
    url: "https://en.wikipedia.org/wiki/Main_Page",
    steps: ["HTTP/2"],
    arrives: /\/wiki\/HTTP\/2$/,
  },
  {
    id: "github-open-issue",
    url: "https://github.com/firecracker-microvm/firecracker",
    steps: [linkTo(/\/firecracker\/issues\/?$/), linkTo(/\/firecracker\/issues\/\d+$/)],
    arrives: /\/issues\/\d+/,
  },
];

export interface LiveReport {
  generatedAt: string;
  fixtureScope: "public-live-web";
  cohort: LiveCohort;
  host: string;
  engineVersion: string;
  engineDigest: string;
  attempts: LiveVisit[];
  /** Share of all visits that were usable, with and without stripping. */
  usableRate: { full: number; stripped: number };
  /** Bytes saved by stripping, over sites usable both ways; null when there were none. */
  byteSavingsPct: number | null;
  flows: Array<{ id: string; ok: boolean; durationMs: number; detail: string }>;
  leakedPids: number[];
}

export interface LiveOptions {
  cohort?: LiveCohort;
  maxSites?: number;
  compareAssetStrip?: boolean;
  includeFlows?: boolean;
  timeoutMs?: number;
  /** Fixture sites for tests. */
  sites?: typeof LIVE_SITES;
  allowLoopbackOrigins?: string[];
}

export async function runLive(options: LiveOptions = {}): Promise<LiveReport> {
  const { cohort = "direct", timeoutMs = 15_000, allowLoopbackOrigins = [] } = options;
  const proxy = liveProxy(cohort);
  const browser = createBrowser({
    endpoint: "",
    maxConcurrent: 2,
    ...(proxy ? { upstreamProxy: proxy } : {}),
  });
  const open = (assetStrip: boolean) =>
    browser.open({
      egressPolicy: {
        allowPublicInternet: true,
        followOffsiteRedirects: true,
        allowLoopbackOrigins,
        ...(assetStrip ? { stripResourceTypes: ["image", "font", "media"] } : {}),
      },
    });
  const attempts: LiveVisit[] = [];
  const flows: LiveReport["flows"] = [];
  try {
    for (const [category, url] of (options.sites ?? LIVE_SITES).slice(0, options.maxSites)) {
      for (const assetStrip of options.compareAssetStrip === false ? [false] : [false, true]) {
        const visit = await visitOnce(() => open(assetStrip), url, timeoutMs);
        attempts.push({ url, category, assetStrip, ...visit });
      }
    }
    for (const flow of options.includeFlows ? LIVE_FLOWS : []) {
      const started = performance.now();
      const result = await runFlow(() => open(false), flow, timeoutMs).then(
        (detail) => ({ ok: true, detail }),
        (error) => ({ ok: false, detail: redactLiveError(error) }),
      );
      flows.push({ id: flow.id, durationMs: Math.round(performance.now() - started), ...result });
    }
  } catch (error) {
    await browser.close();
    throw error;
  }
  return {
    generatedAt: new Date().toISOString(),
    fixtureScope: "public-live-web",
    cohort,
    host: `${process.platform} (${process.arch})`,
    engineVersion: browser.engineInfo?.version ?? "unknown",
    engineDigest: browser.engineInfo?.digest ?? "unknown",
    attempts,
    ...summarizeVisits(attempts),
    flows,
    leakedPids: await closeAndFindLeaks(browser, new Set()),
  };
}

export function summarizeVisits(
  attempts: readonly LiveVisit[],
): Pick<LiveReport, "usableRate" | "byteSavingsPct"> {
  const usable = (visit: LiveVisit) => visit.classification === "usable_content";
  const rate = (stripped: boolean) => {
    const visits = attempts.filter((visit) => visit.assetStrip === stripped);
    return visits.filter(usable).length / Math.max(1, visits.length);
  };
  let full = 0;
  let stripped = 0;
  for (const visit of attempts.filter((v) => !v.assetStrip && usable(v))) {
    const pair = attempts.find((other) => other.assetStrip && other.url === visit.url && usable(other));
    if (!pair) continue;
    full += visit.billedBytes;
    stripped += pair.billedBytes;
  }
  return {
    usableRate: { full: rate(false), stripped: rate(true) },
    byteSavingsPct: full === 0 ? null : Math.round((1000 * (full - stripped)) / full) / 10,
  };
}

/** One visit, never retried, never solving or clicking through a challenge. */
async function visitOnce(open: () => ReturnType<BelljarBrowser["open"]>, url: string, timeoutMs: number) {
  const started = performance.now();
  const seen: VisitEvidence = { title: "", text: "" };
  let session: BrowserSession | undefined;
  let snapshotTokens = 0;
  let durationMs: number | undefined;
  try {
    session = await open();
    const nav = await session.goto(url, { waitUntil: "domcontentloaded", timeoutMs, throwOnRefusal: false });
    if (nav.status !== undefined) seen.httpStatus = nav.status;
    const { outcome, detail } = nav.receipt;
    if (outcome !== "ok" && outcome !== "source_blocked") throw new Error(detail ?? outcome);
    // Client-rendered pages are empty at first: give them a bounded moment to fill in.
    const deadline = performance.now() + Math.min(3_500, timeoutMs);
    do {
      const page = await session.act({ op: "eval", fn: "[document.title, document.body?.innerText ?? '']" });
      [seen.title, seen.text] = page.value as [string, string];
      seen.handoff = await session.detectHandoff();
      if (seen.text.length >= 120 || seen.handoff.needed) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    } while (performance.now() < deadline);
    snapshotTokens = (await session.snapshot({ maxNodes: 150 })).estimatedTokens;
    durationMs = performance.now() - started;
    // The text is there before the pictures, and what they weigh is what stripping is about.
    const rest = { op: "waitFor", networkIdle: true, idleMs: 250, timeoutMs: 3_000 } as const;
    await session.act(rest, { throwOnRefusal: false });
  } catch (error) {
    seen.error = redactLiveError(error);
  }
  const billedBytes = session?.egressMeteringStats()?.totalBilledBytes ?? 0;
  await session?.close();
  return {
    classification: classifyVisit(seen),
    ...(seen.httpStatus === undefined ? {} : { httpStatus: seen.httpStatus }),
    durationMs: Math.round(durationMs ?? performance.now() - started),
    billedBytes,
    snapshotTokens,
    ...(seen.error ? { error: seen.error } : {}),
  };
}

async function runFlow(open: () => ReturnType<BelljarBrowser["open"]>, flow: LiveFlow, timeoutMs: number) {
  await using session = await open();
  await session.goto(flow.url, { waitUntil: "domcontentloaded", timeoutMs });
  for (const step of flow.steps) {
    const page = await session.snapshot({ maxNodes: 350 });
    const matches = typeof step === "string" ? (n: SnapshotNode) => n.role === "searchbox" : step;
    const target = Object.values(page.nodes).find(matches)?.ref;
    if (!target) throw new Error(`nothing to act on at ${page.url}`);
    const run = await session.run(
      typeof step === "string"
        ? [
            { op: "fill", target, value: step },
            { op: "press", key: "Enter", target },
          ]
        : [{ op: "click", target }],
      { settleMaxMs: 4_000 },
    );
    if (!run.ok) throw new Error(run.detail ?? run.outcome);
  }
  const { url } = await session.snapshot({ maxNodes: 50 });
  if (!flow.arrives.test(url)) throw new Error(`ended at ${url}`);
  return url;
}

export function formatLiveMarkdown(report: LiveReport): string {
  const percent = (rate: number) => `${(rate * 100).toFixed(1)}%`;
  return [
    `# Belljar Live-Web Diagnostic (${report.generatedAt})`,
    "Page access only: usable_content checks page shape, not whether the requested information is present.",
    `Cohort: ${report.cohort} | Chrome ${report.engineVersion} | ${report.host} | Leaked PIDs: ${report.leakedPids.length}`,
    `Usable: ${percent(report.usableRate.full)} (full) | ${percent(report.usableRate.stripped)} (stripped) | Bytes saved by stripping: ${report.byteSavingsPct === null ? "unmeasured" : `${report.byteSavingsPct}%`}`,
    "",
    "| Site | Category | Strip | Result | HTTP | Time (ms) | Billed bytes | Tokens |",
    "|---|---|---|---|---:|---:|---:|---:|",
    ...report.attempts.map(
      (a) =>
        `| ${a.url} | ${a.category} | ${a.assetStrip ? "on" : "off"} | ${a.classification} | ${a.httpStatus ?? "-"} | ${a.durationMs} | ${a.billedBytes} | ${a.snapshotTokens} |`,
    ),
    ...(report.flows.length > 0 ? ["", "| Flow | Result | Time (ms) | Detail |", "|---|---|---:|---|"] : []),
    ...report.flows.map((f) => `| ${f.id} | ${f.ok ? "passed" : "failed"} | ${f.durationMs} | ${f.detail} |`),
    "",
  ].join("\n");
}
