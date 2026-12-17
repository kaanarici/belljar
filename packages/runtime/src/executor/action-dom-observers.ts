// SPDX-License-Identifier: Apache-2.0

// Shared isolated-world layout/ambient state, causal mutation observer, and event-driven predicate waiter.
export const LAYOUT_STATE_HELPER = `
const ensureLayoutState = () => {
  const K = Symbol.for("belljar.isolated.layout");
  let s = globalThis[K];
  if (!s) {
    s = { rects: new WeakMap(), layoutMut: new WeakMap(), ambientMut: new WeakMap(), actionActive: false, obs: null };
    globalThis[K] = s;
  }
  if (!s.obs && typeof MutationObserver !== "undefined") {
    const root = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
    if (root) {
      const obs = new MutationObserver((records) => {
        const now = performance.now();
        for (let i = 0; i < records.length; i++) {
          const rec = records[i];
          const t = rec.target;
          if (rec.type === "attributes" && (rec.attributeName === "style" || rec.attributeName === "class")) {
            s.layoutMut.set(t, now);
          } else if (rec.type === "childList") {
            s.layoutMut.set(t, now);
            for (let j = 0; j < rec.addedNodes.length; j++) {
              if (rec.addedNodes[j].nodeType === 1) s.layoutMut.set(rec.addedNodes[j], now);
            }
          }
          if (!s.actionActive && t) {
            const elNode = t.nodeType === 3 ? t.parentNode : t;
            if (elNode) s.ambientMut.set(elNode, (s.ambientMut.get(elNode) || 0) + 1);
          }
        }
      });
      try {
        obs.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
        s.obs = obs;
      } catch {}
    }
  }
  return s;
};
`;

