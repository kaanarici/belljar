// SPDX-License-Identifier: Apache-2.0
import { expect } from "bun:test";
import { ActionRefusalError, describeSessionCapabilities } from "@belljar/contracts";
import { type BelljarBrowser, UnsupportedRemoteOperationError } from "@belljar/sdk";
import { createMcpHandler } from "../src/mcp.ts";
export const TREE = 'page "Fake"\n  button @e1 "Say \\"hi\\""\n  textbox @e2 "Email"';
export const DIFF_TREE = '+ status "done"';

export interface Reply {
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string; inputSchema: Record<string, unknown> }>;
  };
  error?: { code: number; message: string };
}

interface FakeLog {
  opens: Array<Record<string, unknown>>;
  runs: Array<{ session: number; steps: unknown[]; options?: Record<string, unknown> }>;
  tabCalls: string[];
  handoffCalls: string[];
  endpointClosures: number;
  liveViewClosures: number;
}

/** Mutable knobs read at call time, so a test can change page state between calls. */
export interface FakeControl {
  /** Declarative form names the page currently exposes (overrides `forms`). */
  formNames?: string[];
  gotoGate?: Promise<void>;
  failOpen?: boolean;
  liveViewGate?: Promise<void>;
  liveViewCloseFails?: boolean;
  /** Set by the fake once a page is shown: the person presses Return control (or Resume) on it. */
  personReturns?: () => void;
}
type FakeOptions = {
  forms?: boolean;
  api?: boolean;
  apiOrigin?: string;
  remote?: boolean;
  ctl?: FakeControl;
};

const formTool = (name: string) => ({
  name,
  source: "declarative_form",
  description: name === "add_item" ? "Add" : `Form ${name}`,
  inputSchema: { type: "object", properties: { title: { type: "string" } } },
});

/** Deterministic stand-in for the SDK browser: no Chrome, no network. */
function fakeBrowser(log: FakeLog, opts: FakeOptions = {}): () => BelljarBrowser {
  const ctl = opts.ctl ?? {};
  let opened = 0;
  return () =>
    ({
      async open(o: Record<string, unknown>) {
        log.opens.push(o);
        if (ctl.failOpen) throw new Error("open failed");
        const index = ++opened;
        const ttlMs = typeof o.ttlMs === "number" ? o.ttlMs : 0;
        const deadlineMs = Date.now() + ttlMs;
        const tabs = [{ targetId: "t1", url: "https://a.test/", title: "Fake", active: true }];
        const apiOrigin = opts.apiOrigin ?? "https://a.test";
        const webMcpTools = () => (ctl.formNames ?? (opts.forms ? ["add_item"] : [])).map(formTool);
        const personaSummary =
          o.persona !== undefined || o.stealth
            ? { id: "fake-desktop:de", preset: "desktop", geo: "DE" }
            : undefined;
        return {
          lease: { deadlineMs },
          ...(personaSummary ? { persona: personaSummary } : {}),
          capabilities: () =>
            describeSessionCapabilities({
              transport: opts.remote ? "remote" : "local",
              role: "owner",
              capability: "full",
            }),
          goto: async (url: string) => {
            await ctl.gotoGate;
            return { url, status: 200, receipt: { outcome: "ok" } };
          },
          snapshot: async () => ({
            snapshotId: 1,
            url: "https://a.test/",
            title: "Fake",
            diffMode: "full",
            nodes: { "@e1": {}, "@e2": {} },
            tree: TREE,
            webMcpTools: webMcpTools(),
          }),
          searchSnapshot: async () => ({
            matchText: 'button @e1 "Say \\"hi\\""',
            totalLines: 3,
            matchedLines: 1,
          }),
          armedOneShotDialogGen: () => null,
          expireOneShotDialog: async () => {},
          run: async (steps: Array<{ op: string }>, options?: Record<string, unknown>) => {
            log.runs.push({ session: index, steps, ...(options ? { options } : {}) });
            return {
              ok: true,
              outcome: "ok",
              url: "https://a.test/",
              title: "Fake",
              steps: steps.map((s, i) => ({ index: i, op: s.op, ok: true })),
              snapshot: { snapshotId: 2, diffMode: "diff", tree: DIFF_TREE, webMcpTools: webMcpTools() },
            };
          },
          apiExchanges: () => (opts.api ? [{}] : []),
          exportApiSpec: async () => ({
            endpoints: opts.api
              ? [
                  {
                    method: "GET",
                    origin: apiOrigin,
                    urlTemplate: `${apiOrigin}/api/items`,
                    sampleUrl: `${apiOrigin}/api/items`,
                    requestHeaders: {},
                    pathParams: [],
                    queryParams: {},
                  },
                ]
              : [],
          }),
          ...handoffTools(log, opts, ctl, index),
          tabs: async () => {
            log.tabCalls.push("list");
            return tabs;
          },
          newTab: async (url?: string) => {
            log.tabCalls.push(`new:${url ?? ""}`);
            const tab = {
              targetId: `t${tabs.length + 1}`,
              url: url ?? "about:blank",
              title: "",
              active: false,
            };
            tabs.push(tab);
            return tab;
          },
          switchTab: async (id: string) => {
            log.tabCalls.push(`switch:${id}`);
            return tabs[0];
          },
          closeTab: async (id: string) => {
            log.tabCalls.push(`close:${id}`);
          },
          close: async () => ({ outcome: "ok" }),
        };
      },
      close: async () => {},
    }) as unknown as BelljarBrowser;
}

