// SPDX-License-Identifier: Apache-2.0
import { describe, expect, mock, test } from "bun:test";
import type { BrowserControl } from "@belljar/contracts";
import * as engineInternal from "@belljar/engine/internal";

type GuardedHandle = NonNullable<ReturnType<typeof engineInternal.getGuardedControlBridge>>;
const fakeHandles = new WeakMap<BrowserControl, GuardedHandle>();
const realEngine = { ...engineInternal };
mock.module("@belljar/engine/internal", () => ({
  ...realEngine,
  getGuardedControlBridge: (control: BrowserControl) =>
    fakeHandles.get(control) ?? realEngine.getGuardedControlBridge(control),
}));

const { ACTION_LIB_SOURCE, callAction } = await import("../src/executor/action-lib.ts");
const { opExpression, SETTLE_OP, settledPageExpression } = await import("../src/executor/action-dom.ts");
const { captureSnapshot } = await import("../src/snapshot.ts");
const { prepareActionableTarget } = await import("../src/executor/target.ts");
const Settle = await import("../src/executor/settle.ts");
const { executeFill } = await import("../src/executor/ops.ts");
const { executeScroll, executeSelect } = await import("../src/executor/page-ops.ts");

/** Names the engine guarantees on the installed `dom` module (the W115A contract). */
const DOM_CONTRACT = new Set(
  "__belljarP __belljarSnapshotSlot __pTag __pId __pAttr __pHasAttr __pConnected __pText __pChildren __pChildNodes __pShadow __pOwnerDoc __pRootNode __pRect __pIframeDoc __pVal __pChecked __pDisabled __pClean __pStyle __pVisible __pStrictlyVisible __pInferRole __pIsInteractive __pLabelFor __pRowContext __belljarViewportRect __belljarResolvePinned __belljarProbeTarget __belljarResolveAll __belljarTextIncludes __belljarWalkVisible".split(
    " ",
  ),
);

const READY = {
  ok: true,
  rerenderSurvived: false,
  cx: 5,
  cy: 5,
  width: 10,
  height: 10,
  tag: "input",
  pre: {},
};
const MODULE_RESULTS: Record<string, unknown> = {
  snapshot: {
    url: "https://a.test/",
    title: "",
    lines: ["page"],
    nodes: {},
    nodeCount: 1,
    interactiveCount: 0,
  },
  target: READY,
  settle: {
    url: "https://a.test/",
    activeElementDesc: "",
    targetConnected: true,
    totalMutations: 0,
    domDigest: "",
  },
  preObserver: { url: "https://a.test/" },
  disconnectObserver: undefined,
  fill: { ok: true, rerenderSurvived: false },
  select: { ok: true, selected: "b" },
  scroll: {
    ok: true,
    scrollTop: 0,
    scrollHeight: 10,
    clientHeight: 10,
    rerenderSurvived: false,
    scrollChanged: false,
  },
  isFocused: true,
};

function harness(withModules: boolean) {
  const calls: Array<{ key: string; op: string; args: unknown }> = [];
  const evals: string[] = [];
  const control = {
    leaseId: "lease-1",
    capability: "full",
    role: "owner",
    evaluateIsolated: async <T>(expression: string): Promise<T> => {
      evals.push(expression);
      // Every one-shot eval must still parse as a script expression.
      expect(() => new Function(`return ${expression};`)).not.toThrow();
      if (!expression.includes("const __result")) return MODULE_RESULTS.snapshot as T;
      if (expression.includes("disconnectIfDirectChange")) return MODULE_RESULTS.settle as T;
      return READY as T;
    },
  } as unknown as BrowserControl;
  if (withModules) {
    const handle = {
      callIsolatedModule: async (key: string, source: string, op: string, args?: unknown) => {
        calls.push({ key, op, args });
        expect(source.length > 0).toBe(key !== "dom");
        return MODULE_RESULTS[op];
      },
    } as unknown as GuardedHandle;
    fakeHandles.set(control, handle);
  }
  return { control, calls, evals };
}

async function exercise(control: BrowserControl) {
  const input = {
    control,
    bridge: null,
    ctx: {},
    expectedSnapshotId: 3,
    timeoutMs: 50,
    humanize: null,
    checkInterference: () => {},
  };
  await captureSnapshot(control, {}, null);
  await prepareActionableTarget(control, "@e1", {
    timeoutMs: 50,
    requireEnabled: true,
    requireHitTest: true,
  });
  await Settle.startGlobalPreObserver(control);
  await Settle.readPostActionState(control, { disconnect: true });
  await Settle.disconnectActionObserver(control);
  await executeFill(input, "@e1", "hello");
  await executeSelect(input, "@e2", "b");
  await executeScroll(input, { op: "scroll", target: "@e3", y: 0 });
  await callAction(control, "isFocused", { target: "@e1", snapshotId: 3 });
}

