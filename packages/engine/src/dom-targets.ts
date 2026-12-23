// SPDX-License-Identifier: Apache-2.0
/** `__belljarWalkVisible` visits every visible element (open shadow roots, same-origin iframes) in document order. */
export const DOM_TARGETS = `const __belljarWalkVisible = (visit) => {
  const walk = (root, frameChain) => {
    if (!root) return;
    const children = __pChildren(root);
    for (let i = 0; i < children.length; i++) {
      const el = children[i];
      if (!el) continue;
      const tag = __pTag(el);
      if (__BELLJAR_SKIP_TAGS.has(tag) || !__pVisible(el)) continue;
      if (tag === "IFRAME" || tag === "FRAME") {
        const doc = __pIframeDoc(el);
        const body = doc ? (__belljarP.docBody ? __belljarP.docBody.call(doc) : doc.body) : null;
        if (body) walk(body, frameChain.concat(el));
        continue;
      }
      const descend = visit(el, frameChain) !== false;
      const sr = __pShadow(el);
      if (sr) walk(sr, frameChain);
      if (descend && __pChildren(el).length > 0) walk(el, frameChain);
    }
  };
  const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
  const docEl = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
  walk(body || docEl, []);
};

const __belljarCollectInteractiveByBaseSig = (targetBaseSig) => {
  const matches = [];
  __belljarWalkVisible((el, frameChain) => {
    const role = __pInferRole(el);
    if (!__pIsInteractive(el, role)) return true;
    if (role + "::" + __pLabelFor(el) === targetBaseSig) matches.push({ el, frameChain });
    return false;
  });
  return matches;
};

/** Where a frame element's document begins, inside its border and padding. */
const __pFrameOrigin = (frameEl) => {
  const { left, top } = __pRect(frameEl);
  const style = __pStyle(frameEl);
  const px = (name) => Number.parseFloat(style?.[name]) || 0;
  return { x: left + px("borderLeftWidth") + px("paddingLeft"), y: top + px("borderTopWidth") + px("paddingTop") };
};

const __belljarViewportRect = (entry) => {
  const r = __pRect(entry.el);
  let ox = 0;
  let oy = 0;
  for (let i = 0; i < entry.frameChain.length; i++) {
    const { x, y } = __pFrameOrigin(entry.frameChain[i]);
    ox += x;
    oy += y;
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

const __BELLJAR_COMPATIBLE_INPUT_ROLES = new Set(["searchbox", "textbox", "combobox"]);

const __pSameFrameChain = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const __pFormsIn = (root) => {
  try {
    if (root instanceof Document && __belljarP.docQuerySelectorAll) {
      return Array.from(__belljarP.docQuerySelectorAll.call(root, "form"));
    } else if (typeof ShadowRoot !== "undefined" && root instanceof ShadowRoot && __belljarP.shadowQuerySelectorAll) {
      return Array.from(__belljarP.shadowQuerySelectorAll.call(root, "form"));
    } else if (root && typeof root.querySelectorAll === "function") {
      return Array.from(root.querySelectorAll("form"));
    }
  } catch {}
  return [];
};
/** Index of formEl among its root's forms; formIndexCache (WeakMap root -> Map form -> index) scans a root once. */
const __pFormIndex = (root, formEl, formIndexCache) => {
  if (!formIndexCache || !root || typeof root !== "object") return __pFormsIn(root).indexOf(formEl);
  let index = formIndexCache.get(root);
  if (!index) {
    index = new Map();
    const forms = __pFormsIn(root);
    for (let i = 0; i < forms.length; i++) if (!index.has(forms[i])) index.set(forms[i], i);
    formIndexCache.set(root, index);
  }
  return index.has(formEl) ? index.get(formEl) : -1;
};

const __pFormScope = (el, formIndexCache) => {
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
  const formIndex = __pFormIndex(__pRootNode(formEl), formEl, formIndexCache);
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
  __belljarWalkVisible((el, frameChain) => {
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
  });
  return { scopedMatches, outOfScopeMatches };
};

// A pinned node relabelled or re-roled in place (e.g. "Confirm order" became "Cancel order") is no longer what
// the snapshot showed. Compatible input-role swaps keep their exact name; contenteditable text and names that
// were empty at snapshot time are allowed to change because typing or late labelling mutates them.
const __pPinnedRelabel = (rec) => {
  const liveRole = __pInferRole(rec.el);
  const liveName = __pLabelFor(rec.el, rec.nameMax || 120);
  const roleOk =
    liveRole === rec.role ||
    (__BELLJAR_COMPATIBLE_INPUT_ROLES.has(liveRole) && __BELLJAR_COMPATIBLE_INPUT_ROLES.has(rec.role) && liveName === rec.name);
  if (!roleOk) return "role " + rec.role + " became " + liveRole;
  if (!rec.name || liveName === rec.name || __pAttr(rec.el, "contenteditable") === "true") return null;
  return 'name "' + rec.name + '" became "' + liveName + '"';
};

const __belljarResolvePinned = (given, expectedSnapshotId, scope) => {
  const isNamed = /^@n\\d+$/.test(given);
  const target = isNamed ? given.replace("@n", "@e") : given;
  const slot = __belljarSnapshotSlot(isNamed ? "named" : scope);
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
        detail: "There is no " + target + " in the current snapshot (" + state.snapshotId + ")",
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
      const relabel = __pPinnedRelabel(rec);
      if (relabel) {
        return { ok: false, reason: "stale_snapshot", detail: "Node for " + target + " changed in place: " + relabel };
      }
      // Index-keyed or virtualized lists recycle the same node for another row: the row, not the node, is the target.
      if (rec.rowContext && __pRowContext(rec.el) !== rec.rowContext) {
        return {
          ok: false,
          reason: "stale_snapshot",
          detail: "Row for " + target + ' changed in place: "' + rec.rowContext + '" became "' + __pRowContext(rec.el) + '"',
        };
      }
      return {
        ok: true,
        entry: { el: rec.el, frameChain: rec.frameChain, pinnedRect: rec.rect || null },
        rerenderSurvived: false,
      };
    }
    // Re-render survival: look up by role and name, then require a provably unique replacement.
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
    // Rebind only to a node that is provably the same one: never by DOM position among look-alikes.
    let replacement = usedCompatibleFallback ? matches[0] : null;
    if (!replacement) {
      const rowMatches = rec.rowContext ? matches.filter((m) => __pRowContext(m.el) === rec.rowContext) : [];
      if (rec.expectedCount === 1 && matches.length === 1 && (!rec.rowContext || rowMatches.length === 1)) {
        replacement = matches[0];
      } else if (rec.rowContext && rec.expectedRowSigCount === 1 && rowMatches.length === 1) {
        replacement = rowMatches[0];
      } else {
        return {
          ok: false,
          reason: matches.length > 0 ? "ambiguous_ref" : "node_detached",
          detail:
            "No unique replacement for " + target + " (" + rec.signature + "): " + matches.length +
            " of " + rec.expectedCount + " look-alikes, " + rowMatches.length + " in its row of " +
            (rec.expectedRowSigCount || 0),
        };
      }
    }
    if (!replacement || !__pConnected(replacement.el)) {
      return { ok: false, reason: "node_detached", detail: "Replacement node for " + target + " is detached" };
    }
    rec.el = replacement.el;
    rec.frameChain = replacement.frameChain;
    rec.rect = null;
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

  try {
    document.createDocumentFragment().querySelector(target);
  } catch {
    return { ok: false, reason: "target_not_found", detail: "Not a CSS selector: " + target, isFinal: true };
  }
  const searchRoot = (root, frameChain) => {
    if (!root) return null;
    try {
      let direct = null;
      if (root?.nodeType === 9 && __belljarP.docQuerySelector) {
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
    const owner = root?.nodeType === 9 ? root : __pOwnerDoc(root) || document;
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
      if (__pTag(node) === "IFRAME" || __pTag(node) === "FRAME") {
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
    return { ok: false, reason: "target_not_found", detail: "Nothing on the page matches the CSS selector " + target };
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
        root?.nodeType === 9 && __belljarP.docQuerySelectorAll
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
      if (__pTag(node) === "IFRAME" || __pTag(node) === "FRAME") collect(__pIframeDoc(node));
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
    const body = root?.nodeType === 9 ? (__belljarP.docBody ? __belljarP.docBody.call(root) : root.body) : null;
    let txt = "";
    try {
      txt = body ? (__belljarP.innerText ? __belljarP.innerText.call(body) : body.innerText) || "" : __pText(root);
    } catch {}
    if (String(txt).toLowerCase().includes(lower)) return true;
    const walker = __pTreeWalker(root);
    let node = walker.nextNode();
    while (node) {
      if (check(__pShadow(node))) return true;
      if ((__pTag(node) === "IFRAME" || __pTag(node) === "FRAME") && check(__pIframeDoc(node))) return true;
      node = walker.nextNode();
    }
    return false;
  };
  return check(document);
};
`;
