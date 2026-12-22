import { describe, expect, test } from "bun:test";
import { SecretVault } from "../src/egress.ts";

// The rule under test is SECURITY.md, "Which copies of a secret are blocked". Copies are built with the
// encoders a page has (`btoa`, `URLSearchParams`, `JSON.stringify`), never with the scanner's own helpers.
const SECRETS = {
  // Base64 of the first contains `+`, `/` and padding; the others stress each escape and the Latin-1 path.
  symbols: "p?>~~~?>Aé1",
  quoted: 'say "hi"\\now/50%25 off&more',
  plain: "correcthorse",
  unicode: "naïve-пароль-😀",
};
const HOME = "https://app.example.com";
const ELSEWHERE = "https://elsewhere.test";

type Encode = (text: string) => string;
const utf8 = (text: string) => Buffer.from(text, "utf8");
const form: Encode = (text) => new URLSearchParams({ v: text }).toString().slice(2);
const json: Encode = (text) => JSON.stringify(text).slice(1, -1);
const everyByte: Encode = (text) => utf8(text).toString("hex").replace(/../g, "%$&");
const everyUnit: Encode = (text) =>
  Array.from(
    { length: text.length },
    (_, i) => `\\u${text.charCodeAt(i).toString(16).padStart(4, "0")}`,
  ).join("");

const texts: Record<string, Encode> = {
  itself: (s) => s,
  "URL-escaped": encodeURIComponent,
  "form-escaped": form,
  "in a URL": (s) => new URL(`https://x.test/?q=${s}`).search.slice(3),
  "JSON-escaped": json,
};
const encodings: Record<string, Encode> = {
  "as text": (s) => s,
  base64: (s) => utf8(s).toString("base64"),
  "base64 behind a user name": (s) => utf8(`me:${s}`).toString("base64"),
  "base64 inside a longer text": (s) => utf8(`{"p":"${s}","n":1}`).toString("base64"),
  base64url: (s) => utf8(s).toString("base64url"),
  hex: (s) => utf8(s).toString("hex"),
  "upper-case hex": (s) => utf8(s).toString("hex").toUpperCase(),
};
const escapes: Record<string, Encode> = {
  "not escaped": (s) => s,
  "percent-escaped": encodeURIComponent,
  "percent-escaped in lower case": (s) => encodeURIComponent(s).replace(/%../g, (hex) => hex.toLowerCase()),
  "form-escaped": form,
  "percent-escaped twice": (s) => encodeURIComponent(encodeURIComponent(s)),
  "percent-escaped on every byte": everyByte,
  "JSON-escaped": json,
  "JSON with escaped slashes": (s) => json(s).replaceAll("/", "\\/"),
  "JSON unicode escapes": everyUnit,
  "JSON inside JSON": (s) => json(json(s)),
  "JSON inside a form": (s) => form(json(s)),
  "form inside JSON inside a form": (s) => form(json(form(s))),
  "four rounds": (s) => encodeURIComponent(json(encodeURIComponent(json(s)))),
};

function vaultWith(value: string): SecretVault {
  const vault = new SecretVault();
  vault.register("pw", value, { allowedOrigins: [HOME] });
  return vault;
}

/** Each way to write the text, times each re-encoding, times each escaping. */
function* copies(secret: string): Generator<{ name: string; copy: string }> {
  for (const [textName, text] of Object.entries(texts))
    for (const [encodingName, encoding] of Object.entries(encodings))
      for (const [escapeName, wrap] of Object.entries(escapes))
        yield { name: `${textName}, ${encodingName}, ${escapeName}`, copy: wrap(encoding(text(secret))) };
}