export function harness(options: Parameters<typeof createMcpHandler>[0] = {}, fake: FakeOptions = {}) {
  const log: FakeLog = {
    opens: [],
    runs: [],
    tabCalls: [],
    handoffCalls: [],
    endpointClosures: 0,
    liveViewClosures: 0,
  };
  const handler = createMcpHandler({ createBrowser: fakeBrowser(log, fake), ...options });
  let id = 0;
  const rpc = async (method: string, params?: unknown): Promise<Reply> =>
    (await handler.handle({ jsonrpc: "2.0", id: ++id, method, ...(params ? { params } : {}) })) as Reply;
  const call = (name: string, args: unknown) => rpc("tools/call", { name, arguments: args });
  const meta = (r: Reply): Record<string, unknown> => {
    expect(r.result?.isError).toBeUndefined();
    return JSON.parse(r.result?.content?.[0]?.text ?? "null");
  };
  const err = (r: Reply): { code: string; message: string } => {
    expect(r.result?.isError).toBe(true);
    return (JSON.parse(r.result?.content?.[0]?.text ?? "{}") as { error: { code: string; message: string } })
      .error;
  };
  const tools = async () => (await rpc("tools/list")).result?.tools ?? [];
  return { log, handler, rpc, call, meta, err, tools };
}

function handoffTools(log: FakeLog, opts: FakeOptions, ctl: FakeControl, index: number) {
  let handoffState: "active" | "paused_for_human" = "active";
  // As in the real writer gate: a shown page is the person's to give back.
  let undecided = false;
  const giveBack = () => {
    if (undecided) throw new ActionRefusalError("controller_busy", "not_approved");
    handoffState = "active";
  };
  return {
    handoff: () => ({
      get state() {
        return handoffState;
      },
      pause: async (reason = "manual", options: { review?: boolean } = {}) => {
        log.handoffCalls.push(options.review ? `review:${reason}` : `pause:${reason}`);
        handoffState = "paused_for_human";
        if (options.review) {
          undecided = true;
          ctl.personReturns = () => {
            undecided = false;
          };
        }
        return { state: handoffState };
      },
      resume: async () => {
        log.handoffCalls.push("resume");
        giveBack();
        return { state: "resumed" };
      },
      cancel: async () => {
        log.handoffCalls.push("cancel");
        giveBack();
        return { state: handoffState };
      },
    }),
    openHandoffEndpoint: async (ho: { reason?: string; ttlMs?: number; includeViewerUrl?: boolean } = {}) => {
      if (opts.remote) throw new UnsupportedRemoteOperationError("openHandoffEndpoint");
      const reason = ho.reason ?? "manual";
      log.handoffCalls.push(`endpoint:${reason}`);
      handoffState = "paused_for_human";
      let closed = false;
      let status: "paused" | "resumed" | "cancelled" | "expired" = "paused";
      undecided = true;
      ctl.personReturns = () => {
        undecided = false;
        closed = true;
        status = "resumed";
        handoffState = "active";
      };
      const baseUrl = `http://127.0.0.1:410${index}`;
      return {
        handoffId: `h_${index}`,
        reason,
        url: baseUrl,
        ...(ho.includeViewerUrl ? { viewerUrl: `${baseUrl}/view#token=tok_${index}` } : {}),
        expiresAtMs: Date.now() + (ho.ttlMs ?? 60_000),
        get status() {
          return status;
        },
        get isClosed() {
          return closed;
        },
        activeViewers: 0,
        close: async () => {
          if (closed) return;
          closed = true;
          status = "cancelled";
          log.endpointClosures += 1;
        },
      };
    },
    openLiveView: async (lv: { mode?: string; ttlMs?: number } = {}) => {
      log.handoffCalls.push(`live_view:${lv.mode ?? "watch"}`);
      await ctl.liveViewGate;
      let closed = false;
      return {
        url: `https://remote.test/live/${index}#token=lv_${index}`,
        expiresAtMs: Date.now() + (lv.ttlMs ?? 60_000),
        get isClosed() {
          return closed;
        },
        close: async () => {
          if (closed) return;
          if (ctl.liveViewCloseFails) throw new Error("revoke failed");
          closed = true;
          log.liveViewClosures += 1;
        },
      };
    },
  };
}
