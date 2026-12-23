// SPDX-License-Identifier: Apache-2.0
// Belljar's code inside pages: sent once per document, run where the page cannot see it.
import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import {
  type ArgsOf,
  bundlePageCode,
  type OpOf,
  type PageModule,
  pageCode,
  placeOf,
} from "../src/page-code.ts";
import type { PageLine } from "../src/snapshot-result.ts";
import type { Target } from "../src/targets.ts";
import { DOM, PAGE_FACTS, PAGE_READS, Worlds } from "../src/worlds.ts";
import { FakeChrome } from "./fake-chrome.ts";

const ACTION: PageModule<typeof import("./page-action.ts")> = {
  name: "action",
  entry: new URL("./page-action.ts", import.meta.url),
  needs: DOM,
};
const LOOK = { options: { maxNodes: 50 }, scope: { refs: "read_only" } } as const;

/** One page whose worlds really run what they are sent. */
function runningPage() {
  const realms = new Map<number, (code: string) => unknown>();
  let next = 1;
  const failures: string[] = [];
  const newRealm = () => fakeDom([["p", {}, "hello"]]);
  const chrome = new FakeChrome({
    "Page.createIsolatedWorld": () => {
      realms.set(next, newRealm());
      return { executionContextId: next++ };
    },
    "Runtime.evaluate": async ({ params }) => {
      const failure = failures.shift();
      if (failure) throw new Error(failure);
      const run = realms.get(params.contextId);
      if (!run) throw new Error("Cannot find context with specified id");
      try {
        const value = await run(params.expression);
        return { result: { value: JSON.parse(JSON.stringify(value ?? null)) } };
      } catch (error) {
        return { result: {}, exceptionDetails: { exception: { description: String(error) } } };
      }
    },
  });
  const worlds = new Worlds(chrome.cdp);
  const tab: Target = { sessionId: "sess-A", type: "page", mainFrameId: "F1" };
  return {
    ...{ chrome, worlds, tab, failures },
    call: <F, K extends OpOf<F>>(module: PageModule<F>, op: K, args?: ArgsOf<F, K>) =>
      worlds.call(tab, module, op, args),
    sent: () => chrome.of("Runtime.evaluate").map(({ params }) => params.expression as string),
    carries: async (module: PageModule) => {
      const code = await pageCode(module);
      return chrome.of("Runtime.evaluate").filter(({ params }) => params.expression.includes(code)).length;
    },
    /** The page is replaced, and nothing says so: same context, empty world. */
    reload: () => {
      for (const id of realms.keys()) realms.set(id, newRealm());
    },
    /** The context itself is gone. */
    lose: () => realms.clear(),
  };
}

