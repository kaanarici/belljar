// SPDX-License-Identifier: Apache-2.0
// How sites write a password that they show, and what they call the field for one.
import { expect, test } from "bun:test";
import { isForSecrets } from "../src/fields.ts";
import { StandIns } from "../src/secrets.ts";

const VALUE = `Tr0ub4&dor'é/9<Q \\"x😀+`;
const site = "https://shop.example";
const secrets = new StandIns([{ name: "PW", value: VALUE, site }]);

const json = JSON.stringify(VALUE);
const units = (text: string, which: RegExp) =>
  text.replace(which, (one) => `\\u${one.charCodeAt(0).toString(16).padStart(4, "0")}`);
const html = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;").replaceAll("'", "&#x27;");
const inBase64 = (text: string) => Buffer.from(text).toString("base64");

test.each([
  ["as it is", VALUE],
  ["JSON", json],
  ["JSON of Go", units(json, /[&<>]/g)],
  ["JSON of Python", units(json, /[^\0-~]/g)],
  ["JSON of PHP", json.replaceAll("/", "\\/")],
  ["JSON in JSON", JSON.stringify(json)],
  ["HTML", html(VALUE)],
  ["HTML twice", html(html(VALUE))],
  ["HTML in JSON of Go", units(JSON.stringify(html(VALUE)), /[&<>]/g)],
  ["HTML in numbers", [...VALUE].map((one) => `&#${one.codePointAt(0)};`).join("")],
  ["an address", encodeURIComponent(VALUE)],
  ["an address in small letters", encodeURIComponent(VALUE).toLowerCase()],
  ["an address in an address", encodeURIComponent(encodeURIComponent(VALUE))],
  ["a form", new URLSearchParams([["", VALUE]]).toString()],
  ["capitals", VALUE.toUpperCase()],
  ["hex", Buffer.from(VALUE).toString("hex")],
  ["base64", inBase64(VALUE)],
  ["base64 behind one letter", inBase64(`a${VALUE}b`)],
  ["base64 behind two letters", inBase64(`ab${VALUE}cd`)],
  ["base64 for addresses", Buffer.from(`a${VALUE}`).toString("base64url")],
])("a password that a site shows is hidden: %s", (_, shown) => {
  const { PW = "" } = secrets.env;
  for (const seen of [
    secrets.hide(`<${shown}>`),
    secrets.hideInBytes(Buffer.from(`<${shown}>`)).toString(),
  ]) {
    expect(seen).toContain(PW);
    expect(seen.length).toBeLessThan(PW.length + 10);
  }
});

test("an answer without it is the same one, and looking through a long one takes no time", () => {
  const long = Buffer.alloc(20_000_000, "Lorem & Tr0ub4 \\u0026 &amp; é ");
  const before = performance.now();
  expect(secrets.hideInBytes(long)).toBe(long);
  expect(performance.now() - before).toBeLessThan(2_000);
});

test("a site cannot send what takes long to look through", () => {
  const before = performance.now();
  for (const value of [VALUE, "\\back\\\\slash&&", "%25%25%25", "aaaaaaaab"]) {
    const known = new StandIns([{ name: "PW", value, site }]);
    for (const run of ["\\", "&amp;", "&", "&#0", "&#x0", "%25", "\\u{0", "0", "a", " "])
      known.hideInBytes(Buffer.from(`&${run.repeat(20_000)}`));
  }
  expect(performance.now() - before).toBeLessThan(5_000);
});

test("a field for secrets is known by its name", () => {
  const theirs =
    "password Passwd pw user[password] a.b.password password_confirmation passwordRepeat password2 j_password ctl00$Main$txtPassword motDePasse contraseña şifre x-api-key Authorization access_token api_key current-password wpPassword pin key";
  const others =
    "q p comment comment[body] password_hint token_name token[note] password[comment] search_key keywords monkey user-agent cookie referer passenger author email key_title mapping spin";
  expect(theirs.split(" ").filter((name) => !isForSecrets(name))).toEqual([]);
  expect(["", ...others.split(" ")].filter(isForSecrets)).toEqual([]);
});

test("nothing leads up again out of the address that a secret is for", () => {
  const narrow = new StandIns([{ name: "PW", value: VALUE, site: `${site}/login/` }]);
  const isFilled = (address: string) => {
    const body = Buffer.from(JSON.stringify({ password: narrow.env.PW }));
    return narrow.fill({ url: new URL(address), headers: {}, body, isWhole: true }).body !== undefined;
  };
  for (const path of ["/login/", "/login/x?to=..%2fhome", "/login/a.b"])
    expect(isFilled(site + path)).toBe(true);
  for (const path of [
    "/",
    "/login/../me",
    "/login/..%2fme",
    "/login/%2e%2e%2fme",
    "/login/..;/me",
    "/login/%252e./me",
  ])
    expect([path, isFilled(site + path)]).toEqual([path, false]);
});