describe("installed action library", () => {
  test("ACTION_LIB_SOURCE evaluates to a frozen object of callable ops reading only the dom contract", () => {
    const sym = Symbol.for("belljar.isolated.dom");
    const prev = (globalThis as Record<PropertyKey, unknown>)[sym];
    const stubDom = Object.fromEntries([...DOM_CONTRACT].map((k) => [k, () => {}]));
    (globalThis as Record<PropertyKey, unknown>)[sym] = stubDom;
    try {
      const mod = new Function(`return (${ACTION_LIB_SOURCE});`)() as Record<string, unknown>;
      expect(typeof mod).toBe("object");
      expect(mod).not.toBeNull();
      expect(Object.isFrozen(mod)).toBe(true);
      for (const op of [
        "target",
        "settle",
        "preObserver",
        "postNav",
        "disconnectObserver",
        "isFocused",
        "fill",
        "select",
        "scroll",
        "focus",
        "click",
        "uploadCheck",
        "frameHit",
      ]) {
        expect(typeof mod[op]).toBe("function");
      }
    } finally {
      if (prev === undefined) delete (globalThis as Record<PropertyKey, unknown>)[sym];
      else (globalThis as Record<PropertyKey, unknown>)[sym] = prev;
    }
    const declared = new Set([...ACTION_LIB_SOURCE.matchAll(/(?:const|let) (__\w+)/g)].map((m) => m[1]));
    const imported = /const \{ ([^}]+) \} = D;/.exec(ACTION_LIB_SOURCE)?.[1]?.split(", ") ?? [];
    for (const name of imported) expect(DOM_CONTRACT.has(name)).toBe(true);
    for (const [name] of ACTION_LIB_SOURCE.matchAll(/(?<![.\w])__(?:p|belljar)[A-Z]\w*/g)) {
      expect(imported.includes(name) || declared.has(name)).toBe(true);
    }
  });

  test("hot ops go through callIsolatedModule when the engine offers it", async () => {
    const { control, calls, evals } = harness(true);
    await exercise(control);
    expect(evals).toEqual([]);
    expect(calls[0]).toMatchObject({ key: "dom", op: "snapshot", args: { scope: { refs: "owner" } } });
    expect(new Set(calls.slice(1).map((c) => c.key))).toEqual(new Set(["action"]));
    for (const op of [
      "target",
      "settle",
      "preObserver",
      "disconnectObserver",
      "fill",
      "select",
      "scroll",
      "isFocused",
    ]) {
      expect(calls.some((c) => c.op === op)).toBe(true);
    }
    // A click now ships op arguments, not the 90 KB helper bundle.
    const targetCall = calls.find((c) => c.op === "target");
    expect(JSON.stringify(targetCall?.args).length).toBeLessThan(200);
  });

  test("controls without the module caller fall back to one-shot isolated evals", async () => {
    const { control, calls, evals } = harness(false);
    await exercise(control);
    expect(calls).toEqual([]);
    expect(evals.length).toBeGreaterThanOrEqual(9);
  });

  test("cross-origin frame controls always use their own frame-scoped eval", async () => {
    const { control, calls, evals } = harness(true);
    const framed = Object.assign(Object.create(control), { frameIndex: 0, frameOffset: { x: 0, y: 0 } });
    fakeHandles.set(framed, fakeHandles.get(control) as GuardedHandle);
    await callAction(framed, "isFocused", { target: "@e1" });
    expect(calls).toEqual([]);
    expect(evals.length).toBe(1);
  });

  test("the fused-snapshot settle eval still parses", () => {
    const args = { disconnect: true };
    expect(() => new Function(`return ${settledPageExpression(args, "({ lines: [] })")};`)).not.toThrow();
    expect(() => new Function(`return ${opExpression(SETTLE_OP, args)};`)).not.toThrow();
  });
});

describe("zero-timer post-action readback", () => {
  test("SETTLE_OP resolves immediately without fixed quiet timers and reports persistent causal mutations", async () => {
    const dom = Symbol.for("belljar.isolated.dom");
    const layoutSym = Symbol.for("belljar.isolated.layout");
    const g = globalThis as Record<PropertyKey, unknown>;
    const node = {
      nodeType: 1,
      childNodes: { length: 1 },
      textContent: "saved",
    };
    const fakeDom = {
      __belljarP: {},
      __pConnected: () => true,
      __pTag: () => "DIV",
      __pVal: () => "",
      __pInferRole: () => "generic",
      __pChecked: () => false,
      __pText: () => node.textContent,
      __pAttr: () => null,
    };
    const document = { title: "t", querySelectorAll: () => ({ length: 1 }) };
    g[dom] = fakeDom;
    g[layoutSym] = {
      rects: new WeakMap(),
      layoutMut: new WeakMap(),
      ambientMut: new WeakMap(),
      actionActive: true,
      obs: {},
    };
    g.__belljarActionObs = {
      observer: { disconnect: () => {} },
      totalMutations: 1,
      causalMutations: 1,
      mutTrack: new Map([
        [
          node,
          {
            firstAt: 0,
            lastAt: 0,
            distinctTicks: 1,
            touchedChildList: true,
            beforeText: "idle",
            beforeChildCount: 1,
            addedNodes: new Set(),
            removedNodes: new Set(),
            attrOld: new Map(),
            charOld: new Map(),
          },
        ],
      ]),
    };
    try {
      const lib = new Function("document", "location", `return (${ACTION_LIB_SOURCE});`)(document, {
        href: "https://a.test/",
      }) as { settle: (a: unknown) => Promise<{ persistentDomChanged: boolean }> };
      const start = performance.now();
      const res = await lib.settle({ disconnect: true });
      expect(performance.now() - start).toBeLessThan(20);
      expect(res.persistentDomChanged).toBe(true);

      // Mutations occurring outside the input turn (e.g. unrelated setTimeout) do not count as persistent causal changes.
      g.__belljarActionObs = {
        observer: { disconnect: () => {} },
        totalMutations: 1,
        causalMutations: 1,
        mutTrack: new Map([
          [
            node,
            {
              firstAt: 0,
              lastAt: 0,
              distinctTicks: 1,
              fromInputTurn: false,
              touchedChildList: true,
              beforeText: "idle",
              beforeChildCount: 1,
              addedNodes: new Set(),
              removedNodes: new Set(),
              attrOld: new Map(),
              charOld: new Map(),
            },
          ],
        ]),
      };
      const nonTurn = await lib.settle({ disconnect: true });
      expect(nonTurn.persistentDomChanged).toBe(false);
    } finally {
      delete g[dom];
      delete g[layoutSym];
      g.__belljarActionObs = null;
    }
  });
});