describe("page code", () => {
  test("travels with the first call; every later one is small", async () => {
    const { call, sent, carries, chrome } = runningPage();
    const { lines } = await call(DOM, "snapshot", LOOK);
    expect(lines[0]).toMatchObject({ head: "page", name: "Fake" });
    expect(await call(ACTION, "go", 1)).toEqual({ went: 1 });
    expect(await call(ACTION, "go", 2)).toEqual({ went: 2 });
    expect((await call(DOM, "snapshot", LOOK)).lines).toEqual(lines);
    expect(await Promise.all([DOM, ACTION].map(carries))).toEqual([1, 1]);
    for (const expression of sent().slice(2)) expect(expression.length).toBeLessThan(250);
    expect(chrome.of("Page.createIsolatedWorld")).toHaveLength(1);
    expect(chrome.of("Runtime.enable")).toEqual([]);
  });

  test("a call without an answer runs once", async () => {
    const { call, sent } = runningPage();
    expect(await call(ACTION, "quiet")).toBeUndefined();
    expect(await call(ACTION, "quiet")).toBeUndefined();
    expect(sent()).toHaveLength(2);
  });

  test("first calls at once share one world", async () => {
    const { call, chrome } = runningPage();
    const all = await Promise.all([1, 2, 3].map((i) => call(ACTION, "go", i)));
    expect(all).toEqual([{ went: 1 }, { went: 2 }, { went: 3 }]);
    expect(chrome.of("Page.createIsolatedWorld")).toHaveLength(1);
  });

  test("facts about a page come without the code for its elements", async () => {
    const { call, carries } = runningPage();
    expect(await call(PAGE_FACTS, "handoffSignals", null)).toMatchObject({ challengeSignal: null });
    expect(await call(PAGE_FACTS, "storage")).toMatchObject({ url: "https://fake.test/" });
    expect(await Promise.all([DOM, PAGE_FACTS].map(carries))).toEqual([0, 1]);
    const scope = { refs: "read_only" } as const;
    expect(await call(PAGE_READS, "exists", { selector: "@e9", scope })).toMatchObject({ ok: false });
    expect(await Promise.all([DOM, PAGE_READS].map(carries))).toEqual([1, 1]);
  });

  test("each new document gets it again, and a frame's navigation is not the page's", async () => {
    const { call, carries, chrome } = runningPage();
    await call(ACTION, "go", 1);
    chrome.say("Page.frameNavigated", { frame: { id: "F2", parentId: "F1" } }, "sess-A");
    await call(ACTION, "go", 1);
    expect(await carries(ACTION)).toBe(1);
    chrome.say("Page.frameNavigated", { frame: { id: "F1" } }, "sess-A");
    await call(ACTION, "go", 1);
    expect(await carries(ACTION)).toBe(2);
  });

  test("a document that changed unnoticed gets it with one more message", async () => {
    const { call, sent, reload } = runningPage();
    await call(ACTION, "go", 1);
    reload();
    expect(await call(ACTION, "go", 2)).toEqual({ went: 2 });
    expect(sent()).toHaveLength(3);
  });

  test("a call that found no document is made again, once", async () => {
    const { call, lose, chrome, failures } = runningPage();
    await call(ACTION, "go", 1);
    lose();
    expect(await call(ACTION, "go", 2)).toEqual({ went: 2 });
    expect(chrome.of("Page.createIsolatedWorld")).toHaveLength(2);
    failures.push("Cannot find context 1", "Cannot find context 2");
    await expect(call(ACTION, "go", 3)).rejects.toThrow("Cannot find context 2");
  });

  test("any other failure is the caller's, and nothing runs twice", async () => {
    const { call, sent, failures } = runningPage();
    failures.push("Some other failure");
    await expect(call(ACTION, "go", 1)).rejects.toThrow("Some other failure");
    await expect(call(ACTION, "missing" as "go", 1)).rejects.toThrow("is not a function");
    expect(sent()).toHaveLength(2);
  });

  test("what a caller passes is data and never code", async () => {
    const { call } = runningPage();
    const tricky = { s: 'a\u2028b\u2029"); throw 1; ("</script>`$' + "{1}" };
    expect(await call(ACTION, "go", tricky)).toEqual({ went: tricky });
  });
});

