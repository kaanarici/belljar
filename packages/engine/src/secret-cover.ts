// SPDX-License-Identifier: Apache-2.0
// Pictures of a page without the secrets of the vault. The picture is painted over on its way out: the page is
// only read, so it cannot notice, and whoever watches it live sees no change.
import { CatalogOpError, ignored, takeTurn } from "@belljar/contracts";
import type { Params, QuietCdpClient } from "./cdp.ts";
import type { SecretVault } from "./egress.ts";
import { Needles } from "./needles.ts";
import { type LaidOutDocument, overlap, PageText, type Place, STYLES } from "./page-text.ts";
import { coverPng, pngSize, type Rect } from "./png-cover.ts";
import { boxOf, type Target, type Targets } from "./targets.ts";
import type { Worlds } from "./worlds.ts";

/** A page that takes longer to say what is on it gets no picture, and a frame is covered whole. */
const PAGE_MS = 10_000;
const FRAME_MS = 2_000;
/** All of a picture. Chrome may never take one of a tab that leaves the front meanwhile. */
const PICTURE_MS = 30_000;

/** All text of a document but that of closed shadow roots: a cheap way to see that no secret has come up. */
const TEXT = `(() => {
  const texts = [];
  const read = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(), code; node; node = walker.nextNode()) {
      if (node.nodeType === 3) {
        if (node.parentNode !== code) texts.push(node.data);
        continue;
      }
      if (node.shadowRoot) read(node.shadowRoot);
      if (/^(?:script|style)$/.test(node.localName)) code = node;
      else if (/^(?:input|textarea)$/.test(node.localName) && node.type !== "password")
        texts.push(node.value || node.placeholder);
    }
  };
  read(document);
  return texts;
})()`;
/** How pixels of a picture lie on the page. Somebody who zooms in with two fingers sees a part of the window. */
const WINDOW = `(({ scale, offsetLeft, offsetTop }) => ({
  ratio: devicePixelRatio, zoom: scale, x: offsetLeft, y: offsetTop, width: innerWidth, height: innerHeight,
}))(visualViewport)`;

interface Point {
  readonly x: number;
  readonly y: number;
}
/** What a search found, as seen from the tab's window. */
interface Look {
  readonly places: readonly Place[];
  /** How far the page is scrolled. */
  readonly scroll: Point;
  readonly size: Rect;
  readonly documents: readonly { readonly target: Target; readonly frameId: string }[];
}
/** The documents of one CDP session. */
interface Part extends Look {
  /** Frames whose contents answer on another session, by the id of their element. */
  readonly remote: ReadonlyMap<number, Rect>;
}

const refusal = (reason: string, why: string, cause?: unknown) => {
  if (cause) ignored("secret cover")(cause);
  return new CatalogOpError(
    "operation_busy",
    reason,
    `No picture: ${why}, so a registered secret might be readable in it`,
  );
};
/** To the session of a page about one of its frames. Without an answer the frame is covered whole. */
const inTime = ({ sessionId }: Target, signal: AbortSignal) => ({ sessionId, timeoutMs: FRAME_MS, signal });
const hull = (a: Rect, b: Rect): Rect => {
  const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
  const width = Math.max(a.x + a.width, b.x + b.width) - x;
  return { x, y, width, height: Math.max(a.y + a.height, b.y + b.height) - y };
};
const isSame = (a: Look, b: Look) =>
  JSON.stringify([a.places, a.scroll]) === JSON.stringify([b.places, b.scroll]);

export class SecretCover {
  constructor(
    private readonly cdp: QuietCdpClient,
    private readonly targets: Targets,
    private readonly worlds: Worlds,
    private readonly vault: SecretVault,
  ) {}

  /** Whether somebody who sees the tab could read a secret. */
  async isShown(tab: Target, signal: AbortSignal): Promise<boolean> {
    const { places, size } = await this.#look(tab, signal);
    return places.some((place) => overlap(place, size));
  }

  /**
   * The picture `shoot` takes of a tab with these `Page.captureScreenshot` params, covered where it has to be. It
   * waits for `ready` first. Whatever does not answer, it ends: when `wanted` does, or its time is up.
   */
  async take<P extends { data: string }>(
    tab: Target,
    params: Params,
    ready: () => Promise<void>,
    shoot: (signal: AbortSignal) => Promise<P>,
    wanted?: AbortSignal,
  ): Promise<P> {
    const limit = AbortSignal.timeout(PICTURE_MS);
    const signal = wanted ? AbortSignal.any([wanted, limit]) : limit;
    try {
      await takeTurn(ready(), signal);
      return await this.#take(tab, params, () => shoot(signal), signal);
    } catch (error) {
      throw signal.aborted ? refusal("picture_timed_out", "Chrome did not take one in time", error) : error;
    }
  }

