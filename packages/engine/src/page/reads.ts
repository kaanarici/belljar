// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Reads of elements. A ref goes through the pinned table of `scope`, so a stale or ambiguous one
// is refused: these answer `{ ok: true, value }` or why not.
import type { RefProbeResult, RefScope } from "../snapshot-result.ts";
import { attr, bodyOf, type Probed, probeTarget, resolveAll, shownTextOf, textOf } from "./dom.ts";

export { textIncludes as includesText } from "./dom.ts";

interface FieldSpec {
  readonly selector: string;
  /** Of every match, and not only of the first. */
  readonly all?: boolean;
  /** In place of its text. */
  readonly attr?: string;
}
/** With neither a schema nor a selector, the text of the whole page. */
export interface ExtractRequest {
  readonly scope: RefScope;
  readonly schema?: Readonly<Record<string, FieldSpec>>;
  readonly selector?: string;
  readonly all?: boolean;
}

/** Looks up what a read is about, and remembers the first refusal. */
class Probe {
  refusal: Extract<Probed, { ok: false }> | undefined;
  constructor(private readonly scope: RefScope) {}

  pick(selector: string): Element | null {
    const { scope } = this;
    const hit = probeTarget(selector, scope.refs, scope.refs === "owner" ? (scope.snapshotId ?? null) : null);
    if (hit.ok) return hit.el;
    this.refusal ??= hit;
    return null;
  }
  read({ selector, all, attr: name }: FieldSpec) {
    const say = (el: Element) => (name ? attr(el, name) : textOf(el).trim());
    const one = !all || selector.startsWith("@e") ? this.pick(selector) : null;
    if (!all) return one && say(one);
    return (selector.startsWith("@e") ? (one ? [one] : []) : resolveAll(selector)).map(say);
  }
  answer<T>(value: T): RefProbeResult<T> {
    return this.refusal ?? { ok: true, value };
  }
}

export function exists({ selector, scope }: { readonly selector: string; readonly scope: RefScope }) {
  const probe = new Probe(scope);
  return probe.answer(probe.pick(selector) !== null);
}
export function extract({ scope, schema, selector, all }: ExtractRequest): RefProbeResult<unknown> {
  const probe = new Probe(scope);
  if (schema) {
    const read = Object.entries(schema).map(([key, spec]) => [key, probe.read(spec)] as const);
    return probe.answer(Object.fromEntries(read));
  }
  if (selector) {
    const value = probe.read({ selector, all });
    if (value !== null) return probe.answer(value);
    const detail = `Nothing on the page matches the CSS selector ${selector}`;
    return probe.refusal ?? { ok: false, reason: "target_not_found", detail };
  }
  const body = bodyOf(document);
  return probe.answer(body ? shownTextOf(body) : "");
}