describe("copies of a secret", () => {
  for (const [kind, secret] of Object.entries(SECRETS)) {
    test(`every copy of a ${kind} secret is blocked in a URL, header and body, and redacted`, () => {
      const vault = vaultWith(secret);
      const missed: string[] = [];
      for (const { name, copy } of copies(secret)) {
        const wire = utf8(copy).toString("latin1");
        const sent = {
          url: { url: `${ELSEWHERE}/c?d=${copy}&n=1` },
          header: { url: ELSEWHERE, headers: { "x-data": wire } },
          body: { url: ELSEWHERE, body: `{"d":"${copy}"}` },
        };
        for (const [location, request] of Object.entries(sent)) {
          const event = vault.inspectOutbound(request);
          if (event?.location !== location || event.secretName !== "pw") missed.push(`${name} (${location})`);
          if (event && event.url !== vault.redact(request.url)) missed.push(`${name} (event URL)`);
          if (vault.inspectOutbound({ ...request, url: request.url.replace(ELSEWHERE, HOME) }))
            missed.push(`${name} (blocked at home)`);
        }
        const redacted = vault.redact(`<${copy}>`);
        if (!redacted.includes("[REDACTED:pw]") || vault.inspectOutbound({ url: ELSEWHERE, body: redacted }))
          missed.push(`${name} (redact)`);
      }
      expect(missed).toEqual([]);
    });
  }

  test("a page's own btoa and escape, which write Latin-1, are covered", () => {
    const blocked = (secret: string, copy: string) =>
      vaultWith(secret).inspectOutbound({ url: `${ELSEWHERE}/?d=${copy}` })?.secretName;
    const latin = "pä+ss~~wörd?>";
    for (const copy of [btoa(latin), btoa(`me:${latin}`), form(btoa(latin)), escape(latin)])
      expect([copy, blocked(latin, copy)]).toEqual([copy, "pw"]);
    expect(blocked("пароль-пä", escape("пароль-п"))).toBeUndefined();
    expect(blocked("пароль-п", escape("пароль-п"))).toBe("pw");
  });

  test("the event names the encoding", () => {
    const secret = SECRETS.symbols;
    const b64 = btoa(secret);
    const encodingOf = (d: string) =>
      vaultWith(secret).inspectOutbound({ url: ELSEWHERE, body: d })?.encoding;
    expect(encodingOf(secret)).toBe("raw");
    expect(encodingOf(encodeURIComponent(secret))).toBe("url_encoded");
    expect(encodingOf(encodeURIComponent(encodeURIComponent(secret)))).toBe("double_url_encoded");
    expect(encodingOf(everyUnit(secret))).toBe("json_escaped");
    expect(encodingOf(encodeURIComponent(b64))).toBe("base64");
    expect(encodingOf(utf8(secret).toString("base64url"))).toBe("base64url");
    expect(encodingOf(utf8(secret).toString("hex"))).toBe("hex");
  });

  test("an escaped copy split at any byte is caught before any of it is forwarded", () => {
    const secret = SECRETS.symbols;
    for (const copy of [
      form(utf8(secret).toString("base64")),
      everyByte(everyByte(utf8(secret).toString("base64"))),
      everyUnit(secret),
    ]) {
      const body = Buffer.from(`${"p".repeat(3000)}${copy}${"q".repeat(3000)}`);
      for (let split = 2990; split < 3010 + copy.length; split++) {
        const scanner = vaultWith(secret).bodyScanner(ELSEWHERE);
        if (!scanner) throw new Error("expected a scanner");
        const first = scanner.push(body.subarray(0, split));
        const second = first.exfil ? first : scanner.push(body.subarray(split));
        expect(second.exfil?.secretName).toBe("pw");
        expect(first.forward.toString()).toMatch(/^p*$/);
      }
    }
  });

  test("a copy fed one byte at a time is caught", () => {
    const secret = SECRETS.symbols;
    const body = Buffer.from(`${"p".repeat(500)}${encodeURIComponent(form(btoa(secret)))}`);
    const scanner = vaultWith(secret).bodyScanner(ELSEWHERE);
    let [caught, forwarded] = [false, ""];
    for (const byte of body) {
      const step = scanner?.push(Buffer.of(byte));
      forwarded += step?.forward ?? "";
      caught ||= step?.exfil != null;
    }
    expect(caught).toBe(true);
    expect(forwarded).toMatch(/^p*$/);
  });

  test("other traffic passes unchanged, whatever escapes it holds", () => {
    const vault = vaultWith(SECRETS.symbols);
    const body = Buffer.from(
      `${JSON.stringify({ path: "C:\\new\\table", text: 'say "hi" é\n', url: "/a%2Fb%252Fc%zz%u12" }).repeat(2000)}\\u00`,
    );
    const scanner = vault.bodyScanner(ELSEWHERE);
    if (!scanner) throw new Error("expected a scanner");
    const out: Buffer[] = [];
    for (let i = 0; i < body.length; i += 777) {
      const { forward, exfil } = scanner.push(body.subarray(i, i + 777));
      expect(exfil).toBeNull();
      out.push(forward);
    }
    expect(Buffer.concat([...out, scanner.end()]).equals(body)).toBe(true);
    const text = body.toString();
    expect(vault.redact(text)).toBe(text);
    expect(vault.redact(`é%41 ${encodeURIComponent(SECRETS.symbols)} \\"é`)).toBe('é%41 [REDACTED:pw] \\"é');
  });
});
