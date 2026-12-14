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
  safeJsonArg,
} from "../src/isolated-lib.ts";
import { PROBE_MODULE_SOURCE } from "../src/read-only-probes.ts";

const SID = "S1";
const ACTION = "({go(a){return {went:a}}})";
const READ_ONLY_SNAPSHOT = { options: {}, scope: { refs: "read_only" } };

/** Mock browser: one main frame, a fresh fake-DOM realm per isolated world that really runs every expression. */
function mockBrowser() {
  const sent: CdpMessage[] = [];
  const failNext = new Map<string, string>();
  const realms = new Map<number, (code: string) => unknown>();
  let onMessage: (payload: string) => void = () => {};
  let nextContext = 1;
  const newRealm = () => fakeDom([["p", {}, "hello"]]);
  const evaluate = async (params: Record<string, unknown>) => {
    const run = realms.get(params.contextId as number);
    if (!run) return { error: { code: -32000, message: "Cannot find context with specified id" } };
    try {
      const value = await run(String(params.expression));
      return { result: { result: { value: JSON.parse(JSON.stringify(value ?? null)) } } };
    } catch (error) {
      return {
        result: {
          result: {},
          exceptionDetails: { text: "Uncaught", exception: { description: String(error) } },
        },
      };
    }
  };
  const transport: CdpTransport = {
    send(payload) {
      const msg = JSON.parse(payload) as CdpMessage;
      sent.push(msg);
      const reply = (body: Record<string, unknown>) => onMessage(JSON.stringify({ id: msg.id, ...body }));
      const failure = msg.method ? failNext.get(msg.method) : undefined;
      if (msg.method && failure) {
        failNext.delete(msg.method);
        return queueMicrotask(() => reply({ error: { code: -32000, message: failure } }));
      }
      if (msg.method === "Runtime.evaluate") return void evaluate(msg.params ?? {}).then(reply);
      if (msg.method === "Page.getFrameTree")
        return queueMicrotask(() => reply({ result: { frameTree: { frame: { id: "F1" } } } }));
      if (msg.method === "Page.createIsolatedWorld") {
        const id = nextContext++;
        realms.set(id, newRealm());
        return queueMicrotask(() => reply({ result: { executionContextId: id } }));
      }
      queueMicrotask(() => reply({ result: {} }));
    },
    onMessage: (handler) => {
      onMessage = handler;
    },
    onClose: () => {},
    close: () => {},
  };
  const cdp = new QuietCdpClient(transport);
  const count = (method: string) => sent.filter((m) => m.method === method).length;
  const evals = () =>
    sent.filter((m) => m.method === "Runtime.evaluate").map((m) => String(m.params?.expression));
  const emit = (msg: CdpMessage) => onMessage(JSON.stringify(msg));
  /** Wipes every world's globals while keeping its context id, like a same-context reload. */
  const reloadSameContext = () => {
    for (const id of realms.keys()) realms.set(id, newRealm());
  };
  return { cdp, sent, count, evals, failNext, emit, reloadSameContext };
}

