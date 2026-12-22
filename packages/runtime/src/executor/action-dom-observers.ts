// SPDX-License-Identifier: Apache-2.0

// Shared isolated-world layout/ambient state, causal mutation observer, and event-driven predicate waiter.
export const LAYOUT_STATE_HELPER = `
const ensureLayoutState = () => {
  const K = Symbol.for("belljar.isolated.layout");
  let s = globalThis[K];
  if (!s) {
    s = {
      rects: new WeakMap(),
      layoutMut: new WeakMap(),
      ambientMut: new WeakMap(),
      ambientResourcePaths: new Set(),
      ambientNavCount: 0,
      idleSinceTime: 0,
      actionActive: false,
      obs: null,
      navObs: false,
    };
    globalThis[K] = s;
  }
  if (!s.ambientResourcePaths) s.ambientResourcePaths = new Set();
  if (typeof s.ambientNavCount !== "number") s.ambientNavCount = 0;
  if (typeof s.idleSinceTime !== "number") s.idleSinceTime = 0;
  if (!s.navObs && typeof window !== "undefined" && typeof window.addEventListener === "function") {
    const onAmbientNav = () => {
      if (!s.actionActive) s.ambientNavCount += 1;
    };
    try {
      window.addEventListener("hashchange", onAmbientNav, true);
      window.addEventListener("popstate", onAmbientNav, true);
      s.navObs = true;
    } catch {}
  }
  if (!s.obs && typeof MutationObserver !== "undefined") {
    const root = __belljarP.docElement ? __belljarP.docElement.call(document) : document.documentElement;
    if (root) {
      const obs = new MutationObserver((records) => {
        const now = typeof performance !== "undefined" ? performance.now() : 0;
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

const collectAmbientResources = (layout) => {
  if (typeof performance === "undefined" || typeof performance.getEntriesByType !== "function") {
    return [...layout.ambientResourcePaths];
  }
  try {
    const navEntries = performance.getEntriesByType("navigation");
    const navEnd =
      navEntries && navEntries[0]
        ? Math.max(navEntries[0].loadEventEnd || 0, navEntries[0].domContentLoadedEventEnd || 0)
        : 0;
    const since = layout.idleSinceTime > 0 ? layout.idleSinceTime : 0;
    const entries = performance.getEntriesByType("resource");
    const seenCounts = new Map();
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (!e || (e.initiatorType !== "fetch" && e.initiatorType !== "xmlhttprequest")) continue;
      if (since > 0 && e.startTime < since) continue;
      let key = "";
      try {
        const u = new URL(e.name, location.href);
        key = u.origin.toLowerCase() + u.pathname;
      } catch {
        continue;
      }
      const nextCount = (seenCounts.get(key) || 0) + 1;
      seenCounts.set(key, nextCount);
      if (since > 0 || nextCount >= 2 || (navEnd > 0 && e.startTime >= navEnd + 5)) {
        if (layout.ambientResourcePaths.size < 128) layout.ambientResourcePaths.add(key);
      }
    }
  } catch {}
  return [...layout.ambientResourcePaths];
};
`;

/** Clears in-page ambient trackers after an external writer (driver/person) hands back control. */
export const RESET_PAGE_AMBIENT_EXPRESSION = `(() => {
  const K = Symbol.for("belljar.isolated.layout");
  const now = typeof performance !== "undefined" ? performance.now() : 0;
  const s = globalThis[K];
  if (s) {
    s.ambientMut = new WeakMap();
    s.ambientResourcePaths = new Set();
    s.ambientNavCount = 0;
    s.idleSinceTime = now;
  } else {
    globalThis[K] = {
      rects: new WeakMap(),
      layoutMut: new WeakMap(),
      ambientMut: new WeakMap(),
      ambientResourcePaths: new Set(),
      ambientNavCount: 0,
      idleSinceTime: now,
      actionActive: false,
      obs: null,
      navObs: false,
    };
  }
})()`;

