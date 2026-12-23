// SPDX-License-Identifier: Apache-2.0
// The lines of a snapshot as the page has them, and the order they are read in.

/** A link, button or field in a line. The rest of it is in the `nodes` of the snapshot. */
export interface PageControl {
  readonly ref: string;
  /** What to write in place of its name, when that is written below it. */
  readonly words?: string;
  /** Its `href` as a whole address, but without the site of the page. Left out when it is the same. */
  readonly address?: string;
}

/** Page text is as the page has it: whoever writes the line keeps it from looking like anything else. */
export interface PageLine {
  readonly depth: number;
  /** `h2`, `form`, `popup dialog`: what the line is, when it is not just text. Never page text. */
  readonly head?: string;
  readonly name?: string;
  /** Of the page, or of the frame, that this is the first line of. */
  readonly url?: string;
  /** What is on the line, in reading order. */
  readonly parts?: readonly (string | PageControl)[];
  /** A line for one control. */
  readonly control?: PageControl;
  /** So many characters of the text stayed in the page. */
  readonly unread?: number;
  /** Here is where the page was cut, and what comes there. */
  readonly cut?: { readonly headings: readonly string[]; readonly hasMore: boolean; readonly words: string };
}

/** Text and the controls in it are gathered until the line ends for a person, too. */
export const LINES = String.raw`  const CELL = {};
  /** More of one piece of text than this stays in the page. */
  const MAX_CHARS = 100_000;
  // Stand in for the line breaks and the indentation of a code sample, which other text does not keep.
  const [NEW_LINE, INDENT] = ["\ue000", "\ue001"];
  let run = [];
  let runDepth = 0;
  let head = "text";
  let truncated = false;
  const take = () => {
    if (visited < MAX_NODES) visited++;
    else truncated = true;
    return !truncated;
  };
  const add = (part, depth, isCode) => {
    if (!run.length) runDepth = depth;
    run.push(isCode ? part.replace(/\r?\n/g, NEW_LINE).replace(/\t| {2,}/g, (gap) => INDENT.repeat(Math.max(2, gap.length))) : part);
  };
  const endLine = () => {
    if (!run.length) return;
    if (run.length === 1 && typeof run[0] === "string" && !run[0].trim()) {
      run = [];
      head = "text";
      return;
    }
    const parts = [];
    let text = "";
    let isNewCell = false;
    let unread = 0;
    const endText = () => {
      const line = text.replace(/\s+/g, " ");
      if (line && (line !== " " || parts.length)) parts.push(line.slice(0, MAX_CHARS));
      unread += Math.max(0, line.length - MAX_CHARS);
      text = "";
    };
    const startCell = () => {
      if (isNewCell && (parts.length || text.trim())) text = text.trimEnd() + " | ";
      isNewCell = false;
    };
    for (const part of run) {
      if (part === CELL) isNewCell = true;
      else if (typeof part !== "string") {
        startCell();
        endText();
        parts.push(part);
      } else if (part.trim()) {
        startCell();
        text += part;
      } else if (!isNewCell) text += " ";
    }
    endText();
    run = [];
    if (typeof parts[0] === "string") parts[0] = parts[0].replace(/^[\s\ue000]+/, "");
    if (typeof parts.at(-1) === "string") parts.push(parts.pop().replace(/[\s\ue000\ue001]+$/, ""));
    const controls = parts.filter((part) => typeof part !== "string");
    const hasText = parts.some((part) => typeof part === "string" && part.trim());
    // Links and buttons with nothing said between them are a menu, not a sentence: "a | b", but not "a, b (c)".
    // Only a calendar is read by its rows.
    const isSentence = parts.some((part) => typeof part === "string" && /[\p{L}\p{N},;(，、]/u.test(part));
    if (!INCLUDE_TEXT || (controls.length && !isSentence && head === "text" && !isGridRow)) {
      for (const control of controls) lines.push({ depth: runDepth, control });
    } else if ((controls.length || hasText) && take()) {
      lines.push({ depth: runDepth, ...(head === "text" ? {} : { head }), parts: parts.filter(Boolean), ...(unread ? { unread } : {}) });
    }
    head = "text";
  };
  /** What holds other things is named by their words, but not by all of them. */
  const MAX_GROUP_NAME = 500;
  const isSame = (one, other) => one.replace(/[\s:*]+$/, "") === other.replace(/[\s:*]+$/, "");
  /** A field has a line of its own, and its label is not said again before it. */
  const addField = (control, name, depth) => {
    const kind = head;
    endLine();
    const { head: lastHead, parts } = lines.at(-1) ?? {};
    if (parts?.length === 1 && !lastHead && typeof parts[0] === "string" && isSame(parts[0], name)) {
      lines.pop();
      visited--;
    }
    head = "text";
    add(control, depth);
    endLine();
    head = kind;
  };
  /** Whether the line of a field says all of this label. A heading stays one, whatever it labels. */
  const isSaidByField = (label) => {
    const field = label.control;
    if (!field || head !== "text" || __belljarP.querySelector.call(label, "h1,h2,h3,h4,h5,h6") || !__pStrictlyVisible(field) || isTransparent(field, __pStyle(field))) return false;
    const said = __pClean(__pLabelText(label), MAX_TEXT);
    return said !== "" && __pIsInteractive(field, __pInferRole(field)) && __pGivenName(field, MAX_TEXT) === said;
  };
  /** A line for an element, and what is inside of it below. A single line of text goes on the same one. */
  const around = (line, readInside) => {
    endLine();
    const at = lines.push(line);
    readInside();
    endLine();
    const [first, second] = lines.slice(at, at + 2);
    if (line.control?.words || second || !first?.parts || first.head || first.parts.length !== 1 || typeof first.parts[0] !== "string") return Boolean(first);
    lines.length = at;
    if (line.control) line.control.words = first.parts[0];
    else line.parts = first.parts;
    return true;
  };

  /** What is drawn inside an element: the page's own nodes are in the slots of its shadow tree. */
  const inside = (node, tag) => {
    const shadow = tag ? __pShadow(node) : null;
    if (shadow) return __pChildNodes(shadow);
    if (tag === "SLOT") {
      const given = node.assignedNodes();
      if (given.length) return given;
    }
    if (tag === "DETAILS" && !__pHasAttr(node, "open")) return [...__pChildren(node)].filter((el) => __pTag(el) === "SUMMARY").slice(0, 1);
    return __pChildNodes(node);
  };
  const IN_LINE = /^(?:inline|contents|ruby)/;
  /** The words a person reads on a control. */
  const wordsOn = (el, tag) => {
    if (!__pChildren(el).length && !__pShadow(el)) return __pText(el);
    let out = "";
    const children = inside(el, tag);
    for (let i = 0; i < children.length; i++) {
      const child = children[i];
      const type = __belljarP.nodeType.call(child);
      if (type === 3) out += __belljarP.nodeValue.call(child);
      if (type !== 1) continue;
      const childTag = __pTag(child);
      if (childTag === "BR") out += " ";
      if (__BELLJAR_SKIP_TAGS.has(childTag) || __P_LABEL_CONTROLS.has(childTag)) continue;
      const { display, visibility } = __pStyle(child) ?? {};
      if (display === "none" || visibility === "hidden" || visibility === "collapse") continue;
      const gap = IN_LINE.test(display) ? "" : " ";
      out += gap + wordsOn(child, childTag) + gap;
    }
    return out;
  };
  /** Whether it, or something around it, is drawn with no opacity at all. */
  const isTransparent = (el, style) =>
    __belljarP.checkVisibility ? !__belljarP.checkVisibility.call(el, { opacityProperty: true }) : Number.parseFloat(style?.opacity) <= 0;
  const [pageAddress] = location.href.split("#");
  const isPlainBase = document.baseURI?.split("#")[0] === pageAddress;
  const site = location.origin + "/";
  const addressOf = (el, written) => {
    // Most are written that way already.
    if (isPlainBase && el.ownerDocument === document && /^(?:#|\/(?!\/))[\w\-./?=&#%:;,+~!$'()*]*$/.test(written)) return written;
    const { href } = el;
    if (typeof href !== "string" || /^javascript:/i.test(href)) return "";
    if (href.startsWith(pageAddress) && href[pageAddress.length] === "#") return href.slice(pageAddress.length);
    return href.startsWith(site) ? href.slice(site.length - 1) : href;
  };
`;

