// SPDX-License-Identifier: Apache-2.0
// Lets programs use secrets without knowing them. A program gets a placeholder. After a request has left the page, the
// real value replaces it, if the request goes to the secret's own site and the field is one for secrets.
import { randomInt } from "node:crypto";
import { type Totp, totpOf } from "./totp.ts";

export interface Secret {
  readonly name: string;
  /** The password itself, or an authenticator's otpauth:// address, which generates one-time codes. */
  readonly value: string;
  /** Where the secret may be sent: an origin or a URL prefix. A #fragment names the field that it belongs in. */
  readonly site: string;
}

interface OutgoingRequest {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  /** False if the body has a file whose bytes Chrome does not report: replacing the body would lose that file. */
  readonly isWhole: boolean;
}
interface Injection {
  /** The parts of the request to change; empty if there are none. */
  readonly changes: {
    readonly url?: string;
    readonly headers?: readonly { readonly name: string; readonly value: string }[];
    readonly body?: Buffer;
  };
  /** The names of the secrets whose real values were inserted. */
  readonly injected: readonly string[];
  /** The reasons why other secrets were not inserted. Their placeholders are sent unchanged. */
  readonly withheld: readonly string[];
}

/** Text without the real value of any secret. Only this may be logged. */
export type Redacted = string & { readonly isRedacted: true };

type KnownSecret = Secret & {
  /** The value in every encoding in which a site may repeat it. */
  readonly encoded: readonly string[];
  readonly prefix: string;
  readonly origin: string;
  readonly field: string;
  readonly placeholder: string;
  readonly totp?: Totp;
};
type Encode = (text: string) => string;

const MIN_LENGTH = 6;
const LETTERS = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const pick = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join("");

const inJson: Encode = (text) => JSON.stringify(text).slice(1, -1);
const inForm: Encode = (text) => new URLSearchParams([["", text]]).toString().slice(1);
const asIs: Encode = (text) => text;
const count = (text: string, part: string) => text.split(part).length - 1;
/** UTF-8 bytes read as Latin-1, which is how Chrome reports headers. */
const inHeader: Encode = (text) => Buffer.from(text).toString("latin1");
const ENCODINGS = [asIs, inJson, inForm, encodeURIComponent, inHeader];

/** The longest run of plain letters and digits in a text. However the text is encoded or escaped, this part stays as it
 * is, unless JSON has such a character as \u0061. */
const coreOf = (text: string) =>
  (text.match(/[a-z\d]+/gi) ?? []).reduce(
    (longest, run) => (run.length > longest.length ? run : longest),
    "",
  );
const ESCAPES_PLAIN = /\\u00(?:3\d|[46][1-9a-f]|[57][\da])/i;

/** Matches the end of a snake_case field name that is for secrets: user[password], X-Api-Key, newPassword2. */
const SECRET_FIELD =
  /(?:^|_)(?:pass(?:word|wd|code|phrase)?|passwort|kennwort|contrasena|parola|sifre|senha|mdp|pwd|pw|pin|secret|token|key|auth|authorization|credentials?)(?:_?(?:\d+|confirm|confirmation|repeat|again|new))?$/;
const snakeCase = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
export const isSecretField = (name: string) => SECRET_FIELD.test(snakeCase(name));

/** The names of the JSON fields whose value is exactly this text. Items of an array go by the array's name. */
function jsonFieldsOf(text: string, value: unknown, name = ""): string[] {
  if (value === text) return [name];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, inner]) =>
    jsonFieldsOf(text, inner, Array.isArray(value) ? name : key),
  );
}
const formFieldsOf = (text: string, form: Iterable<[string, unknown]>) =>
  [...form].flatMap(([name, value]) => (value === text ? [name] : []));

interface Body {
  readonly encode: Encode;
  /** The names of the fields whose value is exactly this text. */
  fieldsOf(text: string): string[];
}
/** Parses a body into fields. Tries JSON first, because some servers accept it whatever the content type says. */
async function parseBody(body: Buffer, contentType: string): Promise<Body | undefined> {
  try {
    const json = JSON.parse(body.toString());
    if (typeof json === "object") return { encode: inJson, fieldsOf: (text) => jsonFieldsOf(text, json) };
  } catch {
    // Not JSON.
  }
  if (!/^(?:multipart\/form-data|application\/x-www-form-urlencoded)/i.test(contentType)) return undefined;
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } })
    .formData()
    .catch(() => undefined);
  const encode = contentType.startsWith("multipart") ? asIs : inForm;
  return form && { encode, fieldsOf: (text) => formFieldsOf(text, form) };
}

