// SPDX-License-Identifier: Apache-2.0
// Puts the finished page code into a release, which has neither the sources nor always a bundler at hand.
import { fileURLToPath } from "node:url";
import type { BunPlugin } from "bun";
import { bundlePageCode } from "../packages/engine/src/page-code.ts";
import { DOM, PAGE_FACTS, PAGE_READS } from "../packages/engine/src/worlds.ts";
import { ACTIONS } from "../packages/runtime/src/executor/page-actions.ts";

const PAGE_MODULES = [DOM, PAGE_READS, PAGE_FACTS, ACTIONS];
const PLACE = fileURLToPath(new URL("../packages/engine/src/built-page-code.ts", import.meta.url));

export const withPageCode: BunPlugin = {
  name: "page code",
  async setup(build) {
    const texts = await Promise.all(PAGE_MODULES.map(bundlePageCode));
    const built = Object.fromEntries(PAGE_MODULES.map(({ name }, i) => [name, texts[i]]));
    build.onLoad({ filter: /built-page-code\.ts$/ }, ({ path }) =>
      path === PLACE
        ? { loader: "js", contents: `export const BUILT = ${JSON.stringify(built)};` }
        : undefined,
    );
  },
};
