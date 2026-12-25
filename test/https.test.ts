// SPDX-License-Identifier: Apache-2.0
// Chrome sends some requests on its own, and only for a site with a certificate that it trusts. No page asks for them,
// so only the site can tell whether they were sent.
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

/** Returns the address of a new site, and what arrives there. */
function serve() {
  const arrived: string[] = [];
  const site = Bun.serve({
    port: 0,
    // Like many local servers, this one listens on only one of the two addresses of localhost.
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
            "report-to": JSON.stringify({
              group: "net",
              max_age: 1000,
              endpoints: [{ url: `${origin}/net` }],
            }),
            nel: JSON.stringify({
              report_to: "net",
              max_age: 1000,
              success_fraction: 1,
              failure_fraction: 1,
            }),
            "content-security-policy": "img-src 'none'; report-to main",
            "content-security-policy-report-only": "img-src 'none'; report-uri /report-uri",
            "secure-session-registration": '(ES256 RS256);path="/bound";challenge="c"',
          },
        },
      );
    },
  });
  afterAll(() => void site.stop(true));
  return { start: `https://localhost:${site.port}/`, arrived };
}

const does = (start: string) => `await page.goto("${start}"); await page.evaluate(async () => {
  new Image().src = "/picture";
  const wait = new Promise((done) => setTimeout(done, 1500));
  await Promise.race([wait, navigator.credentials.get({ identity: { providers: [{ configURL: location.origin + "/who.json", clientId: "1" }] } }).catch(() => {})]);
  await new PaymentRequest([{ supportedMethods: location.origin + "/pay" }], { total: { label: "x", amount: { currency: "USD", value: "1" } } }).canMakePayment();
}); await page.goto("${start}last"); await page.waitForTimeout(1500);`;
const writes = (all: readonly string[]) => all.filter((one) => !/^(?:GET|HEAD) /.test(one));

// On Linux, the script that starts Chrome in this test would not be available in the room's sandbox.
test.skipIf(process.platform === "linux")(
  "a request that Chrome sends on its own is in the log, or is not sent",
  async () => {
    const inPlain = async () => {
      const { start, arrived } = serve();
      const plain = await chromium.launch({ executablePath: chrome });
      const page = await plain.newPage();
      await new Function("page", `return (async () => {${does(start)}})()`)(page);
      await plain.close();
      return arrived;
    };
    const { start, arrived } = serve();
    const { folder, run, record } = person(join(base, "room"), { BELLJAR_CHROME_PATH: chrome });
    const inRoom = async () => {
      await run("open", start);
      writeFileSync(join(folder, "a.mjs"), `import { page } from "belljar"; ${does(start)} process.exit();`);
      await run("run", "bun", "a.mjs");
      await run("close");
    };
    const [sentByPlain] = await Promise.all([inPlain(), inRoom()]);
    // If plain Chrome did not send these, the rest would prove nothing.
    for (const one of ["POST /net", "POST /report", "POST /report-uri", "GET /who.json", "HEAD /pay"])
      expect(sentByPlain).toContain(one);
    const left = record().flatMap(({ method, url }) =>
      method ? [`${method} ${new URL(url).pathname}`] : [],
    );
    for (const one of arrived) expect(left).toContain(one);
    expect(writes(arrived)).toEqual(["POST /report-uri"]);
  },
  90_000,
);
