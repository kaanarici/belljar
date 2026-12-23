// SPDX-License-Identifier: Apache-2.0
// A Chrome that is nothing but the answers a test gives. What talks to it is the real client and the real control.
import type { NetworkReceipt } from "@belljar/contracts";
import { type CdpTransport, QuietCdpClient } from "../src/cdp.ts";
import { QuietBrowserControl } from "../src/control.ts";
import type { ControlOptions } from "../src/targets.ts";

export interface Asked {
  readonly id: number;
  readonly method: string;
  // biome-ignore lint/suspicious/noExplicitAny: a test knows what it sent
  readonly params: Record<string, any>;
  readonly sessionId?: string;
}
type Answer = object | ((asked: Asked) => object | Promise<object>);

export const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

export async function until(isTrue: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !isTrue(); waited += 5) {
    if (waited > 3_000) throw new Error(`never happened: ${what}`);
    await Bun.sleep(5);
  }
}

/** The function of Belljar's page code an expression calls, and with what. Undefined for any other expression. */
export function pageCall(expression: string): { op: string; args: unknown } | undefined {
  const [, op, args] = expression.match(/await m\["(\w+)"\]\((?:JSON\.parse\((".*")\))?\)\}/) ?? [];
  return op ? { op, args: args && JSON.parse(JSON.parse(args)) } : undefined;
}

export class FakeChrome {
  readonly asked: Asked[] = [];
  readonly cdp: QuietCdpClient;
  /** What page code answers, or an expression evaluates to. */
  page: (op: string, args: unknown) => unknown = () => ({});
  readonly #held = new Map<string, (() => void)[]>();
  #deliver: (raw: string) => void = () => {};

  constructor(readonly answers: Record<string, Answer> = {}) {
    const transport: CdpTransport = {
      send: (raw) => this.#onAsked(JSON.parse(raw)),
      onMessage: (handler) => {
        this.#deliver = handler;
      },
      onClose() {},
      close() {},
    };
    this.cdp = new QuietCdpClient(transport);
  }

  /** For a test that carries the messages itself: hands on what Chrome says, and returns where to put what it is asked. */
  over(deliver: (raw: string) => void): (raw: string) => void {
    this.#deliver = deliver;
    return (raw) => this.#onAsked(JSON.parse(raw));
  }

  #default({ method, params, sessionId = "" }: Asked): object | Promise<object> {
    const targetId = params.targetId ?? sessionId.replace(/^sess-/, "");
    switch (method) {
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: `frame-${sessionId}` } } };
      case "Page.createIsolatedWorld":
        return { executionContextId: 7 };
      case "Target.getTargetInfo":
        return {
          targetInfo: { targetId, type: "page", url: "about:blank", title: "", browserContextId: "ctx" },
        };
      case "Runtime.evaluate": {
        const call = pageCall(params.expression);
        const value = this.page(call?.op ?? "", call?.args ?? params.expression);
        return Promise.resolve(value).then((value) => ({
          result: { value: call ? JSON.stringify({ value }) : value },
        }));
      }
      default:
        return {};
    }
  }

  #onAsked(message: Asked): void {
    const asked = { ...message, params: message.params ?? {} };
    this.asked.push(asked);
    const answer = this.answers[asked.method];
    const reply = async () => {
      try {
        const result = await (typeof answer === "function"
          ? answer(asked)
          : (answer ?? this.#default(asked)));
        this.#deliver(JSON.stringify({ id: asked.id, result }));
      } catch (error) {
        this.#deliver(JSON.stringify({ id: asked.id, error: { code: -32000, message: String(error) } }));
      }
    };
    const held = this.#held.get(asked.method);
    if (held) held.push(reply);
    else queueMicrotask(reply);
  }

  of(method: string): Asked[] {
    return this.asked.filter((asked) => asked.method === method);
  }
  say(method: string, params: object, sessionId?: string): void {
    this.#deliver(JSON.stringify({ method, params, sessionId }));
  }

  /** Keeps the answers to a method back from now on. */
  hold(method: string): void {
    this.#held.set(method, []);
  }
  async heldBack(method: string, count = 1): Promise<void> {
    await until(() => (this.#held.get(method)?.length ?? 0) >= count, `${count} held ${method}`);
  }
  /** Gives one answer that was kept back: the oldest, or with `last` the newest. */
  async release(method: string, last = false): Promise<void> {
    const held = this.#held.get(method);
    (last ? held?.pop() : held?.shift())?.();
    await tick();
  }
  /** Gives all of them, and keeps nothing back any more. */
  async releaseAll(method: string): Promise<void> {
    const held = this.#held.get(method) ?? [];
    this.#held.delete(method);
    for (const reply of held) reply();
    await tick();
  }

  control(options: Partial<ControlOptions> = {}): Promise<QuietBrowserControl> {
    return QuietBrowserControl.attach({
      ...{ leaseId: "lease-1", principalId: "p-1", generation: 1, capability: "full" },
      ...{ deadlineMs: Date.now() + 60_000, sessionId: "sess-A", cdp: this.cdp, assertActive: () => {} },
      broker: fakeBroker(),
      egressPolicy: { allowPublicInternet: true, followOffsiteRedirects: true },
      readiness: { engineVersion: "test", engineDigest: "test" } as ControlOptions["readiness"],
      ...options,
    });
  }

  /** One request of a tab, start to end. */
  request(
    requestId: string,
    url: string,
    {
      type = "Fetch",
      method = "GET",
      status = 200,
      headers = { "content-type": "application/json" } as Record<string, string>,
      bytes = 2,
      sessionId = "sess-A",
      ...more
    } = {} as { type?: string; method?: string; status?: number; bytes?: number; sessionId?: string } & {
      headers?: Record<string, string>;
      frameId?: string;
      initiator?: object;
    },
  ) {
    const { frameId, initiator } = more;
    return {
      start: () =>
        this.say(
          "Network.requestWillBeSent",
          { requestId, type, frameId, initiator, request: { url, method, headers: {} } },
          sessionId,
        ),
      answer: () =>
        this.say(
          "Network.responseReceived",
          { requestId, type, frameId, response: { status, headers } },
          sessionId,
        ),
      finish: () => this.say("Network.loadingFinished", { requestId, encodedDataLength: bytes }, sessionId),
      fail: (errorText = "net::ERR_FAILED", canceled = false) =>
        this.say("Network.loadingFailed", { requestId, errorText, canceled }, sessionId),
      all() {
        this.start();
        this.answer();
        this.finish();
      },
    };
  }
}

/** A proxy that has seen only what a test says. */
export function fakeBroker(
  receipts: NetworkReceipt[] = [],
  hasUpstreamProxy = false,
): ControlOptions["broker"] {
  return {
    ...{ droppedReceipts: 0, hasUpstreamProxy, getReceipts: () => receipts, onReceipt: () => () => {} },
    ...{ getTotalBytes: () => 0, getMeteringStats: () => ({}), recordExternalStripped: () => {} },
  } as unknown as ControlOptions["broker"];
}
