// SPDX-License-Identifier: Apache-2.0
// Belljar's own code inside pages. It runs in a JavaScript world the page cannot see and is sent once per
// document: after that, a call is one small message.
import { ignored } from "@belljar/contracts";
import { CdpProtocolError, type QuietCdpClient } from "./cdp.ts";
import { ISOLATED_PRISTINE_DOM_HELPERS, SNAPSHOT_SOURCE } from "./dom-snapshot.ts";
import type { Target } from "./targets.ts";

/** Page code: `source` evaluates to an object of functions, which stays in the world as `name`. */
export interface PageModule {
  readonly name: string;
  readonly source: string;
  /** Modules it reads when it is installed. */
  readonly needs?: readonly PageModule[];
  /** Nothing it does changes the page, so a session that may only look can call it. */
  readonly isReadOnly?: boolean;
}

/** Without what only people read: the page gets all of it once per document. */
const lean = (source: string) => source.replace(/^\s+(?:\/\/.*|\/\*\*.*\*\/)?$|^\s+/gm, "");

/** Ways to read a page that scripts of the page cannot bend, and the snapshot. */
export const DOM: PageModule = {
  name: "dom",
  source: lean(`(() => {
${ISOLATED_PRISTINE_DOM_HELPERS}
${SNAPSHOT_SOURCE}
  return Object.freeze({
    __belljarP, __belljarSnapshotSlot, __pTag, __pId, __pAttr, __pHasAttr, __pConnected, __pText,
    __pChildren, __pChildNodes, __pShadow, __pOwnerDoc, __pRootNode, __pRect, __pIframeDoc, __pVal,
    __pChecked, __pDisabled, __pClean, __pStyle, __pVisible, __pStrictlyVisible, __pInferRole,
    __pIsInteractive, __pLabelFor, __pUp, __pNodeValue, __pRowTextNodes, __pIsRow, __pIsRepeatingCard,
    __pRowContainer, __pRowContext, __pFrameOrigin, __belljarViewportRect, __belljarResolvePinned,
    __belljarProbeTarget, __belljarResolveAll, __belljarTextIncludes, __belljarWalkVisible,
    snapshot: __belljarSnapshot,
  });
})()`),
};

interface World {
  readonly context: Promise<number>;
  readonly installed: Set<string>;
}
interface Evaluated {
  readonly result?: { readonly value?: unknown; readonly objectId?: string };
  readonly exceptionDetails?: {
    readonly text?: string;
    readonly exception?: { readonly description?: string };
  };
}

const slot = (name: string) => `globalThis[Symbol.for("belljar.isolated.${name}")]`;
/** Parsed inside the page, so nothing a caller passes is ever run as code. */
const literal = (args: unknown) =>
  args === undefined ? "" : `JSON.parse(${JSON.stringify(JSON.stringify(args))})`;

export class Worlds {
  readonly #worlds = new Map<string, World>();

  constructor(private readonly cdp: QuietCdpClient) {
    cdp.on("Page.frameNavigated", ({ frame }, sessionId) =>
      this.#worlds.delete(`${sessionId}:${(frame as { id?: string }).id}`),
    );
  }

  /** The frame's world, found again once if its document was replaced meanwhile. */
  async #in<T>(
    target: Target,
    frameId: string | undefined,
    run: (world: World, contextId: number) => Promise<T>,
  ): Promise<T> {
    for (let isRetry = false; ; isRetry = true) {
      const id = frameId ?? (await this.mainFrame(target));
      const key = `${target.sessionId}:${id}`;
      let world = this.#worlds.get(key);
      if (!world) {
        const params = { frameId: id, worldName: "belljar_isolated", grantUniveralAccess: false };
        const context = this.cdp
          .send<{ executionContextId: number }>("Page.createIsolatedWorld", params, target.sessionId)
          .then((created) => created.executionContextId);
        world = { context, installed: new Set() };
        this.#worlds.set(key, world);
      }
      try {
        return await run(world, await world.context);
      } catch (error) {
        // Neither has run anything yet: there was no such frame, or no such world in it any more.
        const isGone =
          error instanceof CdpProtocolError &&
          (error.method === "Page.createIsolatedWorld" || error.message.includes("Cannot find context"));
        if (isGone) this.#worlds.delete(key);
        if (isGone && target.mainFrameId === id) target.mainFrameId = undefined;
        if (!isGone || isRetry) throw error;
      }
    }
  }

  /** Makes the world of a tab's document ahead of its first use. */
  prepare(tab: Target): void {
    this.#in(tab, undefined, async () => {}).catch(ignored("worlds: ahead"));
  }

  async #evaluate(target: Target, contextId: number, expression: string, objectGroup?: string) {
    const { result, exceptionDetails: failure } = await this.cdp.send<Evaluated>(
      "Runtime.evaluate",
      { expression, contextId, awaitPromise: true, returnByValue: !objectGroup, objectGroup },
      target.sessionId,
    );
    if (failure) {
      const { exception, text = "code in the page failed" } = failure;
      // The lines after the first are places in our code.
      throw new Error((exception?.description ?? text).split(/\n\s+at /)[0]);
    }
    return result;
  }

  async mainFrame(target: Target): Promise<string> {
    if (target.mainFrameId) return target.mainFrameId;
    const { frameTree } = await this.cdp.send<{ frameTree: { frame: { id: string } } }>(
      "Page.getFrameTree",
      undefined,
      target.sessionId,
    );
    target.mainFrameId ??= frameTree.frame.id;
    return target.mainFrameId;
  }

  /** Runs an expression and brings its value back. */
  evaluate<T>(target: Target, expression: string, frameId?: string): Promise<T> {
    return this.#in(target, frameId, async (_world, contextId) => {
      const result = await this.#evaluate(target, contextId, expression);
      return result?.value as T;
    });
  }

  /** Runs an expression and leaves what it is in the page, to be named by the id this returns. */
  evaluateHandle(target: Target, expression: string, objectGroup: string, frameId?: string) {
    return this.#in(target, frameId, (_world, contextId) =>
      this.#evaluate(target, contextId, expression, objectGroup),
    );
  }

  /** Calls one of a module's functions. The first call in a document brings the module along. */
  call<T>(target: Target, module: PageModule, op: string, args?: unknown, frameId?: string): Promise<T> {
    const modules = [...(module.needs ?? []), module];
    return this.#in(target, frameId, async ({ installed }, contextId) => {
      const ask = async (missing: readonly PageModule[]) => {
        const install = missing.map(({ name, source }) => `${slot(name)}??=${source};`).join("");
        const call = `m?{value:await m[${JSON.stringify(op)}](${literal(args)})}:{isGone:true}`;
        // As one string: Chrome copies an object property by property, and converts it twice on its way here.
        const expression = `(async()=>{${install}const m=${slot(module.name)};return JSON.stringify(${call})})()`;
        const reply = await this.#evaluate(target, contextId, expression);
        for (const { name } of missing) installed.add(name);
        return JSON.parse(String(reply?.value)) as { value?: T; isGone?: true };
      };
      const reply = await ask(modules.filter(({ name }) => !installed.has(name)));
      // The document was replaced without a word: everything has to be sent again.
      return (reply.isGone ? await ask(modules) : reply).value as T;
    });
  }
}
