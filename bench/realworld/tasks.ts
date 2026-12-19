// SPDX-License-Identifier: Apache-2.0
export type Mode = "fetch" | "browse";
export type Fault = "corrupt-extract" | "break-scroll" | "drop-download";
export type Outcome =
  | "pass"
  | "blocked_by_challenge"
  | "network_error"
  | "belljar_error"
  | "assertion_failed";
type Kind =
  | "extract"
  | "login"
  | "cookie"
  | "scroll"
  | "spa"
  | "pdf"
  | "download"
  | "frame"
  | "shadow"
  | "print";
export type Task = {
  id: string;
  url: string;
  kind: Kind;
  expect: RegExp[];
  download?: { from: string; selector: string; name: string };
};

function task(id: string, url: string, kind: Kind, ...expect: RegExp[]): Task {
  return { id, url, kind, expect };
}

export const tasks: Task[] = [
  task(
    "hn",
    "https://news.ycombinator.com/",
    "extract",
    /Hacker News/i,
    /points? by|\d+ points?/i,
    /comments/i,
  ),
  task(
    "login",
    "https://the-internet.herokuapp.com/login",
    "login",
    /secure area/i,
    /log out|logout/i,
    /you logged into/i,
  ),
  task("quotes-login", "https://quotes.toscrape.com/login", "login", /logout/i, /Albert Einstein/i),
  task("httpbin", "https://httpbin.org/cookies/set?demo=belljar", "cookie", /"demo"\s*:\s*"belljar"/),
  task("bingo", "https://httpbingo.org/cookies/set?demo=belljar", "cookie", /"demo"\s*:\s*"belljar"/),
  task("scroll", "https://quotes.toscrape.com/scroll", "scroll", /Steve Martin/i, /Marilyn Monroe/i),
  task("infinite", "https://the-internet.herokuapp.com/infinite_scroll", "scroll", /Infinite Scroll/i),
  task(
    "quotes-js",
    "https://quotes.toscrape.com/js/",
    "spa",
    /Albert Einstein/i,
    /Steve Martin/i,
    /a day without sunshine/i,
  ),
  task(
    "todos",
    "https://demo.playwright.dev/todomvc/",
    "spa",
    /What needs to be done/i,
    /double-click to edit/i,
  ),
  task(
    "frame",
    "https://the-internet.herokuapp.com/iframe",
    "frame",
    /Your content goes here/i,
    /iframe|frame\[/i,
  ),
  task(
    "nested",
    "https://the-internet.herokuapp.com/nested_frames",
    "frame",
    /LEFT/,
    /MIDDLE/,
    /RIGHT/,
    /BOTTOM/,
  ),
  task("shadow", "https://the-internet.herokuapp.com/shadowdom", "shadow", /different text!/i, /in a list!/i),
  task("books", "https://books-pwakit.appspot.com/", "shadow", /book search/i, /search books/i),
  task(
    "w3-pdf",
    "https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf",
    "pdf",
    /Dummy PDF file/i,
  ),
  task("rfc-pdf", "https://www.rfc-editor.org/rfc/rfc9110.pdf", "pdf", /HTTP Semantics/i),
  {
    ...task(
      "selenium",
      "https://www.selenium.dev/selenium/web/downloads/file_1.txt",
      "download",
      /^Hello, World!\s*$/,
    ),
    download: {
      from: "https://www.selenium.dev/selenium/web/downloads/download.html",
      selector: "#file-1",
      name: "file_1.txt",
    },
  },
  {
    ...task(
      "iana",
      "https://www.iana.org/assignments/ipv4-address-space/ipv4-address-space.csv",
      "download",
      /^Prefix,Designation,Date,WHOIS/,
      /001\/8,APNIC/,
    ),
    download: {
      from: "https://www.iana.org/assignments/ipv4-address-space",
      selector: 'a[href$="ipv4-address-space.csv"]',
      name: "ipv4-address-space.csv",
    },
  },
  task("python", "https://www.python.org/", "print", /Python/i, /Downloads/i, /Documentation/i, /Community/i),
  task("github", "https://github.com/microsoft/playwright", "extract", /Playwright/i, /Chromium/i, /WebKit/i),
  task("stripe", "https://stripe.com/pricing", "extract", /pricing/i, /payments/i, /transaction/i),
  task(
    "cloudflare",
    "https://developers.cloudflare.com/workers/",
    "extract",
    /Workers/i,
    /deploy/i,
    /Wrangler/i,
  ),
  task(
    "npm",
    "https://www.npmjs.com/package/typescript",
    "extract",
    /TypeScript/i,
    /weekly downloads/i,
    /license/i,
  ),
  task(
    "wiki",
    "https://en.wikipedia.org/wiki/Ada_Lovelace",
    "extract",
    /Ada Lovelace/i,
    /Analytical Engine/i,
    /Babbage/i,
  ),
  task(
    "arxiv",
    "https://arxiv.org/abs/1706.03762",
    "extract",
    /Attention Is All You Need/i,
    /Vaswani/i,
    /Transformer/i,
  ),
  task(
    "mdn",
    "https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API",
    "extract",
    /Fetch API/i,
    /Request/i,
    /Response/i,
  ),
  task("vercel", "https://vercel.com/pricing", "extract", /Hobby/i, /Pro\b/i, /Enterprise/i),
  task("linear", "https://linear.app/pricing", "extract", /Free/i, /Business/i, /Enterprise/i),
  task("anthropic", "https://www.anthropic.com/news", "extract", /News/i, /Claude/i, /Announcements/i),
  task("openai", "https://openai.com/api/pricing/", "extract", /pricing/i, /tokens/i, /input/i),
  task(
    "books-list",
    "https://books.toscrape.com/",
    "extract",
    /A Light in the Attic/i,
    /51\.77/,
    /In stock/i,
  ),
  task(
    "rust",
    "https://doc.rust-lang.org/book/",
    "extract",
    /Rust Programming Language/i,
    /ownership/i,
    /borrowing/i,
  ),
];

export function check(condition: unknown, detail: string): asserts condition {
  if (!condition) throw new Failure("assertion_failed", detail);
}

export class Failure extends Error {
  constructor(
    readonly outcome: Exclude<Outcome, "pass">,
    message: string,
  ) {
    super(message);
  }
}

export function screen(text: string, status?: number) {
  const gate =
    /just a moment(?:\.\.\.|…)|checking if the site connection is secure|please complete the security check|press and hold to confirm|making sure you.re not a bot|verifying your browser|security checkpoint|checking your browser|verify (?:that )?you(?:'re| are) (?:a )?human|are you (?:a )?(?:robot|human)|\b(?:captcha|recaptcha|hcaptcha|turnstile|proof.of.work|interactive_challenge|challenge-platform|cf-chl)\b|enable javascript and cookies to continue|attention required!|security verification|performing security verification|verifying you are human|please unblock challenges\.cloudflare\.com|access to this page has been denied/i.exec(
      text,
    );
  if (gate) throw new Failure("blocked_by_challenge", gate[0]);
  if (status !== undefined && (status < 200 || status >= 300))
    throw new Failure("network_error", `HTTP ${status}`);
}

export function extract(task: Task, text: string, fault?: Fault) {
  const output = fault === "corrupt-extract" ? "" : text;
  for (const pattern of task.expect) check(pattern.test(output), `missing ${pattern}`);
}
