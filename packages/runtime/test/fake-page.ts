// SPDX-License-Identifier: Apache-2.0
import { type CdpTransport, QuietBrowserControl, QuietCdpClient } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

type Attach = Parameters<typeof QuietBrowserControl.attach>[0];

/** A session on a browser that answers every command but shows only the pictures a test gives it. */
export async function fakeSession(replies: Record<string, object> = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let deliver: (raw: string) => void = () => {};
  const transport: CdpTransport = {
    send(raw) {
      const { id, method, params = {} } = JSON.parse(raw);
      calls.push({ method, params });
      queueMicrotask(() => deliver(JSON.stringify({ id, result: replies[method] ?? {} })));
    },
    onMessage(handler) {
      deliver = handler;
    },
    onClose() {},
    close() {},
  };
  replies["Target.getTargetInfo"] ??= { targetInfo: { targetId: "tab-1" } };
  replies["Page.captureScreenshot"] ??= { data: "c3RpbGw=" };
  const control = await QuietBrowserControl.attach({
    leaseId: "lease-1",
    principalId: "p-1",
    generation: 1,
    capability: "full",
    role: "owner",
    deadlineMs: Date.now() + 60_000,
    cdp: new QuietCdpClient(transport),
    sessionId: "sess-1",
    preEnabled: true,
    broker: {} as Attach["broker"],
    egressPolicy: {},
    readiness: {} as Attach["readiness"],
    assertActive: () => {},
  });
  return {
    session: new RuntimeSession(control),
    show(picture: Uint8Array | string, width = 800, height = 600) {
      const data = Buffer.from(picture).toString("base64");
      const params = { sessionId: 1, data, metadata: { deviceWidth: width, deviceHeight: height } };
      deliver(JSON.stringify({ method: "Page.screencastFrame", sessionId: "sess-1", params }));
      return data;
    },
    count: (method: string) => calls.filter((call) => call.method === method).length,
    asked: (method: string) => calls.filter((call) => call.method === method).map(({ params }) => params),
  };
}

export async function until(isTrue: () => boolean, what: string): Promise<void> {
  for (let waited = 0; !isTrue(); waited += 5) {
    if (waited > 3_000) throw new Error(`never happened: ${what}`);
    await Bun.sleep(5);
  }
}
