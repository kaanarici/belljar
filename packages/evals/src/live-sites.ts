// SPDX-License-Identifier: Apache-2.0
import type { LiveSiteCategory } from "./live-savings.ts";
export interface LiveWebSiteSpec {
  readonly id: string;
  readonly category: LiveSiteCategory;
  readonly url: string;
}

export const LIVE_WEB_MATRIX: readonly LiveWebSiteSpec[] = [
  // Original 15 sites first so `--sites 15` stays apples-to-apples (3 per category)
  // Docs (3)
  { id: "python-docs", category: "docs", url: "https://docs.python.org/3/" },
  { id: "mdn-http", category: "docs", url: "https://developer.mozilla.org/en-US/docs/Web/HTTP" },
  { id: "bun-docs", category: "docs", url: "https://bun.sh/docs" },
  // Pricing / SaaS (3)
  { id: "stripe-pricing", category: "pricing", url: "https://stripe.com/pricing" },
  { id: "vercel-pricing", category: "pricing", url: "https://vercel.com/pricing" },
  { id: "cloudflare-plans", category: "pricing", url: "https://www.cloudflare.com/plans/" },
  // Directories / Packages (3)
  { id: "hacker-news", category: "directory", url: "https://news.ycombinator.com/" },
  { id: "npm-typescript", category: "directory", url: "https://www.npmjs.com/package/typescript" },
  { id: "pypi-requests", category: "directory", url: "https://pypi.org/project/requests/" },
  // News / Media (3)
  { id: "wikipedia-http2", category: "news", url: "https://en.wikipedia.org/wiki/HTTP/2" },
  { id: "bbc-news", category: "news", url: "https://www.bbc.com/news" },
  { id: "techcrunch", category: "news", url: "https://techcrunch.com/" },
  // Ecommerce / Commerce (3)
  { id: "books-toscrape", category: "ecommerce", url: "https://books.toscrape.com/" },
  { id: "etsy-home", category: "ecommerce", url: "https://www.etsy.com/" },
  { id: "target-home", category: "ecommerce", url: "https://www.target.com/" },

  // Expanded 15 sites for full 30-site matrix (+3 per category = 6 per category)
  // Docs / Dev (+3)
  { id: "rust-book", category: "docs", url: "https://doc.rust-lang.org/book/" },
  { id: "go-docs", category: "docs", url: "https://go.dev/doc/" },
  { id: "github-firecracker", category: "docs", url: "https://github.com/firecracker-microvm/firecracker" },
  // SaaS / Pricing / SPAs (+3)
  { id: "linear-pricing", category: "pricing", url: "https://linear.app/pricing" },
  { id: "supabase-pricing", category: "pricing", url: "https://supabase.com/pricing" },
  { id: "datadog-pricing", category: "pricing", url: "https://www.datadoghq.com/pricing/" },
  // Directories / Packages (+3)
  { id: "crates-serde", category: "directory", url: "https://crates.io/crates/serde" },
  { id: "pkg-go-dev", category: "directory", url: "https://pkg.go.dev/net/http" },
  { id: "lobsters", category: "directory", url: "https://lobste.rs/" },
  // News / Media (+3)
  { id: "npr-news", category: "news", url: "https://www.npr.org/sections/news/" },
  { id: "theguardian-tech", category: "news", url: "https://www.theguardian.com/us/technology" },
  { id: "arstechnica", category: "news", url: "https://arstechnica.com/" },
  // Commerce / Travel (+3)
  { id: "bestbuy-home", category: "ecommerce", url: "https://www.bestbuy.com/" },
  { id: "ikea-us", category: "ecommerce", url: "https://www.ikea.com/us/en/" },
  { id: "airbnb-home", category: "ecommerce", url: "https://www.airbnb.com/" },
];
