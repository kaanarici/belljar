// SPDX-License-Identifier: Apache-2.0
export const DOM_PRIMITIVES = `
const __belljarP = (() => {
  if (globalThis.__belljarPristine) return globalThis.__belljarPristine;
  const g = (proto, prop) => {
    try {
      return Object.getOwnPropertyDescriptor(proto, prop)?.get || null;
    } catch {
      return null;
    }
  };
  const NP = Node.prototype;
  const EP = Element.prototype;
  const HP = HTMLElement.prototype;
  const IP = HTMLInputElement.prototype;
  const TP = HTMLTextAreaElement.prototype;
  const SP = HTMLSelectElement.prototype;
  const BP = HTMLButtonElement.prototype;
  const FP = HTMLFieldSetElement.prototype;
  const IFP = HTMLIFrameElement.prototype, FRP = typeof HTMLFrameElement !== "undefined" ? HTMLFrameElement.prototype : null;
  const DP = Document.prototype;
  const SRP = typeof ShadowRoot !== "undefined" ? ShadowRoot.prototype : null;

  const p = {
    // This world ends with its document.
    documentId: Math.random(),
    refSymbol: Symbol("belljar.snapshot.ref"),
    readOnlyRefSymbol: Symbol("belljar.snapshot.read_only.ref"),
    namedRefSymbol: Symbol("belljar.snapshot.named.ref"),
    nodeType: g(NP, "nodeType"),
    nodeValue: g(NP, "nodeValue"),
    textContent: g(NP, "textContent"),
    childNodes: g(NP, "childNodes"),
    isConnected: g(NP, "isConnected"),
    parentNode: g(NP, "parentNode"),
    ownerDocument: g(NP, "ownerDocument"),
    getRootNode: NP.getRootNode,
    contains: NP.contains,
    tagName: g(EP, "tagName"),
    id: g(EP, "id"),
    children: g(EP, "children"),
    shadowRoot: g(EP, "shadowRoot"),
    getAttribute: EP.getAttribute,
    hasAttribute: EP.hasAttribute,
    getBoundingClientRect: EP.getBoundingClientRect,
    checkVisibility: EP.checkVisibility,
    hasAttributes: EP.hasAttributes,
    querySelector: EP.querySelector,
    querySelectorAll: EP.querySelectorAll,
    scrollIntoView: EP.scrollIntoView,
    innerText: g(HP, "innerText"),
    inputValue: g(IP, "value"),
    inputChecked: g(IP, "checked"),
    inputDisabled: g(IP, "disabled"),
    textareaValue: g(TP, "value"),
    textareaDisabled: g(TP, "disabled"),
    selectValue: g(SP, "value"),
    selectDisabled: g(SP, "disabled"),
    selectOptions: g(SP, "options"),
    buttonDisabled: g(BP, "disabled"),
    fieldsetDisabled: g(FP, "disabled"),
    iframeContentDocument: g(IFP, "contentDocument"), frameContentDocument: FRP ? g(FRP, "contentDocument") : null,
    docTitle: g(DP, "title"),
    docBody: g(DP, "body"),
    docElement: g(DP, "documentElement"),
    docActiveElement: g(DP, "activeElement"),
    docElementFromPoint: DP.elementFromPoint,
    docQuerySelector: DP.querySelector,
    docQuerySelectorAll: DP.querySelectorAll,
    docGetElementById: DP.getElementById,
    docCreateTreeWalker: DP.createTreeWalker,
    shadowActiveElement: SRP ? g(SRP, "activeElement") : null,
    shadowHost: SRP ? g(SRP, "host") : null,
    shadowElementFromPoint: SRP ? SRP.elementFromPoint : null,
    shadowQuerySelector: SRP ? SRP.querySelector : null,
    shadowQuerySelectorAll: SRP ? SRP.querySelectorAll : null,
    shadowGetElementById: SRP ? SRP.getElementById : null,
    getComputedStyle: globalThis.getComputedStyle,
  };
  globalThis.__belljarPristine = p;
  return p;
})();

const __belljarSnapshotSlot = (scope) =>
  scope === "named"
    ? { key: "__belljarNamedState", nextRefKey: "__belljarNextNamedId", refSymbol: __belljarP.namedRefSymbol }
    : scope === "read_only"
    ? { key: "__belljarReadOnlySnapshotState", nextRefKey: "__belljarReadOnlyNextRefId", refSymbol: __belljarP.readOnlyRefSymbol }
    : { key: "__belljarSnapshotState", nextRefKey: "__belljarNextRefId", refSymbol: __belljarP.refSymbol };

const __pTag = (el) => {
  try {
    const raw = __belljarP.tagName ? __belljarP.tagName.call(el) : el.tagName;
    return raw ? raw.toUpperCase() : "";
  } catch { return ""; }
};
const __pId = (el) => { try { return __belljarP.id ? __belljarP.id.call(el) : (el.id || ""); } catch { return ""; } };
const __pAttr = (el, name) => { try { return __belljarP.getAttribute ? __belljarP.getAttribute.call(el, name) : el.getAttribute(name); } catch { return null; } };
const __pHasAttr = (el, name) => { try { return __belljarP.hasAttribute ? __belljarP.hasAttribute.call(el, name) : el.hasAttribute(name); } catch { return false; } };
const __pConnected = (el) => { try { return Boolean(__belljarP.isConnected ? __belljarP.isConnected.call(el) : el.isConnected); } catch { return false; } };
const __pText = (el) => {
  try { return (__belljarP.textContent ? __belljarP.textContent.call(el) : el.textContent) || ""; } catch { return ""; }
};
const __pChildren = (node) => {
  try {
    if (node instanceof Element && __belljarP.children) return __belljarP.children.call(node);
    return node.children || [];
  } catch { return []; }
};
const __pChildNodes = (node) => {
  try { return __belljarP.childNodes ? __belljarP.childNodes.call(node) : (node.childNodes || []); } catch { return []; }
};
const __pShadow = (el) => {
  try { return __belljarP.shadowRoot ? __belljarP.shadowRoot.call(el) : el.shadowRoot; } catch { return null; }
};
const __pOwnerDoc = (node) => {
  try { return __belljarP.ownerDocument ? __belljarP.ownerDocument.call(node) : node.ownerDocument; } catch { return document; }
};
const __pRootNode = (node) => {
  try { return __belljarP.getRootNode ? __belljarP.getRootNode.call(node) : node.getRootNode(); } catch { return document; }
};
const __pRect = (el) => {
  try { return __belljarP.getBoundingClientRect ? __belljarP.getBoundingClientRect.call(el) : el.getBoundingClientRect(); } catch { return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }; }
};
const __pIframeDoc = (el) => {
  try {
    const fn = __pTag(el) === "FRAME" ? __belljarP.frameContentDocument : __belljarP.iframeContentDocument;
    return fn ? fn.call(el) : el.contentDocument;
  } catch { return null; }
};
const __pVal = (el) => {
  const tag = __pTag(el);
  try {
    if (tag === "INPUT" && __belljarP.inputValue) return __belljarP.inputValue.call(el);
    if (tag === "TEXTAREA" && __belljarP.textareaValue) return __belljarP.textareaValue.call(el);
    if (tag === "SELECT" && __belljarP.selectValue) return __belljarP.selectValue.call(el);
    return typeof el.value === "string" ? el.value : "";
  } catch { return ""; }
};
const __pChecked = (el) => {
  const tag = __pTag(el);
  try {
    if (tag === "INPUT" && __belljarP.inputChecked) return Boolean(__belljarP.inputChecked.call(el));
    return Boolean(el.checked || __pAttr(el, "aria-checked") === "true");
  } catch { return false; }
};
const __pDisabled = (el) => {
  const tag = __pTag(el);
  try {
    if (tag === "INPUT" && __belljarP.inputDisabled && __belljarP.inputDisabled.call(el)) return true;
    if (tag === "TEXTAREA" && __belljarP.textareaDisabled && __belljarP.textareaDisabled.call(el)) return true;
    if (tag === "SELECT" && __belljarP.selectDisabled && __belljarP.selectDisabled.call(el)) return true;
    if (tag === "BUTTON" && __belljarP.buttonDisabled && __belljarP.buttonDisabled.call(el)) return true;
    if (__pAttr(el, "aria-disabled") === "true") return true;
    // A disabled fieldset does nothing to the links in it.
    if (tag === "A") return false;
    let cur = __belljarP.parentNode ? __belljarP.parentNode.call(el) : el.parentNode;
    while (cur) {
      if (cur instanceof Element && __pTag(cur) === "FIELDSET") {
        const fsDisabled = __belljarP.fieldsetDisabled ? __belljarP.fieldsetDisabled.call(cur) : cur.disabled;
        if (fsDisabled) {
          const firstLegend = __belljarP.querySelector ? __belljarP.querySelector.call(cur, ":scope > legend") : null;
          if (!firstLegend || !(__belljarP.contains ? __belljarP.contains.call(firstLegend, el) : firstLegend.contains(el))) {
            return true;
          }
        }
      }
      cur = (__belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode) || (__belljarP.shadowHost && cur instanceof ShadowRoot ? __belljarP.shadowHost.call(cur) : null);
    }
    return false;
  } catch { return Boolean(el.disabled); }
};
const __pClean = (str, maxLen = 120) => {
  if (!str) return "";
  const s = /^\\s|\\s$|\\s\\s|[^\\S ]/.test(str) ? String(str).replace(/\\s+/g, " ").trim() : String(str);
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
};
const __pStyle = (el) => {
  try {
    return __belljarP.getComputedStyle.call(window, el);
  } catch { return null; }
};
const __pShown = (st) => {
  if (!st) return true;
  const { display, visibility } = st;
  return display !== "none" && visibility !== "hidden" && visibility !== "collapse";
};
const __pVisible = (el) => __pShown(__pStyle(el));
/** The element's own strict-hidden state from its attributes and an already computed style. */
const __pSelfHidden = (el, st) => {
  if (__pHasAttr(el, "hidden") || __pAttr(el, "aria-hidden") === "true") return true;
  if (!st) return false;
  if (!__pShown(st)) return true;
  const op = Number.parseFloat(st.opacity);
  return Number.isFinite(op) && op <= 0;
};
/** Whether the node or an ancestor (across same-realm shadow hosts, never frames) is strictly hidden. */
const __pHiddenFrom = (node) => {
  let cur = node;
  while (cur) {
    const nt = __belljarP.nodeType ? __belljarP.nodeType.call(cur) : cur.nodeType;
    if (nt === 1 && __pSelfHidden(cur, __pStyle(cur))) return true;
    const parent = __belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode;
    const isShadow = !parent && typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot;
    cur = parent || (isShadow ? (__belljarP.shadowHost ? __belljarP.shadowHost.call(cur) : cur.host) : null);
  }
  return false;
};
const __pStrictlyVisible = (el) => {
  if (__pHiddenFrom(el)) return false;
  const r = __pRect(el);
  return r.width > 0 && r.height > 0;
};

const __BELLJAR_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "SVG", "PATH"]);
const __BELLJAR_INTERACTIVE_TAGS = new Set(["A", "BUTTON", "INPUT", "TEXTAREA", "SELECT", "OPTION", "SUMMARY"]);
const __BELLJAR_INTERACTIVE_ROLES = new Set([
  "button", "link", "textbox", "searchbox", "checkbox", "radio", "switch",
  "combobox", "listbox", "option", "tab", "menuitem", "slider", "spinbutton",
]);
const __BELLJAR_HEADING_TAGS = new Set(["H1", "H2", "H3", "H4", "H5", "H6"]);

const __pInferRole = (el, tag = __pTag(el)) => {
  // The first of several, and never text that could pass for something else.
  const given = __pAttr(el, "role");
  const [, explicit] = (given && /^\\s*([a-z-]+)(?:\\s|$)/i.exec(given)) || [];
  if (explicit) return explicit.toLowerCase();
  if (tag === "A" && __pHasAttr(el, "href")) return "link";
  if (tag === "BUTTON") return "button";
  if (tag === "TEXTAREA") return "textbox";
  if (tag === "SELECT") return "combobox";
  if (tag === "INPUT") {
    const t = (__pAttr(el, "type") || "text").toLowerCase();
    if (t === "checkbox") return "checkbox";
    if (t === "radio") return "radio";
    if (t === "submit" || t === "button" || t === "reset") return "button";
    if (t === "search") return "searchbox";
    if (t === "range") return "slider";
    return "textbox";
  }
  if (__BELLJAR_HEADING_TAGS.has(tag)) return "heading";
  if (tag === "MAIN") return "main";
  if (tag === "NAV") return "navigation";
  if (tag === "FORM") return "form";
  if (tag === "DIALOG") return "dialog";
  if (tag === "UL" || tag === "OL") return "list";
  if (tag === "LI") return "listitem";
  if (tag === "IMG") return "img";
  return tag.toLowerCase();
};

const __pIsInteractive = (el, role, tag = __pTag(el)) => {
  if (__BELLJAR_INTERACTIVE_ROLES.has(role)) return true;
  if (__BELLJAR_INTERACTIVE_TAGS.has(tag)) {
    if (tag === "A") return __pHasAttr(el, "href");
    if (tag === "INPUT" && (__pAttr(el, "type") || "").toLowerCase() === "hidden") return false;
    return true;
  }
  if (__pAttr(el, "contenteditable") === "true") return true;
  if (__pHasAttr(el, "onclick")) return true;
  const tabIndex = __pAttr(el, "tabindex");
  if (tabIndex !== null && tabIndex !== "-1") {
    const q = __belljarP.querySelector;
    return !(q && q.call(el, "a[href],button,input,textarea,select,[role=button],[role=link],h1,h2,h3,article,main,nav,table,ul,ol,iframe,frame"));
  }
  return false;
};

const __P_LABEL_CONTROLS = new Set(["INPUT", "SELECT", "TEXTAREA"]);
/** A label's own text: nested form controls contribute nothing (their values are not the label). */
const __pLabelText = (node) => {
  let out = "";
  const children = __pChildNodes(node);
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const nt = __belljarP.nodeType ? __belljarP.nodeType.call(child) : child.nodeType;
    if (nt === 3) out += " " + ((__belljarP.nodeValue ? __belljarP.nodeValue.call(child) : child.nodeValue) || "");
    else if (nt === 1 && !__P_LABEL_CONTROLS.has(__pTag(child))) out += " " + __pLabelText(child);
  }
  return out;
};
/** The nearest enclosing label of a text-entry control (HTML implicit labelling), or null. */
const __pWrappingLabel = (el) => {
  const tag = __pTag(el);
  if (!__P_LABEL_CONTROLS.has(tag)) return null;
  if (tag === "INPUT" && /^(hidden|submit|button|reset|image)$/i.test(__pAttr(el, "type") || "")) return null;
  let cur = __belljarP.parentNode ? __belljarP.parentNode.call(el) : el.parentNode;
  while (cur && (__belljarP.nodeType ? __belljarP.nodeType.call(cur) : cur.nodeType) === 1) {
    if (__pTag(cur) === "LABEL") return cur;
    cur = __belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode;
  }
  return null;
};

/** The name the page gives an element apart from what is written on it. */
const __pGivenName = (el, maxLen = 120) => {
  const aria = __pAttr(el, "aria-label");
  if (aria) return __pClean(aria, maxLen);
  const labelledBy = __pAttr(el, "aria-labelledby");
  if (labelledBy) {
    const root = __pRootNode(el);
    let target = null;
    try {
      if (root instanceof Document && __belljarP.docGetElementById) {
        target = __belljarP.docGetElementById.call(root, labelledBy);
      } else if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && __belljarP.shadowGetElementById) {
        target = __belljarP.shadowGetElementById.call(root, labelledBy);
      } else if (root && typeof root.getElementById === "function") {
        target = root.getElementById(labelledBy);
      }
    } catch {}
    if (target) {
      const t = __pText(target);
      if (t) return __pClean(t, maxLen);
    }
  }
  // No label is for a link, and looking for one goes through the whole document.
  const elId = __pTag(el) === "A" ? "" : __pId(el);
  if (elId) {
    const root = __pRootNode(el);
    const sel = 'label[for="' + elId.replace(/"/g, '\\\\"') + '"]';
    let lbl = null;
    try {
      if (root instanceof Document && __belljarP.docQuerySelector) lbl = __belljarP.docQuerySelector.call(root, sel);
      else if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && __belljarP.shadowQuerySelector) lbl = __belljarP.shadowQuerySelector.call(root, sel);
      else if (root && typeof root.querySelector === "function") lbl = root.querySelector(sel);
    } catch {}
    if (lbl) {
      const t = __pClean(__pLabelText(lbl), maxLen);
      if (t) return t;
    }
  }
  const wrapping = __pWrappingLabel(el);
  if (wrapping) {
    const t = __pClean(__pLabelText(wrapping), maxLen);
    if (t) return t;
  }
  return "";
};
/** What an element is called: the name it is given, else what is written on it, and its tooltip only then. */
const __pLabelFor = (el, maxLen = 120, given = __pGivenName(el, maxLen), tag = __pTag(el)) => {
  if (given) return given;
  const text = __P_LABEL_CONTROLS.has(tag) ? "" : __pText(el);
  if (/[\\p{L}\\p{N}]/u.test(text)) return __pClean(text, maxLen);
  const told = __pAttr(el, "placeholder") || __pAttr(el, "title") || __pAttr(el, "alt");
  if (told) return __pClean(told, maxLen);
  if (!__P_LABEL_CONTROLS.has(tag)) {
    const image = __belljarP.querySelector.call(el, "img[alt]:not([alt=''])");
    return __pClean((image && __pAttr(image, "alt")) || text, maxLen);
  }
  if (tag === "INPUT") {
    const t = (__pAttr(el, "type") || "text").toLowerCase();
    const val = __pVal(el);
    if ((t === "submit" || t === "button") && val) return __pClean(val, maxLen);
    return __pClean(__pAttr(el, "name") || "", maxLen);
  }
  return __pClean(__pText(el), maxLen);
};
/** How many shadow trees an element is inside of. */
const __pShadowDepth = (el) => {
  let depth = 0;
  for (let root = __pRootNode(el); typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot; root = __pRootNode(root.host)) depth++;
  return depth;
};

const __P_ROW_TAGS = new Set(["TR", "LI", "ARTICLE"]);
const __P_ROW_ROLES = new Set(["row", "listitem", "option"]);
const __P_CARD_TAGS = new Set(["DIV", "SECTION"]);
const __P_PAGE_TAGS = new Set(["BODY", "HTML", "MAIN"]);
/** The parent node, or the host when the parent is a shadow root. */
const __pUp = (node) => {
  const parent = __belljarP.parentNode ? __belljarP.parentNode.call(node) : node.parentNode;
  if (parent && typeof ShadowRoot !== "undefined" && parent instanceof ShadowRoot) {
    return __belljarP.shadowHost ? __belljarP.shadowHost.call(parent) : parent.host;
  }
  return parent;
};
const __pIsElement = (node) => (__belljarP.nodeType ? __belljarP.nodeType.call(node) : node.nodeType) === 1;
const __pNodeValue = (node) => (__belljarP.nodeValue ? __belljarP.nodeValue.call(node) : node.nodeValue) || "";
/** A row's text nodes (open shadow trees, then light children) without form-control values or contenteditable text. */
const __pRowTextNodes = (node, out) => {
  const sr = __pIsElement(node) ? __pShadow(node) : null;
  if (sr) __pRowTextNodes(sr, out);
  const children = __pChildNodes(node);
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    const nt = __belljarP.nodeType ? __belljarP.nodeType.call(child) : child.nodeType;
    if (nt === 3) out.push(child);
    else if (nt === 1 && !__P_LABEL_CONTROLS.has(__pTag(child)) && !__BELLJAR_SKIP_TAGS.has(__pTag(child))) {
      if (__pAttr(child, "contenteditable") !== "true") __pRowTextNodes(child, out);
    }
  }
  return out;
};
/** Length plus FNV-1a and djb2 over the whole string: two different rows never share a fingerprint by truncation. */
const __pFingerprint = (s) => {
  let fnv = 0x811c9dc5;
  let djb = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    fnv = Math.imul(fnv ^ c, 0x01000193);
    djb = (Math.imul(djb, 33) + c) | 0;
  }
  return s.length + ":" + (fnv >>> 0).toString(16) + ":" + (djb >>> 0).toString(16);
};
const __pHasTag = (node, tag) => {
  if (__pIsElement(node) && __belljarP.querySelector.call(node, tag)) return true;
  const sr = __pIsElement(node) ? __pShadow(node) : null;
  if (sr && __pHasTag(sr, tag)) return true;
  const kids = __pChildren(node);
  for (let i = 0; i < kids.length; i++) {
    if (__pTag(kids[i]) === tag || __pHasTag(kids[i], tag)) return true;
  }
  return false;
};
const __pSharesClassOrPlain = (a, b) => {
  const ca = (__pAttr(a, "class") || "").trim();
  const cb = (__pAttr(b, "class") || "").trim();
  if (!ca && !cb) return true;
  if (!ca || !cb) return false;
  const setA = new Set(ca.split(/\\s+/));
  return cb.split(/\\s+/).some((c) => setA.has(c));
};
const __pShape = (el) => {
  let shape = __pTag(el) + "." + (__pAttr(el, "class") || "") + ":";
  const kids = __pChildren(el);
  for (let i = 0; i < kids.length; i++) shape += __pTag(kids[i]) + ",";
  return shape;
};
/** Per-walk memo record of a node in the shapeCache WeakMap. */
const __pMemo = (sc, node) => {
  let rec = sc.get(node);
  if (!rec) sc.set(node, (rec = { tags: new Map() }));
  return rec;
};
/** Memoized shape keyed with the tag length, so equal keys mean equal tag and equal shape. */
const __pShapeKey = (el, sc) => {
  const rec = __pMemo(sc, el);
  if (rec.shape === undefined) rec.shape = __pTag(el).length + "|" + __pShape(el);
  return rec.shape;
};
const __pHasTagMemo = (el, tag, sc) => {
  const rec = __pMemo(sc, el);
  let hit = rec.tags.get(tag);
  if (hit === undefined) rec.tags.set(tag, (hit = __pHasTag(el, tag)));
  return hit;
};
const __pClassTokens = (el) => {
  const c = (__pAttr(el, "class") || "").trim();
  return c ? new Set(c.split(/\\s+/)) : null;
};
/** The sibling scan of __pIsRepeatingCard from per-parent shape counts and a class-token index of peers holding targetTag. */
const __pCardPeer = (el, tag, parent, targetTag, sc) => {
  const pr = __pMemo(sc, parent);
  const siblings = __pChildren(parent);
  if (!pr.shapes) {
    pr.shapes = new Map();
    for (let i = 0; i < siblings.length; i++) {
      const key = __pShapeKey(siblings[i], sc);
      pr.shapes.set(key, (pr.shapes.get(key) || 0) + 1);
    }
  }
  if (pr.shapes.get(__pShapeKey(el, sc)) > 1) return true;
  pr.peers = pr.peers || new Map();
  let idx = pr.peers.get(tag + " " + targetTag);
  if (!idx) {
    idx = { n: 0, plain: 0, tokens: new Map() };
    for (let i = 0; i < siblings.length; i++) {
      if (__pTag(siblings[i]) !== tag || !__pHasTagMemo(siblings[i], targetTag, sc)) continue;
      idx.n++;
      const toks = __pClassTokens(siblings[i]);
      if (!toks) idx.plain++;
      else for (const t of toks) idx.tokens.set(t, (idx.tokens.get(t) || 0) + 1);
    }
    pr.peers.set(tag + " " + targetTag, idx);
  }
  const self = __pHasTagMemo(el, targetTag, sc) ? 1 : 0;
  if (tag.includes("-")) return idx.n > self;
  const own = __pClassTokens(el);
  if (!own) return idx.plain > self;
  for (const t of own) if ((idx.tokens.get(t) || 0) > self) return true;
  return false;
};
/** A card in a list: a div, section or custom element with a peer sibling outside the page frame. */
const __pIsRepeatingCard = (el, targetTag, shapeCache) => {
  const tag = __pTag(el);
  if (!__P_CARD_TAGS.has(tag) && !tag.includes("-")) return false;
  const parent = __belljarP.parentNode ? __belljarP.parentNode.call(el) : el.parentNode;
  if (!parent || (__pIsElement(parent) && __P_PAGE_TAGS.has(__pTag(parent)))) return false;
  if (typeof Document !== "undefined" && parent instanceof Document) return false;
  if (shapeCache) return __pCardPeer(el, tag, parent, targetTag, shapeCache);
  const shape = __pShape(el);
  const siblings = __pChildren(parent);
  for (let i = 0; i < siblings.length; i++) {
    const sib = siblings[i];
    if (sib === el || __pTag(sib) !== tag) continue;
    if (__pShape(sib) === shape) return true;
    if ((tag.includes("-") || __pSharesClassOrPlain(el, sib)) && __pHasTag(sib, targetTag)) return true;
  }
  return false;
};
const __pIsRow = (el) =>
  __P_ROW_TAGS.has(__pTag(el)) || __P_ROW_ROLES.has((__pAttr(el, "role") || "").toLowerCase());
/** The nearest semantic row or item across shadow boundaries, else the nearest repeating card, else null. */
const __pRowContainer = (el, shapeCache) => {
  const targetTag = __pTag(el);
  for (let cur = __pUp(el); cur && __pIsElement(cur); cur = __pUp(cur)) if (__pIsRow(cur)) return cur;
  for (let cur = __pUp(el); cur && __pIsElement(cur); cur = __pUp(cur)) {
    if (__P_PAGE_TAGS.has(__pTag(cur))) return null;
    if (__pIsRepeatingCard(cur, targetTag, shapeCache)) return cur;
  }
  return null;
};
/** Row or card text fingerprint, or "" outside any; cache maps containers, shapeCache memoizes one walk. */
const __pRowContext = (el, cache, shapeCache) => {
  const container = __pRowContainer(el, shapeCache);
  if (!container) return "";
  const hit = cache ? cache.get(container) : undefined;
  if (hit !== undefined) return hit;
  const fp = __pFingerprint(__pClean(__pRowTextNodes(container, []).map(__pNodeValue).join(" "), Number.POSITIVE_INFINITY));
  if (cache) cache.set(container, fp);
  return fp;
};
`;
