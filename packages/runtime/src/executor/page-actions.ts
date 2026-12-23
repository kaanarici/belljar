// SPDX-License-Identifier: Apache-2.0
// What actions run inside the page: finding a target, watching what an input does, and the input that is not sent
// as mouse or keys.
import { DOM, type PageModule } from "@belljar/engine/internal";

const ACTIVE_ELEMENT = `
const __belljarActive = () => {
    let active = __belljarP.docActiveElement ? __belljarP.docActiveElement.call(document) : document.activeElement;
    let depth = 0;
    while (active && depth < 10) {
      depth++;
      const sr = __pShadow(active);
      if (sr) {
        const inner = __belljarP.shadowActiveElement ? __belljarP.shadowActiveElement.call(sr) : sr.activeElement;
        if (inner && inner !== active) { active = inner; continue; }
      }
      if (__pTag(active) === "IFRAME" || __pTag(active) === "FRAME") {
        const doc = __pIframeDoc(active);
        const inner = doc ? (__belljarP.docActiveElement ? __belljarP.docActiveElement.call(doc) : doc.activeElement) : null;
        if (inner && inner !== active) { active = inner; continue; }
      }
      break;
    }
    return active;
};
const __belljarActiveDesc = () => {
  try {
    const active = __belljarActive();
    if (!active) return "";
    const tag = __pTag(active);
    const id = __pId(active);
    const name = __pAttr(active, "name") || "";
    const sym = active[__belljarP.refSymbol]?.ref || "";
    return tag + "#" + id + "@" + name + ":" + sym;
  } catch {
    return "";
  }
};

const __belljarDomDigest = (extraRoot) => {
  try {
    const body = __belljarP.docBody ? __belljarP.docBody.call(document) : document.body;
    const baseText = body ? __pText(body) : "";
    const baseCount = document.querySelectorAll ? document.querySelectorAll("*").length : 0;
    let extra = "";
    if (extraRoot && extraRoot !== document) {
      const eText = extraRoot.body ? __pText(extraRoot.body) : __pText(extraRoot);
      const eCount = extraRoot.querySelectorAll ? extraRoot.querySelectorAll("*").length : 0;
      extra = "|" + eCount + ":" + eText.length + ":" + eText.slice(0, 120) + ":" + eText.slice(-120);
    }
    return baseCount + ":" + baseText.length + ":" + baseText.slice(0, 120) + ":" + baseText.slice(-120) + extra;
  } catch {
    return "";
  }
};
`;

// What the page does while nobody acts on it. None of that may count as the doing of a later step.
const LAYOUT_STATE = `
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
      lateUntil: 0,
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
      if (!s.actionActive && performance.now() >= s.lateUntil) s.ambientNavCount += 1;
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
          if (!s.actionActive && now >= s.lateUntil && t) {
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

/**
 * Keeps our own press from the page once its target has lost its place: a list can move, or be drawn again, between
 * the check of the target and the press, which would then land on whatever is there now. Only on proof. Either the
 * target's row has another place in its list and the press lands on a control of another entry that leads elsewhere,
 * or the row now shows something else while another row shows what it said.
 */
const PRESS_GUARD = `
  const PRESS_EVENTS = [
    "pointerdown", "mousedown", "pointerup", "mouseup", "click", "dblclick", "auxclick", "contextmenu",
  ];
  // What a page may act on. Until then the target can still lose its place.
  const ACTED_ON = ["pointerdown", "click", "auxclick", "contextmenu"];
  const guardPress = (entry, rect, presses) => {
    const NEAR = 10;
    // The rows around a row, each as the set of its texts, field values and image addresses.
    const readRows = (row) => {
      const rows = [row];
      for (let n = row.previousElementSibling, i = 0; n && i < NEAR; i++, n = n.previousElementSibling) rows.unshift(n);
      const at = rows.length - 1;
      for (let n = row.nextElementSibling, i = 0; n && i < NEAR; i++, n = n.nextElementSibling) rows.push(n);
      const texts = rows.map((one) => {
        const found = __pRowTextNodes(one, []).map((node) => __pNodeValue(node).trim());
        for (const img of one.querySelectorAll("img")) found.push(__pAttr(img, "src") || "");
        for (const field of one.querySelectorAll("input:not([type=password]),textarea")) found.push(__pVal(field));
        return new Set(found.filter(Boolean));
      });
      return { own: texts[at], others: texts.filter((_, i) => i !== at) };
    };
    const address = entry.el.closest("a[href]")?.href;
    // Says why a press is not for this row. The page may have put another one there, found on the way of the event.
    const guardRow = (row, find) => {
      const before = readRows(row);
      const unique = [...before.own].filter((text) => !before.others.some((other) => other.has(text)));
      const list = row.parentNode;
      const placeOf = (el) => Array.prototype.indexOf.call(list.children, el);
      const place = placeOf(row);
      const landsInAnother = (path) => {
        if (row.parentNode !== list || placeOf(row) === place) return false;
        const at = path.findIndex((node) => node.parentNode === list);
        if (at < 0 || path[at] === row) return false;
        const control =
          row === entry.el
            ? path[at]
            : path.slice(0, at + 1).find((n) => n.nodeType === 1 && __pIsInteractive(n, __pInferRole(n)));
        return Boolean(control) && (!address || control.closest("a[href]")?.href !== address);
      };
      // A number or a time may well move on to the next row, so it proves nothing.
      const showsAnother = (path) => {
        // Where the list was built anew, the row that is there now is another one.
        const there = unique.length && (__pConnected(row) ? row : find(path));
        if (!there) return false;
        const now = readRows(there);
        return (
          !unique.some((text) => now.own.has(text)) &&
          unique.some((text) => /\\p{L}{2}/u.test(text) && now.others.some((other) => other.has(text)))
        );
      };
      return (path, isPress) => {
        if (isPress && landsInAnother(path)) return "another row is in its place";
        return showsAnother(path) ? "its place now shows another row" : "";
      };
    };
    const isRow = (el) => el.nodeType === 1 && (__pIsRow(el) || __pIsRepeatingCard(el, __pTag(el)));
    const around = __pRowContainer(entry.el);
    const guards = [
      ...(isRow(entry.el) ? [guardRow(entry.el, (path) => path.find(isRow))] : []),
      ...(around ? [guardRow(around, ([el]) => __pRowContainer(el))] : []),
    ];

    let aimedAt = { x: rect.cx, y: rect.cy };
    const isOurs = (ev) => {
      let { clientX: x, clientY: y } = ev;
      if (ev.currentTarget !== window) {
        // In a frame, which may have moved since.
        const box = __belljarViewportRect(entry);
        x += box.cx - box.localCx;
        y += box.cy - box.localCy;
      }
      return Math.abs(x - aimedAt.x) < 2 && Math.abs(y - aimedAt.y) < 2;
    };
    let isOwn = false;
    let heldBack = "";
    return {
      aim: (x, y) => { aimedAt = { x, y }; },
      heldBack: () => heldBack,
      handle: (ev) => {
        if (!ev.isTrusted || !isOurs(ev)) return;
        const isPress = ev.type === "pointerdown";
        // Somebody else may press there as well, but only later.
        if (isPress) isOwn = presses-- > 0;
        if (!isOwn) return;
        if (!heldBack && ACTED_ON.includes(ev.type)) {
          const path = ev.composedPath();
          for (const why of guards) heldBack ||= why(path, isPress);
        }
        if (!heldBack) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
      },
    };
  };