describe("installed isolated-world library", () => {
  test("a cold call installs dom and answers in one Runtime.evaluate; warm calls stay tiny", async () => {
    const b = mockBrowser();
    const first = await callIsolatedModule<{ lines: string[] }>(
      b.cdp,
      SID,
      "dom",
      "",
      "snapshot",
      READ_ONLY_SNAPSHOT,
    );
    expect(first.lines[0]).toContain("Fake");
    expect(b.count("Runtime.evaluate")).toBe(1);
    expect(b.evals()[0]).toContain(DOM_MODULE_SOURCE);
    expect(b.sent.find((m) => m.method === "Runtime.evaluate")?.params).toMatchObject({
      returnByValue: true,
      awaitPromise: true,
    });
    for (let i = 0; i < 10; i++) {
      const warm = await callIsolatedModule<{ lines: string[] }>(
        b.cdp,
        SID,
        "dom",
        "",
        "snapshot",
        READ_ONLY_SNAPSHOT,
        "F1",
      );
      expect(warm.lines).toEqual(first.lines);
    }
    const steady = b.evals().slice(1);
    expect(steady).toHaveLength(10);
    for (const expression of steady) expect(Buffer.byteLength(expression)).toBeLessThan(250);
    expect(b.count("Page.createIsolatedWorld")).toBe(1);
    expect(b.count("Runtime.callFunctionOn")).toBe(0);
  });

  test("a cold non-dom call installs dom, the module and runs the op in one round trip", async () => {
    const b = mockBrowser();
    expect(await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 0, "F1")).toEqual({ went: 0 });
    for (let i = 1; i < 5; i++)
      expect(await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", i, "F1")).toEqual({ went: i });
    const evals = b.evals();
    expect(evals).toHaveLength(5);
    expect(evals[0]).toContain(DOM_MODULE_SOURCE);
    expect(evals[0]).toContain(ACTION);
    for (const e of evals.slice(1)) expect(e).not.toContain(ACTION);
    await callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1");
    expect(b.evals()[5]).not.toContain(DOM_MODULE_SOURCE);
  });

  test("a module installed after dom never resends dom", async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1");
    await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 1, "F1");
    expect(b.evals()[1]).toContain(ACTION);
    expect(b.evals()[1]).not.toContain(DOM_MODULE_SOURCE);
  });

  test("concurrent cold calls send the module source once", async () => {
    const b = mockBrowser();
    const out = await Promise.all(
      [1, 2, 3].map((i) => callIsolatedModule(b.cdp, SID, "action", ACTION, "go", i, "F1")),
    );
    expect(out).toEqual([{ went: 1 }, { went: 2 }, { went: 3 }]);
    expect(b.evals().filter((e) => e.includes(DOM_MODULE_SOURCE))).toHaveLength(1);
    expect(b.evals().filter((e) => e.includes(ACTION))).toHaveLength(1);
    expect(b.count("Page.createIsolatedWorld")).toBe(1);
  });

  test("read-only probes install only what their kind needs", async () => {
    const b = mockBrowser();
    const location = await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", {
      kind: "page_location",
    });
    expect(location).toEqual({ url: "https://fake.test/", title: "Fake" });
    expect(Buffer.byteLength(b.evals()[0] ?? "")).toBeLessThanOrEqual(60);

    const handoff = await callIsolatedModule<{ title: string }>(b.cdp, SID, "dom", "", "readOnlyProbe", {
      kind: "handoff_signals",
    });
    expect(handoff.title).toBe("Fake");
    expect(b.evals()[1]).toContain(PROBE_MODULE_SOURCE);
    expect(b.evals()[1]).not.toContain(DOM_MODULE_SOURCE);

    const snap = await callIsolatedModule<{ lines: string[] }>(b.cdp, SID, "dom", "", "readOnlyProbe", {
      kind: "snapshot",
    });
    expect(snap.lines[0]).toContain("Fake");
    expect(b.evals()[2]).toContain(DOM_MODULE_SOURCE);
    expect(b.evals()[2]).not.toContain(PROBE_MODULE_SOURCE);

    expect(
      await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", { kind: "portable_storage" }),
    ).toMatchObject({
      url: "https://fake.test/",
    });
    expect(b.evals()[3]).not.toContain(PROBE_MODULE_SOURCE);
    expect(b.evals()[3]).not.toContain(DOM_MODULE_SOURCE);
  });

  test("a DOM probe on a fresh world installs dom and probe in one round trip", async () => {
    const b = mockBrowser();
    const hit = await callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", {
      kind: "selector_exists",
      selector: "@e9",
      scope: { refs: "read_only" },
    });
    expect(hit).toMatchObject({ ok: false });
    expect(b.evals()).toHaveLength(1);
    expect(b.evals()[0]).toContain(DOM_MODULE_SOURCE);
    expect(b.evals()[0]).toContain(PROBE_MODULE_SOURCE);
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
      await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 1, "F1");
      invalidate(b);
      expect(await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 2, "F1")).toEqual({ went: 2 });
      expect(b.count("Page.createIsolatedWorld")).toBe(2);
      expect(b.evals()).toHaveLength(2);
      expect(b.evals()[1]).toContain(DOM_MODULE_SOURCE);
    });
  }

  test("child-frame navigation keeps the main frame's modules", async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1");
    b.emit({
      method: "Page.frameNavigated",
      sessionId: SID,
      params: { frame: { id: "F2", parentId: "F1" } },
    });
    await callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1");
    expect(b.evals().filter((e) => e.includes(DOM_MODULE_SOURCE))).toHaveLength(1);
  });

  test("a module missing from a live world reinstalls in one round trip", async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 1, "F1");
    b.reloadSameContext();
    expect(await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 2, "F1")).toEqual({ went: 2 });
    expect(b.evals()).toHaveLength(3);
    expect(b.evals()[2]).toContain(DOM_MODULE_SOURCE);
    expect(b.evals()[2]).toContain(ACTION);
    expect(b.count("Page.createIsolatedWorld")).toBe(1);
    expect(await callIsolatedModule(b.cdp, SID, "action", ACTION, "go", 3, "F1")).toEqual({ went: 3 });
    expect(b.evals()[3]).not.toContain(ACTION);
  });

  test('"Cannot find context" re-creates the world and retries once', async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1");
    b.failNext.set("Runtime.evaluate", "Cannot find context with specified id");
    const out = await callIsolatedModule<{ lines: string[] }>(
      b.cdp,
      SID,
      "dom",
      "",
      "snapshot",
      READ_ONLY_SNAPSHOT,
      "F1",
    );
    expect(out.lines[0]).toContain("Fake");
    expect(b.count("Page.createIsolatedWorld")).toBe(2);
    expect(b.evals()).toHaveLength(3);
    expect(b.evals()[2]).toContain(DOM_MODULE_SOURCE);
  });

  test("other protocol errors, in-page exceptions and bad op names are not retried", async () => {
    const b = mockBrowser();
    b.failNext.set("Runtime.evaluate", "Some other failure");
    await expect(
      callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1"),
    ).rejects.toThrow("Some other failure");
    await expect(
      callIsolatedModule(b.cdp, SID, "dom", "", "readOnlyProbe", { kind: "nope" }, "F1"),
    ).rejects.toThrow("Unknown read-only probe");
    await expect(callIsolatedModule(b.cdp, SID, "action", ACTION, "go()//", 1, "F1")).rejects.toThrow(
      "Invalid isolated module op name",
    );
    expect(b.count("Runtime.evaluate")).toBe(2);
  });

  test("args are parsed as JSON in-page, never compiled", () => {
    const tricky = { s: 'a\u2028b\u2029"); throw 1; ("</script>' };
    const js = safeJsonArg(tricky);
    expect(js).not.toContain("\u2028");
    expect(new Function(`return ${js}`)()).toEqual(tricky);
    expect(safeJsonArg(undefined)).toBe("undefined");
  });

  test("close() forgets installed modules and never sends Runtime.enable", async () => {
    const b = mockBrowser();
    await callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT);
    b.cdp.close();
    await expect(
      callIsolatedModule(b.cdp, SID, "dom", "", "snapshot", READ_ONLY_SNAPSHOT, "F1"),
    ).rejects.toThrow();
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
    expect(Object.keys(lib).sort()).toEqual([...DOM_LIB_HELPERS, "snapshot"].sort());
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

  test("the lean dom module carries no probe code", () => {
    expect(DOM_MODULE_SOURCE).not.toContain("captcha-delivery");
    expect(DOM_MODULE_SOURCE).not.toContain("indexedDB");
  });

  test("the probe module answers storage-free kinds without dom and rejects unknown kinds", () => {
    const run = fakeDom([["p", {}, "hello"]]);
    const probe = run(PROBE_MODULE_SOURCE) as { readOnlyProbe: (p: unknown) => unknown };
    expect(Object.isFrozen(probe)).toBe(true);
    expect(probe.readOnlyProbe({ kind: "page_location" })).toEqual({
      url: "https://fake.test/",
      title: "Fake",
    });
    expect(probe.readOnlyProbe({ kind: "handoff_signals" })).toMatchObject({ challengeSignal: null });
    expect(() => probe.readOnlyProbe({ kind: "nope" })).toThrow("Unknown read-only probe");
    expect(() => probe.readOnlyProbe({ kind: "text_includes", text: "x" })).toThrow();
    run(DOM_MODULE_SOURCE);
    expect(
      probe.readOnlyProbe({ kind: "selector_exists", selector: "@e9", scope: { refs: "read_only" } }),
    ).toMatchObject({
      ok: false,
    });
  });
});
