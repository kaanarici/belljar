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
      if (tag === "IFRAME") {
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
    // A row-bound ref rebinds only within its own row, never by DOM position among re-sorted or rebuilt rows.
    if (rec.rowContext) {
      matches = matches.filter((m) => __pRowContext(m.el) === rec.rowContext);
      if (matches.length !== 1) {
        return {
          ok: false,
          reason: matches.length === 0 ? "node_detached" : "ambiguous_ref",
          detail:
            "Node for " + target + " (" + rec.signature + ") has " + matches.length + ' replacements in row "' + rec.rowContext + '"',
        };
      }
    }
    const expectedCount = usedCompatibleFallback || rec.rowContext ? 1 : rec.expectedCount;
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
    const replacement = matches[usedCompatibleFallback || rec.rowContext ? 0 : rec.nth];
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