`;

// What a page has set in motion shows in the ids Chrome hands out for timers, frames and idle calls: they are
// numbered through for the whole window, whichever world asks.
const PENDING = `
  const nextIds = () => {
    const timer = setTimeout(() => {}, 0);
    clearTimeout(timer);
    const frame = requestAnimationFrame(() => {});
    cancelAnimationFrame(frame);
    const idle = requestIdleCallback(() => {});
    cancelIdleCallback(idle);
    return [timer, frame, idle];
  };
  const ownTimeout = (obsState, run, ms) => {
    obsState.ownTimers += 1;
    return setTimeout(run, ms);
  };
  // A spinner, or something other than the target and what is around it that begins to move.
  const isMoving = ({ targetEl: el, timelineAt }) =>
    document.getAnimations().some((one) => {
      if (one.playState !== "running" || (one.startTime !== null && one.startTime < timelineAt)) return false;
      const at = one.effect?.target;
      const isNear = el && at && (at === el || at.contains(el) || el.contains(at));
      return !isNear || one.effect.getComputedTiming().endTime === Infinity;
    });
  const hasPending = (obsState) => {
    const ids = nextIds();
    const before = obsState.ids;
    const isMore = ids[0] - before[0] !== obsState.ownTimers + 1 || ids[1] - before[1] !== 1 || ids[2] - before[2] !== 1;
    obsState.ids = ids;
    obsState.ownTimers = 0;
    // A frame of this process has timers of its own.
    return isMore || window.length > 0 || isMoving(obsState);
  };
