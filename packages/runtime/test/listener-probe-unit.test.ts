// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import type { CdpSessionBridge } from "../src/cdp-bridge.ts";
import { probeTargetActivationListeners } from "../src/executor/listener-probe.ts";

type Reply = Record<string, unknown>;

/** A bridge that answers the probe's CDP calls from `answer` and records every `Runtime.evaluate` expression. */
function fakeBridge(answer: (method: string, params: Reply) => Reply | undefined) {
  const expressions: string[] = [];
  const bridge = {
    sessionId: "S1",
    isClosed: false,
    send: async (method: string, params: Reply = {}) => {
      if (method === "Runtime.evaluate") expressions.push(String(params.expression));
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1" } } };
      if (method === "Page.createIsolatedWorld") return { executionContextId: 7 };
      return answer(method, params) ?? {};
    },
  } as unknown as CdpSessionBridge;
  return { bridge, expressions };
}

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

describe("activation listener probe", () => {
  test("the ancestor walk cannot be redirected by a clobbered form.parentNode", async () => {
    const { bridge, expressions } = fakeBridge(() => undefined);
    await probeTargetActivationListeners(bridge, "press", undefined, undefined);
    const path = fakeDom().run(expressions.find((e) => e !== "window") ?? "");
    expect(Array.isArray(path) ? path.map((n) => n.label) : path).toEqual([
      "button",
      "form#f",
      "div#listener",
      "body",
      "html",
      "document",
    ]);
  });

  test("a probe script that throws is unknown, never 'no listener'", async () => {
    const { bridge } = fakeBridge((method, params) => {
      if (method === "Runtime.evaluate") {
        return params.expression === "window"
          ? { result: { objectId: "win" } }
          : { result: { objectId: "thrown" }, exceptionDetails: { text: "Uncaught" } };
      }
      if (method === "Runtime.getProperties") {
        return {
          result: [
            { name: "0", value: { objectId: "n0" } },
            { name: "length", value: { value: 1 } },
          ],
        };
      }
      if (method === "DOM.describeNode") return { node: { backendNodeId: 1 } };
      if (method === "DOM.resolveNode") return { object: { objectId: "m0" } };
      if (method === "DOMDebugger.getEventListeners") return { listeners: [] };
      return undefined;
    });
    expect(await probeTargetActivationListeners(bridge, "press", undefined, undefined)).toEqual({
      known: false,
      hasListener: false,
    });
  });
});
