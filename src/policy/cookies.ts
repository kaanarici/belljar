// SPDX-License-Identifier: Apache-2.0
// Hides the values of HttpOnly cookies from programs in the room. A site marks a cookie HttpOnly to keep it from
// scripts, usually because whoever has it is signed in. The browser still sends these cookies with its requests.
const HIDDEN = "(HttpOnly: stays in the browser)";
/** Matches messages in which Chrome reports cookies: lists of cookies, and request or response headers. */
const REPORTS_COOKIES = /"httpOnly":true|[Ss]et-[Cc]ookie|[Cc]ookie":"/;

type Json = Record<string, unknown>;

const isSet = (name: string) => name.toLowerCase() === "set-cookie";
const hideInLine = (line: string) =>
  /;\s*httponly/i.test(line) ? line.replace(/=[^;]*/, `=${HIDDEN}`) : line;
const hideInLines = (text: string) => text.split("\n").map(hideInLine).join("\n");

/** A Cookie header has all cookies on one line, without their flags. If no list says which are HttpOnly, hide all. */
const hideInCookieHeader = (line: string, isHidden: (name: string) => boolean) =>
  line.replace(/([^=;\s]+)=[^;]*/g, (pair, name) => (isHidden(name) ? `${name}=${HIDDEN}` : pair));

/** Replaces the values in lists of cookies at any depth, in place, and returns the names of those cookies. */
function hideInLists(value: Json): string[] {
  const inner = Object.values(value).flatMap((one) =>
    one && typeof one === "object" ? hideInLists(one as Json) : [],
  );
  if (value.httpOnly !== true || !("value" in value)) return inner;
  value.value = HIDDEN;
  return [...inner, String(value.name)];
}

function hideInHeaders(value: Json, isHidden: (name: string) => boolean): void {
  // Headers come as a list of {"name": "set-cookie", "value": "…"} or as an object {"set-cookie": "…"}.
  if (typeof value.name === "string" && isSet(value.name)) value.value = hideInLines(String(value.value));
  for (const [name, inner] of Object.entries(value)) {
    if (inner && typeof inner === "object") hideInHeaders(inner as Json, isHidden);
    if (typeof inner !== "string") continue;
    if (name.toLowerCase() === "cookie") value[name] = hideInCookieHeader(inner, isHidden);
    if (isSet(name) || name === "cookieLine") value[name] = hideInLines(inner);
    if (name === "headersText") value[name] = inner.replace(/^set-cookie:.*$/gim, hideInLine);
  }
}

/** Returns a message from Chrome with the values of HttpOnly cookies replaced. */
export function hideHttpOnlyCookies(text: string): string {
  if (!REPORTS_COOKIES.test(text)) return text;
  const message = JSON.parse(text);
  const names = new Set(hideInLists(message));
  const isListed = Boolean(message.params?.associatedCookies);
  // Only these domains report headers. Anywhere else, the same words are a page's own content.
  if (/^(?:Network|Fetch)\./.test(message.method))
    hideInHeaders(message, (name) => !isListed || names.has(name));
  return JSON.stringify(message);
}
