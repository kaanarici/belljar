// SPDX-License-Identifier: Apache-2.0
// Runs in the page. Which form a field belongs to, so that one of another form never takes its place.
import { attempt } from "./attempt.ts";
import {
  allMatches,
  attr,
  idOf,
  isConnected,
  nodeTypeOf,
  parentNodeOf,
  pristine,
  rootOf,
  tagOf,
} from "./pristine.ts";

export interface FormScope {
  readonly hasForm: boolean;
  readonly formEl: Element | null;
  readonly parentEl: Node | null;
  readonly formIndex: number;
  readonly formId: string;
  readonly formName: string;
  readonly formAction: string;
}
export type FormIndexCache = WeakMap<Node, Map<Element, number>>;

function formsIn(root: Node): Element[] {
  try {
    return Array.from(allMatches(root, "form"));
  } catch {
    return [];
  }
}
/** Index of a form among those of its root. The cache scans a root once. */
function formIndexOf(root: Node, form: Element, cache?: FormIndexCache): number {
  if (!cache) return formsIn(root).indexOf(form);
  let index = cache.get(root);
  if (!index) {
    index = new Map();
    for (const [i, one] of formsIn(root).entries()) if (!index.has(one)) index.set(one, i);
    cache.set(root, index);
  }
  return index.get(form) ?? -1;
}

function formOf(el: Element): Element | null {
  const own = attempt(() => (el as Element & { form?: Element | null }).form);
  if (own && tagOf(own) === "FORM") return own;
  for (let at = parentNodeOf(el); at; at = parentNodeOf(at))
    if (nodeTypeOf(at) === 1 && tagOf(at) === "FORM") return at as Element;
  return null;
}
export function formScopeOf(el: Element, cache?: FormIndexCache): FormScope {
  const formEl = formOf(el);
  if (!formEl)
    return {
      hasForm: false,
      formEl: null,
      parentEl: parentNodeOf(el),
      formIndex: -1,
      formId: "",
      formName: "",
      formAction: "",
    };
  return {
    hasForm: true,
    formEl,
    parentEl: parentNodeOf(formEl),
    formIndex: formIndexOf(rootOf(formEl), formEl, cache),
    formId: idOf(formEl),
    formName: attr(formEl, "name") || "",
    formAction: attr(formEl, "action") || "",
  };
}

function holds(outer: Node, inner: Node): boolean {
  try {
    return pristine.contains.call(outer, inner);
  } catch {
    return false;
  }
}
/** Whether a field of `candidate` can be the one that was in `original`. */
export function matchesFormScope(candidate: FormScope, original: FormScope | null): boolean {
  if (original?.hasForm !== candidate.hasForm) return false;
  const { formEl, parentEl, formIndex, formAction, formName } = original;
  const isParentThere = parentEl !== null && isConnected(parentEl);
  if (!original.hasForm)
    return !isParentThere || (candidate.parentEl !== null && holds(parentEl, candidate.parentEl));
  if (formEl && isConnected(formEl)) return candidate.formEl === formEl;
  if (formIndex !== candidate.formIndex) return false;
  if (formAction && candidate.formAction && formAction !== candidate.formAction) return false;
  if (formName && candidate.formName && formName !== candidate.formName) return false;
  return !(isParentThere && candidate.formEl) || holds(parentEl, candidate.formEl);
}
