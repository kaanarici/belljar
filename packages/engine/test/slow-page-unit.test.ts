// SPDX-License-Identifier: Apache-2.0
// A page that is stuck and one that only waits for a processor look the same, until one asks how busy the machine is.
import { expect, test } from "bun:test";
import { QuietCdpClient, withPatience } from "../src/cdp.ts";

const PATIENCE_MS = 200;
/** Answers everything after `slowMs`, or never. */
function pageOn(strain: number, slowMs = Number.POSITIVE_INFINITY) {
  let answer: (payload: string) => void = () => {};
  const transport = {
    send(payload: string) {
      const { id, sessionId } = JSON.parse(payload);
      if (slowMs < 60_000)
        setTimeout(() => answer(JSON.stringify({ id, sessionId, result: { ok: 1 } })), slowMs);
    },
    onMessage(handler: typeof answer) {
      answer = handler;
    },
    onClose() {},
    close() {},
  };
  const cdp = new QuietCdpClient(transport, () => strain);
  return () => withPatience(PATIENCE_MS, () => cdp.send("Runtime.evaluate", {}, { sessionId: "page" }));
}
const stuck = { reason: "page_not_responding" };

test("a page that does not answer in time is stuck, unless the machine is overloaded", async () => {
  await expect(pageOn(1, 500)()).rejects.toMatchObject(stuck);
  expect(await pageOn(6, 500)()).toEqual({ ok: 1 });
});

test("one that never answers is stuck on a busy machine too", async () => {
  const startedAt = performance.now();
  await expect(pageOn(4)()).rejects.toMatchObject(stuck);
  expect(performance.now() - startedAt).toBeWithin(400, 1_500);
});
