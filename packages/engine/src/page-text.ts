// SPDX-License-Identifier: Apache-2.0
// Where on a page a text can be read, from what Chrome laid out: text as it is shown, whatever element, shadow
// root or generated content it is in, with a box for each line. Nothing runs in the page, and what is searched
// for never goes there.
import type { Rect } from "./png-cover.ts";

/** Asked for with every search, in this order. */
export const STYLES = ["visibility", "opacity", "position", "display", "overflow-x", "background-color"];
const [VISIBILITY, OPACITY, POSITION, DISPLAY, OVERFLOW, BACKGROUND] = [0, 1, 2, 3, 4, 5];

interface Rare {
  readonly index: readonly number[];
  readonly value: readonly number[];
}
/** Of `DOMSnapshot.captureSnapshot`. Texts are indexes into `strings`, -1 for none. */
export interface LaidOutDocument {
  readonly frameId: number;
  readonly scrollOffsetX?: number;
  readonly scrollOffsetY?: number;
  readonly nodes: {
    readonly parentIndex: readonly number[];
    readonly nodeName: readonly number[];
    readonly nodeValue: readonly number[];
    readonly backendNodeId: readonly number[];
    readonly attributes: readonly (readonly number[])[];
    readonly shadowRootType?: Rare;
    readonly textValue?: Rare;
    readonly inputValue?: Rare;
    readonly contentDocumentIndex?: Rare;
  };
  readonly layout: {
    readonly nodeIndex: readonly number[];
    readonly styles: readonly (readonly number[])[];
    readonly bounds: readonly (readonly number[])[];
    readonly text: readonly number[];
    readonly paintOrders?: readonly number[];
  };
  readonly textBoxes: {
    readonly layoutIndex: readonly number[];
    readonly bounds: readonly (readonly number[])[];
    readonly start: readonly number[];
    readonly length: readonly number[];
  };
}

/** A part of the page. Its key is the same in every search. */
export interface Place extends Rect {
  readonly key: string;
}

/** Shorter beginnings of a secret are too common, as in `SecretVault.redact`. */
const MIN_CUT_LENGTH = 6;
/** Glyphs reach a little out of their line. */
const INK = 2;
/** What a reader skips: "482-913", "482 913" and "482913" are one code. */
const UNREAD = /[\s\u00ad\u200b-\u200f\u2060-\u2064\ufeff\p{Pd}]/gu;
/** Fields that do not show their value. */
const SILENT = /^(?:password|hidden|checkbox|radio|range|color|image|file)$/i;
/** With any other `display`, `overflow` may do nothing. */
const CUTS = /^(?:block|flow-root|list-item|inline-block|(?:inline-)?(?:flex|grid))$/;

const dense = (text: string) => text.replace(UNREAD, "").toLowerCase();

export class Needles {
  readonly #texts: readonly string[];

  constructor(texts: Iterable<string>) {
    this.#texts = [...new Set([...texts].map(dense))].filter(Boolean);
  }

  /** Where they are in a text that is `dense`: whole, or cut off by an ellipsis. */
  find(text: string): [from: number, to: number][] {
    const found: [number, number][] = [];
    for (const needle of this.#texts)
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + 1))
        found.push([at, at + needle.length]);
    for (const { index } of text.matchAll(/…|\.{3}/g))
      for (const needle of this.#texts)
        for (let length = Math.min(needle.length - 1, index); length >= MIN_CUT_LENGTH; length--)
          if (text.endsWith(needle.slice(0, length), index)) {
            found.push([index - length, index]);
            break;
          }
    return found;
  }
  isIn(texts: readonly string[]): boolean {
    return this.find(dense(texts.join(""))).length > 0;
  }
}

const rectOf = ([x = 0, y = 0, width = 0, height = 0]: readonly number[] = []): Rect => ({
  x,
  y,
  width,
  height,
});
export function overlap(a: Rect, b: Rect): Rect | undefined {
  const [x, y] = [Math.max(a.x, b.x), Math.max(a.y, b.y)];
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}
/** What is left of a box around a hole in it. */
function without(box: Rect, hole: Rect): Rect[] {
  const cut = overlap(box, hole);
  if (!cut) return [box];
  const [right, bottom] = [cut.x + cut.width, cut.y + cut.height];
  return [
    { ...box, height: cut.y - box.y },
    { ...box, y: bottom, height: box.y + box.height - bottom },
    { ...cut, x: box.x, width: cut.x - box.x },
    { ...cut, x: right, width: box.x + box.width - right },
  ].filter(({ width, height }) => width > 0 && height > 0);
}

