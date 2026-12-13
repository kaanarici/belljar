// SPDX-License-Identifier: Apache-2.0
import type {
  ActionRefusalReason,
  SnapshotNode,
  SnapshotOptions,
  WebMcpToolDescriptor,
} from "@belljar/contracts";

/**
 * Which `@eN` ref table a snapshot writes and a resolver reads. Owner, observer and handoff share
 * one isolated world, so read-only snapshots keep their own table, counter and element symbol and
 * can never rebind the owner's refs. An owner `snapshotId` stamps a snapshot or pins a resolution.
 */
export type RefScope = { refs: "owner"; snapshotId?: number } | { refs: "read_only" };

export type RefRefusalReason = Extract<
  ActionRefusalReason,
  "stale_snapshot" | "ambiguous_ref" | "node_detached"
>;

/** Result of a read-only probe that may resolve `@eN` refs: stale or ambiguous refs fail closed. */
export type RefProbeResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: RefRefusalReason; detail: string };

/**
 * Isolated-world pristine DOM getter bootstrap + shared role/label/ref helpers.
 * Runs exclusively inside Page.createIsolatedWorld so main-world page scripts can neither
 * tamper with our DOM getters nor observe any Symbol/global state we store on wrappers.
 */
export const ISOLATED_PRISTINE_DOM_HELPERS = `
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
  const IFP = HTMLIFrameElement.prototype;
  const DP = Document.prototype;
  const SRP = typeof ShadowRoot !== "undefined" ? ShadowRoot.prototype : null;

  const p = {
    refSymbol: Symbol("belljar.snapshot.ref"),
    readOnlyRefSymbol: Symbol("belljar.snapshot.read_only.ref"),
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
    iframeContentDocument: g(IFP, "contentDocument"),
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
  scope === "read_only"
    ? { key: "__belljarReadOnlySnapshotState", nextRefKey: "__belljarReadOnlyNextRefId", refSymbol: __belljarP.readOnlyRefSymbol }
    : { key: "__belljarSnapshotState", nextRefKey: "__belljarNextRefId", refSymbol: __belljarP.refSymbol };

const __pTag = (el) => {
  try {
    const raw = __belljarP.tagName ? __belljarP.tagName.call(el) : el.tagName;
    return raw ? String(raw).toUpperCase() : "";
  } catch { return ""; }
};
const __pId = (el) => {
  try { return __belljarP.id ? __belljarP.id.call(el) : (el.id || ""); } catch { return ""; }
};
const __pAttr = (el, name) => {
  try { return __belljarP.getAttribute ? __belljarP.getAttribute.call(el, name) : el.getAttribute(name); } catch { return null; }
};
const __pHasAttr = (el, name) => {
  try { return __belljarP.hasAttribute ? __belljarP.hasAttribute.call(el, name) : el.hasAttribute(name); } catch { return false; }
};
const __pConnected = (el) => {
  try { return Boolean(__belljarP.isConnected ? __belljarP.isConnected.call(el) : el.isConnected); } catch { return false; }
};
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
  try { return __belljarP.iframeContentDocument ? __belljarP.iframeContentDocument.call(el) : el.contentDocument; } catch { return null; }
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
  const s = String(str).replace(/\\s+/g, " ").trim();
  return s.length > maxLen ? s.slice(0, maxLen - 1) + "…" : s;
};
const __pStyle = (el) => {
  try {
    const win = __pOwnerDoc(el)?.defaultView || window;
    const fn = win.getComputedStyle || __belljarP.getComputedStyle;
    return fn ? fn.call(win, el) : null;
  } catch { return null; }
};
const __pVisible = (el) => {
  const style = __pStyle(el);
  if (!style) return true;
  if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
  return true;
};
const __pStrictlyVisible = (el) => {
  let cur = el;
  while (cur) {
    const nt = __belljarP.nodeType ? __belljarP.nodeType.call(cur) : cur.nodeType;
    if (nt === 1) {
      if (__pHasAttr(cur, "hidden") || __pAttr(cur, "aria-hidden") === "true") return false;
      const st = __pStyle(cur);
      if (st) {
        if (st.display === "none" || st.visibility === "hidden" || st.visibility === "collapse") return false;
        const op = Number.parseFloat(st.opacity);
        if (Number.isFinite(op) && op <= 0) return false;
      }
    }
    const parent = __belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode;
    if (parent) {
      cur = parent;
    } else if (typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot) {
      cur = __belljarP.shadowHost ? __belljarP.shadowHost.call(cur) : cur.host;
    } else {
      break;
    }
  }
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

const __pInferRole = (el) => {
  const explicit = __pAttr(el, "role");
  if (explicit) return explicit.toLowerCase();
  const tag = __pTag(el);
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

const __pIsInteractive = (el, role) => {
  if (__BELLJAR_INTERACTIVE_ROLES.has(role)) return true;
  const tag = __pTag(el);
  if (__BELLJAR_INTERACTIVE_TAGS.has(tag)) {
    if (tag === "A") return __pHasAttr(el, "href");
    if (tag === "INPUT" && (__pAttr(el, "type") || "").toLowerCase() === "hidden") return false;
    return true;
  }
  if (__pAttr(el, "contenteditable") === "true") return true;
  if (__pHasAttr(el, "onclick")) return true;
  const tabIndex = __pAttr(el, "tabindex");
  if (tabIndex !== null && tabIndex !== "-1") return true;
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

const __pLabelFor = (el, maxLen = 120) => {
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
  const elId = __pId(el);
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
  const placeholder = __pAttr(el, "placeholder");
  if (placeholder) return __pClean(placeholder, maxLen);
  const title = __pAttr(el, "title");
  if (title) return __pClean(title, maxLen);
  const alt = __pAttr(el, "alt");
  if (alt) return __pClean(alt, maxLen);
  if (__pTag(el) === "INPUT") {
    const t = (__pAttr(el, "type") || "text").toLowerCase();
    const val = __pVal(el);
    if ((t === "submit" || t === "button") && val) return __pClean(val, maxLen);
    return __pClean(__pAttr(el, "name") || "", maxLen);
  }
  return __pClean(__pText(el), maxLen);
};

const __belljarViewportRect = (entry) => {
  const r = __pRect(entry.el);
  let ox = 0;
  let oy = 0;
  for (let i = 0; i < entry.frameChain.length; i++) {
    const fr = __pRect(entry.frameChain[i]);
    ox += fr.left;
    oy += fr.top;
  }
  return {
    x: Math.round(r.left + ox),
    y: Math.round(r.top + oy),
    width: Math.round(r.width),
    height: Math.round(r.height),
    cx: r.left + ox + r.width / 2,
    cy: r.top + oy + r.height / 2,
    localCx: r.left + r.width / 2,
    localCy: r.top + r.height / 2,
  };
};

const __belljarCollectInteractiveByBaseSig = (targetBaseSig) => {
  const matches = [];
  const walk = (root, frameChain) => {
    if (!root) return;
    const children = __pChildren(root);
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el) continue;
      const tag = __pTag(el);
      if (__BELLJAR_SKIP_TAGS.has(tag)) continue;
      if (!__pVisible(el)) continue;
      if (tag === "IFRAME") {
        const doc = __pIframeDoc(el);
        const body = doc ? (__belljarP.docBody ? __belljarP.docBody.call(doc) : doc.body) : null;
        if (body) walk(body, frameChain.concat(el));
        continue;
      }
      const role = __pInferRole(el);
      if (__pIsInteractive(el, role)) {
        const name = __pLabelFor(el);
        if (role + "::" + name === targetBaseSig) {
          matches.push({ el, frameChain });
        }
        const sr = __pShadow(el);
        if (sr) walk(sr, frameChain);
        continue;
      }
      const sr = __pShadow(el);
      if (sr) walk(sr, frameChain);
      if (__pChildren(el).length > 0) walk(el, frameChain);
    }
  };
  const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
  const docEl = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
  walk(body || docEl, []);
  return matches;
};

const __BELLJAR_COMPATIBLE_INPUT_ROLES = new Set(["searchbox", "textbox", "combobox"]);

const __pSameFrameChain = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const __pFormScope = (el) => {
  let formEl = null;
  try {
    if (el && el.form && __pTag(el.form) === "FORM") {
      formEl = el.form;
    }
  } catch {}
  if (!formEl) {
    let cur = __belljarP.parentNode ? __belljarP.parentNode.call(el) : el.parentNode;
    while (cur) {
      const nt = __belljarP.nodeType ? __belljarP.nodeType.call(cur) : cur.nodeType;
      if (nt === 1 && __pTag(cur) === "FORM") {
        formEl = cur;
        break;
      }
      cur = __belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode;
    }
  }
  if (!formEl) {
    const parentEl = __belljarP.parentNode ? __belljarP.parentNode.call(el) : el.parentNode;
    return {
      hasForm: false,
      formEl: null,
      parentEl: parentEl || null,
      formIndex: -1,
      formId: "",
      formName: "",
      formAction: "",
    };
  }
  const root = __pRootNode(formEl);
  let forms = [];
  try {
    if (root instanceof Document && __belljarP.docQuerySelectorAll) {
      forms = Array.from(__belljarP.docQuerySelectorAll.call(root, "form"));
    } else if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && __belljarP.shadowQuerySelectorAll) {
      forms = Array.from(__belljarP.shadowQuerySelectorAll.call(root, "form"));
    } else if (root && typeof root.querySelectorAll === "function") {
      forms = Array.from(root.querySelectorAll("form"));
    }
  } catch {}
  const formIndex = forms.indexOf(formEl);
  const parentEl = __belljarP.parentNode ? __belljarP.parentNode.call(formEl) : formEl.parentNode;
  return {
    hasForm: true,
    formEl,
    parentEl: parentEl || null,
    formIndex,
    formId: __pId(formEl),
    formName: __pAttr(formEl, "name") || "",
    formAction: __pAttr(formEl, "action") || "",
  };
};

const __pMatchesFormScope = (candidateScope, origScope) => {
  if (!origScope) return false;
  if (origScope.hasForm !== candidateScope.hasForm) return false;
  if (!origScope.hasForm) {
    if (origScope.parentEl && __pConnected(origScope.parentEl)) {
      if (!candidateScope.parentEl) return false;
      try {
        const contained = __belljarP.contains
          ? __belljarP.contains.call(origScope.parentEl, candidateScope.parentEl)
          : origScope.parentEl.contains(candidateScope.parentEl);
        if (!contained) return false;
      } catch {
        return false;
      }
    }
    return true;
  }
  if (origScope.formEl && __pConnected(origScope.formEl)) {
    return candidateScope.formEl === origScope.formEl;
  }
  if (origScope.formIndex !== candidateScope.formIndex) return false;
  if (origScope.formAction && candidateScope.formAction && origScope.formAction !== candidateScope.formAction) {
    return false;
  }
  if (origScope.formName && candidateScope.formName && origScope.formName !== candidateScope.formName) {
    return false;
  }
  if (origScope.parentEl && __pConnected(origScope.parentEl) && candidateScope.formEl) {
    try {
      const contained = __belljarP.contains
        ? __belljarP.contains.call(origScope.parentEl, candidateScope.formEl)
        : origScope.parentEl.contains(candidateScope.formEl);
      if (!contained) return false;
    } catch {
      return false;
    }
  }
  return true;
};

const __belljarCollectCompatibleInputByName = (targetName, origFrameChain, origFormScope, currentSnapshotId, targetRef, refSymbol) => {
  const scopedMatches = [];
  let outOfScopeMatches = 0;
  if (!targetName) return { scopedMatches, outOfScopeMatches };
  const walk = (root, frameChain) => {
    if (!root) return;
    const children = __pChildren(root);
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el) continue;
      const tag = __pTag(el);
      if (__BELLJAR_SKIP_TAGS.has(tag)) continue;
      if (!__pVisible(el)) continue;
      if (tag === "IFRAME") {
        const doc = __pIframeDoc(el);
        const body = doc ? (__belljarP.docBody ? __belljarP.docBody.call(doc) : doc.body) : null;
        if (body) walk(body, frameChain.concat(el));
        continue;
      }
      const role = __pInferRole(el);
      if (__BELLJAR_COMPATIBLE_INPUT_ROLES.has(role) && __pStrictlyVisible(el)) {
        const name = __pLabelFor(el);
        if (name === targetName) {
          const sameFrame = __pSameFrameChain(frameChain, origFrameChain);
          const candidateFormScope = __pFormScope(el);
          const sameForm = sameFrame && __pMatchesFormScope(candidateFormScope, origFormScope);
          const existingMeta = el[refSymbol];
          const ownedByOtherRef = Boolean(
            existingMeta &&
              existingMeta.snapshotId === currentSnapshotId &&
              existingMeta.ref &&
              existingMeta.ref !== targetRef,
          );
          if (sameForm && !ownedByOtherRef) {
            scopedMatches.push({ el, frameChain, formScope: candidateFormScope });
          } else {
            outOfScopeMatches += 1;
          }
        }
      }
      const sr = __pShadow(el);
      if (sr) walk(sr, frameChain);
      if (__pChildren(el).length > 0) walk(el, frameChain);
    }
  };
  const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
  const docEl = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
  walk(body || docEl, []);
  return { scopedMatches, outOfScopeMatches };
};

const __belljarResolvePinned = (target, expectedSnapshotId, scope) => {
  const slot = __belljarSnapshotSlot(scope);
  if (typeof target === "string" && target.startsWith("@e")) {
    const state = globalThis[slot.key];
    if (!state || !state.refs) {
      return { ok: false, reason: "stale_snapshot", detail: "No active snapshot for ref " + target };
    }
    if (typeof expectedSnapshotId === "number" && state.snapshotId !== expectedSnapshotId) {
      return {
        ok: false,
        reason: "stale_snapshot",
        detail: "Snapshot " + expectedSnapshotId + " is stale (current is " + state.snapshotId + ")",
      };
    }
    const rec = state.refs.get(target);
    if (!rec) {
      return {
        ok: false,
        reason: "stale_snapshot",
        detail: "Ref " + target + " not found in snapshot " + state.snapshotId,
      };
    }
    const chainConnected = rec.frameChain.every((fr) => __pConnected(fr));
    const symMeta = rec.el ? rec.el[slot.refSymbol] : null;
    if (
      rec.el &&
      __pConnected(rec.el) &&
      chainConnected &&
      symMeta &&
      symMeta.snapshotId === state.snapshotId &&
      symMeta.ref === target
    ) {
      return { ok: true, entry: { el: rec.el, frameChain: rec.frameChain }, rerenderSurvived: false };
    }
    // Re-render survival: look up by structural signature (role::name::nth) with strict count guard!
    let matches = __belljarCollectInteractiveByBaseSig(rec.baseSig);
    let usedCompatibleFallback = false;
    if (
      matches.length === 0 &&
      rec.name &&
      __BELLJAR_COMPATIBLE_INPUT_ROLES.has(rec.role)
    ) {
      // Progressive-enhancement input widgets (e.g. searchbox -> combobox on focus/fill)
      // swap the input element while keeping the exact accessible name. Restrict strictly
      // to the SAME frame chain AND SAME <form> scope, and refuse any ambiguity!
      if ((rec.expectedCompatibleCount ?? 1) !== 1) {
        return {
          ok: false,
          reason: "ambiguous_ref",
          detail:
            "Ambiguous compatible-role re-render for " +
            target +
            " (" +
            rec.baseSig +
            "): expected 1 scoped compatible input, originally had " +
            rec.expectedCompatibleCount,
        };
      }
      const compatible = __belljarCollectCompatibleInputByName(
        rec.name,
        rec.frameChain,
        rec.formScope,
        state.snapshotId,
        target,
        slot.refSymbol,
      );
      if (compatible.scopedMatches.length === 1) {
        matches = compatible.scopedMatches;
        usedCompatibleFallback = true;
      } else if (compatible.scopedMatches.length > 1 || compatible.outOfScopeMatches > 0) {
        return {
          ok: false,
          reason: "ambiguous_ref",
          detail:
            "Refused cross-scope or ambiguous compatible-role rebind for " +
            target +
            " (" +
            rec.baseSig +
            "): scoped=" +
            compatible.scopedMatches.length +
            ", outOfScope=" +
            compatible.outOfScopeMatches,
        };
      }
    }
    if (matches.length === 0) {
      return {
        ok: false,
        reason: "node_detached",
        detail: "Node for " + target + " (" + rec.signature + ") was detached and no replacement exists",
      };
    }
    const expectedCount = usedCompatibleFallback ? 1 : rec.expectedCount;
    if (matches.length !== expectedCount) {
      return {
        ok: false,
        reason: "ambiguous_ref",
        detail:
          "Ambiguous re-render for " +
          target +
          " (" +
          rec.baseSig +
          "): expected " +
          expectedCount +
          " matches, found " +
          matches.length,
      };
    }
    const replacement = matches[usedCompatibleFallback ? 0 : rec.nth];
    if (!replacement || !__pConnected(replacement.el)) {
      return {
        ok: false,
        reason: "node_detached",
        detail: "Replacement node at index " + rec.nth + " for " + target + " is detached",
      };
    }
    rec.el = replacement.el;
    rec.frameChain = replacement.frameChain;
    if (replacement.formScope) {
      rec.formScope = replacement.formScope;
    }
    try {
      replacement.el[slot.refSymbol] = {
        snapshotId: state.snapshotId,
        ref: target,
        signature: rec.signature,
      };
    } catch {}
    return { ok: true, entry: replacement, rerenderSurvived: true };
  }

  // Non-ref selector target: still check explicit snapshotId if caller pinned one
  if (typeof expectedSnapshotId === "number") {
    const state = globalThis[slot.key];
    if (!state || state.snapshotId !== expectedSnapshotId) {
      return {
        ok: false,
        reason: "stale_snapshot",
        detail: "Snapshot " + expectedSnapshotId + " is stale (current is " + (state ? state.snapshotId : "none") + ")",
      };
    }
  }

  const searchRoot = (root, frameChain) => {
    if (!root) return null;
    try {
      let direct = null;
      if (root instanceof Document && __belljarP.docQuerySelector) {
        direct = __belljarP.docQuerySelector.call(root, target);
      } else if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && __belljarP.shadowQuerySelector) {
        direct = __belljarP.shadowQuerySelector.call(root, target);
      } else if (typeof root.querySelector === "function") {
        direct = root.querySelector(target);
      }
      if (direct) return { el: direct, frameChain };
    } catch {
      return null;
    }
    const owner = root instanceof Document ? root : __pOwnerDoc(root) || document;
    const walker = __belljarP.docCreateTreeWalker
      ? __belljarP.docCreateTreeWalker.call(owner, root, NodeFilter.SHOW_ELEMENT)
      : owner.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    let node = walker.nextNode();
    while (node) {
      const sr = __pShadow(node);
      if (sr) {
        const hit = searchRoot(sr, frameChain);
        if (hit) return hit;
      }
      if (__pTag(node) === "IFRAME") {
        const doc = __pIframeDoc(node);
        if (doc) {
          const hit = searchRoot(doc, frameChain.concat(node));
          if (hit) return hit;
        }
      }
      node = walker.nextNode();
    }
    return null;
  };
  const found = searchRoot(document, []);
  if (!found) {
    return { ok: false, reason: "target_not_found", detail: "Target not found: " + target };
  }
  return { ok: true, entry: found, rerenderSurvived: false };
};

// Read-only probe lookup: a missing CSS match is just "absent", but a stale, ambiguous or detached
// @eN ref fails closed so a probe never reads a different element than the snapshot labelled.
const __belljarProbeTarget = (target, scope, snapshotId) => {
  const resolved = __belljarResolvePinned(target, target.startsWith("@e") ? snapshotId : null, scope);
  if (resolved.ok) return { ok: true, el: resolved.entry.el };
  if (resolved.reason === "target_not_found") return { ok: true, el: null };
  return { ok: false, reason: resolved.reason, detail: resolved.detail };
};

const __pTreeWalker = (root) => {
  const owner = root instanceof Document ? root : __pOwnerDoc(root) || document;
  return __belljarP.docCreateTreeWalker
    ? __belljarP.docCreateTreeWalker.call(owner, root, NodeFilter.SHOW_ELEMENT)
    : owner.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
};

const __belljarResolveAll = (selector) => {
  const results = [];
  const collect = (root) => {
    if (!root) return;
    try {
      const matches =
        root instanceof Document && __belljarP.docQuerySelectorAll
          ? __belljarP.docQuerySelectorAll.call(root, selector)
          : typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && __belljarP.shadowQuerySelectorAll
            ? __belljarP.shadowQuerySelectorAll.call(root, selector)
            : root.querySelectorAll(selector);
      for (let i = 0; i < matches.length; i++) results.push(matches[i]);
    } catch {
      return;
    }
    const walker = __pTreeWalker(root);
    let node = walker.nextNode();
    while (node) {
      collect(__pShadow(node));
      if (__pTag(node) === "IFRAME") collect(__pIframeDoc(node));
      node = walker.nextNode();
    }
  };
  collect(document);
  return results;
};

const __belljarTextIncludes = (needle) => {
  const lower = needle.toLowerCase();
  const check = (root) => {
    if (!root) return false;
    const body = root instanceof Document ? (__belljarP.docBody ? __belljarP.docBody.call(root) : root.body) : null;
    let txt = "";
    try {
      txt = body ? (__belljarP.innerText ? __belljarP.innerText.call(body) : body.innerText) || "" : __pText(root);
    } catch {}
    if (String(txt).toLowerCase().includes(lower)) return true;
    const walker = __pTreeWalker(root);
    let node = walker.nextNode();
    while (node) {
      if (check(__pShadow(node))) return true;
      if (__pTag(node) === "IFRAME" && check(__pIframeDoc(node))) return true;
      node = walker.nextNode();
    }
    return false;
  };
  return check(document);
};
`;

