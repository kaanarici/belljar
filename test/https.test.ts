// SPDX-License-Identifier: Apache-2.0
// Some things Chrome sends by itself, and only where a site has a certificate that it trusts. No page asks for them,
// so nothing but the site can tell whether they left.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { newBase, person } from "./help.ts";

const base = newBase();
const key = join(base, "key.pem");
const cert = join(base, "cert.pem");
const chrome = join(base, "chrome.sh");
await Bun.$`openssl req -x509 -newkey rsa:2048 -nodes -keyout ${key} -out ${cert} -days 2 -subj /CN=localhost -addext subjectAltName=DNS:localhost`.quiet();
const pin =
  await Bun.$`openssl x509 -in ${cert} -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64`.text();
const GOOGLE = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
writeFileSync(
  chrome,
  `#!/bin/sh\n[ "$1" = "--version" ] || set -- --ignore-certificate-errors-spki-list=${pin.trim()} "$@"\nexec "${GOOGLE}" "$@"\n`,
);
chmodSync(chrome, 0o755);

let arrived: string[] = [];
const site = Bun.serve({
  port: 0,
  // As many a server on somebody's own computer: at one of the two addresses of the name.
  hostname: "::1",
  tls: { key: Bun.file(key), cert: Bun.file(cert) },
  fetch(request) {
    const { pathname, origin } = new URL(request.url);
    arrived.push(`${request.method} ${pathname}`);
    if (pathname === "/.well-known/web-identity")
      return Response.json({ provider_urls: [`${origin}/who.json`] });
    if (pathname === "/who.json")
      return Response.json({ accounts_endpoint: "/who", id_assertion_endpoint: "/who", login_url: "/who" });
    return new Response(
      "<title>Site</title><script>const old = document.createEvent('MutationEvents')</script>",
      {
        headers: {
          "content-type": "text/html",
          "reporting-endpoints": `main="${origin}/report", default="${origin}/report"`,
          "report-to": JSON.stringify({ group: "net", max_age: 1000, endpoints: [{ url: `${origin}/net` }] }),
          nel: JSON.stringify({ report_to: "net", max_age: 1000, success_fraction: 1, failure_fraction: 1 }),
          "content-security-policy": "img-src 'none'; report-to main",
          "content-security-policy-report-only": "img-src 'none'; report-uri /report-uri",
          "secure-session-registration": '(ES256 RS256);path="/bound";challenge="c"',
        },
      },
    );
  },
});
const start = `https://localhost:${site.port}/`;
afterAll(() => void site.stop(true));

const DOES = `await page.goto("${start}"); await page.evaluate(async () => {
  new Image().src = "/picture";
  const wait = new Promise((done) => setTimeout(done, 1500));
  await Promise.race([wait, navigator.credentials.get({ identity: { providers: [{ configURL: location.origin + "/who.json", clientId: "1" }] } }).catch(() => {})]);
  await new PaymentRequest([{ supportedMethods: location.origin + "/pay" }], { total: { label: "x", amount: { currency: "USD", value: "1" } } }).canMakePayment();
}); await page.goto("${start}last"); await page.waitForTimeout(1500);`;
const writes = (all: readonly string[]) => all.filter((one) => !/^(?:GET|HEAD) /.test(one));

// The room's box on Linux has no Chrome that a script of this test could start.
test.skipIf(process.platform === "linux")(
  "what Chrome sends by itself is in the record, and does not leave a room that only reads",
  async () => {
    const plain = await chromium.launch({ executablePath: chrome });
    const page = await plain.newPage();
    await new Function("page", `return (async () => {${DOES}})()`)(page);
    await plain.close();
    // Otherwise the rest says nothing.
    for (const one of ["POST /net", "POST /report", "POST /report-uri", "GET /who.json", "HEAD /pay"])
      expect(arrived).toContain(one);

    for (const options of [[], ["--read-only"]]) {
      arrived = [];
      const env = { BELLJAR_CHROME_PATH: chrome };
      const { folder, run, record } = person(join(base, options[0] ?? "room"), env);
      await run("open", start, ...options);
      writeFileSync(join(folder, "a.mjs"), `import { page } from "belljar"; ${DOES} process.exit();`);
      await run("run", "bun", "a.mjs");
      await run("close");
      const left = record().flatMap(({ method, url }) =>
        method ? [`${method} ${new URL(url).pathname}`] : [],
      );
      for (const one of arrived) expect(left).toContain(one);
      if (options.length) expect(writes(arrived)).toEqual([]);
      else expect(writes(arrived)).toEqual(["POST /report-uri"]);
    }
  },
  90_000,
);
