// SPDX-License-Identifier: Apache-2.0
// A secret never comes into the room. Inside there is a stand-in; the real value is put in on the way out, towards its
// own site only, and taken out again of what comes back.
import { randomInt } from "node:crypto";
import { type Codes, codesOf } from "./codes.ts";
import type { SecretsOf } from "./record.ts";

export interface Secret {
  readonly name: string;
  /** The password itself, or the otpauth:// address of an authenticator, for its codes. */
  readonly value: string;
  /** The only place it may go to: an origin, or all addresses that begin with this. */
  readonly site: string;
}

const LETTERS = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const some = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join("");
const MIN_LENGTH = 6;
const BASIC = /^Basic ([A-Za-z0-9+/=]+)$/i;

const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
const inForm = (text: string) => new URLSearchParams([["", text]]).toString().slice(1);
const inHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot", "'": "#39" }[c]};`);
/** UTF-8 read as one character per byte: how bodies are kept here, and how Chrome reports headers. */
const inBytes = (text: string) => Buffer.from(text).toString("latin1");
const inHex = (text: string) => Buffer.from(text).toString("hex");
const inBase64 = (text: string) => Buffer.from(text).toString("base64").replace(/=+$/, "");

/** The same bytes with some words in the place of others, all of them one character a byte. */
function replaced(bytes: Buffer, from: string, to: string): Buffer {
  const pieces: Buffer[] = [];
  let at = 0;
  for (let next = bytes.indexOf(from, 0, "latin1"); next >= 0; next = bytes.indexOf(from, at, "latin1")) {
    pieces.push(bytes.subarray(at, next), Buffer.from(to, "latin1"));
    at = next + from.length;
  }
  return pieces.length ? Buffer.concat([...pieces, bytes.subarray(at)]) : bytes;
}
const isBytes = (text: string) => [...text].every((one) => one <= "\xff");
/** Whether these words are in a request, wherever. */
type Has = (words: string) => boolean;

export class StandIns {
  readonly #all: readonly (Secret & {
    readonly origin: string;
    readonly standIn: string;
    readonly forms: readonly string[];
    readonly codes?: Codes;
  })[];

  constructor(secrets: readonly Secret[]) {
    this.#all = secrets.map((secret) => {
      const { name, value } = secret;
      const site = new URL(secret.site).href;
      const { origin } = new URL(site);
      const codes = codesOf(value);
      // A code is worth nothing in a minute, and too short to be told from other numbers: it is put in, not hidden.
      if (codes)
        return { ...secret, site, origin, codes, standIn: some("123456789", codes.digits), forms: [value] };
      if (value.length < MIN_LENGTH)
        throw new Error(
          `${name} is shorter than ${MIN_LENGTH} characters: too short to be told from other text`,
        );
      // A field for digits takes digits only. Letters of both kinds and a digit pass most password rules.
      const standIn = /^\d+$/.test(value) ? some("123456789", value.length) : `${name}_${some(LETTERS, 8)}x7`;
      const forms = [value, inBytes(value), inForm(value), encodeURIComponent(value), inHtml(value)];
      forms.push(inBase64(value), inHex(value), inHex(value).toUpperCase());
      const all = [...new Set([...forms, ...forms.map(inJson)])].sort((a, b) => b.length - a.length);
      return { ...secret, site, origin, standIn, forms: all };
    });
  }

  /** What programs in the room find in their environment. */
  get env(): Record<string, string> {
    return Object.fromEntries(this.#all.map(({ name, standIn }) => [name, standIn]));
  }
  /** Whether answers of this site have to be looked through: it may show a secret that it knows from before. */
  isNeeded(origin: string): boolean {
    return this.#all.some((secret) => secret.origin === origin);
  }

  /** A body with the real values in it; nothing if there is none for this site. */
  fill(url: URL, body: Buffer, contentType = ""): Buffer | undefined {
    const write = /json/i.test(contentType) ? inJson : /urlencoded/i.test(contentType) ? inForm : String;
    let filled = body;
    for (const { site, standIn, value, codes } of this.#all)
      if (url.href.startsWith(site))
        filled = replaced(filled, standIn, inBytes(write(codes?.now() ?? value)));
    return filled === body ? undefined : filled;
  }
  #swap(url: URL, text: string, write: (value: string) => string): string | undefined {
    let filled = text;
    for (const { site, standIn, value, codes } of this.#all)
      if (url.href.startsWith(site)) filled = filled.replaceAll(standIn, () => write(codes?.now() ?? value));
    return filled === text ? undefined : filled;
  }
  /** The address itself, for keys that sites take there. The page does not see it change. */
  fillAddress(url: URL): string | undefined {
    return this.#swap(url, url.href, encodeURIComponent);
  }
  fillHeader(url: URL, header: string): string | undefined {
    if (!BASIC.test(header)) return this.#swap(url, header, String);
    const filled = this.fill(url, Buffer.from(this.unpack(header), "latin1"));
    return filled && `Basic ${filled.toString("base64")}`;
  }

  /** The secrets whose stand-ins are in a text, by name, and their sites. */
  namesIn(text: string): [name: string, origin: string][] {
    return this.#all
      .filter(({ standIn }) => text.includes(standIn))
      .map(({ name, origin }) => [`$${name}`, origin]);
  }
  sort(url: URL, has: Has): SecretsOf {
    const isTheirs = ({ site }: Secret) => url.href.startsWith(site);
    const all = this.#all.filter(({ standIn }) => has(standIn));
    const filled = all.filter(isTheirs).map(({ name }) => `$${name}`);
    const standIns = all
      .filter((secret) => !isTheirs(secret))
      .map(({ name, site, origin }) => {
        const wider = origin === url.origin ? `. --secret ${name}@${origin} covers all of that site` : "";
        return `$${name} goes to ${site} only${wider}`;
      });
    return { ...(filled.length && { filled }), ...(standIns.length && { standIns }) };
  }
  /** A header as it can be read: that of a sign-in is packed. */
  unpack(header: string): string {
    const [, basic] = BASIC.exec(header) ?? [];
    return basic ? Buffer.from(basic, "base64").toString("latin1") : header;
  }

  /** Whether a real value is on its way to a site that is not its own. */
  leaks(target: string, has: Has): boolean {
    return this.#all.some(({ origin, forms }) => origin !== target && forms.some(has));
  }

  /** The text as it may be seen in the room. */
  hide(text: string): string {
    let hidden = text;
    for (const { forms, standIn } of this.#all)
      for (const form of forms) if (hidden.includes(form)) hidden = hidden.replaceAll(form, standIn);
    return hidden;
  }
  /** An answer as it may be seen in the room: the same one, if no real value is in it. */
  hideInBytes(bytes: Buffer): Buffer {
    let hidden = bytes;
    for (const { forms, standIn } of this.#all)
      for (const form of forms) if (isBytes(form)) hidden = replaced(hidden, form, standIn);
    return hidden;
  }
  /** A message of Chrome's as it may be seen in the room. */
  hideInJson(text: string): string {
    if (!this.#all.length) return text;
    return JSON.stringify(
      JSON.parse(text, (_, value) => (typeof value === "string" ? this.hide(value) : value)),
    );
  }
}
