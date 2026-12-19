// SPDX-License-Identifier: Apache-2.0
import type { ActionStep } from "@belljar/sdk";
import type { AgentRunOp } from "../src/browse-agent.ts";
import type { BrowseSessionCursor } from "../src/browse-state.ts";

const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
] as const;

export function withUnsetProxy<T>(fn: () => Promise<T>): Promise<T> {
  const saved: Partial<Record<(typeof PROXY_KEYS)[number], string | undefined>> = {};
  for (const k of PROXY_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  return fn().finally(() => {
    for (const k of PROXY_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

export function cliFixture() {
  const cursor: BrowseSessionCursor = {
    sessionName: "demo",
    endpoint: "http://127.0.0.1:9999",
    isLocalDaemon: true,
    handle: "h1",
    leaseId: "l1",
    generation: 1,
    deadlineMs: Date.now() + 60_000,
    latestSnapshotId: 1,
    humanInteractionSeq: 0,
    updatedAtMs: Date.now(),
  };
  const fakeRunOp: AgentRunOp = (async (op: string, args: unknown) => {
    const meta = {
      seq: 1,
      latestSnapshotId: 1,
      humanInteractionSeq: 0,
      handoffState: "active" as const,
      networkEnabled: false,
    };
    if (op === "snapshot") {
      return {
        ok: true as const,
        reply: {
          meta,
          value: {
            snapshotId: 1,
            url: "https://shop.example/search",
            title: "Shop",
            diffMode: "full" as const,
            tree: 'textbox @e1 "Search"\nbutton @e2 "Go"\nlink @e3 "Widget"',
            nodes: {
              "@e1": { ref: "@e1", role: "textbox", tag: "input", name: "Search" },
              "@e2": { ref: "@e2", role: "button", tag: "button", name: "Go" },
              "@e3": { ref: "@e3", role: "link", tag: "a", name: "Widget", href: "/items/widget" },
            },
          },
        },
      };
    }
    if (op === "handoffDetect") {
      return {
        ok: true as const,
        reply: { meta, value: { needed: false, url: "https://shop.example/search" } },
      };
    }
    const step = (args as { step: ActionStep }).step;
    return {
      ok: true as const,
      reply: {
        meta,
        value: {
          ok: true,
          effect: "confirmed" as const,
          op: step.op,
          url: "https://shop.example/search",
          evidence: step.op === "fill" && "value" in step ? { valueReadback: step.value } : {},
        },
      },
    };
  }) as unknown as AgentRunOp;
  return { cursor, fakeRunOp };
}
