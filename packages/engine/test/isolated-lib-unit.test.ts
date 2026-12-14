// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import vm from "node:vm";
import { type CdpMessage, type CdpTransport, QuietCdpClient } from "../src/cdp.ts";
import { buildSnapshotExpression } from "../src/dom-snapshot.ts";
import {
  callIsolatedModule,
  DOM_LIB_HELPERS,
  DOM_LIB_SYMBOL_KEY,
  DOM_MODULE_SOURCE,
  ISOLATED_CALL_FUNCTION,
} from "../src/isolated-lib.ts";

const SID = "S1";

/** Mock browser: one main frame per session, fresh context ids per world, scripted failures by method. */
function mockBrowser() {
  const sent: CdpMessage[] = [];
  const failNext = new Map<string, string>();
  let onMessage: (payload: string) => void = () => {};
  let nextContext = 1;
  let nextObject = 1;
  const transport: CdpTransport = {
    send(payload) {
      const msg = JSON.parse(payload) as CdpMessage;
      sent.push(msg);
      const reply = (body: Record<string, unknown>) =>
        queueMicrotask(() => onMessage(JSON.stringify({ id: msg.id, ...body })));
      const failure = msg.method ? failNext.get(msg.method) : undefined;
      if (msg.method && failure) {
        failNext.delete(msg.method);
        return reply({ error: { code: -32000, message: failure } });
      }
      if (msg.method === "Page.getFrameTree")
        return reply({ result: { frameTree: { frame: { id: "F1" } } } });
      if (msg.method === "Page.createIsolatedWorld")
        return reply({ result: { executionContextId: nextContext++ } });
      if (msg.method === "Runtime.evaluate")
        return reply({ result: { result: { objectId: `obj-${nextObject++}` } } });
      if (msg.method === "Runtime.callFunctionOn") {
        const [op, arg] = ((msg.params?.arguments ?? []) as Array<{ value: unknown }>).map((a) => a.value);
        return reply({ result: { result: { value: { op, arg, on: msg.params?.objectId } } } });
      }
      reply({ result: {} });
    },
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => {},
    close: () => {},
  };
  const cdp = new QuietCdpClient(transport);
  const count = (method: string) => sent.filter((m) => m.method === method).length;
  const emit = (msg: CdpMessage) => onMessage(JSON.stringify(msg));
  return { cdp, sent, count, failNext, emit };
}

