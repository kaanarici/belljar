// SPDX-License-Identifier: Apache-2.0
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type CdpTransport, QuietBrowserControl, QuietCdpClient } from "@belljar/engine";
import { RuntimeSession } from "../src/session.ts";

/** A real QuietBrowserControl over a scripted CDP transport: no Chrome. */
async function fakeChrome() {
  const calls: string[] = [];
  let deliver: ((raw: string) => void) | undefined;
  const transport: CdpTransport = {
    send(raw: string) {
      const msg = JSON.parse(raw) as { id: number; method: string };
      calls.push(msg.method);
      queueMicrotask(() => deliver?.(JSON.stringify({ id: msg.id, result: {} })));
    },
    onMessage(handler) {
      deliver = handler;
    },
    onClose() {},
    close() {},
  };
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
    broker: {} as Parameters<typeof QuietBrowserControl.attach>[0]["broker"],
    egressPolicy: {},
    readiness: {} as Parameters<typeof QuietBrowserControl.attach>[0]["readiness"],
    assertActive: () => {},
  });
  const emitFrame = (bytes: Buffer) =>
    deliver?.(
      JSON.stringify({
        method: "Page.screencastFrame",
        sessionId: "sess-1",
        params: {
          sessionId: 1,
          data: bytes.toString("base64"),
          metadata: { deviceWidth: 800, deviceHeight: 600 },
        },
      }),
    );
  const count = (method: string) => calls.filter((m) => m === method).length;
  return { control, emitFrame, count };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const jpeg = (tag: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(tag)]);

describe("recorder and live view share one CDP screencast", () => {
  test("one start, the recorder leaving keeps live view streaming, the last viewer stops it", async () => {
    const chrome = await fakeChrome();
    const session = new RuntimeSession(chrome.control);
    const chunks: string[] = [];
    const sink = { write: (chunk: string) => void chunks.push(chunk), end: () => {} };

    const [, viewer] = await Promise.all([
      session.startRecording(),
      session.addLiveViewer(sink, { ttlMs: 60_000, tokenId: "t1" }),
    ]);
    expect(chrome.count("Page.startScreencast")).toBe(1);
    expect(session.liveViewStatus).toEqual({ viewers: 1, streaming: true });

    const first = jpeg("frame-1");
    chrome.emitFrame(first);
    const manifest = session.recordingManifest();
    expect(manifest.frameCount).toBe(1);
    expect(manifest.frames[0]).toMatchObject({ deviceWidth: 800, deviceHeight: 600 });
    expect(readFileSync(manifest.frames[0]?.filePath ?? "")).toEqual(first);
    const sseFrames = () => chunks.filter((c) => c.startsWith("event: frame"));
    expect(sseFrames().at(-1)).toContain(first.toString("base64"));

    await session.stopRecording();
    await flush();
    expect(chrome.count("Page.stopScreencast")).toBe(0);
    const second = jpeg("frame-2");
    chrome.emitFrame(second);
    expect(sseFrames().at(-1)).toContain(second.toString("base64"));
    expect(session.recordingManifest().frameCount).toBe(1);

    viewer.remove();
    await flush();
    expect(chrome.count("Page.stopScreencast")).toBe(1);
    expect(session.liveViewStatus).toEqual({ viewers: 0, streaming: false });
    await session.close();
    expect(chrome.count("Page.startScreencast")).toBe(1);
    expect(chrome.count("Page.stopScreencast")).toBe(1);
  });
});
