// SPDX-License-Identifier: Apache-2.0
// Where a secret goes: into the right field of a request to the right address, encoded as that request needs it.
import { expect, test } from "bun:test";
import { isSecretField, Secrets } from "../src/policy/secrets.ts";

const VALUE = `Tr0ub4&dor'é/9<Q \\"x😀+`;
const SITE = "https://shop.example";
const secrets = new Secrets([{ name: "PW", value: VALUE, site: SITE }]);
const { PW = "" } = secrets.placeholders;

const send = (body: string, type: string, url = `${SITE}/in`, by = secrets) =>
  by.inject({ url: new URL(url), headers: { "Content-Type": type }, body: Buffer.from(body), isWhole: true });

test("a field for secrets is recognized by its name", () => {
  const theirs =
    "password Passwd pw user[password] a.b.password password_confirmation passwordRepeat password2 j_password ctl00$Main$txtPassword contraseña şifre x-api-key Authorization access_token api_key current-password wpPassword pin";
  const others =
    "q p comment comment[body] password_hint token_name token[note] password[comment] keywords monkey user-agent cookie referer passenger author email key_title mapping spin shipping";
  expect(theirs.split(" ").filter((name) => !isSecretField(name))).toEqual([]);
  expect(["", ...others.split(" ")].filter(isSecretField)).toEqual([]);
});

test("a secret is encoded for its form or JSON body, and the rest of the request does not change", async () => {
  // A number that JSON.parse would round, and a duplicate name.
  const json = `{"id": 9007199254740993, "a": 1, "a": 2, "password": "${PW}"}`;
  const inJson = await send(json, "application/json");
  expect(inJson.changes.body?.toString()).toBe(json.replace(PW, JSON.stringify(VALUE).slice(1, -1)));
  expect(inJson.injected).toEqual(["$PW"]);

  const form = await send(`name=a%20b&password=${PW}`, "application/x-www-form-urlencoded");
  expect(form.changes.body?.toString()).toStartWith("name=a%20b&password=");
  expect(new URLSearchParams(form.changes.body?.toString()).get("password")).toBe(VALUE);

  const boundary = "x-y-z";
  const part = `--${boundary}\r\nContent-Disposition: form-data; name="password"\r\n\r\n${PW}\r\n--${boundary}--\r\n`;
  const parts = await send(part, `multipart/form-data; boundary=${boundary}`);
  expect(parts.changes.body?.toString()).toBe(part.replace(PW, VALUE));

  const basic = (text: string) => `Basic ${Buffer.from(text).toString("base64")}`;
  const signIn = { url: new URL(SITE), body: Buffer.alloc(0), isWhole: true };
  const { changes } = await secrets.inject({ ...signIn, headers: { Authorization: basic(`ada:${PW}`) } });
  const sent = basic(`ada:${VALUE}`);
  expect(changes.headers).toEqual([{ name: "Authorization", value: sent }]);
  // The value is base64-encoded here. Chrome reports the header as it was sent, and a redirect would repeat it.
  expect<string>(secrets.redact(`authorization: ${sent}`)).toBe(`authorization: ${basic(`ada:${PW}`)}`);
  expect([secrets.leakIn("https://other.example", sent), secrets.leakIn(SITE, sent)]).toEqual([
    "PW",
    undefined,
  ]);
});

test("the placeholder stays in a comment, next to a comment and outside any field, and the reason names the field", async () => {
  for (const body of [`{"comment":"${PW}"}`, `{"password":"${PW}","comment":"${PW}"}`]) {
    const { changes, withheld } = await send(body, "application/json");
    expect(changes).toEqual({});
    expect(withheld[0]).toContain(
      "comment does not look like one. If it is, --secret PW@https://shop.example/#comment",
    );
  }
  // It is unknown which of the two values the site uses.
  const twice = await send(`{"comment":"${PW}","comment":"x","password":"${PW}"}`, "application/json");
  expect(twice.changes).toEqual({});
  expect((await send(PW, "text/plain")).withheld[0]).toContain("this request has none");
  const named = new Secrets([{ name: "PW", value: VALUE, site: `${SITE}#kod` }]);
  const { changes } = await send(
    `user[kod]=${named.placeholders.PW}`,
    "application/x-www-form-urlencoded",
    SITE,
    named,
  );
  expect(changes.body).toBeDefined();
});