// Capture causal non-ambient mutations from before dispatch until post-state readback.
export const INSTALL_OBSERVER = `
  const observeAction = (el, target, expectedSnapshotId) => {
    const layout = ensureLayoutState();
    try {
      if (globalThis.__belljarActionObs?.observer) {
        globalThis.__belljarActionObs.observer.disconnect();
      }
    } catch {}

    const targetRoot = el ? __pRootNode(el) : document;
    const targetDoc = el ? __pOwnerDoc(el) || document : document;
    const obsState = {
      observer: null,
      totalMutations: 0,
      causalMutations: 0,
      mutTrack: new Map(),
      targetEl: el,
      target,
      expectedSnapshotId,
      targetRoot,
      targetDoc,
    };
    layout.actionActive = true;
    if (typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver((records) => {
        const now = performance.now();
        obsState.totalMutations += records.length || 1;
        for (let i = 0; i < records.length; i++) {
          const rec = records[i];
          const rawTarget = rec.target;
          const node = rawTarget && rawTarget.nodeType === 3 ? rawTarget.parentNode : rawTarget;
          if (!node || layout.ambientMut.has(node)) continue;
          obsState.causalMutations += 1;
          let tr = obsState.mutTrack.get(node);
          if (!tr) {
            tr = {
              firstAt: now,
              lastAt: now,
              distinctTicks: 1,
              touchedChildList: false,
              beforeText: null,
              beforeChildCount: 0,
              addedNodes: new Set(),
              removedNodes: new Set(),
              attrOld: new Map(),
              charOld: new Map(),
            };
            obsState.mutTrack.set(node, tr);
          } else {
            if (now - tr.lastAt >= 8) tr.distinctTicks += 1;
            tr.lastAt = now;
          }
          if (rec.type === "attributes" && rec.attributeName && !tr.attrOld.has(rec.attributeName)) {
            tr.attrOld.set(rec.attributeName, rec.oldValue);
          } else if (rec.type === "characterData" && !tr.charOld.has(rawTarget)) {
            tr.charOld.set(rawTarget, rec.oldValue);
          } else if (rec.type === "childList") {
            const addedLen = rec.addedNodes ? rec.addedNodes.length : 0;
            const removedLen = rec.removedNodes ? rec.removedNodes.length : 0;
            if (!tr.touchedChildList) {
              tr.touchedChildList = true;
              const curCount = node.childNodes ? node.childNodes.length : 0;
              tr.beforeChildCount = Math.max(0, curCount - addedLen + removedLen);
              if (curCount === addedLen) {
                let removedText = "";
                for (let j = 0; j < removedLen; j++) removedText += rec.removedNodes[j].textContent || "";
                tr.beforeText = removedText;
              }
            }
            for (let j = 0; j < addedLen; j++) {
              const n = rec.addedNodes[j];
              if (!tr.removedNodes.delete(n)) tr.addedNodes.add(n);
            }
            for (let j = 0; j < removedLen; j++) {
              const n = rec.removedNodes[j];
              if (!tr.addedNodes.delete(n)) tr.removedNodes.add(n);
            }
          }
        }
      });
      const cfg = {
        childList: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        characterData: true,
        characterDataOldValue: true,
      };
      try {
        const topRoot = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
        if (topRoot) obs.observe(topRoot, cfg);
      } catch {}
      if (targetRoot && targetRoot !== document) {
        try { obs.observe(targetRoot, cfg); } catch {}
      }
      if (targetDoc && targetDoc !== document) {
        try {
          const tdRoot = __belljarP.docElement ? __belljarP.docElement.call(targetDoc) : targetDoc.documentElement;
          if (tdRoot) obs.observe(tdRoot, cfg);
        } catch {}
      }
      obsState.observer = obs;
    }
    globalThis.__belljarActionObs = obsState;
    return obsState;
  };

  const hasPersistentCausalDomChange = (obsState) => {
    if (!obsState || !obsState.mutTrack || obsState.mutTrack.size === 0) return false;
    const layout = ensureLayoutState();
    for (const [node, tr] of obsState.mutTrack) {
      if (layout.ambientMut.has(node)) continue;
      if (tr.distinctTicks >= 3 && tr.lastAt - tr.firstAt >= 30) {
        layout.ambientMut.set(node, (layout.ambientMut.get(node) || 0) + tr.distinctTicks);
        continue;
      }
      if (!__pConnected(node)) return true;
      for (const [attr, oldVal] of tr.attrOld) {
        if (__pAttr(node, attr) !== oldVal) return true;
      }
      for (const [charNode, oldVal] of tr.charOld) {
        if (__pConnected(charNode) && charNode.nodeValue !== oldVal) return true;
      }
      if (tr.touchedChildList) {
        const curCount = node.childNodes ? node.childNodes.length : 0;
        if (tr.beforeText !== null) {
          if (__pText(node) !== tr.beforeText || curCount !== tr.beforeChildCount) return true;
        } else {
          if (curCount !== tr.beforeChildCount) return true;
          for (const n of tr.addedNodes) if (__pConnected(n)) return true;
          for (const n of tr.removedNodes) if (!__pConnected(n)) return true;
        }
      }
    }
    return false;
  };
`;

/** Event-driven in-page predicate waiter for `expect.textContains` / `expect.urlContains` (zero polling). */
export const WAIT_PREDICATE_OP = `(a) => {
    const urlContains = typeof a?.urlContains === "string" ? a.urlContains : "";
    const textContains = typeof a?.textContains === "string" ? a.textContains : "";
    const timeoutMs = Math.max(1, Number(a?.timeoutMs ?? 200));
    const check = () => {
      const url = location.href;
      if (urlContains && !url.includes(urlContains)) return false;
      if (textContains) {
        const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
        const text = body ? body.innerText || "" : "";
        if (!text.includes(textContains)) return false;
      }
      return true;
    };
    if (check()) return Promise.resolve({ matched: true, url: location.href });
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      let obs = null;
      const onRoute = () => { if (check()) finish(true); };
      const finish = (matched) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (obs) obs.disconnect();
        try {
          window.removeEventListener("hashchange", onRoute);
          window.removeEventListener("popstate", onRoute);
        } catch {}
        resolve({ matched, url: location.href });
      };
      try {
        window.addEventListener("hashchange", onRoute);
        window.addEventListener("popstate", onRoute);
      } catch {}
      if (typeof MutationObserver !== "undefined") {
        const root = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
        if (root) {
          obs = new MutationObserver(() => { if (check()) finish(true); });
          obs.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
        }
      }
      timer = setTimeout(() => finish(check()), timeoutMs);
    });
  }`;
