// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { captureGoldenRealChrome } from "../src/golden.ts";

const capture = (headers: Record<string, string>) => ({ documentRequest: { headers } }) as never;
const reload = capture({ "cache-control": "max-age=0" });
const visit = capture({ accept: "text/html" });
const resumed = {
  documentRequest: { headers: {}, tlsClientHello: { extensions: ["0029"] } },
} as never;

test("a reference that reloaded or resumed TLS is taken again, and never accepted", async () => {
  const answers = [reload, resumed, visit];
  expect(await captureGoldenRealChrome({} as never, undefined, async () => answers.shift() ?? visit)).toBe(
    visit,
  );
  expect(answers).toEqual([]);

  let calls = 0;
  const always = captureGoldenRealChrome({} as never, undefined, async () => {
    calls++;
    return reload;
  });
  await expect(always).rejects.toThrow("no clean first visit in 5 tries");
  expect(calls).toBe(5);
});