export interface RawSnapshotResult {
  url: string;
  title: string;
  lines: string[];
  nodes: Record<string, SnapshotNode>;
  nodeCount: number;
  interactiveCount: number;
  webMcpTools?: WebMcpToolDescriptor[];
  /** Cross-origin `<iframe>` placeholders (`[cross-origin]` lines) a caller may fill from the frame's own target. */
  crossOriginFrames?: CrossOriginFramePlaceholder[];
}

export interface CrossOriginFramePlaceholder {
  /** Index of the `[cross-origin]` line in `lines`. */
  line: number;
  /** Tree depth of the frame's content (one below the `iframe[...]` line). */
  depth: number;
  /** `<iframe>` border box in this document's viewport coordinates. */
  rect: { x: number; y: number; width: number; height: number };
  /** Origin of the frame's content box (where its viewport starts) in the same coordinates. */
  content: { x: number; y: number };
  framePath: string[];
}

export function buildSnapshotExpression(options: SnapshotOptions, scope: RefScope): string {
  const maxNodes = options.maxNodes ?? 500;
  const maxTextLength = options.maxTextLength ?? 120;
  const includeText = options.includeText ?? !options.interactive;
  // Read-only snapshots number themselves in-page; owner snapshots carry the session tracker's id.
  const snapshotIdExpr =
    scope.refs === "owner" ? String(scope.snapshotId ?? 1) : "(globalThis[SLOT.key]?.snapshotId ?? 0) + 1";

  return `(() => {
  ${ISOLATED_PRISTINE_DOM_HELPERS}
  const SLOT = __belljarSnapshotSlot(${JSON.stringify(scope.refs)});
  const SNAPSHOT_ID = ${snapshotIdExpr};
  const MAX_NODES = ${JSON.stringify(maxNodes)};
  const MAX_TEXT = ${JSON.stringify(maxTextLength)};
  const INCLUDE_TEXT = ${JSON.stringify(includeText)};
  const LANDMARK_TAGS = new Set(["MAIN", "NAV", "FORM", "HEADER", "FOOTER", "SECTION", "ARTICLE", "ASIDE", "DIALOG", "TABLE", "UL", "OL"]);

  const refs = new Map();
  const sigCounts = new Map();
  const compatScopeCounts = new Map();
  const usedRefs = new Set();
  const nodes = {};
  const lines = [];
  const webMcpTools = [];
  const crossOriginFrames = [];
  const seenToolNames = new Set();
  let nextRefId = typeof globalThis[SLOT.nextRefKey] === "number" && Number.isFinite(globalThis[SLOT.nextRefKey])
    ? globalThis[SLOT.nextRefKey]
    : 0;
  let interactiveCount = 0;
  let visited = 0;

  const directText = (el) => {
    let out = "";
    const children = __pChildNodes(el);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const nt = __belljarP.nodeType ? __belljarP.nodeType.call(child) : child.nodeType;
      if (nt === 3) {
        const nv = __belljarP.nodeValue ? __belljarP.nodeValue.call(child) : child.nodeValue;
        if (nv) out += " " + nv;
      }
    }
    return __pClean(out, MAX_TEXT);
  };

  const computeRect = (el, offsetX, offsetY) => {
    const r = __pRect(el);
    return {
      x: Math.round(r.left + offsetX),
      y: Math.round(r.top + offsetY),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  };

  const extractFormWebMcpTool = (formEl) => {
    const rawName = __pAttr(formEl, "toolname");
    if (!rawName || !rawName.trim()) return;
    const toolName = __pClean(rawName, 120);
    if (!toolName || seenToolNames.has(toolName)) return;
    seenToolNames.add(toolName);

    const description = __pClean(
      __pAttr(formEl, "tooldescription") || __pAttr(formEl, "aria-label") || __pAttr(formEl, "title") || "",
      240,
    );
    const action = __pAttr(formEl, "action") || undefined;
    const method = (__pAttr(formEl, "method") || "GET").toUpperCase();

    const properties = {};
    const requiredSet = new Set();
    const radioEnums = new Map();

    const controls = __belljarP.querySelectorAll
      ? __belljarP.querySelectorAll.call(formEl, "input, textarea, select")
      : formEl.querySelectorAll("input, textarea, select");

    for (let i = 0; i < controls.length; i++) {
      const ctrl = controls[i];
      const tag = __pTag(ctrl);
      const inputType = tag === "INPUT" ? (__pAttr(ctrl, "type") || "text").toLowerCase() : "";
      if (
        tag === "INPUT" &&
        (inputType === "submit" ||
          inputType === "button" ||
          inputType === "reset" ||
          inputType === "image" ||
          (inputType === "hidden" && !__pHasAttr(ctrl, "toolparamtitle") && !__pHasAttr(ctrl, "toolparamdescription")))
      ) {
        continue;
      }
      const paramName = __pClean(
        __pAttr(ctrl, "toolparamtitle") || __pAttr(ctrl, "name") || __pId(ctrl) || "",
        80,
      );
      if (!paramName) continue;

      const paramDesc = __pClean(
        __pAttr(ctrl, "toolparamdescription") || __pLabelFor(ctrl, MAX_TEXT) || __pAttr(ctrl, "placeholder") || "",
        160,
      );
      const isReq = __pHasAttr(ctrl, "required") || __pAttr(ctrl, "aria-required") === "true";
      if (isReq) requiredSet.add(paramName);

      if (tag === "INPUT" && inputType === "radio") {
        let vals = radioEnums.get(paramName);
        if (!vals) {
          vals = [];
          radioEnums.set(paramName, vals);
        }
        const rv = __pVal(ctrl);
        if (rv && !vals.includes(rv)) vals.push(rv);
        if (!properties[paramName]) {
          properties[paramName] = {
            type: "string",
            ...(paramDesc ? { description: paramDesc } : {}),
            enum: vals,
          };
        }
        continue;
      }

      if (tag === "SELECT") {
        const opts = __belljarP.selectOptions ? __belljarP.selectOptions.call(ctrl) : ctrl.options || [];
        const enumVals = [];
        for (let j = 0; j < opts.length; j++) {
          const ov = __pAttr(opts[j], "value") ?? __pText(opts[j]).trim();
          if (ov && !enumVals.includes(ov)) enumVals.push(ov);
        }
        properties[paramName] = {
          type: "string",
          ...(paramDesc ? { description: paramDesc } : {}),
          ...(enumVals.length > 0 ? { enum: enumVals } : {}),
        };
        continue;
      }

      let schemaType = "string";
      if (tag === "INPUT" && (inputType === "number" || inputType === "range")) {
        schemaType = "number";
      } else if (tag === "INPUT" && inputType === "checkbox") {
        schemaType = "boolean";
      }
      properties[paramName] = {
        type: schemaType,
        ...(paramDesc ? { description: paramDesc } : {}),
      };
    }

    const required = [...requiredSet];
    const tool = {
      name: toolName,
      description,
      inputSchema: {
        type: "object",
        properties,
        ...(required.length > 0 ? { required } : {}),
      },
      source: "declarative_form",
      method,
    };
    if (action) tool.action = action;
    webMcpTools.push(tool);
  };

  const rawTitle = __belljarP.docTitle ? __belljarP.docTitle.call(document) : (document.title || "");
  const title = __pClean(rawTitle, MAX_TEXT);
  lines.push('page "' + title + '" (' + location.href + ")");

  const walk = (root, depth, shadowDepth, framePath, frameChain, offsetX, offsetY) => {
    if (!root || visited >= MAX_NODES) return;
    const children = __pChildren(root);
    for (let i = 0; i < children.length && visited < MAX_NODES; i++) {
      const el = children[i];
      if (!el) continue;
      const tagUpper = String(__pTag(el) || "").toUpperCase();
      if (__BELLJAR_SKIP_TAGS.has(tagUpper)) continue;
      if (!__pVisible(el)) continue;

      if (tagUpper === "FORM" && __pHasAttr(el, "toolname")) {
        extractFormWebMcpTool(el);
      }

      const role = __pInferRole(el);
      const interactive = __pIsInteractive(el, role);
      const indent = "  ".repeat(Math.min(depth, 10));

      if (tagUpper === "IFRAME") {
        visited++;
        const frameLabel = __pClean(
          __pAttr(el, "title") || __pAttr(el, "name") || __pId(el) || __pAttr(el, "src") || "frame",
          MAX_TEXT,
        );
        lines.push(indent + "iframe[" + frameLabel + "]");
        const doc = __pIframeDoc(el);
        const body = doc ? (__belljarP.docBody ? __belljarP.docBody.call(doc) : doc.body) : null;
        if (body) {
          const fr = __pRect(el);
          walk(
            body,
            depth + 1,
            shadowDepth,
            framePath.concat(frameLabel),
            frameChain.concat(el),
            offsetX + fr.left,
            offsetY + fr.top,
          );
        } else {
          lines.push(indent + "  [cross-origin]");
          const rect = computeRect(el, offsetX, offsetY);
          const fr = __pRect(el);
          let cs = null;
          try { cs = __belljarP.getComputedStyle ? __belljarP.getComputedStyle.call(globalThis, el) : null; } catch {}
          const padLeft = cs ? Number.parseFloat(cs.paddingLeft) || 0 : 0;
          const padTop = cs ? Number.parseFloat(cs.paddingTop) || 0 : 0;
          crossOriginFrames.push({
            line: lines.length - 1,
            depth: depth + 1,
            rect,
            content: {
              x: fr.left + offsetX + (el.clientLeft || 0) + padLeft,
              y: fr.top + offsetY + (el.clientTop || 0) + padTop,
            },
            framePath: framePath.concat(frameLabel),
          });
        }
        continue;
      }

      if (interactive) {
        if (!__pStrictlyVisible(el)) continue;
        visited++;
        const prevMeta = el[SLOT.refSymbol];
        let ref = "";
        if (
          prevMeta &&
          typeof prevMeta.ref === "string" &&
          /^@e\\d+$/.test(prevMeta.ref) &&
          !usedRefs.has(prevMeta.ref)
        ) {
          ref = prevMeta.ref;
          const parsedNum = Number.parseInt(ref.slice(2), 10);
          if (Number.isFinite(parsedNum) && parsedNum > nextRefId) {
            nextRefId = parsedNum;
          }
        } else {
          nextRefId++;
          ref = "@e" + nextRefId;
        }
        usedRefs.add(ref);
        interactiveCount++;
        const name = __pLabelFor(el, MAX_TEXT);
        const baseSig = role + "::" + name;
        const nth = sigCounts.get(baseSig) || 0;
        sigCounts.set(baseSig, nth + 1);
        const signature = baseSig + "::" + nth;
        const formScope = __BELLJAR_COMPATIBLE_INPUT_ROLES.has(role) ? __pFormScope(el) : null;
        const compatScopeKey =
          formScope && name
            ? framePath.join("/") + "::" + (formScope.hasForm ? "f" + formScope.formIndex : "nof") + "::" + name
            : "";
        if (compatScopeKey) {
          compatScopeCounts.set(compatScopeKey, (compatScopeCounts.get(compatScopeKey) || 0) + 1);
        }

        refs.set(ref, {
          el,
          frameChain,
          role,
          name,
          baseSig,
          nth,
          signature,
          formScope,
          compatScopeKey,
          expectedCount: 0,
          expectedCompatibleCount: 0,
        });
        try {
          el[SLOT.refSymbol] = { snapshotId: SNAPSHOT_ID, ref, signature };
        } catch {}

        const tag = tagUpper.toLowerCase();
        const rect = computeRect(el, offsetX, offsetY);
        const node = {
          ref,
          role,
          tag,
          signature,
          rect,
        };
        if (name) node.name = name;
        if (shadowDepth > 0) node.shadowDepth = shadowDepth;
        if (framePath.length > 0) node.framePath = framePath;
        if (tag === "input" || tag === "textarea" || tag === "select") {
          const val = __pVal(el);
          if (val !== undefined && val !== "") {
            const inputType = (__pAttr(el, "type") || "").toLowerCase();
            node.value = inputType === "password" ? "[REDACTED]" : __pClean(val, MAX_TEXT);
          }
          const ph = __pAttr(el, "placeholder");
          if (ph) node.placeholder = __pClean(ph, MAX_TEXT);
        }
        if (tag === "a") {
          const href = __pAttr(el, "href");
          if (href) node.href = href;
        }
        if (__pDisabled(el)) node.disabled = true;
        if (role === "checkbox" || role === "radio" || role === "switch") {
          node.checked = __pChecked(el);
        }
        if (__pAttr(el, "aria-expanded") !== null) {
          node.expanded = __pAttr(el, "aria-expanded") === "true";
        }
        if (__pAttr(el, "aria-selected") !== null) {
          node.selected = __pAttr(el, "aria-selected") === "true";
        }
        nodes[ref] = node;

        const attrs = [];
        if (node.value) attrs.push('val="' + node.value + '"');
        if (node.checked !== undefined) attrs.push("checked=" + node.checked);
        if (node.disabled) attrs.push("disabled");
        if (node.href) attrs.push("href=" + __pClean(node.href, MAX_TEXT));
        const suffix = attrs.length > 0 ? " [" + attrs.join(" ") + "]" : "";
        lines.push(indent + role + " " + ref + (name ? ' "' + name + '"' : "") + suffix);

        const sr = __pShadow(el);
        if (sr) {
          lines.push(indent + "  shadow[" + tag + "]");
          walk(sr, depth + 2, shadowDepth + 1, framePath, frameChain, offsetX, offsetY);
        }
        continue;
      }

      let childDepth = depth;
      const sr = __pShadow(el);
      if (${!options.interactive} && __BELLJAR_HEADING_TAGS.has(tagUpper)) {
        const text = __pClean(__pText(el), MAX_TEXT);
        if (text) {
          visited++;
          lines.push(indent + tagUpper.toLowerCase() + ' "' + text + '"');
        }
      } else if (sr) {
        visited++;
        lines.push(indent + "shadow[" + tagUpper.toLowerCase() + "]");
        walk(sr, depth + 1, shadowDepth + 1, framePath, frameChain, offsetX, offsetY);
        childDepth = depth + 1;
      } else if (LANDMARK_TAGS.has(tagUpper)) {
        const label = __pClean(__pAttr(el, "aria-label") || __pId(el) || "", MAX_TEXT);
        const ownText = INCLUDE_TEXT ? directText(el) : "";
        if (label || ownText) {
          visited++;
          lines.push(indent + role + (label ? "[" + label + "]" : "") + (ownText ? ' "' + ownText + '"' : ""));
          childDepth = depth + 1;
        }
      } else if (INCLUDE_TEXT) {
        const ownText = directText(el);
        if (ownText) {
          visited++;
          lines.push(indent + 'text "' + ownText + '"');
        }
      }

      if (__pChildren(el).length > 0) {
        walk(el, childDepth, shadowDepth, framePath, frameChain, offsetX, offsetY);
      }
    }
  };

  const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
  const docEl = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
  walk(body || docEl, 1, 0, [], [], 0, 0);

  for (const rec of refs.values()) {
    rec.expectedCount = sigCounts.get(rec.baseSig) || 1;
    if (rec.compatScopeKey) {
      rec.expectedCompatibleCount = compatScopeCounts.get(rec.compatScopeKey) || 1;
    }
  }

  globalThis[SLOT.nextRefKey] = nextRefId;
  globalThis[SLOT.key] = {
    snapshotId: SNAPSHOT_ID,
    url: location.href,
    refs,
    sigCounts,
  };

  // Passive WebMCP inspection of native document.modelContext / navigator.modelContext (zero writes/globals).
  try {
    const mc =
      (typeof document !== "undefined" && "modelContext" in document ? document.modelContext : null) ||
      (typeof navigator !== "undefined" && "modelContext" in navigator ? navigator.modelContext : null);
    if (mc && typeof mc === "object") {
      let rawTools = [];
      if (typeof mc.getTools === "function") {
        const list = mc.getTools();
        if (Array.isArray(list)) rawTools = list;
      } else if (Array.isArray(mc.tools)) {
        rawTools = mc.tools;
      } else if (mc.tools && typeof mc.tools.values === "function") {
        rawTools = Array.from(mc.tools.values());
      }
      for (let i = 0; i < rawTools.length; i++) {
        const t = rawTools[i];
        if (!t || typeof t !== "object" || typeof t.name !== "string" || !t.name.trim()) continue;
        const tName = __pClean(t.name, 120);
        if (!tName || seenToolNames.has(tName)) continue;
        seenToolNames.add(tName);
        const schema =
          t.inputSchema && typeof t.inputSchema === "object"
            ? t.inputSchema
            : { type: "object", properties: {} };
        webMcpTools.push({
          name: tName,
          description: typeof t.description === "string" ? __pClean(t.description, 240) : "",
          inputSchema: schema,
          source: "model_context",
          ...(t.annotations && typeof t.annotations.readOnlyHint === "boolean"
            ? { readOnlyHint: t.annotations.readOnlyHint }
            : {}),
        });
      }
    }
  } catch {}

  return {
    url: location.href,
    title,
    lines,
    nodes,
    nodeCount: visited,
    interactiveCount,
    webMcpTools,
    ...(crossOriginFrames.length > 0 ? { crossOriginFrames } : {}),
  };
})()`;
}