/** Decodes "Basic dXNlcjpwYXNz" to "user:pass", and can encode it again. Other headers stay as they are. */
function readHeader(value: string): { text: string; write: Encode } {
  const [, packed] = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(value) ?? [];
  if (!packed) return { text: value, write: asIs };
  return {
    text: Buffer.from(packed, "base64").toString(),
    write: (text) => `Basic ${Buffer.from(text).toString("base64")}`,
  };
}

/** A secret's placeholder is in the variable of its name, and programs need these for something else. */
const TAKEN = ["BROWSER", "PATH", "HOME", "TMPDIR"];

export class Secrets {
  readonly #all: readonly KnownSecret[];
  /** Sent headers with a real value, mapped to the header as the program wrote it. Basic authorization encodes the
   * value, so a search for the value itself does not find it, and Chrome reports headers as they were sent. */
  readonly #sentHeaders = new Map<string, { written: string; secrets: readonly KnownSecret[] }>();
  /** A message that contains none of these cannot contain a secret. */
  readonly #cores: Set<string>;

  constructor(secrets: readonly Secret[]) {
    const names = secrets.map(({ name }) => name);
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (twice) throw new Error(`There are two secrets with the name ${twice}`);
    const taken = names.find((name) => TAKEN.includes(name));
    if (taken) throw new Error(`A room has its own variable ${taken}: give the secret another name`);
    this.#all = secrets.map((secret) => {
      const { name, value } = secret;
      const place = new URL(secret.site);
      const field = decodeURIComponent(place.hash.slice(1));
      place.hash = "";
      const totp = totpOf(value);
      if (!totp && value.length < MIN_LENGTH)
        throw new Error(
          `${name} is shorter than ${MIN_LENGTH} characters: too short to be distinguished from other text`,
        );
      // Forms validate input. A numeric field needs digits; mixed case with a digit satisfies most other rules.
      const length = totp?.digits ?? (/^\d+$/.test(value) ? value.length : 0);
      const placeholder = length ? pick("123456789", length) : `${name}_${pick(LETTERS, 8)}x7`;
      const encoded = [...new Set(ENCODINGS.map((encode) => encode(value)))];
      return { ...secret, encoded, prefix: place.href, origin: place.origin, field, placeholder, totp };
    });
    this.#cores = new Set(this.#all.flatMap(({ value, totp }) => (totp ? [] : [coreOf(value)])));
  }

  /** The placeholders that programs get, by the names of the secrets. */
  get placeholders(): Record<string, string> {
    return Object.fromEntries(this.#all.map(({ name, placeholder }) => [name, placeholder]));
  }

  /** Replaces placeholders with the real values, each only where it may go. */
  async inject({ url, headers, body, isWhole }: OutgoingRequest): Promise<Injection> {
    const injected = new Set<string>();
    const withheld = new Set<string>();
    /** Returns the text with the real value, if every field that contains the placeholder may receive it. */
    const replace = (text: string, secret: KnownSecret, fields: readonly string[], encode: Encode) => {
      // With more placeholders than fields, at least one is in a place where its meaning to the site is unknown.
      const isElsewhere = count(text, secret.placeholder) > fields.length;
      const why = whyWithheld(secret, url, isElsewhere ? [] : fields);
      if (why) withheld.add(why);
      else injected.add(`$${secret.name}`);
      return why
        ? text
        : text.replaceAll(secret.placeholder, () => encode(secret.totp?.now() ?? secret.value));
    };
    const present = (text: string) => this.#all.filter(({ placeholder }) => text.includes(placeholder));

    let address = url.href;
    for (const secret of present(address))
      address = replace(address, secret, formFieldsOf(secret.placeholder, url.searchParams), inForm);

    const newHeaders = Object.entries(headers).map(([name, value]) => {
      const { text, write } = readHeader(value);
      const secrets = present(text);
      const filled = secrets.reduce((all, secret) => replace(all, secret, [name], asIs), text);
      if (filled === text) return { name, value };
      const sent = write(filled);
      this.#sentHeaders.set(sent, { written: value, secrets });
      this.#cores.add(coreOf(sent));
      return { name, value: sent };
    });

    const text = body.toString("latin1");
    const inBody = present(text);
    let newBody = text;
    if (!isWhole)
      for (const { name } of inBody) withheld.add(`$${name} is not inserted into a request with a file`);
    else if (inBody.length) {
      const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type");
      const parsed = await parseBody(body, type?.[1] ?? "");
      for (const secret of inBody)
        newBody = replace(newBody, secret, parsed?.fieldsOf(secret.placeholder) ?? [], (value) =>
          Buffer.from((parsed?.encode ?? asIs)(value)).toString("latin1"),
        );
    }
    return {
      changes: {
        ...(address !== url.href && { url: address }),
        ...(newHeaders.some(({ name, value }) => headers[name] !== value) && { headers: newHeaders }),
        ...(newBody !== text && { body: Buffer.from(newBody, "latin1") }),
      },
      injected: [...injected],
      withheld: [...withheld],
    };
  }

  /** Finds a secret whose real value is about to reach another site: a redirect repeats the values already inserted. */
  leakIn(origin: string, text: string): string | undefined {
    const known = this.#all.filter(({ encoded }) => encoded.some((one) => text.includes(one)));
    const packed = [...this.#sentHeaders].flatMap(([sent, { secrets }]) =>
      text.includes(sent) ? secrets : [],
    );
    // The same password may be for two sites, under two names.
    const mayHave = ({ value }: KnownSecret) =>
      this.#all.some((secret) => secret.value === value && secret.origin === origin);
    return [...known, ...packed].find((secret) => !mayHave(secret))?.name;
  }

  /** Whether a message has to be parsed to look for secrets. Most need not, and parsing takes far longer than this. */
  #mayHaveSecret(text: string): boolean {
    for (const core of this.#cores) if (text.includes(core)) return true;
    // The first search is there because it is a hundred times as fast as the pattern.
    return this.#cores.size > 0 && text.includes("\\u00") && ESCAPES_PLAIN.test(text);
  }
  /** Redacts a message from Chrome. JSON can escape a character in several ways, so it is parsed first. */
  redactJson(text: string): Redacted {
    if (!this.#mayHaveSecret(text)) return text as Redacted;
    const redact = (_: string, value: unknown) => {
      if (typeof value === "string") return this.redact(value);
      if (!value || typeof value !== "object" || Array.isArray(value)) return value;
      return Object.fromEntries(Object.entries(value).map(([name, inner]) => [this.redact(name), inner]));
    };
    return JSON.stringify(JSON.parse(text, redact)) as Redacted;
  }
  /** Replaces the real values with their placeholders. */
  redact(text: string): Redacted {
    let redacted = text;
    for (const [sent, { written }] of this.#sentHeaders) redacted = redacted.replaceAll(sent, written);
    // One-time codes are not redacted: they expire within a minute and are too short to be told from other numbers.
    for (const { encoded, placeholder, totp } of this.#all)
      if (!totp) for (const one of encoded) redacted = redacted.replaceAll(one, placeholder);
    return redacted as Redacted;
  }
}

/** Returns why a secret may not go into these fields of a request, or undefined if it may. */
function whyWithheld(secret: KnownSecret, url: URL, fields: readonly string[]): string | undefined {
  const { name, prefix, origin, field, totp } = secret;
  const [path = ""] = url.href.slice(prefix.length).split(/[?#]/);
  // Some servers decode %2e%2e to "..", which would lead out of the allowed prefix.
  if (!url.href.startsWith(prefix) || /(?:\.|%2e){2}/i.test(path)) {
    const wider = origin === url.origin ? `. --secret ${name}@${origin} covers all of that site` : "";
    return `$${name} goes to ${prefix} only${wider}`;
  }
  const isRight = (one: string) =>
    field ? `_${snakeCase(one)}`.endsWith(`_${snakeCase(field)}`) : totp || isSecretField(one);
  const wrong = fields.find((one) => !isRight(one));
  if (fields.length && wrong === undefined) return undefined;
  if (field) return `$${name} goes into the field ${field} only`;
  if (wrong === undefined) return `$${name} goes into a field for secrets only, and this request has none`;
  return `$${name} goes into fields for secrets only, and ${wrong} does not look like one. If it is, --secret ${name}@${prefix}#${wrong} says so`;
}