/**
 * Judges our own mouse press inside the page, at the moment the page receives it: a list can move between the
 * target check and the press, and the press would land on whatever sits there now.
 *
 * - Only our press is judged, by where it lands. Anyone else's passes.
 * - Before the page has seen any of it, a press that lost its target is withheld whole: nothing was sent.
 * - After that only the final click can be withheld, when the row became another one, and the result is unknown.
 * - A row is the same row while most of the text that sets it apart from its neighbours is still there, so hover
 *   effects and clocks pass. A renamed button passes in such a row, or when the pointer arriving renamed it.
 */
const PRESS_GUARD = `
  const guardPress = (entry, rect, target, expectedSnapshotId) => {
    const HOVER_MS = 50;
    const stale = (detail) => ({ reason: "stale_snapshot", detail: "Target " + target + " " + detail });
    const textsOf = (root) =>
      __pRowTextNodes(root, []).map((node) => __pNodeValue(node).trim()).filter(Boolean);
    const describe = (el) => __pInferRole(el) + " " + __pLabelFor(el, 120);
    let label;
    let row;
    let marks;
    const remember = () => {
      label = describe(entry.el);
      row = __pRowContainer(entry.el);
      if (!row) return;
      const shared = new Set(textsOf(entry.el));
      for (const near of [row.previousElementSibling, row.nextElementSibling]) {
        if (near) for (const text of textsOf(near)) shared.add(text);
      }
      const own = textsOf(row);
      const apart = own.filter((text) => !shared.has(text));
      marks = apart.length > 0 ? apart : own;
    };
    const sameRow = () => {
      if (!row || marks.length === 0) return null;
      const now = new Set(textsOf(row));
      const size = (texts) => texts.reduce((sum, text) => sum + text.length, 0);
      return size(marks.filter((text) => now.has(text))) * 2 >= size(marks);
    };
    remember();

    let point = { x: rect.cx, y: rect.cy };
    const inset = { x: rect.cx - rect.localCx, y: rect.cy - rect.localCy };
    const isOurs = (ev) => {
      const inTop = ev.currentTarget === document;
      const x = inTop ? point.x : point.x - inset.x;
      const y = inTop ? point.y : point.y - inset.y;
      return Math.abs(ev.clientX - x) < 2 && Math.abs(ev.clientY - y) < 2;
    };

    let enteredAt = -Infinity;
    const lost = (ev) => {
      if (!__pConnected(entry.el)) {
        const again = __belljarResolvePinned(target, expectedSnapshotId);
        if (!again.ok) return { reason: again.reason, detail: again.detail };
        entry = again.entry;
        remember();
      }
      if (ev.currentTarget !== (__pOwnerDoc(entry.el) || document)) return stale("moved before the press");
      const hit = checkHit(entry, { localCx: ev.clientX, localCy: ev.clientY });
      if (hit) return { reason: hit.reason, detail: hit.detail };
      const same = sameRow();
      if (same === false) return stale("now belongs to another row");
      return same === null && describe(entry.el) !== label ? stale("changed before the press") : null;
    };

    const guard = {
      withheld: null,
      interrupted: null,
      state: "armed",
      aim: (x, y) => { point = { x, y }; },
      /** Handles one trusted event; true when it was kept from the page. */
      handle: (ev) => {
        if (ev.type === "pointerover") {
          if (guard.state === "armed" && ev.composedPath().includes(entry.el)) enteredAt = performance.now();
          return false;
        }
        if (!["pointerdown", "mousedown", "pointerup", "mouseup", "click"].includes(ev.type) || !isOurs(ev)) return false;
        if (ev.type === "pointerdown") {
          if (guard.state !== "armed") return false;
          guard.state = "down";
          guard.withheld = lost(ev);
        } else if (guard.state !== "down") {
          return false;
        } else if (ev.type === "click") {
          guard.state = "done";
          if (!guard.withheld && __pConnected(entry.el) && sameRow() === false) {
            guard.interrupted = stale("became another row during the press");
          }
        }
        if (!guard.withheld && !guard.interrupted) return false;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        return true;
      },
      /** The page changed: a name that changed as the pointer arrived is the hover state of the same button. */
      changed: () => {
        if (guard.state !== "armed" || !__pConnected(entry.el)) return;
        const now = describe(entry.el);
        if (now !== label && performance.now() - enteredAt <= HOVER_MS) label = now;
      },
      /** The page has reacted to a press it received; what it shows now is the row being pressed. */
      reacted: () => {
        if (guard.state === "down" && !guard.withheld && __pConnected(entry.el)) remember();
      },
    };
    return guard;
  };
`;

