// SPDX-License-Identifier: Apache-2.0
// An option nobody reads is refused by its name, whoever checks no types. A misspelled guard would just be missing.
import { expect, test } from "bun:test";
import { createBrowser } from "../src/index.ts";

const refusal = async (call: () => unknown): Promise<unknown> => {
  try {
    await call();
  } catch (error) {
    expect(error).toMatchObject({ code: "unknown_option" });
    return `${error}`.replace(/^.*?: |\. .*/g, "");
  }
};

test("each call refuses an option it does not know, and says which it takes", async () => {
  await using browser = createBrowser({ warmPoolSize: 0 });
  const egressPolicy = { readonly: true } as object;
  for (const [call, message] of [
    [() => createBrowser({ warmpool: 1 } as object), 'createBrowser() has no option "warmpool"'],
    [() => browser.open({ readonly: true } as object), 'open() has no option "readonly"'],
    [() => browser.open({ egressPolicy }), 'open({ egressPolicy }) has no option "readonly"'],
  ] as const)
    expect(await refusal(call)).toBe(message);
  // Before any Chrome starts.
  expect(browser.liveTrackedPids).toEqual([]);

  await using session = await browser.open({ allow: ["http://127.0.0.1:9"], persona: undefined });
  const scope = { allowedOrigins: ["https://a.test"], inject: true };
  await expect(session.registerSecret("pw", "hunter2-secret", scope)).rejects.toThrow(
    'registerSecret("pw") has no option "inject". It takes allowedOrigins, minLength, type',
  );
  expect(await session.listSecrets()).toEqual([]);
  const step = { op: "eval", fn: "() => 1" } as const;
  for (const [call, message] of [
    [() => session.use({ onRequset: () => undefined } as object), 'use() has no option "onRequset"'],
    [() => session.goto("http://127.0.0.1:9", { timeout: 1 } as object), 'goto() has no option "timeout"'],
    [() => session.act(step, { expects: {} } as object), 'act() has no option "expects"'],
    [() => session.run([step], { expect: {} } as object), 'run() has no option "expect"'],
    [() => session.snapshot({ interactiv: true } as object), 'snapshot() has no option "interactiv"'],
    [() => session.fork(1, { egress: {} } as object), 'fork() has no option "egress"'],
    [() => session.fork(1, { egressPolicy }), 'fork({ egressPolicy }) has no option "readonly"'],
  ] as const)
    expect(await refusal(call)).toBe(message);
}, 60_000);
