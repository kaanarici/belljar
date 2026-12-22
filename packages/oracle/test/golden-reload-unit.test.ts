// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { captureGoldenRealChrome } from "../src/golden.ts";

const capture = (headers: Record<string, string>) => ({ documentRequest: { headers } }) as never;
const reload = capture({ "cache-control": "max-age=0" });
const visit = capture({ accept: "text/html" });

test("a reference that reloaded is taken again, and never accepted", async () => {
  const answers = [reload, visit];
  expect(await captureGoldenRealChrome({} as never, {}, async () => answers.shift() ?? visit)).toBe(visit);
  expect(answers).toEqual([]);

  let calls = 0;
  const always = captureGoldenRealChrome({} as never, {}, async () => {
    calls++;
    return reload;
  });
  await expect(always).rejects.toThrow("reloaded its start page 3 times");
  expect(calls).toBe(3);
});
