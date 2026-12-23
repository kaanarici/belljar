// SPDX-License-Identifier: Apache-2.0
// Runs in the page, in a JavaScript world of Belljar's own. Reads nodes through the getters of the browser, which
// neither scripts of the page nor its element names (`<input name="tagName">`) can stand in for.

/** A property's own getter, or null in a page without that property. */
function getter<T extends object, K extends keyof T>(proto: T, prop: K): ((this: T) => T[K]) | null {
  try {
    return Object.getOwnPropertyDescriptor(proto, prop)?.get || null;
  } catch {
    return null;
  }
}

function collect() {
  const node = Node.prototype;
  const element = Element.prototype;
  const input = HTMLInputElement.prototype;
  const textarea = HTMLTextAreaElement.prototype;
  const select = HTMLSelectElement.prototype;
  const doc = Document.prototype;
  const frame = typeof HTMLFrameElement !== "undefined" ? HTMLFrameElement.prototype : null;
  const shadow = typeof ShadowRoot !== "undefined" ? ShadowRoot.prototype : null;
  return {
    // This world ends with its document.
    documentId: Math.random(),
    refSymbol: Symbol("belljar.snapshot.ref"),
    readOnlyRefSymbol: Symbol("belljar.snapshot.read_only.ref"),
    namedRefSymbol: Symbol("belljar.snapshot.named.ref"),
    nodeType: getter(node, "nodeType"),
    nodeValue: getter(node, "nodeValue"),
    textContent: getter(node, "textContent"),
    childNodes: getter(node, "childNodes"),
    isConnected: getter(node, "isConnected"),
    parentNode: getter(node, "parentNode"),
    ownerDocument: getter(node, "ownerDocument"),
    getRootNode: node.getRootNode,
    contains: node.contains,
    tagName: getter(element, "tagName"),
    id: getter(element, "id"),
    children: getter(element, "children"),
    shadowRoot: getter(element, "shadowRoot"),
    getAttribute: element.getAttribute,
    hasAttribute: element.hasAttribute,
    getBoundingClientRect: element.getBoundingClientRect,
    checkVisibility: element.checkVisibility,
    hasAttributes: element.hasAttributes,
    querySelector: element.querySelector,
    querySelectorAll: element.querySelectorAll,
    scrollIntoView: element.scrollIntoView,
    innerText: getter(HTMLElement.prototype, "innerText"),
    inputValue: getter(input, "value"),
    inputChecked: getter(input, "checked"),
    inputDisabled: getter(input, "disabled"),
    textareaValue: getter(textarea, "value"),
    textareaDisabled: getter(textarea, "disabled"),
    selectValue: getter(select, "value"),
    selectDisabled: getter(select, "disabled"),
    selectOptions: getter(select, "options"),
    buttonDisabled: getter(HTMLButtonElement.prototype, "disabled"),
    fieldsetDisabled: getter(HTMLFieldSetElement.prototype, "disabled"),
    iframeContentDocument: getter(HTMLIFrameElement.prototype, "contentDocument"),
    frameContentDocument: frame ? getter(frame, "contentDocument") : null,
    docTitle: getter(doc, "title"),
    docBody: getter(doc, "body"),
    docElement: getter(doc, "documentElement"),
    docActiveElement: getter(doc, "activeElement"),
    docElementFromPoint: doc.elementFromPoint,
    docQuerySelector: doc.querySelector,
    docQuerySelectorAll: doc.querySelectorAll,
    docGetElementById: doc.getElementById,
    docCreateTreeWalker: doc.createTreeWalker,
    shadowActiveElement: shadow ? getter(shadow, "activeElement") : null,
    shadowHost: shadow ? getter(shadow, "host") : null,
    shadowElementFromPoint: shadow ? shadow.elementFromPoint : null,
    shadowQuerySelector: shadow ? shadow.querySelector : null,
    shadowQuerySelectorAll: shadow ? shadow.querySelectorAll : null,
    shadowGetElementById: shadow ? shadow.getElementById : null,
    getComputedStyle: globalThis.getComputedStyle,
  };
}
type Pristine = ReturnType<typeof collect>;
const world: typeof globalThis & { __belljarPristine?: Pristine } = globalThis;
world.__belljarPristine ||= collect();
export const pristine: Pristine = world.__belljarPristine;

// Reading a node. None of these throws, whatever the page has done to it or whatever kind of node it is.

