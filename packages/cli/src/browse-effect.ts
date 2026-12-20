// SPDX-License-Identifier: Apache-2.0
// `--key` makes an action durable: the daemon prepares before input and the key, not this process, owns retries.
import type * as Contracts from "@belljar/contracts";
import { getTrimmedString, type ParsedOptionValue } from "./args.ts";
import type { BrowseRequest } from "./browse-args.ts";
import * as Browse from "./browse-state.ts";
import { wireExit, wireRequest } from "./browse-wire.ts";

export interface DurableFlags {
  key: string;
  run: string;
  expect: Contracts.ActionExpectation;
}

export function parseDurableFlags(
  values: Record<string, ParsedOptionValue>,
): DurableFlags | undefined | string {
  const key = getTrimmedString(values.key);
  const textContains = getTrimmedString(values["expect-text"]);
  const urlContains = getTrimmedString(values["expect-url"]);
  if (!key) return textContains || urlContains ? "--expect-text/--expect-url need --key" : undefined;
  if (!textContains && !urlContains)
    return "--key needs --expect-text or --expect-url (destination evidence)";
  return {
    key,
    run: getTrimmedString(values.run) ?? "default",
    expect: { ...(textContains ? { textContains } : {}), ...(urlContains ? { urlContains } : {}) },
  };
}

/** `effect <key>` reads the durable record; `settle <key> --applied|--not-applied --proof` closes a held step. */
export async function runEffectCommand(command: BrowseRequest): Promise<number> {
  const { sub, pos, values, badRequest, fail, success, keyOpt, explicitEndpoint, runtimeDir } = command;
  const [key] = pos;
  if (sub === "settle" && (!key || pos.length !== 1 || values.applied === values["not-applied"]))
    return badRequest("Usage: belljar browse settle <key> --applied|--not-applied --proof TEXT [--run R]");
  const proof = getTrimmedString(values.proof);
  if (sub === "settle" && !proof) return badRequest("settle needs --proof describing the destination check");
  const run = getTrimmedString(values.run) ?? "default";
  const ep = await Browse.resolveOrStartBrowseEndpoint({
    ...(explicitEndpoint ? { explicitEndpoint } : {}),
    ...keyOpt,
    runtimeDir,
  });
  const path = `/v1/effects/${encodeURIComponent(run)}${key ? `/${encodeURIComponent(key)}` : ""}`;
  const res = await wireRequest<unknown>(
    `${ep.endpoint}${path}${sub === "settle" ? "/settle" : ""}`,
    sub === "settle"
      ? { method: "POST", bearer: ep.apiKey, body: { applied: values.applied === true, proof } }
      : { method: "GET", bearer: ep.apiKey },
  );
  if (!res.ok) return fail(res.error?.error.code ?? "effect_failed", res.message, wireExit(res));
  return success({ effect: res.data }, JSON.stringify(res.data, null, 2));
}
