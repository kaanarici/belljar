// SPDX-License-Identifier: Apache-2.0
import type { LeaseDownloadEntry } from "@belljar/contracts";
import { CliError } from "./command.ts";

const LIMIT_MS = 5_000;
const LOOK_AGAIN_MS = 100;

/** Gets a file that a click may have only just begun to download, or says which there are. */
export async function arriving<T>(
  wanted: string,
  get: () => Promise<T>,
  list: () => Promise<readonly LeaseDownloadEntry[]>,
): Promise<T> {
  for (const giveUpAtMs = Date.now() + LIMIT_MS; ; await Bun.sleep(LOOK_AGAIN_MS)) {
    try {
      return await get();
    } catch (error) {
      if ((error as { reason?: unknown }).reason !== "download_not_found") throw error;
      if (Date.now() < giveUpAtMs) continue;
      const names = (await list()).map(({ filename, suggestedFilename = filename }) => suggestedFilename);
      const others = names.length
        ? `Downloaded so far: ${names.join(", ")}`
        : "Nothing was downloaded so far";
      throw new CliError("download_not_found", `There is no download ${JSON.stringify(wanted)}. ${others}`);
    }
  }
}