/** What is open on top of the page is what a person looks at first, wherever it is in the document. */
export const OPEN_POPUPS = String.raw`  const POPUP_ROLES = /^(?:dialog|alertdialog|alert|status|menu|listbox|grid|tree|tooltip)$/;
  /** Each open popup, and whether it is being read right now. */
  const popups = new Map();
  let onTop = [];
  const isLifted = (el) => /^(?:absolute|fixed)$/.test(__pStyle(el)?.position);
  const isOnTop = (el) => {
    for (let at = el; at && __pIsElement(at) && __pTag(at) !== "BODY"; at = __pUp(at)) if (isLifted(at)) return true;
    return false;
  };
  const isDrawn = (el) => {
    const { width, height } = __pRect(el);
    return width > 1 && height > 1 && !__pHiddenFrom(el);
  };
  const isOpenPopup = (el) => {
    const role = __pAttr(el, "role");
    if (__pHasAttr(el, "popover") && !el.matches(":popover-open")) return false;
    const isAlways = role === "alert" || role === "alertdialog" || __pTag(el) === "DIALOG" || __pAttr(el, "aria-modal") === "true";
    return isDrawn(el) && (isAlways || isOnTop(el)) && Boolean(__pText(el).trim() || __belljarP.querySelector.call(el, CONTROLS));
  };
  /** Many date pickers and menus do not say what they are, but are put on top of the page at the end of it. */
  const isUnnamedPopup = (el) => {
    if (/^(?:HEADER|NAV|MAIN|FOOTER|A|BUTTON|IFRAME)$/.test(__pTag(el)) || !isLifted(el) || !(Number(__pStyle(el).zIndex) > 0) || !isDrawn(el)) return false;
    const { width, height, top, left, right, bottom } = __pRect(el);
    const isInView = top < innerHeight && left < innerWidth && bottom > 0 && right > 0;
    return isInView && width * height < 0.5 * innerWidth * innerHeight && !__belljarP.querySelector.call(el, "h1,main,nav,header");
  };
  const findPopups = (root) => {
    const found = [];
    for (const el of root.querySelectorAll("[role],dialog,[popover],[aria-modal],[aria-expanded=true]")) {
      const isPopup = POPUP_ROLES.test(__pAttr(el, "role") || "") || __pTag(el) === "DIALOG" || __pHasAttr(el, "popover") || __pAttr(el, "aria-modal") === "true";
      if (isPopup) found.push(el);
      if (__pAttr(el, "aria-expanded") !== "true") continue;
      const ids = (__pAttr(el, "aria-controls") || __pAttr(el, "aria-owns") || "").split(/\s+/).filter(Boolean);
      const opened = ids.length ? ids.map((id) => root.getElementById(id)) : [el.nextElementSibling];
      found.push(...opened.filter((one) => one && isLifted(one)));
    }
    const open = found.filter(isOpenPopup);
    if (root === document && document.body) open.push(...[...__pChildren(document.body)].filter(isUnnamedPopup));
    return open;
  };
  /** Popups in shadow trees can only be found one tree after the other. */
  const shadowTrees = (root) => {
    const trees = [];
    for (const el of root.querySelectorAll("*")) {
      const tree = __pShadow(el);
      if (tree) trees.push(tree, ...shadowTrees(tree));
    }
    return trees;
  };
  const readPopups = (root, place) => {
    const found = findPopups(root);
    if (!found.length) return;
    const isInAnother = (el) => {
      for (let at = __pUp(el); at; at = __pUp(at)) if (popups.has(at) || found.includes(at)) return true;
      return false;
    };
    const open = [...new Set(found)].filter((el) => !popups.has(el) && !isInAnother(el));
    for (const el of open) popups.set(el, "");
    // They are written apart from the line that is being read.
    const page = [lines, run, head, isScreenFirst, solid];
    [lines, run, head, isScreenFirst, solid] = [onTop, [], "text", false, 0];
    for (const el of open) {
      if (!take()) {
        leaveOut(el);
        continue;
      }
      popups.set(el, "now");
      const own = __pInferRole(el);
      // A list that is a control says so itself, on the next line.
      const role = (__pHasAttr(el, "role") || own === "dialog") && !__pIsInteractive(el, own) ? own : "";
      around({ depth: 1, head: role ? "popup " + role : "popup", name: __pGivenName(el, MAX_TEXT) }, () => visit(el, 2, place, false));
      popups.set(el, "");
    }
    onTop = lines;
    [lines, run, head, isScreenFirst, solid] = page;
  };
`;

