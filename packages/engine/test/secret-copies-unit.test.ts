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
  "encodeURI-escaped": encodeURI,
  "escape()d": escape,
  "in a URL's path": (s) => Object.assign(new URL("https://x.test"), { pathname: s }).pathname.slice(1),
  "in a URL's query": (s) => Object.assign(new URL("https://x.test"), { search: `q=${s}` }).search.slice(3),
  "in a URL's fragment": (s) => Object.assign(new URL("https://x.test"), { hash: s }).hash.slice(1),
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
      everyByte(everyByte(utf8(form(secret)).toString("hex"))),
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

  test("a long secret that repeats itself is found in any chunks, and near misses are not", () => {
    const secret = `${"0".repeat(3_000)}1${"0".repeat(1_000)}`;
    const vault = vaultWith(secret);
    const near = Buffer.from(`${"0".repeat(2_999)}1`.repeat(30));
    expect(vault.inspectOutbound({ url: ELSEWHERE, body: near })).toBeNull();
    for (const size of [50, 999, 4_096]) {
      const body = Buffer.concat([near, Buffer.from(`x${"0".repeat(5_000)}1${"0".repeat(1_000)}`)]);
      const scanner = vault.bodyScanner(ELSEWHERE);
      let sent = 0;
      let caught = false;
      for (let i = 0; i < body.length && !caught; i += size) {
        const step = scanner?.push(body.subarray(i, i + size));
        sent += step?.forward.length ?? 0;
        caught = step?.exfil != null;
      }
      // The copy itself starts 2,000 zeros after the `x`.
      expect([size, caught, sent <= near.length + 2_001]).toEqual([size, true, true]);
    }
    expect(vault.redact(`<${secret}>${"0".repeat(500)}`)).toBe(`<[REDACTED:pw]>${"0".repeat(500)}`);
  });

  test("a header is suspect only when it holds what Chrome's report leaves of a copy", () => {
    const suspect = (secret: string, value: string, name = "x-d") =>
      vaultWith(secret).hiddenCopy(ELSEWHERE, { [name]: value })?.location;
    // Chrome drops a byte that begins a character, and as many after it as that character should have.
    expect(suspect("new/pass1", "w/pass1")).toBe("header");
    expect(suspect("new/pass1", `v2 ${encodeURIComponent("new/pass1").slice(3)}`)).toBe("header");
    expect(suspect('clé "sécret"/n9', 'clset"/n9')).toBe("header");
    expect(suspect("été2024", "2024")).toBe("header");
    expect(suspect("new/pass1", btoa("new/pass1").slice(3))).toBe("header");
    // An escape begun in front takes the digits that follow for its own, and one at the end those after it.
    for (const front of ["%", "%2", "%u", "%u00", "%%%", "\\u", "\\u004", "%5cu"])
      for (const secret of ["41ab99zz-q", "deadbeef01", "new/pass1x", "x!pa55-%25"])
        for (const written of [
          utf8(secret).toString("hex"),
          secret,
          encodeURIComponent(secret),
          everyUnit(secret),
        ])
          for (const lost of [1, 2, 3])
            expect([front, written, lost, suspect(secret, `${front}${written.slice(lost)}41`)]).toEqual([
              front,
              written,
              lost,
              "header",
            ]);
    // Ordinary headers, those Chrome writes, and requests to the secret's own site.
    expect(suspect("new/pass1", "application/json, pass1")).toBeUndefined();
    expect(suspect("Safari/537", "Mozilla/5.0 Safari/537.36", "User-Agent")).toBeUndefined();
    expect(vaultWith("new/pass1").hiddenCopy(HOME, { "x-d": "w/pass1" })).toBeNull();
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

  // Each of these got out, or was left readable in receipts, before the rule was read from every starting point.
  const missed: Array<
    [name: string, secret: string, sent: { headers?: Record<string, string>; body?: string | Buffer }]
  > = [
    ["a Cyrillic header Chrome already decoded", "пароль-😀n9", { headers: { "x-d": "пароль-😀n9" } }],
    [
      "a Cyrillic cookie Chrome already decoded",
      "пароль-😀n9",
      { headers: { cookie: "a=1; c=пароль-😀n9" } },
    ],
    ["a Chinese header Chrome already decoded", "密码secret9", { headers: { "x-d": "密码secret9" } }],
    ["a euro sign in a header Chrome already decoded", "pass€word1", { headers: { "x-d": "pass€word1" } }],
    [
      "the same header as Node reports its bytes",
      "密码secret9",
      { headers: { "x-d": utf8("密码secret9").toString("latin1") } },
    ],
    ["a backslash in front", "new/pass1", { body: "CORP\\new%252Fpass1" }],
    ["a percent sign in front", "41/pass99", { body: "100%41%252Fpass99" }],
    ["a unicode escape begun in front", "0061/pass9", { body: "\\u0061%252Fpass9" }],
    ["characters escaped to different depths", "C:\\new\\table", { body: "C:%5c\\\\u006eew\\\\table" }],
    ["an emoji whose halves are escaped differently", "a😀bcdef", { body: "a\\ud83d%5cude00bcdef" }],
    [
      "base64 of JSON in Latin-1",
      'clé "sécret"/n9',
      { body: btoa(JSON.stringify({ user: "me", password: 'clé "sécret"/n9' })) },
    ],
    ["a windows-1252 form", 'clé "sécret"/n9', { body: "d=cl%E9+%22s%E9cret%22%2Fn9" }],
    ["a windows-1252 form with a euro sign", "pass€word1", { body: "d=pass%80word1" }],
    [
      "a windows-1252 form that lacks the letters",
      "пароль9",
      { body: `d=${form([..."пароль"].map((c) => `&#${c.charCodeAt(0)};`).join(""))}9` },
    ],
    [
      "raw Latin-1 bytes in a header the host sees",
      'clé "sécret"/n9',
      { headers: { "x-d": 'clé "sécret"/n9' } },
    ],
    ["a line break as a form sends it", "first\nsecond9", { body: "d=first%0D%0Asecond9" }],
    ["a line break a URL dropped", "first\nsecond9", { body: "https://x.test/?d=firstsecond9" }],
    ["base64 of encodeURI", "a%b/c&d99", { body: btoa(encodeURI("a%b/c&d99")) }],
    [
      "a line break and a space a URL dropped together",
      "alpha\nbravo7 ",
      { body: "https://x.test/?d=alphabravo7" },
    ],
    [
      "a tab, a line break and a space as a form sends them",
      "one\ttwo\nthree9 ",
      { body: "d=one%09two%0D%0Athree9" },
    ],
    ["spaces and a line break as a page shows them", "two  gaps\nhere8", { body: "<p>two gaps here8</p>" }],
    [
      "spaces a page collapsed and a line break a URL dropped",
      "two  gaps\nhere8",
      { body: "d=two%20gapshere8" },
    ],
    ["a backslash a URL's path turned around", "dom\\user-pw1", { body: "https://x.test/dom/user-pw1" }],
    ["JSON in a URL's path", 'pa"ss-w0rd', { body: 'https://x.test/{"p":"pa/%22ss-w0rd/%22}' }],
    [
      "JSON with a line break in a URL's path",
      "first\nsecond9",
      { body: "https://x.test/%22first/nsecond9%22" },
    ],
    ["spaces a page collapsed while the line break stayed", "two  gaps\nhere8", { body: "two gaps\nhere8" }],
    ["the same with a space beside the line break", "two  gaps \nhere8", { body: "two gaps\r\nhere8" }],
    ["a form's plus sign among characters nobody escaped", "new/pass one", { body: "d=new/pass+one" }],
    ["base64 of a control character in Latin-1", "pa\u0085ss-w1", { body: btoa("pa\u0085ss-w1") }],
  ];
  for (const [name, secret, sent] of missed)
    test(`${name} is blocked and redacted`, () => {
      const vault = vaultWith(secret);
      expect(vault.inspectOutbound({ url: ELSEWHERE, ...sent })?.secretName).toBe("pw");
      expect(vault.inspectOutbound({ url: HOME, ...sent })).toBeNull();
      const redacted = vault.redact(String(sent.body ?? Object.values(sent.headers ?? {})[0]));
      expect(redacted).toContain("[REDACTED:pw]");
      expect(vault.inspectOutbound({ url: ELSEWHERE, body: redacted })).toBeNull();
    });

  test("a copy is redacted with the spaces it begins and ends in", () => {
    expect(vaultWith("  spaced  ").redact("<  spaced  >")).toBe("<[REDACTED:pw]>");
  });

  test("a secret that looks like an escape does not block the text it would decode to", () => {
    const honest = [
      "width:100%",
      "width:100%25;",
      "two  spaces",
      "a%20%20b",
      "code=123456",
      "100%",
      "50% off",
      "C:\\new",
    ];
    for (const secret of [
      "100%25",
      "%20%20",
      "\\u0031\\u0030",
      "%31%32%33%34%35%36",
      "      \n",
      "first\r\n",
    ])
      for (const text of honest) {
        const vault = vaultWith(secret);
        for (const sent of [text, encodeURIComponent(text), JSON.stringify({ text }), btoa(text)]) {
          // Sending the secret itself, or text that holds it, is not honest traffic.
          if (sent.includes(secret) || text.includes(secret)) continue;
          expect([secret, sent, vault.inspectOutbound({ url: ELSEWHERE, body: sent })]).toEqual([
            secret,
            sent,
            null,
          ]);
          expect(vault.redact(sent)).toBe(sent);
        }
      }
  });

  test("random secrets are caught, escaped up to twice by character or by any encoder at any depth, in any chunks", () => {
    let seed = 20261222;
    const random = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const pick = <T>(items: ArrayLike<T>): T => items[random(items.length)] as T;
    const alphabet = [..."abcdef0123456789ABu\\\\%%%/+&\"'= \t{}nrtéü€п密😀"];
    const escapeOne = (ch: string): string => {
      const units = Array.from({ length: ch.length }, (_, i) =>
        ch.charCodeAt(i).toString(16).padStart(4, "0"),
      );
      const ways = [
        everyByte(ch),
        everyByte(ch).toUpperCase(),
        units.map((u) => `\\u${u}`).join(""),
        units.map((u) => `%u${u}`).join(""),
      ];
      if ('"\\/'.includes(ch)) ways.push(`\\${ch}`);
      return pick(ways);
    };
    const ascii: Encode = (s) =>
      json(s).replace(/[^\0-\x7f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
    const slashes: Encode = (s) => json(s).replaceAll("/", "\\/");
    const encoders = [encodeURIComponent, form, json, ascii, slashes, everyByte];
    for (let round = 0; round < 1_000; round++) {
      const secret = Array.from({ length: 6 + random(14) }, () => pick(alphabet)).join("");
      if (secret.trim().length < 6) continue;
      const written = pick([
        secret,
        form(secret),
        json(secret),
        utf8(`x:${secret}`).toString("base64"),
        utf8(secret).toString("hex"),
      ]);
      let copy = written;
      if (round % 2 === 0)
        for (let depth = random(3); depth > 0; depth--)
          copy = [...copy].map((ch) => (random(3) === 0 ? escapeOne(ch) : ch)).join("");
      else
        for (let depth = random(7); depth > 0 && copy.length < 20_000; depth--) copy = pick(encoders)(copy);
      const front = pick(["", "\\", "%", "%2", "%25", "\\u", "\\u00", "\\\\\\", "%u00", "é", "x"]);
      const body = utf8(`${front}${copy}${pick(["", "%", "\\", "41", '"'])}`);
      const vault = vaultWith(secret);
      const scanner = vault.bodyScanner(ELSEWHERE);
      let caught = false;
      let sent = 0;
      for (let from = 0, to = 0; scanner && from < body.length && !caught; from = to) {
        to = from + 1 + random(body.length);
        const step = scanner.push(body.subarray(from, to));
        caught = step.exfil !== null;
        sent += step.forward.length;
      }
      expect([secret, body.toString(), caught]).toEqual([secret, body.toString(), true]);
      // What went out before was not part of the copy: it is still all there without it.
      const kept = vault.inspectOutbound({ url: ELSEWHERE, body: body.subarray(sent) });
      expect([secret, body.toString(), sent, kept?.secretName]).toEqual([
        secret,
        body.toString(),
        sent,
        "pw",
      ]);
      expect(vault.inspectOutbound({ url: ELSEWHERE, body: vault.redact(body.toString()) })).toBeNull();
    }
  }, 30_000);

  test("nothing that stands around a copy hides it, however many escapes begin or end there", () => {
    const open = [
      "",
      "%",
      "%%%",
      "%%%%",
      "%2",
      "%25",
      "%u",
      "%u%",
      "%u00",
      "%5cu",
      "\\",
      "\\\\\\",
      "\\u",
      "\\u004",
    ];
    const after = ["", "%", "41", "5c", "5c%41", "%5c41", "333333333", "\\u0041", "u0041", "%32%35", "\\"];
    const missed: string[][] = [];
    for (const secret of [
      "41ab99zz-q",
      "deadbeef01",
      "3333-secret",
      "new/pass%",
      "C:\\dir\\u00",
      "ab\\%cd\\%4",
      "%%%%%%",
    ]) {
      const vault = vaultWith(secret);
      for (const written of [
        secret,
        encodeURIComponent(secret),
        json(secret),
        everyUnit(secret),
        utf8(secret).toString("hex"),
        btoa(secret),
      ])
        for (const front of open)
          for (const back of after) {
            const body = `${front}${written}${back}`;
            const isCaught = vault.inspectOutbound({ url: ELSEWHERE, body })?.secretName === "pw";
            const left = vault.redact(body);
            if (!isCaught || vault.inspectOutbound({ url: ELSEWHERE, body: left }))
              missed.push([secret, body, left]);
          }
    }
    expect(missed).toEqual([]);
  });

  test("logs of Windows paths, as JSON in JSON four deep, pass beside a password that is a path", () => {
    const vault = vaultWith("\\\\srv\\share1");
    const line = {
      at: "C:\\Users\\ada\\AppData\\Local\\app.log",
      from: "\\\\files\\public\\share2",
      text: 'opened "x"\n',
    };
    for (let depth = 1; depth <= 4; depth++) {
      let log = JSON.stringify(Array.from({ length: 1_500 }, (_, n) => ({ ...line, n })));
      for (let i = 1; i < depth; i++) log = JSON.stringify(log);
      expect([depth, vault.inspectOutbound({ url: ELSEWHERE, body: log })]).toEqual([depth, null]);
      expect(vault.redact(log)).toBe(log);
    }
  });

  test("the time to scan or redact depends on the size alone, not on what is there or how many secrets", () => {
    const vault = new SecretVault();
    for (let i = 0; i < 10; i++) vault.register(`k${i}`, `\\\\srv\\share${i}`, { allowedOrigins: [HOME] });
    vault.inspectOutbound({ url: ELSEWHERE });
    const parts = [
      "\\u005c",
      "\\",
      "%5c",
      "%25",
      "%4",
      "%",
      "\\u0",
      "%u005",
      "\\\\srv\\shar",
      '\\\\\\"',
      "srvshare",
      "0",
      "ab",
      `${"0".repeat(4_000)}1${"0".repeat(500)}2`,
    ];
    // Text that repeats their start could be the beginning of one at every byte.
    for (const [i, long] of [`${"0".repeat(4_096)}1`, `${"ab".repeat(500)}c`].entries())
      vault.register(`long${i}`, long, { allowedOrigins: [HOME] });
    // Of this one every byte of a text of zeros begins a whole copy, to be redacted.
    vault.register("zeros", "0".repeat(1_024), { allowedOrigins: [HOME, ELSEWHERE] });
    for (const part of parts) {
      const text = part.repeat(Math.ceil(1_000_000 / part.length));
      const began = performance.now();
      vault.inspectOutbound({ url: ELSEWHERE, body: text });
      vault.redact(text);
      // It takes tens of milliseconds; the limit leaves room for a busy machine.
      expect([part, performance.now() - began < 1_500]).toEqual([part, true]);
    }
  });

  test("a body of escapes that never end is sent, and little of it is held back", () => {
    const vault = vaultWith("Tr0ub4dor&3>x");
    for (const part of ["%", "%4", "\\", "\\u0"]) {
      const scanner = vault.bodyScanner(ELSEWHERE);
      const chunk = Buffer.from(part.repeat(20_000));
      let sent = 0;
      for (let i = 1; i <= 50; i++) {
        const { forward, exfil } = scanner?.push(chunk) ?? { forward: chunk, exfil: "none" };
        sent += forward.length;
        expect([part, exfil, i * chunk.length - sent <= 65_536]).toEqual([part, null, true]);
      }
      expect(sent + (scanner?.end().length ?? 0)).toBe(50 * chunk.length);
      // A copy after all of it is still found.
      const body = `${part.repeat(200_000)} Tr0ub4dor%263%3Ex`;
      expect(vault.inspectOutbound({ url: ELSEWHERE, body })?.secretName).toBe("pw");
    }
  });

  test("a secret that looks like an escape is not seen where other digits follow", () => {
    expect(vaultWith("100%25").inspectOutbound({ url: ELSEWHERE, body: "100%41 100%20 100%2F" })).toBeNull();
    expect(vaultWith("100%25").inspectOutbound({ url: ELSEWHERE, body: "100%2541" })?.secretName).toBe("pw");
  });
});