export function tagOf(node: Node): string {
  try {
    const raw = pristine.tagName ? pristine.tagName.call(node as Element) : (node as Element).tagName;
    return raw ? raw.toUpperCase() : "";
  } catch {
    return "";
  }
}
export function idOf(node: Node): string {
  try {
    return pristine.id ? pristine.id.call(node as Element) : (node as Element).id || "";
  } catch {
    return "";
  }
}
export function attr(node: Node, name: string): string | null {
  try {
    return pristine.getAttribute.call(node as Element, name);
  } catch {
    return null;
  }
}
export function hasAttr(node: Node, name: string): boolean {
  try {
    return pristine.hasAttribute.call(node as Element, name);
  } catch {
    return false;
  }
}
export function isConnected(node: Node): boolean {
  try {
    return Boolean(pristine.isConnected ? pristine.isConnected.call(node) : node.isConnected);
  } catch {
    return false;
  }
}
export function textOf(node: Node): string {
  try {
    return (pristine.textContent ? pristine.textContent.call(node) : node.textContent) || "";
  } catch {
    return "";
  }
}
export const nodeTypeOf = (node: Node): number =>
  pristine.nodeType ? pristine.nodeType.call(node) : node.nodeType;
export const nodeValueOf = (node: Node): string | null =>
  pristine.nodeValue ? pristine.nodeValue.call(node) : node.nodeValue;
export const parentNodeOf = (node: Node): Node | null =>
  pristine.parentNode ? pristine.parentNode.call(node) : node.parentNode;
export const isElement = (node: Node): node is Element => nodeTypeOf(node) === 1;

export function childrenOf(node: Node): ArrayLike<Element> & Iterable<Element> {
  try {
    if (node instanceof Element && pristine.children) return pristine.children.call(node);
    return (node as ParentNode).children || [];
  } catch {
    return [];
  }
}
export function childNodesOf(node: Node): ArrayLike<Node> & Iterable<Node> {
  try {
    return pristine.childNodes ? pristine.childNodes.call(node) : node.childNodes || [];
  } catch {
    return [];
  }
}
export function shadowOf(node: Node): ShadowRoot | null {
  try {
    return pristine.shadowRoot ? pristine.shadowRoot.call(node as Element) : (node as Element).shadowRoot;
  } catch {
    return null;
  }
}
export const hostOf = (root: ShadowRoot): Element =>
  pristine.shadowHost ? pristine.shadowHost.call(root) : root.host;
export const isShadowRoot = (node: unknown): node is ShadowRoot =>
  typeof ShadowRoot !== "undefined" && node instanceof ShadowRoot;
/** The parent node, or the host when the parent is a shadow root. */
export function parentOf(node: Node): Node | null {
  const parent = parentNodeOf(node);
  return isShadowRoot(parent) ? hostOf(parent) : parent;
}
export function ownerDocOf(node: Node): Document | null {
  try {
    return pristine.ownerDocument ? pristine.ownerDocument.call(node) : node.ownerDocument;
  } catch {
    return document;
  }
}
export function rootOf(node: Node): Node {
  try {
    return pristine.getRootNode.call(node);
  } catch {
    return document;
  }
}
export const bodyOf = (doc: Document): HTMLElement | null =>
  pristine.docBody ? pristine.docBody.call(doc) : doc.body;
export const rootElementOf = (doc: Document): HTMLElement | null =>
  pristine.docElement ? pristine.docElement.call(doc) : doc.documentElement;
/** The document in a frame of the same site. */
export function frameDocOf(node: Node): Document | null {
  try {
    const frame = node as HTMLIFrameElement & HTMLFrameElement;
    const read = tagOf(node) === "FRAME" ? pristine.frameContentDocument : pristine.iframeContentDocument;
    return read ? read.call(frame) : frame.contentDocument;
  } catch {
    return null;
  }
}
export type Rect = Pick<DOMRect, "left" | "top" | "width" | "height" | "right" | "bottom">;
export function rectOf(node: Node): Rect {
  try {
    return pristine.getBoundingClientRect.call(node as Element);
  } catch {
    return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }
}
/** Where the document in a frame begins, inside its border and padding. */
export function frameOriginOf(frame: Element): { x: number; y: number } {
  const { left, top } = rectOf(frame);
  const { borderLeftWidth, borderTopWidth, paddingLeft, paddingTop } = styleOf(frame) ?? {};
  const px = (width = "") => Number.parseFloat(width) || 0;
  return { x: left + px(borderLeftWidth) + px(paddingLeft), y: top + px(borderTopWidth) + px(paddingTop) };
}
export const findIn = (el: Element, selector: string): Element | null =>
  pristine.querySelector.call(el, selector);

// Fields

