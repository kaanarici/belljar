// SPDX-License-Identifier: Apache-2.0
// A cookie marked HttpOnly is one that a site keeps from its scripts: mostly, whoever has it is signed in. A program in
// the room cannot read it through Chrome's own commands either. It still sends it, by using the browser.
const KEPT = "(HttpOnly: stays in the browser)";
/** Where Chrome tells of cookies: lists of them, and headers as they were sent. */
const TELLS = /"httpOnly":true|[Ss]et-[Cc]ookie|[Cc]ookie":"/;

type Json = Record<string, unknown>;

const isSet = (name: string) => name.toLowerCase() === "set-cookie";
const keepLine = (line: string) => (/;\s*httponly/i.test(line) ? line.replace(/=[^;]*/, `=${KEPT}`) : line);
const keepLines = (text: string) => text.split("\n").map(keepLine).join("\n");

/** All in one line, without saying which is which: without a list beside it none is shown. */
const keepHeader = (line: string, isKept: (name: string) => boolean) =>
  line.replace(/([^=;\s]+)=[^;]*/g, (pair, name) => (isKept(name) ? `${name}=${KEPT}` : pair));

/** Lists of cookies, wherever they are: takes the values, changing them in place, and gives the names. */
function keepLists(value: Json): string[] {
  const inner = Object.values(value).flatMap((one) =>
    one && typeof one === "object" ? keepLists(one as Json) : [],
  );
  if (value.httpOnly !== true || !("value" in value)) return inner;
  value.value = KEPT;
  return [...inner, String(value.name)];
}

function keepHeaders(value: Json, isKept: (name: string) => boolean): void {
  // {"name": "set-cookie", "value": "…"} in lists of headers, {"set-cookie": "…"} in objects of them.
  if (typeof value.name === "string" && isSet(value.name)) value.value = keepLines(String(value.value));
  for (const [name, inner] of Object.entries(value)) {
    if (inner && typeof inner === "object") keepHeaders(inner as Json, isKept);
    if (typeof inner !== "string") continue;
    if (name.toLowerCase() === "cookie") value[name] = keepHeader(inner, isKept);
    if (isSet(name) || name === "cookieLine") value[name] = keepLines(inner);
    if (name === "headersText") value[name] = inner.replace(/^set-cookie:.*$/gim, keepLine);
  }
}

/** A message of Chrome's without the values of HttpOnly cookies. */
export function hideHttpOnlyCookies(text: string): string {
  if (!TELLS.test(text)) return text;
  const message = JSON.parse(text);
  const names = new Set(keepLists(message));
  const isListed = Boolean(message.params?.associatedCookies);
  // Only these tell of headers: anywhere else the same words are a page's own.
  if (/^(?:Network|Fetch)\./.test(message.method))
    keepHeaders(message, (name) => !isListed || names.has(name));
  return JSON.stringify(message);
}
