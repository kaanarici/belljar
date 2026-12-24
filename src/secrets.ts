// SPDX-License-Identifier: Apache-2.0
// A secret never comes into the room. Inside there is a stand-in; the real value is put in on the way out, towards its
// own site only, and taken out again of what comes back.
import { randomInt } from "node:crypto";
import { type Codes, codesOf } from "./codes.ts";
import { type Field, fieldsOf, fieldsOfForm, isForSecrets, isNamed } from "./fields.ts";
import type { SecretsOf } from "./record.ts";
import { spellingsOf } from "./spellings.ts";

export interface Secret {
  readonly name: string;
  /** The password itself, or the otpauth:// address of an authenticator, for its codes. */
  readonly value: string;
  /** The only place it may go to: an origin, or all addresses that begin with this. After a # the name of its field. */
  readonly site: string;
}
type Known = Secret & {
  readonly origin: string;
  /** Without one it goes into any field for secrets. */
  readonly field: string;
  readonly standIn: string;
  readonly spellings: readonly RegExp[];
  readonly codes?: Codes;
};

/** A request on its way out. */
interface Leaving {
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
  /** Not if a file goes along, whose bytes the room does not have: a changed body would lose it. */
  readonly isWhole: boolean;
}
/** What of it changes, and what became of the secrets in it. */
interface Filled {
  readonly url?: string;
  readonly headers?: { readonly name: string; readonly value: string }[];
  readonly body?: Buffer;
  readonly secrets: SecretsOf;
}

const LETTERS = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const some = (alphabet: string, length: number) =>
  Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join("");
const MIN_LENGTH = 6;
const BASIC = /^Basic ([A-Za-z0-9+/=]+)$/i;

const inJson = (text: string) => JSON.stringify(text).slice(1, -1);
const inForm = (text: string) => new URLSearchParams([["", text]]).toString().slice(1);
/** UTF-8 read as one character per byte: how bodies are kept here, and how Chrome reports headers. */
const inBytes = (text: string) => Buffer.from(text).toString("latin1");
/** Up again out of the place that it may go to, in ways that some sites understand and Chrome does not. */
const CLIMBS = /(?:\.|%(?:25)*2e){2}/i;
/** Whether these words are in a request, wherever. */
type Has = (words: string) => boolean;

export class StandIns {
  readonly #all: readonly Known[];

