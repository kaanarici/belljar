// SPDX-License-Identifier: Apache-2.0
// A real browser, a gateway to it, and a client that talks CDP the way Playwright does.
import type { ControlRole } from "@belljar/contracts";
import { LocalLeaseProvider } from "@belljar/engine";
import { getGuardedControlBridge } from "@belljar/engine/internal";
import { CdpGateway, serveCdp } from "../src/index.ts";

export interface Answer {
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code: number; readonly message: string };
}
type Message = Answer & {
  id?: number | null;
  method?: string;
  params?: Record<string, unknown>;
  sessionId?: string;
};

export async function connect(url: string, token: string) {
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } } as never);
  const closed = new Promise<number>((resolve) => {
    ws.onclose = ({ code }) => resolve(code);
  });
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("the endpoint refused the socket"));
  });
  const messages: Message[] = [];
  const heard = new Set<() => void>();
  ws.onmessage = ({ data }) => {
    messages.push(JSON.parse(String(data)));
    for (const listener of heard) listener();
  };
  let lastId = 0;
  const until = async <T>(find: () => T | undefined): Promise<T> => {
    for (;;) {
      const found = find();
      if (found !== undefined) return found;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("the gateway did not answer")), 8_000);
        const listener = () => {
          clearTimeout(timer);
          heard.delete(listener);
          resolve();
        };
        heard.add(listener);
      });
    }
  };
  return {
    closed,
    messages,
    raw: (text: string) => ws.send(text),
    ask(method: string, params?: object, sessionId?: string): Promise<Answer> {
      lastId += 1;
      const id = lastId;
      ws.send(JSON.stringify({ id, method, params, sessionId }));
      const answer = until(() => messages.find((message) => message.id === id));
      // A test may ask and not wait; what the gateway then never answers must not fail a later test.
      answer.catch(() => {});
      return answer;
    },
    event: (method: string, matches: (message: Message) => boolean = () => true) =>
      until(() => messages.find((message) => message.method === method && matches(message))),
    close: () => ws.close(),
  };
}

export async function withLease<T>(
  use: (lease: {
    readonly control: Awaited<ReturnType<LocalLeaseProvider["openControl"]>>;
    readonly handle: NonNullable<ReturnType<typeof getGuardedControlBridge>>;
    readonly endpoint: (
      role: ControlRole,
      options?: Partial<Parameters<typeof CdpGateway.open>[0]>,
    ) => Promise<ReturnType<typeof serveCdp> & { readonly gateway: CdpGateway }>;
    readonly end: () => Promise<unknown>;
  }) => Promise<T>,
  origins: readonly string[] = [],
): Promise<T> {
  const provider = new LocalLeaseProvider({ warmPoolSize: 0, maxConcurrent: 1 });
  const stops: (() => void)[] = [];
  try {
    const deadlineMs = Date.now() + 60_000;
    const acquired = await provider.acquire(
      {
        principalId: "driver",
        engineDigest: provider.engineInfo.digest,
        renderProfile: { mode: "headless-new", viewport: { width: 800, height: 600 } },
        egressPolicy: { allowLoopbackOrigins: [...origins] },
        deadlineMs,
      },
      "driver",
      deadlineMs,
    );
    if (!acquired.ok) throw new Error(`no browser: ${acquired.reason}`);
    const { lease, controlToken } = await provider.ready(acquired);
    const control = await provider.openControl(lease, "full", { token: controlToken.token });
    const handle = getGuardedControlBridge(control);
    if (!handle) throw new Error("no CDP connection");
    const end = () => provider.end(lease.leaseId, lease.generation, "completed");
    return await use({
      control,
      handle,
      end,
      async endpoint(role, options) {
        const gateway = await CdpGateway.open({
          control,
          role,
          writerId: `driver-${stops.length}`,
          ...options,
        });
        const served = serveCdp(gateway, lease.leaseId);
        stops.push(served.stop);
        return { ...served, gateway };
      },
    });
  } finally {
    for (const stop of stops) stop();
    await provider.close();
  }
}
