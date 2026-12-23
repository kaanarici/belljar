// SPDX-License-Identifier: Apache-2.0
// The page code that steps call. What it can be asked is what `../page/actions.ts` exports.
import { DOM, type OpOf, type PageModule } from "@belljar/engine/internal";

export type Actions = typeof import("../page/actions.ts");
export type ActionOp = OpOf<Actions>;
export const ACTIONS: PageModule<Actions> = {
  name: "action",
  entry: new URL("../page/actions.ts", import.meta.url),
  needs: DOM,
};
