// SPDX-License-Identifier: Apache-2.0
// Secrets that programs use without knowing them. A program gets a placeholder. The real value replaces it in a request
// that has already left the page, if the request goes to the secret's own site and the field is one for secrets.
import { randomInt } from "node:crypto";
import { type Totp, totpOf } from "./totp.ts";

export interface Secret {
  readonly name: string;
  /** The password itself, or the otpauth:// address of an authenticator, for its one-time codes. */
  readonly value: string;
  /** Where it may go: an origin, or every address that begins with this. After a # the field it goes into. */
  readonly site: string;
}

interface OutgoingRequest {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  /** Not if a file goes along that the browser does not give: a changed body would lose it. */
  readonly isWhole: boolean;
}
interface Injection {
  /** What changes in the request; empty if nothing does. */
  readonly changes: {
    readonly url?: string;
    readonly headers?: readonly { readonly name: string; readonly value: string }[];
    readonly body?: Buffer;
  };
  /** The secrets that were put in, by name. */
  readonly injected: readonly string[];
  /** Why others were not: their placeholders went out as they are. */
  readonly withheld: readonly string[];
}

type KnownSecret = Secret & {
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
/** UTF-8 read as one character a byte, which is how Chrome tells of headers. */
const inHeader: Encode = (text) => Buffer.from(text).toString("latin1");
const ENCODINGS = [asIs, inJson, inForm, encodeURIComponent, inHeader];

/** The words that make a field one for secrets, in snake_case and at its end: user[password], X-Api-Key, newPassword2. */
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

/** The names of the JSON fields that are this text. A list goes by the name of what it is in. */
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
  /** The names of the fields that are this text and nothing more. */
  fieldsOf(text: string): string[];
}
/** A body as something with fields. What it is counts first, as some sites do not ask what it says it is. */
async function parseBody(body: Buffer, contentType: string): Promise<Body | undefined> {
  try {
    const json = JSON.parse(body.toString());
    if (typeof json === "object") return { encode: inJson, fieldsOf: (text) => jsonFieldsOf(text, json) };
  } catch {
    // It is something else.
  }
  if (!/^(?:multipart\/form-data|application\/x-www-form-urlencoded)/i.test(contentType)) return undefined;
  const form = await new Response(new Uint8Array(body), { headers: { "content-type": contentType } })
    .formData()
    .catch(() => undefined);
  const encode = contentType.startsWith("multipart") ? asIs : inForm;
  return form && { encode, fieldsOf: (text) => formFieldsOf(text, form) };
}

/** "Basic dXNlcjpwYXNz" as "user:pass" and back. Other headers are what they are. */
function readHeader(value: string): { text: string; write: Encode } {
  const [, packed] = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(value) ?? [];
  if (!packed) return { text: value, write: asIs };
  return {
    text: Buffer.from(packed, "base64").toString(),
    write: (text) => `Basic ${Buffer.from(text).toString("base64")}`,
  };
}

export class Secrets {
  readonly #all: readonly KnownSecret[];
  /** Headers with a real value as they were sent, and as the program wrote them. Some are packed so that the value itself
   * is not in them, and Chrome reports them as they were sent. */
  readonly #sentHeaders = new Map<string, { written: string; secrets: readonly KnownSecret[] }>();

  constructor(secrets: readonly Secret[]) {
    const names = secrets.map(({ name }) => name);
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (twice) throw new Error(`There are two secrets with the name ${twice}`);
    this.#all = secrets.map((secret) => {
      const { name, value } = secret;
      const place = new URL(secret.site);
      const field = decodeURIComponent(place.hash.slice(1));
      place.hash = "";
      const totp = totpOf(value);
      if (!totp && value.length < MIN_LENGTH)
        throw new Error(
          `${name} is shorter than ${MIN_LENGTH} characters: too short to be told from other text`,
        );
      // Forms check what is typed. One for digits takes digits; letters of both kinds and a digit pass most others.
      const length = totp?.digits ?? (/^\d+$/.test(value) ? value.length : 0);
      const placeholder = length ? pick("123456789", length) : `${name}_${pick(LETTERS, 8)}x7`;
      return { ...secret, prefix: place.href, origin: place.origin, field, placeholder, totp };
    });
  }

  /** What programs get, by the names of the secrets. */
  get placeholders(): Record<string, string> {
    return Object.fromEntries(this.#all.map(({ name, placeholder }) => [name, placeholder]));
  }

  /** Puts in the real values, each where it may go. */
  async inject({ url, headers, body, isWhole }: OutgoingRequest): Promise<Injection> {
    const injected = new Set<string>();
    const withheld = new Set<string>();
    /** The text with the real value, if every field that has the placeholder may have it. */
    const replace = (text: string, secret: KnownSecret, fields: readonly string[], encode: Encode) => {
      // More of them than fields: one is where nobody can say what the site takes it for.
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
      return { name, value: sent };
    });

    const text = body.toString("latin1");
    const inBody = present(text);
    let newBody = text;
    if (!isWhole)
      for (const { name } of inBody) withheld.add(`$${name} is not put in where a file goes along`);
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

  /** The secret whose real value is on its way to another site: a redirect takes along what was put in. */
  leakIn(origin: string, text: string): string | undefined {
    const known = this.#all.filter(({ value }) => ENCODINGS.some((encode) => text.includes(encode(value))));
    const packed = [...this.#sentHeaders].flatMap(([sent, { secrets }]) =>
      text.includes(sent) ? secrets : [],
    );
    return [...known, ...packed].find((secret) => secret.origin !== origin)?.name;
  }

  /** A message of Chrome's without them. JSON may spell a letter in several ways, so it is read first. */
  redactJson(text: string): string {
    if (!this.#all.length) return text;
    const redact = (_: string, value: unknown) => (typeof value === "string" ? this.redact(value) : value);
    return JSON.stringify(JSON.parse(text, redact));
  }
  /** A text without the real values. */
  redact(text: string): string {
    let redacted = text;
    for (const [sent, { written }] of this.#sentHeaders) redacted = redacted.replaceAll(sent, written);
    // A one-time code is worth nothing in a minute, and too short to be told from other numbers.
    for (const { value, placeholder, totp } of this.#all)
      if (!totp) for (const encode of ENCODINGS) redacted = redacted.replaceAll(encode(value), placeholder);
    return redacted;
  }
}

/** Why a secret does not go into these fields of a request; undefined if it does. */
function whyWithheld(secret: KnownSecret, url: URL, fields: readonly string[]): string | undefined {
  const { name, prefix, origin, field, totp } = secret;
  const [path = ""] = url.href.slice(prefix.length).split(/[?#]/);
  // Some servers read %2e%2e as a way up, which would lead out of the address again.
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
  return `$${name} goes into fields for secrets only, and ${wrong} does not sound like one. If it is, --secret ${name}@${prefix}#${wrong} says so`;
}
