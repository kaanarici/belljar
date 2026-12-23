// SPDX-License-Identifier: Apache-2.0
import { profileName } from "@belljar/contracts";
import { badRequest, type Flags } from "./command.ts";

/** The name of a saved login. */
export function profileFrom(flags: Flags): string | undefined {
  const name = flags.text("profile");
  if (name === undefined || profileName(name)) return name;
  throw badRequest("--profile is a name of letters, digits, dots, dashes and underscores");
}