type Field = HTMLInputElement & HTMLTextAreaElement & HTMLSelectElement;
export function fieldValueOf(node: Node): string {
  const tag = tagOf(node);
  const field = node as Field;
  try {
    if (tag === "INPUT" && pristine.inputValue) return pristine.inputValue.call(field);
    if (tag === "TEXTAREA" && pristine.textareaValue) return pristine.textareaValue.call(field);
    if (tag === "SELECT" && pristine.selectValue) return pristine.selectValue.call(field);
    return typeof field.value === "string" ? field.value : "";
  } catch {
    return "";
  }
}
export function isChecked(node: Node): boolean {
  const tag = tagOf(node);
  const field = node as Field;
  try {
    if (tag === "INPUT" && pristine.inputChecked) return Boolean(pristine.inputChecked.call(field));
    return Boolean(field.checked || attr(node, "aria-checked") === "true");
  } catch {
    return false;
  }
}
export function isDisabled(node: Node): boolean {
  const tag = tagOf(node);
  try {
    if (tag === "INPUT" && pristine.inputDisabled?.call(node as HTMLInputElement)) return true;
    if (tag === "TEXTAREA" && pristine.textareaDisabled?.call(node as HTMLTextAreaElement)) return true;
    if (tag === "SELECT" && pristine.selectDisabled?.call(node as HTMLSelectElement)) return true;
    if (tag === "BUTTON" && pristine.buttonDisabled?.call(node as HTMLButtonElement)) return true;
    if (attr(node, "aria-disabled") === "true") return true;
    // A disabled fieldset does nothing to the links in it.
    if (tag === "A") return false;
    for (let at = parentOf(node); at; at = parentOf(at)) {
      if (tagOf(at) !== "FIELDSET") continue;
      const fieldset = at as HTMLFieldSetElement;
      const isOff = pristine.fieldsetDisabled ? pristine.fieldsetDisabled.call(fieldset) : fieldset.disabled;
      const legend = isOff ? findIn(fieldset, ":scope > legend") : null;
      if (isOff && !(legend && pristine.contains.call(legend, node))) return true;
    }
    return false;
  } catch {
    return Boolean((node as HTMLInputElement).disabled);
  }
}

// Text and looks

/** As it is shown: without what is hidden, and with its line breaks. */
export const shownTextOf = (el: HTMLElement): string =>
  (pristine.innerText ? pristine.innerText.call(el) : el.innerText) || "";
/** On one line, and cut with an ellipsis when it is longer. */
export function clean(text: string | null | undefined, maxLength = 120): string {
  if (!text) return "";
  const line = /^\s|\s$|\s\s|[^\S ]/.test(text) ? text.replace(/\s+/g, " ").trim() : text;
  return line.length > maxLength ? `${line.slice(0, maxLength - 1)}…` : line;
}
export function styleOf(node: Node): CSSStyleDeclaration | null {
  try {
    return pristine.getComputedStyle.call(window, node as Element);
  } catch {
    return null;
  }
}
export function isShown(style: CSSStyleDeclaration | null): boolean {
  if (!style) return true;
  const { display, visibility } = style;
  return display !== "none" && visibility !== "hidden" && visibility !== "collapse";
}
export const isVisible = (node: Node): boolean => isShown(styleOf(node));
/** The element's own strict-hidden state from its attributes and an already computed style. */
export function isSelfHidden(node: Node, style: CSSStyleDeclaration | null): boolean {
  if (hasAttr(node, "hidden") || attr(node, "aria-hidden") === "true") return true;
  if (!style) return false;
  if (!isShown(style)) return true;
  const opacity = Number.parseFloat(style.opacity);
  return Number.isFinite(opacity) && opacity <= 0;
}
/** Whether the node or an ancestor (across same-realm shadow hosts, never frames) is strictly hidden. */
export function isHiddenFrom(node: Node): boolean {
  for (let at: Node | null = node; at; at = parentNodeOf(at) || (isShadowRoot(at) ? hostOf(at) : null))
    if (isElement(at) && isSelfHidden(at, styleOf(at))) return true;
  return false;
}
export function isStrictlyVisible(node: Node): boolean {
  if (isHiddenFrom(node)) return false;
  const { width, height } = rectOf(node);
  return width > 0 && height > 0;
}

// Finding

export type Root = Document | ShadowRoot;
export function elementById(root: Node, id: string): Element | null {
  if (root instanceof Document) return pristine.docGetElementById.call(root, id);
  if (isShadowRoot(root) && pristine.shadowGetElementById)
    return pristine.shadowGetElementById.call(root, id);
  const { getElementById } = root as Partial<Root>;
  return typeof getElementById === "function" ? (root as Root).getElementById(id) : null;
}
export function firstMatch(root: Node, selector: string): Element | null {
  if (nodeTypeOf(root) === 9) return pristine.docQuerySelector.call(root as Document, selector);
  if (isShadowRoot(root) && pristine.shadowQuerySelector)
    return pristine.shadowQuerySelector.call(root, selector);
  const { querySelector } = root as Partial<ParentNode>;
  return typeof querySelector === "function" ? (root as Element).querySelector(selector) : null;
}
export function allMatches(root: Node, selector: string): ArrayLike<Element> & Iterable<Element> {
  if (nodeTypeOf(root) === 9) return pristine.docQuerySelectorAll.call(root as Document, selector);
  if (isShadowRoot(root) && pristine.shadowQuerySelectorAll)
    return pristine.shadowQuerySelectorAll.call(root, selector);
  return (root as Element).querySelectorAll(selector);
}
/** Goes through all elements under a root, in the order of the document. */
export function elementWalker(root: Node): TreeWalker {
  const owner = root instanceof Document ? root : ownerDocOf(root) || document;
  return pristine.docCreateTreeWalker.call(owner, root, NodeFilter.SHOW_ELEMENT);
}