test("a secret that is too short to be told from other text is rejected, and so is a name that is taken", () => {
  expect(() => new Secrets([{ name: "PIN", value: "12345", site: SITE }])).toThrow("PIN is shorter than 6");
  const twice = ["one-password", "another-one"].map((value) => ({ name: "PW", value, site: SITE }));
  expect(() => new Secrets(twice)).toThrow("There are two secrets with the name PW");
  expect(() => new Secrets([{ name: "BROWSER", value: VALUE, site: SITE }])).toThrow("another name");
});

test("a path cannot use .. to get out of the address that a secret is for", async () => {
  const narrow = new Secrets([{ name: "PW", value: VALUE, site: `${SITE}/login/` }]);
  const isIn = async (path: string) => {
    const body = JSON.stringify({ password: narrow.placeholders.PW });
    return (await send(body, "application/json", SITE + path, narrow)).injected.length > 0;
  };
  for (const path of ["/login/", "/login/x?to=..%2fhome", "/login/a.b"]) expect(await isIn(path)).toBe(true);
  for (const path of ["/", "/login/../me", "/login/..%2fme", "/login/%2e%2e%2fme", "/login/..;/me"])
    expect([path, await isIn(path)]).toEqual([path, false]);
});

test("a real value on its way to another site is detected, and is removed from what Chrome reports", () => {
  const texts = [
    VALUE,
    JSON.stringify(VALUE),
    encodeURIComponent(VALUE),
    new URLSearchParams([["", VALUE]]).toString(),
  ];
  for (const text of texts) {
    expect(secrets.leakIn("https://other.example", text)).toBe("PW");
    expect(secrets.leakIn(SITE, text)).toBeUndefined();
    expect(secrets.redact(`<${text}>`)).toContain(PW);
    expect(secrets.redact(`<${text}>`).length).toBeLessThan(PW.length + 10);
  }
});

test("one password for two sites can go to both, and to no third one", () => {
  const both = new Secrets([
    { name: "HERE", value: VALUE, site: SITE },
    { name: "THERE", value: VALUE, site: "https://other.example" },
  ]);
  for (const site of [SITE, "https://other.example"]) expect(both.leakIn(site, VALUE)).toBeUndefined();
  expect(both.leakIn("https://third.example", VALUE)).toBe("HERE");
});

test("a message is searched the same whether or not it has to be parsed, however its JSON is escaped", async () => {
  const pick = (below: number) => Math.floor(Math.random() * below);
  /** Writes a text in one of the many ways that JSON allows. */
  const written = (text: string, odds: number) =>
    `"${[...Array(text.length).keys()]
      .map((i) =>
        Math.random() < odds
          ? `\\u${text.charCodeAt(i).toString(16).padStart(4, "0")}`
          : JSON.stringify(text[i])
              .slice(1, -1)
              .replace("/", pick(2) ? "\\/" : "/"),
      )
      .join("")}"`;
  // One at a time, because a single secret without letters and digits has every message parsed.
  for (const value of [VALUE, "correct-horse-battery", '!!"//!!']) {
    const one = new Secrets([{ name: "PW", value, site: SITE }]);
    const Authorization = `Basic ${Buffer.from(`ada:${one.placeholders.PW}`).toString("base64")}`;
    const signIn = { url: new URL(SITE), body: Buffer.alloc(0), isWhole: true };
    const { changes } = await one.inject({ ...signIn, headers: { Authorization } });
    const inside = [value, changes.headers?.[0]?.value, encodeURIComponent(value), "correct", "\\u0063", "é"];
    /** Without the shortcut: every name and text of the message on its own. */
    const redacted = (inner: unknown): unknown => {
      if (typeof inner === "string") return one.redact(inner);
      if (Array.isArray(inner)) return inner.map(redacted);
      if (!inner || typeof inner !== "object") return inner;
      return Object.fromEntries(Object.entries(inner).map(([name, x]) => [one.redact(name), redacted(x)]));
    };
    let found = 0;
    for (let i = 0; i < 5_000; i++) {
      const text = () => ["a", "<b>", inside[pick(inside.length)], "z"].slice(pick(3)).join("");
      const odds = [0, 0, 0.02, 1][pick(4)] ?? 0;
      const message = `{"id":${i},"result":{${written(text(), odds)}:[${written(text(), odds)},{"n":null}]}}`;
      const expected = redacted(JSON.parse(message));
      if (!Bun.deepEquals(JSON.parse(one.redactJson(message)), expected)) throw new Error(message);
      if (!Bun.deepEquals(expected, JSON.parse(message))) found += 1;
    }
    expect(found).toBeGreaterThan(1_000);
  }
});