  async #take<P extends { data: string }>(
    tab: Target,
    params: Params,
    shoot: () => Promise<P>,
    signal: AbortSignal,
  ): Promise<P> {
    // Chrome reads the page before it draws it again, and the reading overlaps with the encoding.
    const [before, picture] = await Promise.all([this.#look(tab, signal), shoot()]);
    if (!before.places.length && !(await this.#hasText(tab, before, signal))) return picture;
    const after = await this.#look(tab, signal);
    if (isSame(before, after)) return this.#cover(tab, params, picture, [after], signal);

    // Something moves. Watch it while the picture is taken, and cover all of its way.
    const looks = [await this.#look(tab, signal)];
    let isTaken = false;
    const taking = shoot().finally(() => {
      isTaken = true;
    });
    taking.catch(ignored("secret cover: picture"));
    while (!isTaken) looks.push(await this.#look(tab, signal));
    const moved = await taking;
    return this.#cover(tab, params, moved, [...looks, await this.#look(tab, signal)], signal);
  }

  // Searching

  /** Whether a secret is in the text of the page now, shown or not. */
  async #hasText(tab: Target, { documents }: Look, signal: AbortSignal): Promise<boolean> {
    const texts = await Promise.all(
      documents.map(({ target, frameId }) =>
        takeTurn(this.worlds.evaluate<string[]>(target, TEXT, frameId), signal).catch(
          ignored("secret cover: text"),
        ),
      ),
    );
    const isNew = this.targets
      .apart(tab)
      .some(({ target }) => !documents.some((one) => one.target === target));
    const needles = this.#needles();
    return isNew || texts.some((text) => !text || needles.isIn(text));
  }

  #needles(): Needles {
    return new Needles(this.vault.spellings());
  }

  async #look(tab: Target, signal: AbortSignal): Promise<Look> {
    // Both are sent before anything is waited for.
    const page = this.#read(tab, PAGE_MS, signal);
    const frames = this.targets.apart(tab).map((frame) => ({
      ...frame,
      part: this.#read(frame.target, FRAME_MS, signal).catch(ignored("secret cover: frame")),
    }));
    const top = await page.catch((error) => {
      throw refusal("secret_search_failed", "the page did not say what is on it", error);
    });
    const documents = [...top.documents];
    const inside = async (owner: Target, part: Part): Promise<Place[]> => {
      const known = await Promise.all(
        frames.map(async (frame) => {
          if (frame.owner !== owner) return undefined;
          const element = await this.cdp
            .send<{ backendNodeId: number }>(
              "DOM.getFrameOwner",
              { frameId: frame.id },
              inTime(owner, signal),
            )
            .catch(ignored("secret cover: frame element"));
          const nodeId = element?.backendNodeId;
          const box = part.remote.get(nodeId ?? 0);
          if (nodeId === undefined || !box) return undefined;
          const contents = await frame.part;
          documents.push(...(contents?.documents ?? []));
          if (!contents) return { nodeId, places: [{ ...box, key: `${frame.id}:whole` }] };
          const places = await inside(frame.target, contents);
          return { nodeId, places: await this.#fromFrame(owner, nodeId, box, contents.size, places, signal) };
        }),
      );
      const found = known.filter((frame) => frame !== undefined);
      // Nobody can say what is in a frame that no session answers for.
      const strangers = [...part.remote].filter(
        ([nodeId]) => !found.some((frame) => frame.nodeId === nodeId),
      );
      return [
        ...part.places,
        ...found.flatMap(({ places }) => places),
        ...strangers.map(([nodeId, box]) => ({ ...box, key: `${owner.sessionId}:${nodeId}:whole` })),
      ];
    };
    const places = await inside(tab, top);
    // What failed because time was up says nothing about the page.
    signal.throwIfAborted();
    return { ...top, places, documents };
  }

  /** Searches the documents of one session. Places are as seen from its own window. */
  async #read(target: Target, timeoutMs: number, signal: AbortSignal): Promise<Part> {
    const params = { computedStyles: STYLES, includePaintOrder: true };
    const { documents, strings } = await this.cdp.send<{
      documents: LaidOutDocument[];
      strings: string[];
    }>("DOMSnapshot.captureSnapshot", params, { sessionId: target.sessionId, timeoutMs, signal });
    const needles = this.#needles();
    const remote = new Map<number, Rect>();
    const seen: { target: Target; frameId: string }[] = [];
    const read = async (index: number): Promise<{ places: Place[]; size: Rect; scroll: Point }> => {
      const page = documents[index];
      if (!page) throw new Error("the page has no document");
      const text = new PageText(page, strings, `${target.sessionId}:${index}`);
      seen.push({ target, frameId: strings[page.frameId] ?? "" });
      const scroll = { x: page.scrollOffsetX ?? 0, y: page.scrollOffsetY ?? 0 };
      const seenFrom = <T extends Rect>(box: T): T => ({ ...box, x: box.x - scroll.x, y: box.y - scroll.y });
      const places = text.find(needles).map(seenFrom);
      for (const { nodeId, box, document } of text.frames()) {
        if (document === undefined) {
          remote.set(nodeId, seenFrom(box));
          continue;
        }
        const inner = await read(document);
        places.push(
          ...(await this.#fromFrame(target, nodeId, seenFrom(box), inner.size, inner.places, signal)),
        );
      }
      const [x = 0, y = 0, width = 0, height = 0] = page.layout.bounds[0] ?? [];
      return { places, size: { x, y, width, height }, scroll };
    };
    return { ...(await read(0)), remote, documents: seen };
  }

  /** Places in a frame as seen from the window of the session that holds its element, whatever turns or scales it. */
  async #fromFrame(
    owner: Target,
    backendNodeId: number,
    box: Rect,
    size: Rect,
    places: readonly Place[],
    signal: AbortSignal,
  ): Promise<Place[]> {
    if (!places.length) return [];
    const reply = await this.cdp
      .send<{ model?: { content?: number[] } }>("DOM.getBoxModel", { backendNodeId }, inTime(owner, signal))
      .catch(ignored("secret cover: frame box"));
    const quad = reply?.model?.content ?? [];
    const window = boxOf(quad);
    if (!window || !size.width || !size.height)
      return [{ ...box, key: `${owner.sessionId}:${backendNodeId}:whole` }];
    const [x = 0, y = 0, rightX = 0, rightY = 0, , , downX = 0, downY = 0] = quad;
    const seen = (across: number, down: number) => [
      x + (across / size.width) * (rightX - x) + (down / size.height) * (downX - x),
      y + (across / size.width) * (rightY - y) + (down / size.height) * (downY - y),
    ];
    return places.flatMap((place) => {
      const [right, bottom] = [place.x + place.width, place.y + place.height];
      const corners = [
        seen(place.x, place.y),
        seen(right, place.y),
        seen(right, bottom),
        seen(place.x, bottom),
      ];
      const around = boxOf(corners.flat());
      const part = around && overlap(around, window);
      return part ? [{ ...part, key: place.key }] : [];
    });
  }

  // Covering

  async #cover<P extends { data: string }>(
    tab: Target,
    { format = "png", clip, captureBeyondViewport }: Params,
    picture: P,
    looks: readonly Look[],
    signal: AbortSignal,
  ): Promise<P> {
    if (!looks.some(({ places }) => places.length)) return picture;
    try {
      const { ratio, zoom, ...window } = await takeTurn(
        this.worlds.evaluate<Rect & { ratio: number; zoom: number }>(tab, WINDOW),
        signal,
      );
      const cut = clip as (Rect & { readonly scale?: number }) | undefined;
      // Of the whole page, where scrolling moves nothing, or of the window.
      const isOfPage = Boolean(cut || captureBeyondViewport);
      const { x, y } = cut ?? (isOfPage ? { x: 0, y: 0 } : window);
      const paths = looks.map(({ places, scroll }) =>
        places.map((place) => ({
          ...place,
          x: place.x - x + (isOfPage ? scroll.x : 0),
          y: place.y - y + (isOfPage ? scroll.y : 0),
        })),
      );
      const boxes = paths.flatMap((places, i) => {
        const earlier = new Map(paths[i - 1]?.map((place) => [place.key, place]));
        return places.map((place) => hull(place, earlier.get(place.key) ?? place));
      });
      if (format !== "png") {
        const { width, height } = cut ?? window;
        const isInside = (box: Rect) => overlap(box, { x: 0, y: 0, width, height });
        if (!(captureBeyondViewport && !cut) && !boxes.some(isInside)) return picture;
        throw refusal("secret_needs_png", "only a PNG can be painted over");
      }
      const png = Buffer.from(picture.data, "base64");
      const ofWindow = zoom === 1 ? pngSize(png).width / window.width : ratio * zoom;
      const scale = isOfPage ? ratio * (cut?.scale ?? 1) : ofWindow;
      const pixels = boxes.map((box) => ({
        x: box.x * scale,
        y: box.y * scale,
        width: box.width * scale,
        height: box.height * scale,
      }));
      const covered = await coverPng(png, pixels);
      return covered === png ? picture : { ...picture, data: covered.toString("base64") };
    } catch (error) {
      if (error instanceof CatalogOpError) throw error;
      throw refusal("secret_cover_failed", "it could not be painted over", error);
    }
  }
}