describe("installed isolated-world library", () => {
  test("installs dom once, then every call is a <=39-byte callFunctionOn", async () => {
    const b = mockBrowser();
    const first = await callIsolatedModule<{ op: string; on: string }>(b.cdp, SID, "dom", "", "snapshot", {
      options: {},
    });
    expect(first).toMatchObject({ op: "snapshot", on: "obj-1" });
    const install = b.sent.find((m) => m.method === "Runtime.evaluate");
    expect(install?.params).toMatchObject({
      expression: DOM_MODULE_SOURCE,
      returnByValue: false,
      awaitPromise: false,
    });
    expect(Buffer.byteLength(ISOLATED_CALL_FUNCTION)).toBeLessThanOrEqual(39);
    const before = b.sent.length;
    for (let i = 0; i < 10; i++)
      await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", { kind: "x" }, "F1");
    const steady = b.sent.slice(before);
    expect(steady.map((m) => m.method)).toEqual(Array(10).fill("Runtime.callFunctionOn"));
    for (const m of steady) {
      expect(m.params?.functionDeclaration).toBe(ISOLATED_CALL_FUNCTION);
      expect(JSON.stringify(m).length).toBeLessThan(300);
    }
    expect(b.count("Runtime.evaluate")).toBe(1);
    expect(b.count("Page.createIsolatedWorld")).toBe(1);
  });

  test("non-dom modules install dom first, once each, then only call", async () => {
    const b = mockBrowser();
    for (let i = 0; i < 5; i++)
      await callIsolatedModule(b.cdp, SID, "action", "({click(){}})", "click", i, "F1");
    const evals = b.sent.filter((m) => m.method === "Runtime.evaluate").map((m) => m.params?.expression);
    expect(evals).toEqual([DOM_MODULE_SOURCE, "({click(){}})"]);
    expect(b.count("Runtime.callFunctionOn")).toBe(5);
    await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", {}, "F1");
    expect(b.count("Runtime.evaluate")).toBe(2);
  });

  test("concurrent first calls share one install", async () => {
    const b = mockBrowser();
    await Promise.all(
      [1, 2, 3].map((i) => callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", i, "F1")),
    );
    expect(b.count("Runtime.evaluate")).toBe(1);
    expect(b.count("Page.createIsolatedWorld")).toBe(1);
  });

  const reinstalls: Array<[string, (b: ReturnType<typeof mockBrowser>) => void]> = [
    [
      "main-frame navigation",
      (b) => b.emit({ method: "Page.frameNavigated", sessionId: SID, params: { frame: { id: "F1" } } }),
    ],
    ["clearIsolatedWorlds(session)", (b) => b.cdp.clearIsolatedWorlds(SID)],
    ["clearIsolatedWorlds(session, frame)", (b) => b.cdp.clearIsolatedWorlds(SID, "F1")],
  ];
  for (const [name, invalidate] of reinstalls) {
    test(`${name} drops the world and modules`, async () => {
      const b = mockBrowser();
      await callIsolatedModule(b.cdp, SID, "action", "({})", "go", null, "F1");
      invalidate(b);
      await callIsolatedModule(b.cdp, SID, "action", "({})", "go", null, "F1");
      expect(b.count("Page.createIsolatedWorld")).toBe(2);
      expect(b.count("Runtime.evaluate")).toBe(4);
    });
  }

  test("child-frame navigation keeps the main frame's modules", async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", null, "F1");
    b.emit({
      method: "Page.frameNavigated",
      sessionId: SID,
      params: { frame: { id: "F2", parentId: "F1" } },
    });
    await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", null, "F1");
    expect(b.count("Runtime.evaluate")).toBe(1);
  });

  for (const message of ["Cannot find context with specified id", "Could not find object with given id"]) {
    test(`"${message}" re-creates the world and retries once`, async () => {
      const b = mockBrowser();
      await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", null, "F1");
      b.failNext.set("Runtime.callFunctionOn", message);
      const out = await callIsolatedModule<{ on: string }>(
        b.cdp,
        SID,
        "dom",
        "",
        "readOnlyProbe",
        null,
        "F1",
      );
      expect(out.on).toBe("obj-2");
      expect(b.count("Page.createIsolatedWorld")).toBe(2);
      expect(b.count("Runtime.evaluate")).toBe(2);
      expect(b.count("Runtime.callFunctionOn")).toBe(3);
    });
  }

  test("other protocol errors and install exceptions are not retried", async () => {
    const b = mockBrowser();
    b.failNext.set("Runtime.callFunctionOn", "Some other failure");
    await expect(callIsolatedModule(b.cdp, SID, "dom", "", "x", null, "F1")).rejects.toThrow(
      "Some other failure",
    );
    expect(b.count("Runtime.callFunctionOn")).toBe(1);
  });

  test("close() forgets installed modules and never sends Runtime.enable", async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", null);
    b.cdp.close();
    await expect(callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", null, "F1")).rejects.toThrow();
    expect(b.count("Runtime.enable")).toBe(0);
    expect(b.count("Page.getFrameTree")).toBe(1);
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

describe("DOM module source", () => {
  test("compiles and exposes the frozen shared contract", () => {
    expect(() => new Function(`return ${DOM_MODULE_SOURCE}`)).not.toThrow();
    const run = fakeDom([]);
    const lib = run(DOM_MODULE_SOURCE) as Record<string, unknown>;
    expect(Object.isFrozen(lib)).toBe(true);
    expect(Object.keys(lib).sort()).toEqual([...DOM_LIB_HELPERS, "readOnlyProbe", "snapshot"].sort());
    expect(run(`globalThis[Symbol.for(${JSON.stringify(DOM_LIB_SYMBOL_KEY)})]`)).toBe(lib);
    expect(run(DOM_MODULE_SOURCE)).toBe(lib);
  });

  test("snapshot() matches the inline expression and skips strictly hidden controls", () => {
    const page: Parameters<typeof fakeDom>[0] = [
      ["h1", {}, "Title"],
      ["button", {}, "Go"],
      ["button", { "aria-hidden": "true" }, "Ghost"],
      ["button", {}, "Faded", { opacity: "0" }],
      ["a", { href: "/x" }, "Link"],
      ["input", { name: "q", placeholder: "Search" }],
      ["div", {}, "gone", { display: "none" }],
    ];
    const args = { options: { maxNodes: 50 }, scope: { refs: "owner", snapshotId: 4 } } as const;
    const viaModule = (fakeDom(page)(DOM_MODULE_SOURCE) as { snapshot: (a: unknown) => unknown }).snapshot(
      args,
    );
    const viaExpression = fakeDom(page)(buildSnapshotExpression(args.options, args.scope));
    expect(JSON.stringify(viaModule)).toBe(JSON.stringify(viaExpression));
    const lines = (viaModule as { lines: string[] }).lines;
    expect(lines.some((l) => l.includes('"Go"'))).toBe(true);
    expect(lines.some((l) => l.includes("Ghost") || l.includes("Faded") || l.includes("gone"))).toBe(false);
    expect((viaModule as { interactiveCount: number }).interactiveCount).toBe(3);
  });

  test("readOnlyProbe() answers page_location and rejects unknown kinds", () => {
    const lib = fakeDom([["p", {}, "hello"]])(DOM_MODULE_SOURCE) as {
      readOnlyProbe: (p: unknown) => unknown;
    };
    expect(lib.readOnlyProbe({ kind: "page_location" })).toEqual({
      url: "https://fake.test/",
      title: "Fake",
    });
    expect(() => lib.readOnlyProbe({ kind: "nope" })).toThrow("Unknown read-only probe");
  });
});
