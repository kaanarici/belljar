// SPDX-License-Identifier: Apache-2.0
import { mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const place = process.env.BELLJAR_HOME ?? join(homedir(), ".belljar");
mkdirSync(place, { recursive: true, mode: 0o700 });

/** Where Belljar keeps things on this computer: rooms that are open, folders of a server's rooms, saved logins.
 * Without links on the way: the sandbox around a room goes by real paths. */
export const HOME = realpathSync(place);