/** A tiny in-realm DOM: enough of Node/Element/Document for the snapshot walk. */
function fakeDom(bodyHtml: Array<[string, Record<string, string>, string?, Record<string, string>?]>) {
  class Node {
    _p: Node | null = null;
    _k: Node[] = [];
    _t: string | null = null;
    get nodeType() {
      return this._t === null ? 1 : 3;
    }
    get nodeValue() {
      return this._t;
    }
    get textContent(): string {
      return this._t ?? this._k.map((k) => k.textContent).join("");
    }
    get childNodes() {
      return this._k;
    }
    get parentNode() {
      return this._p;
    }
    get ownerDocument() {
      return doc;
    }
    get isConnected() {
      return true;
    }
    getRootNode(): Node {
      return this._p ? this._p.getRootNode() : this;
    }
  }
  class Element extends Node {
    _tag = "DIV";
    _a: Record<string, string> = {};
    _s: Record<string, string> = {};
    get tagName() {
      return this._tag;
    }
    get id() {
      return this._a.id ?? "";
    }
    get children() {
      return this._k.filter((k) => k._t === null);
    }
    get shadowRoot() {
      return null;
    }
    getAttribute(n: string) {
      return this._a[n] ?? null;
    }
    hasAttribute(n: string) {
      return n in this._a;
    }
    getBoundingClientRect() {
      return { left: 1, top: 2, width: 30, height: 10 };
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }
  class Document extends Node {
    get title() {
      return "Fake";
    }
    get body() {
      return body;
    }
    get documentElement() {
      return body;
    }
    get defaultView() {
      return sandbox;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
  }
  const el = (
    tag: string,
    attrs: Record<string, string>,
    text?: string,
    style: Record<string, string> = {},
  ) => {
    const e = new Element();
    Object.assign(e, { _tag: tag.toUpperCase(), _a: attrs, _s: style });
    if (text) Object.assign(e._k, [Object.assign(new Node(), { _t: text, _p: e })]);
    return e;
  };
  const doc = new Document();
  const body = el("body", {});
  body._p = doc;
  for (const [tag, attrs, text, style] of bodyHtml)
    body._k.push(Object.assign(el(tag, attrs, text, style), { _p: body }));
  const HTMLElement = class extends Element {};
  const sandbox: Record<string, unknown> = { Node, Element, Document, HTMLElement, document: doc };
  for (const name of ["Input", "TextArea", "Select", "Button", "FieldSet", "IFrame"]) {
    sandbox[`HTML${name}Element`] = class extends HTMLElement {};
  }
  Object.assign(sandbox, {
    window: sandbox,
    location: { href: "https://fake.test/" },
    navigator: {},
    getComputedStyle: (e: Element) => ({ display: "block", visibility: "visible", opacity: "1", ...e._s }),
  });
  vm.createContext(sandbox);
  return (code: string) => vm.runInContext(code, sandbox);
}

describe("bundling", () => {
  test("a module gets what it needs from the one that is there, and sends none of it again", async () => {
    const code = await bundlePageCode(PAGE_READS);
    expect(code).toContain(`=${placeOf("dom")}`);
    expect(code.length).toBeLessThan(4_000);
  });

  test("a clone sends what the source says now", async () => {
    const dir = await mkdtemp(join(tmpdir(), "belljar-page-code-"));
    const entry = pathToFileURL(join(dir, "one.ts"));
    const module: PageModule = { name: "one", entry };
    try {
      for (const word of ["before", "after"]) {
        await Bun.write(entry, `export const say = (): string => "${word}";`);
        expect(await bundlePageCode(module)).toContain(word);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("code that would be sent twice, or that no page can run, is not bundled", async () => {
    const dir = await mkdtemp(join(tmpdir(), "belljar-page-code-"));
    const bundle = async (source: string) => {
      const entry = pathToFileURL(join(dir, `${Bun.hash(source)}.ts`));
      await Bun.write(entry, source);
      return bundlePageCode({ name: "one", entry, needs: DOM });
    };
    const pristine = join(import.meta.dir, "../src/page/pristine.ts");
    try {
      await expect(bundle(`export { tagOf } from ${JSON.stringify(pristine)};`)).rejects.toThrow();
      await expect(bundle(`export { availableParallelism } from "node:os";`)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("the snapshot", () => {
  test("shows what can be used and leaves out what a person cannot see", async () => {
    const run = fakeDom([
      ["h1", {}, "Title"],
      ["button", {}, "Go"],
      ["button", { "aria-hidden": "true" }, "Ghost"],
      ["button", {}, "Faded", { opacity: "0" }],
      ["a", { href: "/x" }, "Link"],
      ["input", { name: "q", placeholder: "Search" }],
      ["div", {}, "gone", { display: "none" }],
    ]);
    const { snapshot } = run(`${await bundlePageCode(DOM)};${placeOf(DOM.name)}`) as {
      snapshot: (wanted: object) => {
        lines: PageLine[];
        nodes: Record<string, { name: string }>;
        interactiveCount: number;
      };
    };
    const scope = { refs: "owner", snapshotId: 4 };
    const { lines, nodes, interactiveCount } = snapshot({ options: { maxNodes: 50 }, scope });
    // "Ghost" is there to read, but nobody who asks for controls is offered it.
    expect(lines.map(({ control, parts }) => nodes[control?.ref ?? ""]?.name ?? parts?.[0])).toEqual([
      undefined,
      "Title",
      "Go",
      "Ghost",
      "Link",
      "Search",
    ]);
    expect(Object.values(nodes).map(({ name }) => name)).toEqual(["Go", "Link", "Search"]);
    expect(interactiveCount).toBe(3);
  });
});