/** One document as it was laid out. Its places are in its own coordinates, scrolled to the top. */
export class PageText {
  readonly #layoutOf: Int32Array;
  readonly #isClear: Uint8Array;
  readonly #values = new Map<number, string>();
  readonly #hosts = new Set<number>();
  readonly #roots: ReadonlySet<number>;

  constructor(
    private readonly page: LaidOutDocument,
    private readonly strings: readonly string[],
    private readonly id: string,
  ) {
    const { nodes, layout } = page;
    const count = nodes.parentIndex.length;
    this.#layoutOf = new Int32Array(count).fill(-1);
    for (const [i, node] of layout.nodeIndex.entries()) this.#layoutOf[node] = i;
    this.#isClear = new Uint8Array(count);
    for (let node = 0; node < count; node++) {
      const isClear = this.#isClear[nodes.parentIndex[node] ?? -1] || this.#style(node, OPACITY) === "0";
      this.#isClear[node] = Number(isClear);
    }
    for (const { index, value } of [nodes.inputValue, nodes.textValue].filter((rare) => rare !== undefined))
      for (const [i, node] of index.entries()) this.#values.set(node, this.#string(value[i]));
    this.#roots = new Set(nodes.shadowRootType?.index);
    for (const root of this.#roots) this.#hosts.add(nodes.parentIndex[root] ?? -1);
  }

  #string(index = -1): string {
    return this.strings[index] ?? "";
  }
  #name(node: number): string {
    return this.#string(this.page.nodes.nodeName[node]).toUpperCase();
  }
  #style(node: number, style: number): string {
    return this.#string(this.page.layout.styles[this.#layoutOf[node] ?? -1]?.[style]);
  }
  #attribute(node: number, name: string): string {
    const pairs = this.page.nodes.attributes[node] ?? [];
    for (let i = 0; i < pairs.length; i += 2)
      if (this.#string(pairs[i]).toLowerCase() === name) return this.#string(pairs[i + 1]);
    return "";
  }
  #isShown(node: number): boolean {
    return this.#style(node, VISIBILITY) === "visible" && !this.#isClear[node];
  }

  /**
   * What is left of a box once everything that cuts it off for certain has. An absolute box can lie outside what
   * its parents cut off, and a slotted one is laid out elsewhere: from there on nothing more is taken away.
   */
  #uncut(box: Rect, node: number): Rect | undefined {
    const { parentIndex } = this.page.nodes;
    let left: Rect | undefined = box;
    for (let at = node; left; ) {
      const isCut = at !== node && !/^(?:visible|clip|)$/.test(this.#style(at, OVERFLOW));
      if (isCut && CUTS.test(this.#style(at, DISPLAY)))
        left = overlap(left, rectOf(this.page.layout.bounds[this.#layoutOf[at] ?? -1]));
      const parent = parentIndex[at] ?? -1;
      const isElsewhere =
        /absolute|fixed/.test(this.#style(at, POSITION)) || (this.#hosts.has(parent) && !this.#roots.has(at));
      if (isElsewhere || parent < 0 || /^(?:HTML|BODY)$/.test(this.#name(parent))) return left;
      at = parent;
    }
    return left;
  }

  #place(box: Rect | undefined, node: number, part: number | string): Place[] {
    const left = box && this.#uncut(box, node);
    return left ? [{ ...left, key: `${this.id}:${this.page.nodes.backendNodeId[node]}:${part}` }] : [];
  }
  #boxOf(node: number): Rect {
    return rectOf(this.page.layout.bounds[this.#layoutOf[node] ?? -1]);
  }

  /** What the options of each select say. */
  #options(): Map<number, string> {
    const { parentIndex, nodeName, nodeValue } = this.page.nodes;
    const options = new Map<number, string>();
    if (!nodeName.some((_, node) => this.#name(node) === "SELECT")) return options;
    for (const node of nodeName.keys()) {
      if (this.#name(node) !== "#TEXT" || this.#name(parentIndex[node] ?? -1) !== "OPTION") continue;
      let select = node;
      while (select >= 0 && this.#name(select) !== "SELECT") select = parentIndex[select] ?? -1;
      options.set(select, (options.get(select) ?? "") + this.#string(nodeValue[node]));
    }
    return options;
  }

  /** The text a field shows. */
  #fieldText(node: number, options: ReadonlyMap<number, string>): string | undefined {
    const name = this.#name(node);
    if (name === "SELECT") return options.get(node);
    if (name !== "TEXTAREA" && (name !== "INPUT" || SILENT.test(this.#attribute(node, "type"))))
      return undefined;
    return this.#values.get(node) || this.#attribute(node, "placeholder");
  }

  /** The lines and fields where a needle can be read, all of it or a part, and what may show it in pixels. */
  find(needles: Needles): Place[] {
    const { layout } = this.page;
    const options = this.#options();
    const pieces: { layoutIndex: number; node: number; text: string; isField: boolean; from: number }[] = [];
    let all = "";
    for (const [layoutIndex, node] of layout.nodeIndex.entries()) {
      const field = this.#fieldText(node, options);
      const text = field ?? this.#string(layout.text[layoutIndex]);
      if (!text || !this.#isShown(node)) continue;
      pieces.push({ layoutIndex, node, text, isField: field !== undefined, from: all.length });
      all += dense(text);
    }
    const found = needles.find(all);
    const places = pieces.flatMap(({ layoutIndex, node, text, isField, from }, i) => {
      const end = pieces[i + 1]?.from ?? all.length;
      const hits = found.filter(([start, stop]) => start < end && stop > from);
      if (!hits.length) return [];
      if (isField) return this.#place(this.#boxOf(node), node, "field");
      return this.#lines(layoutIndex, node, text, (at) =>
        hits.some(([start, stop]) => from + at >= start && from + at < stop),
      );
    });
    return [...places, ...this.#canvases(needles)];
  }

  /** The lines of a text with a character that `isHit`, given its place in the `dense` text. */
  #lines(layoutIndex: number, node: number, text: string, isHit: (at: number) => boolean): Place[] {
    const { textBoxes } = this.page;
    const hits: number[] = [];
    let at = 0;
    for (let i = 0; i < text.length; i++) {
      const { length } = dense(text.charAt(i));
      if (length && isHit(at)) hits.push(i);
      at += length;
    }
    return textBoxes.layoutIndex.flatMap((of, line) => {
      const start = textBoxes.start[line] ?? 0;
      const end = start + (textBoxes.length[line] ?? 0);
      if (of !== layoutIndex || !hits.some((hit) => hit >= start && hit < end)) return [];
      const { x, y, width, height } = rectOf(textBoxes.bounds[line]);
      const box = { x: x - INK, y: y - INK, width: width + 2 * INK, height: height + 2 * INK };
      return this.#place(box, node, line - textBoxes.layoutIndex.indexOf(layoutIndex));
    });
  }

  /**
   * Nobody can search a canvas. While the page holds a secret in its text or a field, even one that shows dots, it
   * may have drawn it, so the canvas counts as a place, except where something opaque lies on it.
   */
  #canvases(needles: Needles): Place[] {
    const { layout } = this.page;
    const canvases = this.#shown("CANVAS");
    if (!canvases.length) return [];
    if (!needles.isIn([...layout.text.map((text) => this.#string(text)), ...this.#values.values()]))
      return [];
    const order = (node: number) => layout.paintOrders?.[this.#layoutOf[node] ?? -1] ?? 0;
    const lids = layout.nodeIndex.filter(
      (node) => this.#isShown(node) && this.#isOpaque(node) && this.#name(node) !== "CANVAS",
    );
    return canvases.flatMap((canvas) => {
      let left = [this.#boxOf(canvas)];
      for (const lid of lids) {
        if (order(lid) <= order(canvas)) continue;
        const hole = this.#uncut(this.#boxOf(lid), lid);
        if (hole) left = left.flatMap((box) => without(box, hole));
      }
      return left.flatMap((box, i) => this.#place(box, canvas, `canvas ${i}`));
    });
  }
  #isOpaque(node: number): boolean {
    if (!this.#style(node, BACKGROUND).startsWith("rgb(")) return false;
    for (let at = node; at >= 0; at = this.page.nodes.parentIndex[at] ?? -1)
      if (!/^1?$/.test(this.#style(at, OPACITY))) return false;
    return true;
  }

  #shown(...names: string[]): number[] {
    return this.page.layout.nodeIndex.filter(
      (node) => names.includes(this.#name(node)) && this.#isShown(node),
    );
  }

  /** The frames that can be seen in it. `document` is where the search has their contents, if it has. */
  frames(): { readonly nodeId: number; readonly box: Rect; readonly document?: number }[] {
    const { backendNodeId, contentDocumentIndex: { index, value } = { index: [], value: [] } } =
      this.page.nodes;
    return this.#shown("IFRAME", "FRAME", "OBJECT", "EMBED").flatMap((node) => {
      const at = index.indexOf(node);
      if (at === -1 && !this.#name(node).endsWith("FRAME")) return [];
      return [{ nodeId: backendNodeId[node] ?? 0, box: this.#boxOf(node), document: value[at] }];
    });
  }
}
