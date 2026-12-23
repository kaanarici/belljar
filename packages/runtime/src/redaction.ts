// SPDX-License-Identifier: Apache-2.0
// What a session may tell about its pages: never a credential, and never a secret of its vault.
import { isPlainObject, type SecretResolver, type SnapshotNode } from "@belljar/contracts";
import { isCredentialField, redactHeaders, redactUrl } from "@belljar/engine";
import type { RawSnapshotResult } from "@belljar/engine/internal";

const REDACTED = "[REDACTED]";

/** Maps every string in plain data, the names of fields too: a page can put a secret in either. */
export function mapStrings<T>(
  value: T,
  map: (text: string) => string,
  mapRow = (texts: readonly string[]) => texts.map(map),
): T {
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") return map(item);
    if (Array.isArray(item)) {
      const row = mapRow(item.filter((one) => typeof one === "string")).values();
      return item.map((one) => (typeof one === "string" ? row.next().value : walk(one)));
    }
    if (!isPlainObject(item)) return item;
    return Object.fromEntries(Object.entries(item).map(([name, field]) => [map(name), walk(field)]));
  };
  return walk(value) as T;
}

/** Plain data without the secrets of the vault. */
export function redactSecrets<T>(value: T, vault: SecretResolver | undefined): T {
  if (!vault?.size) return value;
  return mapStrings(
    value,
    (text) => vault.redact(text),
    (texts) => vault.redactRow(texts),
  );
}

/** A page without them, also where one takes up several fields or lines, such as a field for each digit of a code. */
export function redactPage(raw: RawSnapshotResult, vault: SecretResolver | undefined): RawSnapshotResult {
  if (!vault?.size) return raw;
  const page = redactSecrets(raw, vault);
  const isText = (part: unknown) => typeof part === "string";
  const shown = vault.redactRow(raw.lines.flatMap(({ parts = [] }) => parts.filter(isText)));
  let next = 0;
  const lines = page.lines.map(({ parts, ...line }) =>
    parts ? { ...line, parts: parts.map((part) => (isText(part) ? (shown[next++] ?? "") : part)) } : line,
  );

  const nodes = { ...page.nodes };
  const fields = raw.lines
    .flatMap(({ control, parts = [] }) => [control, ...parts])
    .flatMap((part) => (typeof part === "object" ? part.ref : []))
    .filter((ref) => raw.nodes[ref]?.value);
  const values = vault.redactRow(fields.map((ref) => raw.nodes[ref]?.value ?? ""));
  for (const [n, ref] of fields.entries()) nodes[ref] = { ...nodes[ref], value: values[n] } as SnapshotNode;
  return { ...page, lines, nodes };
}

/** Plain data without the values of fields that carry credentials. Their names go into `left`, as `body:<name>`. */
export function withoutCredentials(value: unknown, left: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutCredentials(item, left));
  if (!isPlainObject(value)) return value;
  const fields = Object.entries(value).map(([name, field]) => {
    if (!isCredentialField(name)) return [name, withoutCredentials(field, left)];
    left.add(`body:${name}`);
    return [name, REDACTED];
  });
  return Object.fromEntries(fields);
}

/** Headers, their names in lower case, without credentials. */
export function shownHeaders(
  headers: Record<string, string> = {},
  left: Set<string>,
): Record<string, string> {
  const shown = redactHeaders(headers);
  for (const [name, value] of Object.entries(headers))
    if (shown[name.toLowerCase()] !== value) left.add(`header:${name.toLowerCase()}`);
  return shown;
}

/** An address and its parts, without credentials or a fragment. */
export function shownUrl(raw: string, left: Set<string>) {
  const url = URL.parse(redactUrl(raw));
  if (!url) return { url: raw, origin: "", pathname: "/", queryParams: {} };
  url.hash = "";
  const queryParams: Record<string, string> = Object.fromEntries(url.searchParams);
  for (const [name, value] of Object.entries(queryParams)) if (value === REDACTED) left.add(`query:${name}`);
  return { url: url.href, origin: url.origin, pathname: url.pathname, queryParams };
}