`;

// Mutations from before the input until the state is read, apart from those the page makes by itself.
const OBSERVER = `
  const cleanupActionObs = (obsState) => {
    if (!obsState) return;
    try { if (obsState.observer) obsState.observer.disconnect(); } catch {}
    try { if (obsState.cleanupTurn) obsState.cleanupTurn(); } catch {}
  };

  const observeAction = (el, target, expectedSnapshotId, press) => {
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
      inputSpans: [],
      press,
      changedAt: 0,
      ownTimers: 0,
      ids: nextIds(),
      timelineAt: document.timeline?.currentTime ?? 0,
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
        obsState.changedAt = now;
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
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
      "dblclick",
      "auxclick",
      "contextmenu",
      "dragstart",
      "drop",
      "keydown",
      "keyup",
      "input",
      "change",
      "submit",
      "invalid",
    ];
    // When the page's handlers of each input event ran. A page does one thing at a time and a dialog stops it, so a
    // dialog within such a span was theirs. Every node on the way of the event notes the end once the page's own
    // listeners there are done, so that it counts even if one of them stops the event.
    const endMarks = [];
    const noteSpan = (ev) => {
      const span = [Date.now(), Date.now()];
      obsState.inputSpans.push(span);
      const mark = (seen) => { if (seen === ev) span[1] = Date.now(); };
      for (const node of ev.composedPath()) {
        node.addEventListener(ev.type, mark);
        endMarks.push([node, ev.type, mark]);
      }
    };
    const onInputEvent = (ev) => {
      if (!ev) return;
      if (ev.type === "submit") obsState.submitEventFired = true;
      if (!ev.isTrusted) return;
      if (ev.type === "invalid") obsState.invalidEventFired = true;
      noteSpan(ev);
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
      };
      if (typeof setTimeout === "function") {
        obsState.turnTimer = ownTimeout(obsState, closeTurn, 0);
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
    // On the window, before every listener the page has further in.
    const pressViews = press ? eventTargets.map((doc) => doc.defaultView).filter(Boolean) : [];
    for (const view of pressViews) for (const type of PRESS_EVENTS) view.addEventListener(type, press.handle, true);
    obsState.cleanupTurn = () => {
      for (const [node, type, mark] of endMarks.splice(0)) node.removeEventListener(type, mark);
      for (const view of pressViews) for (const type of PRESS_EVENTS) view.removeEventListener(type, press.handle, true);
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
      const obs = new MutationObserver((records) => processRecords(records, false));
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
      "onclick", "ondblclick", "onauxclick", "oncontextmenu", "onmousedown", "onmouseup",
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

// What is at a point, through shadow roots and frames of this origin.
const AT_POINT = `
  const describeEl = (node) => {
    if (!node) return "none";
    const t = __pTag(node).toLowerCase() || "node";
    const id = __pId(node);
    const cls = __pAttr(node, "class") || "";
    return t + (id ? "#" + id : "") + (cls ? "." + cls.trim().split(/\\s+/).slice(0, 2).join(".") : "");
  };
  const drillHit = (doc, x, y) => {
    if (!doc) return null;
    let hit = null;
    try {
      hit = __belljarP.docElementFromPoint ? __belljarP.docElementFromPoint.call(doc, x, y) : doc.elementFromPoint(x, y);
    } catch {
      return null;
    }
    let depth = 0;
    while (hit && depth < 12) {
      depth++;
      const sr = __pShadow(hit);
      if (!sr) break;
      let inner = null;
      try {
        inner = __belljarP.shadowElementFromPoint
          ? __belljarP.shadowElementFromPoint.call(sr, x, y)
          : (typeof sr.elementFromPoint === "function" ? sr.elementFromPoint(x, y) : null);
      } catch {
        break;
      }
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  const upFrom = (node) => __pUp(node) || (node.nodeType === 9 && node.defaultView?.frameElement) || null;
  const hitAt = (px, py) => {
    let [doc, x, y] = [document, px, py];
    const frameChain = [];
    for (;;) {
      const el = drillHit(doc, x, y);
      const inner = el && frameChain.length < 8 && /^I?FRAME$/.test(__pTag(el)) && __pIframeDoc(el);
      if (!inner) return el && { el, frameChain };
      const { x: left, y: top } = __pFrameOrigin(el);
      x -= left;
      y -= top;
      frameChain.push(el);
      doc = inner;
    }
  };
  // A frame of another site: what happens in it cannot be seen from here.
  const isOpaque = (el) => /^I?FRAME$/.test(__pTag(el)) && !__pIframeDoc(el);
  // As a person would call it: the control it belongs to, or else what it is and says.
  const nameHit = (el) => {
    for (let cur = el, i = 0; cur && i < 6; cur = upFrom(cur), i++) {
      if (cur.nodeType !== 1) continue;
      const role = __pInferRole(cur);
      const label = __pIsInteractive(cur, role) && __pLabelFor(cur, 60);
      if (label) return role + " " + JSON.stringify(label);
    }
    const words = /^(HTML|BODY)$/.test(__pTag(el)) ? "" : __pClean(__pText(el), 60);
    return describeEl(el) + (words ? " " + JSON.stringify(words) : "");
  };
`;

// What a person sees of a place on the page, to tell whether a drag has changed it. A library leaves styles and
// announcements behind even when it put everything back, so those count for nothing.
const LOOKS = `
  const UNSEEN = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|META|LINK|HEAD)$/;
  const SILENT = /^(status|alert|log|tooltip)$/;
  const STATES = ["aria-valuenow", "aria-valuetext", "aria-checked", "aria-selected", "aria-pressed", "aria-expanded"];
  const MAX_SEEN = 4000;
  // Where it is in what is around it, so that neither scrolling nor a banner above moves it.
  const placeIn = (el, around) => {
    const parent = around?.nodeType === 1 ? around : null;
    const [own, from] = [__pRect(el), parent ? __pRect(parent) : { left: 0, top: 0 }];
    const scrolled = parent ? [parent.scrollLeft, parent.scrollTop] : [0, 0];
    return [own.left - from.left + scrolled[0], own.top - from.top + scrolled[1]];
  };
  // Nothing for an element that only holds others.
  const wordsOf = (el) => {
    const said = [__pAttr(el, "src"), __pAttr(el, "alt")];
    for (const node of __pChildNodes(el)) if (node.nodeType === 3) said.push(node.nodeValue.trim());
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(__pTag(el))) said.push("=" + __pVal(el) + __pChecked(el));
    // What it was drawn to, such as a pane or a picture.
    said.push(el.style?.width, el.style?.height, el.style?.flexBasis);
    for (const name of STATES) if (__pHasAttr(el, name)) said.push(name + "=" + __pAttr(el, name));
    const words = said.filter(Boolean).join(" ");
    return words && __pTag(el) + " " + words;
  };
  const isSilent = (el) => {
    const live = __pAttr(el, "aria-live");
    return UNSEEN.test(__pTag(el)) || (live && live !== "off") || SILENT.test(__pAttr(el, "role") || "");
  };
  const paintOf = (canvas) => {
    try {
      const { width, height } = canvas;
      const copy = new OffscreenCanvas(width, height).getContext("2d", { willReadFrequently: true });
      copy.drawImage(canvas, 0, 0);
      let sum = 0;
      for (const pixel of new Uint32Array(copy.getImageData(0, 0, width, height).data.buffer)) {
        sum = Math.imul(sum ^ pixel, 0x01000193);
        sum ^= sum >>> 15;
      }
      return sum;
    } catch {
      // A picture from another site is in it, or it is empty.
      return null;
    }
  };
  const lookAt = (board) => {
    const seen = new Map();
    const hidden = new Set();
    const canvases = [];
    const walk = (el, parent) => {
      if (!el || seen.size + hidden.size >= MAX_SEEN || isSilent(el)) return;
      const place = placeIn(el, parent);
      const { width, height } = __pRect(el);
      const isShown = width > 0 && height > 0 && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      if (isShown) seen.set(el, { place, parent, words: wordsOf(el) });
      else hidden.add(el);
      if (__pTag(el) === "CANVAS" && canvases.length < 4) canvases.push(el);
      for (const child of __pChildren(el)) walk(child, el);
      const root = __pShadow(el);
      if (root) for (const child of __pChildren(root)) walk(child, el);
      const doc = /^I?FRAME$/.test(__pTag(el)) ? __pIframeDoc(el) : null;
      if (doc) walk(doc.body, null);
    };
    walk(board, __pUp(board));
    return { seen, hidden, paint: new Map(canvases.map((canvas) => [canvas, paintOf(canvas)])) };
  };
  const isElsewhere = (a, b, most) => a.some((at, i) => Math.abs(at - b[i]) > most);
  // The smallest part of the page that has both in it, with what lies on top of or under a canvas.
  const boardOf = (el, other) => {
    const around = new Set();
    for (let cur = el; cur; cur = upFrom(cur)) around.add(cur);
    let board = other;
    while (board && !around.has(board)) board = upFrom(board);
    board = board && board.nodeType === 1 ? board : document.body;
    const isAlone = board === el || board === other || __pTag(board) === "CANVAS";
    return (isAlone && __pUp(board)?.nodeType === 1 && __pUp(board)) || board;
  };
  // The page itself has put it somewhere else. What the mouse over it does to a card leaves no such trace.
  const isMoved = (el, was, now, leastPx, { mutTrack }) =>
    was.parent !== now.parent ||
    (isElsewhere(was.place, now.place, leastPx) &&
      Boolean(mutTrack.get(el)?.attrOld.size || mutTrack.get(was.parent)?.touchedChildList));
  const isDifferent = ({ el: dragged, look, leastPx }, now, obsState) => {
    const { ambientMut } = ensureLayoutState();
    for (const [el, was] of look.seen) {
      const later = now.seen.get(el);
      if (ambientMut.has(el)) continue;
      if (later ? later.words !== was.words || isMoved(el, was, later, leastPx, obsState) : el === dragged && now.hidden.has(el))
        return true;
    }
    // Other elements may say the same, where a page draws itself anew. What only the mouse over it shows or hides
    // was there before and after.
    const said = (one, other) =>
      [...one.seen].flatMap(([el, { words }]) => (words && !other.hidden.has(el) ? [words] : [])).join("\\n");
    return ![...now.seen.keys()].some((el) => ambientMut.has(el)) && said(look, now) !== said(now, look);
  };
  // What a map or a chart moves is often not on the board but around it.
  const isTaken = ({ around, leastPx }, obsState) =>
    around.some(([el, was]) => {
      const parent = __pUp(el);
      return __pConnected(el) && isMoved(el, was, { parent, place: placeIn(el, was.parent) }, leastPx, obsState);
    });
  // It is gone from where it was, and another that says the same is somewhere else.
  const isRedrawn = ({ el, words, around: [[, { parent }]], look }, now) =>
    Boolean(words) && !__pConnected(el) && __pConnected(parent) &&
    [...now.seen].some(([one, at]) =>
      !look.seen.has(one) && !look.hidden.has(one) && at.parent !== parent && !parent.contains(one) && __pText(one) === words);
  // Something else on the page has changed, and nobody can tell whether that was the drop. Styles count for nothing.
  const isToldElsewhere = ({ mutTrack }) => {
    const { ambientMut } = ensureLayoutState();
    return [...mutTrack].some(([node, { addedNodes, removedNodes, charOld }]) => {
      if (ambientMut.has(node)) return false;
      for (let cur = node; cur; cur = __pUp(cur)) if (cur.nodeType === 1 && isSilent(cur)) return false;
      return (
        [...addedNodes].some((one) => __pConnected(one)) ||
        [...removedNodes].some((one) => !__pConnected(one)) ||
        [...charOld].some(([text, was]) => __pConnected(text) && text.nodeValue !== was)
      );
    });
  };
  const isRepainted = async (before, paintNow) => {
    const changed = [...before].filter(([canvas, paint]) => paint !== null && paintNow.get(canvas) !== paint);
    if (!changed.length) return false;
    // One that never stands still says nothing about the input.
    await new Promise((resolve) => setTimeout(resolve, 60));
    return changed.some(([canvas]) => __pConnected(canvas) && paintOf(canvas) === paintNow.get(canvas));
  };
`;

// Checks the hit in the element's own document and in every frame around it.
const HIT_TEST = `
    const checkHit = (entry, r2) => {
      const el = entry.el;
      const isSameOrDescendant = (ancestor, node) => {
        let cur = node;
        let guard = 0;
        while (cur && guard < 64) {
          guard++;
          if (cur === ancestor) return true;
          const parent = __belljarP.parentNode ? __belljarP.parentNode.call(cur) : cur.parentNode;
          if (parent) {
            cur = parent;
          } else if (typeof ShadowRoot !== "undefined" && cur instanceof ShadowRoot) {
            cur = __belljarP.shadowHost ? __belljarP.shadowHost.call(cur) : cur.host;
          } else {
            break;
          }
        }
        return false;
      };

      let px = r2.localCx;
      let py = r2.localCy;
      for (let fi = entry.frameChain.length - 1; fi >= 0; fi--) {
        const frameEl = entry.frameChain[fi];
        const { x, y } = __pFrameOrigin(frameEl);
        px += x;
        py += y;
        const frameDoc = __pOwnerDoc(frameEl) || document;
        const frameHit = drillHit(frameDoc, px, py);
        if (frameHit && !isSameOrDescendant(frameEl, frameHit)) {
          return { ok: false, reason: "target_occluded", detail: "Target iframe occluded by " + describeEl(frameHit) };
        }
      }

      const ownerDoc = __pOwnerDoc(el) || document;
      const hit = drillHit(ownerDoc, r2.localCx, r2.localCy);
      const hitLabelForTarget = hit && __pTag(hit) === "LABEL" && hit.control === el;
      if (!hit || (!isSameOrDescendant(el, hit) && !hitLabelForTarget)) {
        return { ok: false, reason: "target_occluded", detail: "Target occluded by " + describeEl(hit) };
      }
    };

    const hasRunningAnimation = (el) => {
      let cur = el;
      let depth = 0;
      while (cur && depth < 12) {
        depth++;
        if (typeof cur.getAnimations === "function") {
          try {
            const anims = cur.getAnimations();
            for (let i = 0; i < anims.length; i++) {
              if (anims[i] && anims[i].playState === "running") return true;
            }
          } catch {}
        }
        cur = cur.parentElement;
      }
      return false;
    };

    const recentlyMutated = (layout, el, windowMs) => {
      const now = performance.now();
      let cur = el;
      let depth = 0;
      while (cur && depth < 12) {
        depth++;
        const t = layout.layoutMut.get(cur);
        if (t !== undefined && now - t <= windowMs) return true;
        cur = cur.parentElement;
      }
      return false;
    };
`;

// Starts watching what an input does, and says how the page and its target are before.
const WATCH = `
  // All that is chosen, where several can be.
  const valueOf = (el) =>
    __pTag(el) === "SELECT" && el.multiple
      ? JSON.stringify([...el.selectedOptions].map((option) => option.value))
      : __pVal(el);
  const watch = (el, target = null, expectedSnapshotId = null, press = null) => {
    const layout = ensureLayoutState();
    if (!el) {
      const known = { ambientResourcePaths: collectAmbientResources(layout), ambientNavSeen: layout.ambientNavCount > 0 };
      observeAction(null);
      return {
        url: location.href, activeElementDesc: __belljarActiveDesc(), targetTag: "", targetType: "", targetRole: "",
        targetValue: "", targetChecked: false, targetEditable: false, targetIsCheckboxLike: false,
        targetIsPassword: false, ...known, domDigest: __belljarDomDigest(null),
      };
    }
    const tag = __pTag(el).toLowerCase();
    const ambientResourcePaths = collectAmbientResources(layout);
    const ambientNavSeen = layout.ambientNavCount > 0;
    const obsState = observeAction(el, target, expectedSnapshotId, press);
    const { targetRoot, targetDoc } = obsState;
    if (tag === "canvas") obsState.paint = new Map([[el, paintOf(el)]]);
    const targetRole = __pInferRole(el);
    const targetType = tag === "input" ? (__pAttr(el, "type") || "text").toLowerCase() : "";
    const targetIsCheckboxLike =
      targetRole === "checkbox" ||
      targetRole === "radio" ||
      targetRole === "switch" ||
      (tag === "input" && (targetType === "checkbox" || targetType === "radio"));
    const targetEditable =
      tag === "textarea" ||
      tag === "select" ||
      __pAttr(el, "contenteditable") === "true" ||
      (tag === "input" &&
        targetType !== "button" &&
        targetType !== "submit" &&
        targetType !== "reset" &&
        targetType !== "checkbox" &&
        targetType !== "radio");

    const { targetHasInlineHandler, targetHasNativeAction, targetIsAnchorLink, targetIsFormSubmit } =
      inspectTargetActivation(el);

    return {
      url: location.href,
      activeElementDesc: __belljarActiveDesc(),
      targetTag: tag,
      targetType,
      targetRole,
      targetValue: valueOf(el),
      targetChecked: __pChecked(el),
      targetEditable,
      targetIsCheckboxLike,
      targetIsPassword: tag === "input" && targetType === "password",
      targetHasInlineHandler,
      targetHasNativeAction,
      targetIsAnchorLink,
      targetIsFormSubmit,
      targetInSubframe: Boolean(targetDoc && targetDoc !== document),
      ambientResourcePaths,
      ambientNavSeen,
      domDigest: __belljarDomDigest(targetRoot !== document ? targetRoot : targetDoc),
    };
  };
`;

export const ACTIONS: PageModule = {
  name: "action",
  needs: [DOM],
  source: `(() => {
  const {
    __belljarP, __pTag, __pId, __pAttr, __pConnected, __pText, __pShadow, __pOwnerDoc, __pRootNode, __pRect,
    __pIframeDoc, __pVal, __pChecked, __pDisabled, __pStrictlyVisible, __pInferRole, __pIsInteractive, __pNodeValue,
    __pRowTextNodes, __pIsRow, __pIsRepeatingCard, __pRowContainer, __pFrameOrigin, __belljarViewportRect, __belljarResolvePinned,
    __belljarSnapshotSlot, snapshot, __pUp, __pLabelFor, __pClean, __pChildNodes, __pChildren, __pHasAttr,
  } = globalThis[Symbol.for("belljar.isolated.dom")];
  ${ACTIVE_ELEMENT}${LAYOUT_STATE}${PRESS_GUARD}${PENDING}${OBSERVER}${AT_POINT}${LOOKS}${HIT_TEST}${WATCH}
  return Object.freeze({
  // The ref the caller's own snapshot gave to an element that was looked up by name.
  ownRef: ({ ref }) => {
    const { key, refSymbol } = __belljarSnapshotSlot("owner");
    const known = globalThis[__belljarSnapshotSlot("named").key]?.refs.get(ref)?.el[refSymbol];
    return known && known.snapshotId === globalThis[key]?.snapshotId ? known.ref : null;
  },
  // Finds the target, waits until it holds still and can be hit, and starts watching what the input does.
  target: async (a) => {
    const { target, expectedSnapshotId, requireEnabled, requireHitTest, stabilityMs, presses, also, isDrop, stays } = a;
    const layout = ensureLayoutState();
    const resolved = __belljarResolvePinned(target, expectedSnapshotId);
    if (!resolved.ok) {
      const immediateRefusal =
        resolved.reason === "stale_snapshot" ||
        resolved.reason === "ambiguous_ref" ||
        resolved.reason === "node_detached" ||
        Boolean(resolved.isFinal);
      return { ok: false, reason: resolved.reason, detail: resolved.detail, immediateRefusal };
    }

    const entry = resolved.entry;
    const el = entry.el;
    const tag = __pTag(el).toLowerCase();

    if (!__pConnected(el)) {
      return { ok: false, reason: "node_detached", detail: "Target node is detached: " + target, immediateRefusal: /^@[en]/.test(target) };
    }
    if (requireEnabled && __pDisabled(el)) {
      return { ok: false, reason: "target_disabled", detail: "Target is disabled: " + target };
    }
    if (!__pStrictlyVisible(el)) {
      return { ok: false, reason: "target_invisible", detail: "Target is not visible: " + target };
    }

    try {
      if (stays) el.scrollIntoViewIfNeeded(true);
      else if (__belljarP.scrollIntoView) {
        __belljarP.scrollIntoView.call(el, { behavior: "instant", block: "center", inline: "center" });
      } else {
        el.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });
      }
    } catch {}

    const r1 = __belljarViewportRect(entry);
    if (r1.width <= 0 || r1.height <= 0) {
      return { ok: false, reason: "target_invisible", detail: "Target has zero bounding box: " + target };
    }

    // Evidence-gated stability (P19 Arm B2): skip the 32 ms two-sample wait when the node matches
    // its verified stationary rect within 1 px, has no running animations, was not recently mutated,
    // and was not just rebound across a rerender.
    const prevRect = layout.rects.get(el) || entry.pinnedRect || null;
    const rectMatchesPrev =
      prevRect !== null &&
      Math.abs(r1.x - prevRect.x) <= 1 &&
      Math.abs(r1.y - prevRect.y) <= 1 &&
      Math.abs(r1.width - prevRect.width) <= 1 &&
      Math.abs(r1.height - prevRect.height) <= 1;
    const needStabilityWait =
      stabilityMs > 0 &&
      !(rectMatchesPrev && !hasRunningAnimation(el) && !recentlyMutated(layout, el, 50) && !resolved.rerenderSurvived);

    let r2 = r1;
    if (needStabilityWait) {
      await new Promise((r) => setTimeout(r, stabilityMs));
      if (!__pConnected(el)) {
        return { ok: false, reason: "node_detached", detail: "Target detached during stability check: " + target };
      }
      if (requireEnabled && __pDisabled(el)) {
        return { ok: false, reason: "target_disabled", detail: "Target became disabled: " + target };
      }
      if (!__pStrictlyVisible(el)) {
        return { ok: false, reason: "target_invisible", detail: "Target became invisible: " + target };
      }
      r2 = __belljarViewportRect(entry);
      const stable =
        r2.width > 0 &&
        r2.height > 0 &&
        Math.abs(r1.x - r2.x) <= 1 &&
        Math.abs(r1.y - r2.y) <= 1 &&
        Math.abs(r1.width - r2.width) <= 1 &&
        Math.abs(r1.height - r2.height) <= 1;
      if (!stable) {
        return { ok: false, reason: "target_unstable", detail: "Target bounding rect moved across 32ms sample: " + target };
      }
    }
    if (requireHitTest) {
      const refusal = checkHit(entry, r2);
      if (refusal) return refusal;
    }

    layout.rects.set(el, { x: r2.x, y: r2.y, width: r2.width, height: r2.height });

    const own = { ok: true, rerenderSurvived: Boolean(resolved.rerenderSurvived), cx: r2.cx, cy: r2.cy, width: r2.width, height: r2.height };
    if (isDrop) {
      globalThis.__belljarDrop = entry;
      return own;
    }
    const press = presses ? guardPress(entry, r2, presses) : null;
    const pre = watch(el, target, expectedSnapshotId, press);
    const self = globalThis[Symbol.for("belljar.isolated.action")];
    const wanted = { target, snapshotId: expectedSnapshotId, phase: "prepare" };
    const done = also && (also === "focus" ? self.focus(wanted) : self.fill(wanted));
    return { ...own, done, pre };
  },
  // Says where in the window of this page the press will land.
  aimPress: ({ x, y }) => { globalThis.__belljarActionObs?.press?.aim(x, y); },
  // Starts watching for a step that names no element: at a point, where the focus is, or anywhere.
  observe: ({ at, isFocus, isPressed } = {}) => {
    const focused = isFocus && !at ? __belljarActive() : null;
    if (!at) return { ...watch(focused), isOpaque: Boolean(focused) && isOpaque(focused) };
    const hit = hitAt(at.x, at.y);
    if (!hit) {
      const window = innerWidth + "x" + innerHeight;
      const isOutside = at.x >= innerWidth || at.y >= innerHeight;
      const detail = "There is nothing at " + at.x + "," + at.y + (isOutside ? ": the window is " + window : "");
      return { refusal: { reason: "target_not_found", detail } };
    }
    const { el } = hit;
    const name = nameHit(el);
    for (let cur = el, i = 0; isPressed && cur && i < 6; cur = upFrom(cur), i++)
      if (cur.nodeType === 1 && __pDisabled(cur))
        return { refusal: { reason: "target_disabled", detail: name + " at " + at.x + "," + at.y + " is disabled" } };
    return { ...watch(el), hit: name, isOpaque: isOpaque(el) };
  },
  // Where a drag is to end. Found before it begins, since what is dragged will cover it.
  dropAt: ({ x, y }) => {
    const hit = hitAt(x, y);
    globalThis.__belljarDrop = hit;
    return hit && { hit: nameHit(hit.el), isOpaque: isOpaque(hit.el) };
  },
  dropBox: () => {
    const entry = globalThis.__belljarDrop;
    if (!entry || !__pConnected(entry.el)) return null;
    entry.el.scrollIntoViewIfNeeded(true);
    return __belljarViewportRect(entry);
  },
  // The page right before it is dragged, with the mouse over it already. Null if it is not under the mouse any more.
  beforeDrag: ({ distance, at }) => {
    const obsState = globalThis.__belljarActionObs;
    const el = obsState?.targetEl;
    if (!el) return { isCanvas: false };
    obsState.press?.aim(at.x, at.y);
    let under = hitAt(at.x, at.y)?.el;
    while (under && under !== el) under = upFrom(under);
    if (!under) return null;
    const drop = globalThis.__belljarDrop?.el;
    const board = boardOf(el, drop || el);
    const around = [];
    for (let cur = el, parent; cur?.nodeType === 1 && cur !== document.body; cur = parent) {
      parent = __pUp(cur);
      around.push([cur, { parent, place: placeIn(cur, parent) }]);
    }
    // A card may rise a little under the mouse. That is no move.
    const leastPx = Math.max(4, Math.min(8, distance / 3));
    const isLoading = document.readyState !== "complete";
    obsState.drag = { el, words: __pText(el), board, leastPx, around, isLoading, look: lookAt(board) };
    return { isCanvas: __pTag(el) === "CANVAS" };
  },
  // Until what was dropped has come to rest: libraries let it glide to its place, or back.
  rest: async ({ timeoutMs }) => {
    const { drag } = globalThis.__belljarActionObs || {};
    if (!drag) return false;
    const pause = () => new Promise((resolve) => setTimeout(resolve, 40));
    const isGliding = () =>
      drag.board.getAnimations?.({ subtree: true }).some((one) =>
        one.playState === "running" && one.effect?.getComputedTiming().endTime !== Infinity);
    let before = lookAt(drag.board);
    let calm = 0;
    for (const end = performance.now() + timeoutMs; calm < 3 && performance.now() < end; ) {
      await pause();
      const now = lookAt(drag.board);
      const isSame = now.seen.size === before.seen.size && [...now.seen].every(([el, { place, words }]) => {
        const was = before.seen.get(el);
        return was?.words === words && !isElsewhere(place, was.place, 0.5);
      });
      calm = isSame && !isGliding() ? calm + 1 : 0;
      before = now;
    }
    return calm >= 3;
  },
  // What the page looks like now. Ends the watch, unless asked to keep it while the target has not changed.
  settle: async ({ keep, before, focusCounts, lateMs = 0, snapshot: wanted }) => {
    const obsState = globalThis.__belljarActionObs || null;
    let disconnect = !keep;
    let totalMutations = 0;
    let causalMutations = 0;
    let persistentDomChanged = false;
    let urlChangedInInputTurn = false;
    let invalidEventFired = false;
    let submitEventFired = false;
    let targetConnected = false;
    let targetValue;
    let targetChecked;
    let extraRoot = null;
    let isArranged;
    const activeElementDesc = __belljarActiveDesc();
    if (obsState) {
      totalMutations = obsState.totalMutations || 0;
      causalMutations = obsState.causalMutations || 0;
      persistentDomChanged = hasPersistentCausalDomChange(obsState);
      urlChangedInInputTurn = Boolean(obsState.urlChangedInInputTurn);
      const { drag, paint } = obsState;
      if (drag && !keep) {
        const now = lookAt(drag.board);
        const isDrawn =
          isDifferent(drag, now, obsState) || (await isRepainted(drag.look.paint, now.paint));
        // While the page still loads, the rest of it changes by itself.
        isArranged = isTaken(drag, obsState) || isRedrawn(drag, now) || (isDrawn && !drag.isLoading);
        persistentDomChanged = isDrawn || isToldElsewhere(obsState);
      } else if (paint && !persistentDomChanged)
        persistentDomChanged = await isRepainted(paint, new Map([...paint.keys()].map((one) => [one, paintOf(one)])));
      invalidEventFired = Boolean(obsState.invalidEventFired);
      submitEventFired = Boolean(obsState.submitEventFired);
      let el = obsState.targetEl;
      if (el && !__pConnected(el) && obsState.target) {
        const postResolved = __belljarResolvePinned(obsState.target, obsState.expectedSnapshotId ?? null);
        if (postResolved.ok && postResolved.entry?.el) el = postResolved.entry.el;
      }
      if (el) {
        targetConnected = __pConnected(el);
        if (targetConnected) {
          const tag = __pTag(el).toLowerCase();
          if (tag === "input" || tag === "textarea" || tag === "select") targetValue = valueOf(el);
          const role = __pInferRole(el);
          if (role === "checkbox" || role === "radio" || role === "switch") targetChecked = __pChecked(el);
        }
      }
      extraRoot = obsState.targetRoot && obsState.targetRoot !== document ? obsState.targetRoot : obsState.targetDoc;
      if (!disconnect && before) {
        const cFlip =
          before.targetIsCheckboxLike && targetChecked !== undefined && targetChecked !== before.targetChecked;
        const vFlip = targetValue !== undefined && targetValue !== before.targetValue;
        const fFlip = focusCounts && Boolean(activeElementDesc && activeElementDesc !== before.activeElementDesc);
        if (cFlip || vFlip || fFlip) disconnect = true;
      }
      if (disconnect) {
        cleanupActionObs(obsState);
        globalThis.__belljarActionObs = null;
        const layout = ensureLayoutState();
        layout.actionActive = false;
        layout.idleSinceTime = layout.lateUntil = performance.now() + lateMs;
      }
    } else if (disconnect) {
      const layout = ensureLayoutState();
      layout.actionActive = false;
      layout.idleSinceTime = typeof performance !== "undefined" ? performance.now() : 0;
    }

    const started = performance.now();
    return {
      ...(wanted ? { snapshot: { raw: snapshot(wanted), ms: performance.now() - started } } : {}),
      url: location.href,
      title: document.title || "",
      activeElementDesc,
      targetConnected,
      ...(isArranged !== undefined ? { isArranged } : {}),
      ...(targetValue !== undefined ? { targetValue } : {}),
      ...(targetChecked !== undefined ? { targetChecked } : {}),
      totalMutations,
      causalMutations,
      persistentDomChanged,
      urlChangedInInputTurn,
      invalidEventFired,
      submitEventFired,
      heldBack: obsState?.press?.heldBack() || undefined,
      inputSpans: obsState?.inputSpans,
      domDigest: __belljarDomDigest(extraRoot && extraRoot !== document ? extraRoot : null),
      observerPresent: Boolean(obsState),
    };
  },
  // Whether the page has shown what the input did, and has nothing going that could still add to it.
  isOver: async ({ calmMs }) => {
    const obsState = globalThis.__belljarActionObs;
    if (!obsState || hasPending(obsState)) return false;
    // Nothing shows that a page waits for its database, so one that has any may. The first answer can come while one
    // is still being made, but then it is slow, and the next answer waits for that.
    const pause = () => new Promise((resolve) => ownTimeout(obsState, () => resolve(true), calmMs / 2));
    const hasDatabase = async () => {
      try { return (await indexedDB.databases()).length > 0; } catch { return false; }
    };
    const half = pause();
    if (await Promise.race([hasDatabase(), half])) return false;
    await half;
    await pause();
    if (await Promise.race([hasDatabase(), pause()])) return false;
    if (globalThis.__belljarActionObs !== obsState || hasPending(obsState)) return false;
    return performance.now() - obsState.changedAt >= calmMs / 2 && hasPersistentCausalDomChange(obsState);
  },
  disconnect: () => {
    try {
      cleanupActionObs(globalThis.__belljarActionObs);
      globalThis.__belljarActionObs = null;
      const layout = ensureLayoutState();
      layout.actionActive = false;
      layout.idleSinceTime = typeof performance !== "undefined" ? performance.now() : 0;
    } catch {}
  },
  // Resolves when the URL and the text are there, without polling.
  waitPredicate: (a) => {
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
  },
  isFocused: (a) => {
    const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (!res.ok) return false;
    let active = document.activeElement;
    for (;;) {
      const inner = active?.shadowRoot?.activeElement ?? (active?.contentDocument?.activeElement || null);
      if (!inner || inner === active) break;
      active = inner;
    }
    return active === res.entry.el;
  },
  focus: (a) => {
    const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (!res.ok) return false;
    const el = res.entry.el;
    el.focus();
    if (a.caretToEnd && typeof el.setSelectionRange === "function" && typeof __pVal(el) === "string") {
      try { const n = __pVal(el).length; el.setSelectionRange(n, n); } catch {}
    }
    return true;
  },
  // Undefined when text can be written into it. Otherwise what it is, and what to do with it instead.
  notAField: (a) => {
    const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (!res.ok) return undefined;
    const { el } = res.entry;
    const tag = __pTag(el);
    const type = (__pAttr(el, "type") || "text").toLowerCase();
    const role = __pInferRole(el);
    const what = /^[a-z]+$/.test(role) ? role : tag.toLowerCase();
    const an = (/^[aeiou]/.test(what) ? "an " : "a ") + what;
    if (tag === "TEXTAREA" || el.isContentEditable) return undefined;
    if (tag === "SELECT") return "That is a list of choices, not a text field; use select";
    if (tag !== "INPUT") return "That is " + an + ", not a text field";
    if (/^(checkbox|radio)$/.test(type)) return "That is " + an + ", not a text field; use click";
    if (type === "file") return "That takes files, not text; use upload";
    return /^(button|submit|reset|image|hidden)$/.test(type) ? "That is " + an + ", not a text field" : undefined;
  },
  // prepare: focuses and selects. sync: confirms what the keyboard wrote. set: writes through the setter.
  fill: (a) => {
    const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (a.phase === "prepare") {
      if (!res.ok) return { ok: false, isTextControl: false, hasValue: false };
      const el = res.entry.el;
      el.focus();
      const tag = __pTag(el);
      const isTextControl = tag === "INPUT" || tag === "TEXTAREA";
      const hasValue = (__pVal(el) || "").length > 0;
      if (isTextControl && typeof el.select === "function") {
        try { el.select(); } catch {}
      }
      return { ok: true, isTextControl, hasValue };
    }
    if (a.phase === "sync") {
      if (!res.ok) return { ok: false, rerenderSurvived: false };
      const el = res.entry.el;
      if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = el;
      if (__pVal(el) === a.value) {
        el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
        const done = { ok: true, rerenderSurvived: Boolean(res.rerenderSurvived) };
        if (!a.isLooking) return done;
        // The page's own code comes first, as it would before the next command.
        return new Promise((resolve) => {
          const { port1, port2 } = new MessageChannel();
          port1.onmessage = resolve;
          port2.postMessage(0);
        })
          .then(() => globalThis[Symbol.for("belljar.isolated.action")].settle({ keep: true }))
          .then((after) => ({ ...done, after }));
      }
      return { ok: false, rerenderSurvived: Boolean(res.rerenderSurvived) };
    }
    if (!res.ok) return { ok: false, rerenderSurvived: false, reason: res.reason, detail: res.detail };
    const el = res.entry.el;
    el.focus();
    const text = (a.append ? __pVal(el) || "" : "") + a.value;
    const proto = __pTag(el) === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) {
      setter.call(el, text);
    } else {
      el.value = text;
    }
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    let finalEl = el;
    let survived = Boolean(res.rerenderSurvived);
    if (!__pConnected(finalEl)) {
      const postRes = __belljarResolvePinned(a.target, a.snapshotId ?? null);
      if (postRes.ok) {
        finalEl = postRes.entry.el;
        survived = survived || Boolean(postRes.rerenderSurvived);
      } else {
        return { ok: false, rerenderSurvived: survived, reason: postRes.reason, detail: postRes.detail };
      }
    }
    if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = finalEl;
    return { ok: true, rerenderSurvived: survived };
  },
  // All or none: a person sees which choices there are before they make one.
  select: ({ target, snapshotId = null, value }) => {
    const resolved = __belljarResolvePinned(target, snapshotId);
    if (!resolved.ok) return { ok: false, error: "target disappeared" };
    const el = resolved.entry.el;
    if (__pTag(el) !== "SELECT") return { ok: false, error: "target is not a <select>" };
    const wanted = [value].flat();
    if (Array.isArray(value) && !el.multiple && wanted.length !== 1)
      return { ok: false, error: "this <select> takes one choice, not " + wanted.length };
    const options = [...(__belljarP.selectOptions ? __belljarP.selectOptions.call(el) : el.options)];
    const labelOf = (option) => (__pText(option) || "").trim();
    const chosen = [];
    for (const one of wanted) {
      const option = options.find((option) => option.value === one || labelOf(option) === one);
      if (!option) {
        const known = options.slice(0, 8).map((option) => JSON.stringify(labelOf(option) || option.value));
        const more = options.length > 8 ? ", ..." : "";
        return { ok: false, error: "option not found: " + one + "; there is " + (known.join(", ") + more || "none") };
      }
      if (option.disabled || option.closest("optgroup")?.disabled) return { ok: false, error: "option is disabled: " + one };
      chosen.push(option);
    }
    if (el.multiple) for (const option of options) option.selected = chosen.includes(option);
    else el.value = chosen[0].value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
    const values = chosen.map((option) => option.value);
    const text = el.multiple ? JSON.stringify(options.filter((one) => chosen.includes(one)).map((one) => one.value)) : values[0];
    return { ok: true, selected: Array.isArray(value) ? values : values[0], text };
  },
  // Reads and writes through the same element. Only the mode apply changes anything.
  scroll: (a) => {
    const { target, y, deltaY, deltaX, mode, at } = a;
    const resolved = target ? __belljarResolvePinned(target, a.snapshotId ?? null) : null;
    if (resolved && !resolved.ok) return { ok: false, reason: resolved.reason, detail: resolved.detail };
    const page = document.scrollingElement || document.documentElement;
    // At a point, what the wheel would turn: the nearest that still can.
    const canTurn = (one) => {
      const style = getComputedStyle(one);
      const isFree = (overflow) => /auto|scroll|overlay/.test(overflow);
      const left = [[deltaX, one.scrollLeft, one.scrollWidth - one.clientWidth, isFree(style.overflowX)],
        [deltaY ?? y, one.scrollTop, one.scrollHeight - one.clientHeight, isFree(style.overflowY)]];
      return left.some(([by, from, most, isOpen]) => by && isOpen && (by > 0 ? from < most - 1 : from > 0));
    };
    const turned = () => {
      for (let cur = hitAt(at.x, at.y)?.el; cur; cur = __pUp(cur)) if (cur.nodeType === 1 && canTurn(cur)) return cur;
      return page;
    };
    if (at && mode !== "read") globalThis.__belljarTurned = turned();
    const el = resolved ? resolved.entry.el : at ? globalThis.__belljarTurned : page;
    const [before, leftBefore] = [Math.round(el.scrollTop), Math.round(el.scrollLeft)];
    if (mode === "apply") {
      if (target || at) {
        if (y !== null || deltaY !== null || deltaX !== null) {
          if (y !== null) el.scrollTop = y;
          else el.scrollTop += deltaY ?? 0;
          el.scrollLeft += deltaX ?? 0;
          el.dispatchEvent(new Event("scroll", { bubbles: false }));
        } else el.scrollIntoView({ behavior: "instant", block: "center" });
      } else if (y !== null) window.scrollTo(0, y);
      else if (deltaY !== null || deltaX !== null) window.scrollBy(deltaX ?? 0, deltaY ?? 0);
    }
    const after = Math.round(el.scrollTop);
    return {
      ok: true,
      scrollTop: after,
      scrollHeight: Math.round(el.scrollHeight),
      clientHeight: Math.round(el.clientHeight),
      ...(deltaX !== null ? { scrollLeft: Math.round(el.scrollLeft), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth } : {}),
      rerenderSurvived: Boolean(resolved?.rerenderSurvived),
      scrollChanged: after !== before || Math.round(el.scrollLeft) !== leftBefore || Boolean(target && y === 0),
      ...(mode === "locate" && resolved ? { rect: __belljarViewportRect(resolved.entry) } : {}),
    };
  },
  // A file input is often hidden behind a styled label, so only what it is gets checked.
  uploadCheck: (a) => {
    const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (!res.ok) return { ok: false, reason: res.reason, detail: res.detail, retry: res.reason === "target_not_found" };
    const el = res.entry.el;
    if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") {
      return { ok: false, reason: "target_not_found", detail: "upload target is not an <input type=file>: " + a.target };
    }
    if (__pDisabled(el)) return { ok: false, reason: "target_disabled", detail: "upload target is disabled", retry: true };
    return { ok: true };
  },
  isPointedAt: ({ target, snapshotId }) => {
    const found = __belljarResolvePinned(target, snapshotId ?? null);
    return !found.ok || found.entry.el.matches(":hover");
  },
  // The point must land on a frame, through frames of the same origin, and not on something above it.
  frameHit: (a) => {
    let doc = document;
    let px = a.x;
    let py = a.y;
    for (let depth = 0; depth < 8 && doc; depth++) {
      const hit = __belljarP.docElementFromPoint ? __belljarP.docElementFromPoint.call(doc, px, py) : doc.elementFromPoint(px, py);
      const hitTag = hit ? __pTag(hit) : "";
      if (!hit || (hitTag !== "IFRAME" && hitTag !== "FRAME")) return false;
      const inner = __pIframeDoc(hit);
      if (!inner) return true;
      const { x, y } = __pFrameOrigin(hit);
      px -= x;
      py -= y;
      doc = inner;
    }
    return false;
  },
  // The file input itself, for whoever puts files into it.
  fileInput: (a) => {
    const res = __belljarResolvePinned(a.target, a.snapshotId ?? null);
    if (!res.ok) return null;
    const el = res.entry.el;
    if (__pTag(el) !== "INPUT" || (__pAttr(el, "type") || "").toLowerCase() !== "file") return null;
    if (globalThis.__belljarActionObs) globalThis.__belljarActionObs.targetEl = el;
    return el;
  },
  // What somebody else did meanwhile is no habit of the page.
  forgetHabits: () => {
    const layout = ensureLayoutState();
    layout.ambientMut = new WeakMap();
    layout.ambientResourcePaths = new Set();
    layout.ambientNavCount = 0;
    layout.idleSinceTime = performance.now();
  },
  });
})()`,
};
