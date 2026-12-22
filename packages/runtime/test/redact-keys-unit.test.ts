// SPDX-License-Identifier: Apache-2.0
import { expect, test } from "bun:test";
import { SecretVault } from "@belljar/engine";
import { redactSecrets } from "../src/executor/batch.ts";
import { compileTrace } from "../src/workflow.ts";
import { handmade } from "./trace-fixture.ts";

const SECRET = "synthetic-session-key-4417";

test("a secret used as a JSON property name reaches neither the caller neither the caller nor a recording", async () => {
  const vault = new SecretVault();
  vault.register("SESSION", SECRET, { allowedOrigins: ["https://site.test"] });
  const responseBody = { sessions: { [SECRET]: { active: true } }, total: 1 };

  const returned = redactSecrets({ url: "https://site.test/api", responseBody }, vault);
  expect(JSON.stringify(returned)).not.toContain(SECRET);
  expect(returned.responseBody.total).toBe(1);

  const recording = handmade({ vault });
  recording.went("https://site.test/");
  recording.asked("https://site.test/api", { responseBody });
  const signed = await recording.sign();
  expect(signed.ndjson).not.toContain(SECRET);
  // The live response still has the real name, so this read can't be checked against the recording.
  expect(compileTrace(signed).steps.map((step) => step.kind)).toEqual(["navigate"]);
});