  constructor(secrets: readonly Secret[]) {
    this.#all = secrets.map((secret) => {
      const { name, value } = secret;
      const place = new URL(secret.site);
      const field = decodeURIComponent(place.hash.slice(1));
      place.hash = "";
      const [site, origin, codes] = [place.href, place.origin, codesOf(value)];
      const known = { ...secret, site, origin, field, spellings: spellingsOf(value) };
      // A code is worth nothing in a minute, and too short to be told from other numbers: it is put in, not hidden.
      if (codes) return { ...known, codes, standIn: some("123456789", codes.digits) };
      if (value.length < MIN_LENGTH)
        throw new Error(
          `${name} is shorter than ${MIN_LENGTH} characters: too short to be told from other text`,
        );
      // A field for digits takes digits only. Letters of both kinds and a digit pass most password rules.
      const standIn = /^\d+$/.test(value) ? some("123456789", value.length) : `${name}_${some(LETTERS, 8)}x7`;
      return { ...known, standIn };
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

  /** The real values, wherever in a request they may go. */
  fill({ url, headers, body, isWhole }: Leaving): Filled {
    const filled = new Set<string>();
    const standIns = new Set<string>();
    const put = (text: string, fields: readonly Field[], write: (value: string) => string) => {
      const here = this.#all.filter(({ standIn }) => text.includes(standIn));
      if (!here.length) return undefined;
      const real = text.replace(
        new RegExp(here.map(({ standIn }) => standIn).join("|"), "g"),
        (found, at) => {
          const secret = here.find(({ standIn }) => standIn === found) as Known;
          const why = whyNot(secret, url, fields.find(({ from, to }) => from <= at && at < to)?.name);
          (why ? standIns : filled).add(why ?? `$${secret.name}`);
          return why ? found : write(secret.codes?.now() ?? secret.value);
        },
      );
      return real === text ? undefined : real;
    };
    const query = url.href.indexOf("?") + 1;
    const address = put(url.href, query ? fieldsOfForm(url.href, query) : [], encodeURIComponent);
    const own = Object.entries(headers).map(([name, value]) => {
      const text = this.unpack(value);
      const real = put(text, [{ name, from: 0, to: text.length }], text === value ? String : inBytes);
      const packed =
        text === value ? real : real && `Basic ${Buffer.from(real, "latin1").toString("base64")}`;
      return { name, value: packed ?? value };
    });
    const inBody = this.#all.filter(({ standIn }) => body.includes(standIn));
    if (!isWhole)
      for (const { name } of inBody) standIns.add(`$${name} is not put in where a file goes along`);
    const text = isWhole && inBody.length ? body.toString("latin1") : "";
    const type = own.find(({ name }) => name.toLowerCase() === "content-type")?.value;
    const { format, fields } = fieldsOf(text, type);
    const write = { json: inJson, form: inForm, plain: String }[format];
    const real = put(text, fields, (value) => inBytes(write(value)));
    return {
      url: address,
      headers: own.some(({ name, value }) => headers[name] !== value) ? own : undefined,
      body: real === undefined ? undefined : Buffer.from(real, "latin1"),
      secrets: {
        ...(filled.size && { filled: [...filled] }),
        ...(standIns.size && { standIns: [...standIns] }),
      },
    };
  }

  /** The secrets whose stand-ins are in a text, by name, and their sites. */
  namesIn(text: string): [name: string, origin: string][] {
    return this.#all
      .filter(({ standIn }) => text.includes(standIn))
      .map(({ name, origin }) => [`$${name}`, origin]);
  }
  /** A header as it can be read: that of a sign-in is packed. */
  unpack(header: string): string {
    const [, basic] = BASIC.exec(header) ?? [];
    return basic ? Buffer.from(basic, "base64").toString("latin1") : header;
  }

  /** Whether a real value is on its way to a site that is not its own: a redirect takes along what was put in. */
  leaks(target: string, has: Has): boolean {
    return this.#all.some(
      ({ origin, value }) =>
        origin !== target &&
        [value, inJson(value), inForm(value), encodeURIComponent(value)].some(
          (one) => has(one) || has(inBytes(one)),
        ),
    );
  }

  /** The text as it may be seen in the room. */
  hide(text: string): string {
    let hidden = text;
    for (const { spellings, standIn } of this.#all)
      for (const one of spellings) hidden = hidden.replace(one, standIn);
    return hidden;
  }
  /** An answer as it may be seen in the room: the same one, if no real value is in it. */
  hideInBytes(bytes: Buffer): Buffer {
    const text = bytes.toString("latin1");
    const hidden = this.hide(text);
    return hidden === text ? bytes : Buffer.from(hidden, "latin1");
  }
  /** A message of Chrome's as it may be seen in the room. */
  hideInJson(text: string): string {
    if (!this.#all.length) return text;
    return JSON.stringify(
      JSON.parse(text, (_, value) => (typeof value === "string" ? this.hide(value) : value)),
    );
  }
}

/** Why a secret does not go into this field of a request; nothing if it does. */
function whyNot({ name, site, origin, field, codes }: Known, url: URL, into?: string): string | undefined {
  const [path = ""] = url.href.slice(site.length).split(/[?#]/);
  if (!url.href.startsWith(site) || CLIMBS.test(path)) {
    const wider = origin === url.origin ? `. --secret ${name}@${origin} covers all of that site` : "";
    return `$${name} goes to ${site} only${wider}`;
  }
  if (field ? into !== undefined && isNamed(into, field) : codes || (into && isForSecrets(into)))
    return undefined;
  if (field) return `$${name} goes into the field ${field} only`;
  if (!into) return `$${name} goes into a field for secrets only, and this was none`;
  return `$${name} goes into fields for secrets only, and ${into} is none by its name. If it is, --secret ${name}@${site}#${into} says so`;
}
