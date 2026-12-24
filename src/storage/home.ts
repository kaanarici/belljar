// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const place = process.env.BELLJAR_HOME ?? join(homedir(), ".belljar");
mkdirSync(place, { recursive: true, mode: 0o700 });

/** Where Belljar keeps its data on this computer: open rooms, the folders of a server's rooms, saved logins. Symbolic
 * links are resolved, because the sandbox works with real paths. */
export const HOME = realpathSync(place);
