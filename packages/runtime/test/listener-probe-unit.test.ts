// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { FakeChrome } from "../../engine/test/fake-chrome.ts";
import { isHeard } from "../src/executor/listeners.ts";

/** Minimal DOM: Node/Document prototypes carry the real getters; a form can shadow them with named children. */
function fakeDom() {
  class Node {
    constructor(
      readonly label: string,
      readonly parent: Node | null,
      readonly type = 1,
    ) {}
  }
  for (const [name, get] of [
    ["parentNode", (n: Node) => n.parent],
    ["nodeType", (n: Node) => n.type],
    ["tagName", (n: Node) => n.label.split("#")[0]?.toUpperCase()],
  ] as const) {
    Object.defineProperty(Node.prototype, name, {
      get(this: Node) {
        return get(this);
      },
    });
  }
  class Document extends Node {}
  Object.defineProperty(Document.prototype, "defaultView", { get: () => null });
  const doc = new Document("document", null, 9);
  const html = new Node("html", doc);
  const body = new Node("body", html);
  const listenerDiv = new Node("div#listener", body);
  const form = new Node("form#f", listenerDiv);
  const button = new Node("button", form);
  // <input name="parentNode" form="f"> outside the form: the form's named property now shadows parentNode.
  Object.defineProperty(form, "parentNode", { value: new Node("input[name=parentNode]", body) });
  const run = (expression: string) =>
    new Function("document", "Node", "Document", "ShadowRoot", "Element", `return ${expression}`)(
      { activeElement: button },
      Node,
      Document,
      undefined,
      Node,
    ) as Array<{ label: string }> | string;
  return { run };
}

describe("whether anything listens for an input", () => {
  test("a form's field called parentNode cannot hide what is around the form", async () => {
    const chrome = new FakeChrome();
    await isHeard(await chrome.control(), "press");
    const asked = chrome.of("Runtime.evaluate").map(({ params }) => String(params.expression));
    const path = fakeDom().run(asked.find((expression) => expression !== "window") ?? "");
    expect(Array.isArray(path) ? path.map((n) => n.label) : path).toEqual([
      ...["button", "form#f", "div#listener", "body", "html", "document"],
    ]);
  });

  /** A page of one element, `node`, and its window. Only `listener` listens. */
  const page = (listener: string, isThrown = false) =>
    new FakeChrome({
      "Runtime.evaluate": ({ params }) =>
        params.expression === "window"
          ? { result: { objectId: "window" } }
          : { result: { objectId: "path" }, ...(isThrown ? { exceptionDetails: { text: "Uncaught" } } : {}) },
      "Runtime.getProperties": { result: [{ name: "0", value: { objectId: "n0" } }] },
      "DOM.describeNode": { node: { backendNodeId: 1 } },
      "DOM.resolveNode": { object: { objectId: "node" } },
      "DOMDebugger.getEventListeners": ({ params }) => ({
        listeners: params.objectId === listener ? [{ type: "keydown" }] : [{ type: "scroll" }],
      }),
    }).control();

  test("the element or its window, or nobody", async () => {
    expect((await isHeard(await page("node"), "press")).isHeard).toBe(true);
    expect((await isHeard(await page("window"), "press")).isHeard).toBe(true);
    expect((await isHeard(await page("nobody"), "press")).isHeard).toBe(false);
  });

  test("when the page could not be searched it is unknown, never nobody", async () => {
    expect((await isHeard(await page("nobody", true), "press")).isHeard).toBeUndefined();
  });
});
