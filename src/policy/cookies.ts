// SPDX-License-Identifier: Apache-2.0
// Hides the values of HttpOnly cookies from programs in the room. A site marks a cookie HttpOnly to keep it from
// scripts, usually because whoever has it is signed in. The browser still sends these cookies with its requests.
const KEPT = "(HttpOnly: stays in the browser)";
/** Matches messages in which Chrome reports cookies: lists of cookies, and request or response headers. */
const TELLS = /"httpOnly":true|[Ss]et-[Cc]ookie|[Cc]ookie":"/;

type Json = Record<string, unknown>;

const isSet = (name: string) => name.toLowerCase() === "set-cookie";
const keepLine = (line: string) => (/;\s*httponly/i.test(line) ? line.replace(/=[^;]*/, `=${KEPT}`) : line);
const keepLines = (text: string) => text.split("\n").map(keepLine).join("\n");

/** A Cookie header has all cookies on one line, without their flags. If no list says which are HttpOnly, hide all. */
const keepHeader = (line: string, isKept: (name: string) => boolean) =>
  line.replace(/([^=;\s]+)=[^;]*/g, (pair, name) => (isKept(name) ? `${name}=${KEPT}` : pair));

/** Replaces the values in lists of cookies at any depth, in place, and returns the names of those cookies. */
function keepLists(value: Json): string[] {
  const inner = Object.values(value).flatMap((one) =>
    one && typeof one === "object" ? keepLists(one as Json) : [],
  );
  if (value.httpOnly !== true || !("value" in value)) return inner;
  value.value = KEPT;
  return [...inner, String(value.name)];
}

function keepHeaders(value: Json, isKept: (name: string) => boolean): void {
  // Headers come as a list of {"name": "set-cookie", "value": "…"} or as an object {"set-cookie": "…"}.
  if (typeof value.name === "string" && isSet(value.name)) value.value = keepLines(String(value.value));
  for (const [name, inner] of Object.entries(value)) {
    if (inner && typeof inner === "object") keepHeaders(inner as Json, isKept);
    if (typeof inner !== "string") continue;
    if (name.toLowerCase() === "cookie") value[name] = keepHeader(inner, isKept);
    if (isSet(name) || name === "cookieLine") value[name] = keepLines(inner);
    if (name === "headersText") value[name] = inner.replace(/^set-cookie:.*$/gim, keepLine);
  }
}

/** Returns a message from Chrome with the values of HttpOnly cookies replaced. */
export function hideHttpOnlyCookies(text: string): string {
  if (!TELLS.test(text)) return text;
  const message = JSON.parse(text);
  const names = new Set(keepLists(message));
  const isListed = Boolean(message.params?.associatedCookies);
  // Only these domains report headers. Anywhere else, the same words are a page's own content.
  if (/^(?:Network|Fetch)\./.test(message.method))
    keepHeaders(message, (name) => !isListed || names.has(name));
  return JSON.stringify(message);
}