// Capture causal non-ambient mutations from before dispatch until post-state readback.
export const INSTALL_OBSERVER = `${PRESS_GUARD}
  const pressVerdict = (obsState) => {
    const press = obsState?.press;
    return {
      ...(press?.withheld ? { pressWithheld: press.withheld } : {}),
      ...(press?.interrupted ? { pressInterrupted: press.interrupted } : {}),
    };
  };

  const cleanupActionObs = (obsState) => {
    if (!obsState) return;
    try { if (obsState.observer) obsState.observer.disconnect(); } catch {}
    try { if (obsState.cleanupTurn) obsState.cleanupTurn(); } catch {}
  };

  const observeAction = (el, target, expectedSnapshotId, pressed) => {
    const layout = ensureLayoutState();
    cleanupActionObs(globalThis.__belljarActionObs);

    const targetRoot = el ? __pRootNode(el) : document;
    const targetDoc = el ? __pOwnerDoc(el) || document : document;
    const obsState = {
      observer: null,
      cleanupTurn: null,
      turnTimer: null,
      totalMutations: 0,
      causalMutations: 0,
      mutTrack: new Map(),
      targetEl: el,
      target,
      expectedSnapshotId,
      targetRoot,
      targetDoc,
      inInputTurn: false,
      turnSeq: 0,
      urlBeforeInput: typeof location !== "undefined" ? location.href : "",
      urlChangedInInputTurn: false,
      invalidEventFired: false,
      submitEventFired: false,
      press: pressed ? guardPress(pressed.entry, pressed.rect, target, expectedSnapshotId) : null,
    };

    const processRecords = (records, forceInputTurn) => {
      if (!records || records.length === 0) return;
      const now = typeof performance !== "undefined" ? performance.now() : 0;
      const fromTurn = Boolean(forceInputTurn || obsState.inInputTurn);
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
            fromInputTurn: fromTurn,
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
          if (fromTurn) tr.fromInputTurn = true;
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
    };

    const TURN_EVENTS = [
      ...(obsState.press ? ["pointerover"] : []),
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
      "keydown",
      "keyup",
      "input",
      "change",
      "submit",
      "invalid",
    ];
    const onInputEvent = (ev) => {
      if (!ev) return;
      if (ev.type === "submit") obsState.submitEventFired = true;
      if (!ev.isTrusted) return;
      if (obsState.press?.handle(ev) || ev.type === "pointerover") return;
      if (ev.type === "invalid") obsState.invalidEventFired = true;
      if (!obsState.inInputTurn) {
        obsState.urlBeforeInput = typeof location !== "undefined" ? location.href : obsState.urlBeforeInput;
      }
      obsState.inInputTurn = true;
      const seq = ++obsState.turnSeq;
      if (obsState.turnTimer !== null) {
        try { clearTimeout(obsState.turnTimer); } catch {}
        obsState.turnTimer = null;
      }
      const closeTurn = () => {
        obsState.turnTimer = null;
        if (obsState.turnSeq !== seq) return;
        try {
          if (obsState.observer && typeof obsState.observer.takeRecords === "function") {
            const pending = obsState.observer.takeRecords();
            if (pending.length > 0) processRecords(pending, true);
          }
        } catch {}
        if (typeof location !== "undefined" && location.href !== obsState.urlBeforeInput) {
          obsState.urlChangedInInputTurn = true;
        }
        obsState.inInputTurn = false;
        obsState.press?.reacted();
      };
      if (typeof setTimeout === "function") {
        obsState.turnTimer = setTimeout(closeTurn, 0);
      } else {
        Promise.resolve().then(closeTurn);
      }
    };
    const eventTargets = [];
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      eventTargets.push(document);
    }
    if (targetDoc && targetDoc !== document && typeof targetDoc.addEventListener === "function") {
      eventTargets.push(targetDoc);
    }
    for (let i = 0; i < eventTargets.length; i++) {
      const et = eventTargets[i];
      for (let j = 0; j < TURN_EVENTS.length; j++) {
        try { et.addEventListener(TURN_EVENTS[j], onInputEvent, true); } catch {}
      }
    }
    obsState.cleanupTurn = () => {
      if (obsState.turnTimer !== null) {
        try { clearTimeout(obsState.turnTimer); } catch {}
        obsState.turnTimer = null;
      }
      for (let i = 0; i < eventTargets.length; i++) {
        const et = eventTargets[i];
        for (let j = 0; j < TURN_EVENTS.length; j++) {
          try { et.removeEventListener(TURN_EVENTS[j], onInputEvent, true); } catch {}
        }
      }
    };

    layout.actionActive = true;
    if (typeof MutationObserver !== "undefined") {
      const obs = new MutationObserver((records) => {
        if (obsState.inInputTurn) obsState.press?.reacted();
        else obsState.press?.changed();
        processRecords(records, false);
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
      if (tr.fromInputTurn === false) continue;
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

  const inspectTargetActivation = (el) => {
    const INLINE_ATTRS = [
      "onclick", "ondblclick", "onauxclick", "onmousedown", "onmouseup",
      "onpointerdown", "onpointerup", "ontouchstart", "ontouchend",
      "onsubmit", "onchange", "oninput", "onfocus", "onfocusin", "onkeydown", "onkeyup",
    ];
    const NATIVE_INPUT_TYPES = new Set([
      "reset", "checkbox", "radio", "file", "range", "color",
      "date", "datetime-local", "month", "time", "week",
    ]);
    const parentOf = (n) => {
      const p = __belljarP.parentNode ? __belljarP.parentNode.call(n) : n.parentNode;
      if (p) return p;
      if (typeof ShadowRoot !== "undefined" && n instanceof ShadowRoot) {
        return __belljarP.shadowHost ? __belljarP.shadowHost.call(n) : n.host;
      }
      return null;
    };
    const hasFormAncestor = (n) => {
      for (let f = n, d = 0; f && d < 32; d++, f = parentOf(f)) {
        if (__pTag(f) === "FORM") return true;
      }
      return false;
    };
    let targetHasInlineHandler = false;
    let targetHasNativeAction = false;
    let targetIsAnchorLink = false;
    let targetIsFormSubmit = false;
    for (let cur = el, depth = 0; cur && depth < 32; depth++, cur = parentOf(cur)) {
      if (cur.nodeType !== 1) continue;
      if (!targetHasInlineHandler) {
        for (let i = 0; i < INLINE_ATTRS.length; i++) {
          if (__pAttr(cur, INLINE_ATTRS[i]) !== null) { targetHasInlineHandler = true; break; }
        }
      }
      const ctag = __pTag(cur);
      if ((ctag === "A" || ctag === "AREA") && __pAttr(cur, "href") !== null) {
        targetIsAnchorLink = true;
        targetHasNativeAction = true;
      } else if (ctag === "BUTTON") {
        const btype = (__pAttr(cur, "type") || "submit").toLowerCase();
        if ((btype === "submit" || btype === "reset") && (__pAttr(cur, "form") !== null || hasFormAncestor(cur))) {
          targetHasNativeAction = true;
          if (btype === "submit") targetIsFormSubmit = true;
        }
      } else if (ctag === "INPUT") {
        const itype = (__pAttr(cur, "type") || "text").toLowerCase();
        if (itype === "submit" || itype === "image") { targetHasNativeAction = true; targetIsFormSubmit = true; }
        else if (NATIVE_INPUT_TYPES.has(itype)) targetHasNativeAction = true;
      } else if (
        ctag === "LABEL" || ctag === "SUMMARY" || ctag === "SELECT" || ctag === "OPTION" ||
        __pAttr(cur, "contenteditable") === "true"
      ) {
        targetHasNativeAction = true;
      }
    }
    return { targetHasInlineHandler, targetHasNativeAction, targetIsAnchorLink, targetIsFormSubmit };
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
        const has = (win) => {
          try {
            const doc = win.document;
            const body = doc ? (__belljarP.docBody ? __belljarP.docBody.call(doc) : doc.body) : null;
            if (body && (body.innerText || "").includes(textContains)) return true;
            for (let i = 0; i < win.frames.length; i++) {
              if (has(win.frames[i])) return true;
            }
          } catch {}
          return false;
        };
        if (!has(window)) return false;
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