/** When a page has to be cut, what is on the screen is read first, then what is below it, and what is above it last. */
export const READING_ORDER = `  const CONTROLS = "a[href],button,input,select,textarea";
  let isScreenFirst = false;
  const isOffScreen = (el, { offsetX, offsetY }) => {
    const { left, top, width, height } = __pRect(el);
    if (!(width > 0 && height > 0)) return false;
    const [x, y] = [left + offsetX, top + offsetY];
    return y >= innerHeight || y + height <= 0 || x >= innerWidth || x + width <= 0;
  };
  const isUnreadable = (node) => popups.has(node) || __BELLJAR_SKIP_TAGS.has(__pTag(node)) || !__pVisible(node);
  const firstWords = (node) => {
    if (!__pIsElement(node)) return (__belljarP.nodeValue.call(node) || "").trim();
    if (isUnreadable(node)) return "";
    const children = inside(node, __pTag(node));
    for (let i = 0; i < children.length; i++) {
      const words = firstWords(children[i]);
      if (words) return words;
    }
    return "";
  };
  const hasContent = (node) =>
    Boolean(firstWords(node)) || (__pIsElement(node) && !isUnreadable(node) && __belljarP.querySelector.call(node, CONTROLS) !== null);
  const isOnScreen = (node, place) => {
    if (!__pIsElement(node) || isUnreadable(node)) return false;
    const { width, height } = __pRect(node);
    // What has no size of its own may hold something that has.
    if (!(width > 0 && height > 0)) return [...inside(node, __pTag(node))].some((child) => isOnScreen(child, place));
    return !isOffScreen(node, place) && hasContent(node);
  };
  /** Keeps what is not read. Parts next to each other are one. */
  const leaveOut = (node) => {
    const last = lines.at(-1);
    if (last?.left) last.left.push(node);
    else if (hasContent(node)) lines.push({ left: [node] });
  };
  const readTheRest = () => {
    isScreenFirst = false;
    const waiting = lines.filter((line) => line.later);
    const isAbove = ({ later: [el] }) => __pRect(el).bottom <= 0;
    for (const line of [...waiting.filter((one) => !isAbove(one)), ...waiting.filter(isAbove)]) {
      const page = lines;
      lines = [];
      if (truncated) leaveOut(line.later[0]);
      else visit(...line.later);
      endLine();
      line.lines = lines;
      lines = page;
    }
    const all = lines.flatMap((line) => line.lines ?? line);
    lines = [];
    for (const line of all) {
      const last = lines.at(-1);
      if (line.left && last?.left) last.left.push(...line.left);
      else lines.push(line);
    }
  };
  const MAX_NAMED = 5;
  /** What comes where the page was cut: its first headings, or else its first words. */
  const cutLine = ({ left }) => {
    const isHeading = (node) => __BELLJAR_HEADING_TAGS.has(__pTag(node));
    const all = left.filter(__pIsElement).flatMap((el) => (isHeading(el) ? [el] : [...__belljarP.querySelectorAll.call(el, "h1,h2,h3")]));
    const headings = [];
    for (const el of all) {
      if (headings.length === MAX_NAMED) break;
      const words = __pVisible(el) ? __pClean(wordsOn(el, __pTag(el)), 60) : "";
      if (words) headings.push(words);
    }
    let words = "";
    for (let i = 0; i < left.length && !headings.length && !words; i++) words = __pClean(firstWords(left[i]), 60);
    return { depth: 1, cut: { headings, hasMore: headings.length === MAX_NAMED && all.length > MAX_NAMED, words } };
  };

  const MAX_ROW = 300;
  const MAX_SAMPLE = 4_000;
  /** A code sample and a short table row are read as one piece, whatever they are made of. */
  const isOnePiece = (el, tag, display) => {
    if (tag === "PRE") return __pText(el).length <= MAX_SAMPLE;
    return display === "table-row" && __pText(el).length <= MAX_ROW && !__belljarP.querySelector.call(el, "table,h1,h2,h3,h4,h5,h6,ul,ol,iframe");
  };
`;
