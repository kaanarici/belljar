// SPDX-License-Identifier: Apache-2.0
// Which field of a request a place in it belongs to. A secret goes into fields for secrets only: in a comment or a
// search the site itself would show it, to everyone or to the room.

export interface Field {
  readonly name: string;
  /** Where its value is in the text. */
  readonly from: number;
  readonly to: number;
}
interface Fields {
  readonly format: "json" | "form" | "plain";
  readonly fields: readonly Field[];
}

const LONG =
  /(?:pass|passe|password|passwd|passwort|passphrase|passcode|pwd|pswd|kennwort|contrasena|parola|wachtwoord|apikey|secret|token|authorization|credentials?)$/;
const SHORT = /^(?:pw|psw|mdp|pin|auth|clave|senha|sifre|heslo|haslo)$/;
/** Not every key is one: search_key, sort_key. */
const KEY = /^(?:.* )?(?:api|access|secret|private|auth|x) key$|^key$/;
/** What may come after it in a name: password2, password_confirmation, passwordRepeat, password_new. */
const AFTER = /^(?:\d*|confirm|confirmation|confirmed|repeat|repeated|again|verify|new|old|current)$/;

/** The last part of a name such as user[password] or credentials.password. */
const lastOf = (name: string) => name.split(/[[\].]+/).findLast(Boolean) ?? name;

/** Whether a field is for secrets, by its name. That of a token or a key is no secret: token_name, key_title. */
export function isForSecrets(name: string): boolean {
  const words = lastOf(name)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  while (words.length > 1 && AFTER.test(words.at(-1) ?? "")) words.pop();
  const last = (words.at(-1) ?? "").replace(/\d+$/, "");
  return LONG.test(last) || SHORT.test(last) || KEY.test(words.join(" "));
}
export const isNamed = (name: string, wanted: string) => name === wanted || lastOf(name) === wanted;

/** What is looked through has one character a byte. */
const inWords = (bytes: string) => Buffer.from(bytes, "latin1").toString();
const decoded = (text: string) => {
  try {
    return decodeURIComponent(text.replaceAll("+", " "));
  } catch {
    return text;
  }
};
/** Of name=value&name=value, which begins at a place of the text. */
export function fieldsOfForm(text: string, at = 0): Field[] {
  const fields: Field[] = [];
  let from = at;
  for (const pair of text.slice(at).split("&")) {
    const equals = pair.indexOf("=");
    // Browsers never leave a ; there, and some sites take it for an &.
    if (equals >= 0 && !pair.includes(";"))
      fields.push({ name: decoded(pair.slice(0, equals)), from: from + equals + 1, to: from + pair.length });
    from += pair.length + 1;
  }
  return fields;
}

const TOKEN = /"[^"\\]*(?:\\.[^"\\]*)*"|[{}[\]]/g;
const COLON = /\s*:/y;
/** A list has the name of what it is in. */
function fieldsOfJson(text: string): Field[] {
  const fields: Field[] = [];
  const names = [""];
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    const to = index + token.length;
    if (token === "{" || token === "[") names.push(token === "[" ? (names.at(-1) ?? "") : "");
    else if (token === "}" || token === "]") names.pop();
    else {
      COLON.lastIndex = to;
      if (COLON.test(text)) names[names.length - 1] = JSON.parse(inWords(token));
      else fields.push({ name: names.at(-1) ?? "", from: index, to });
    }
  }
  return fields;
}

function fieldsOfParts(text: string, boundary: string): Field[] {
  const fields: Field[] = [];
  const line = `--${boundary}`;
  for (let at = text.indexOf(line); at >= 0; ) {
    const next = text.indexOf(`\r\n${line}`, at + line.length);
    const from = text.indexOf("\r\n\r\n", at) + 4;
    if (next < 0) break;
    // With two names a site may take the other.
    const [name, other] = text.slice(at, from).matchAll(/[;\s]name\s*=\s*(?:"([^"\r\n]*)")?/gi);
    if (from > 3 && from <= next && name?.[1] !== undefined && !other)
      fields.push({ name: inWords(name[1]), from, to: next });
    at = next + 2;
  }
  return fields;
}

/** The fields of a body, one character a byte. What it is counts, and not what it says it is: some sites do not ask. */
export function fieldsOf(text: string, type = ""): Fields {
  try {
    if (typeof JSON.parse(text) === "object") return { format: "json", fields: fieldsOfJson(text) };
  } catch {
    // It is something else.
  }
  const boundary = /^multipart\/form-data;.*?boundary="?([^";]+)/i.exec(type)?.[1];
  if (boundary) return { format: "plain", fields: fieldsOfParts(text, boundary) };
  if (/urlencoded/i.test(type)) return { format: "form", fields: fieldsOfForm(text) };
  return { format: "plain", fields: [] };
}
