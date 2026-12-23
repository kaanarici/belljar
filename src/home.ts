// SPDX-License-Identifier: Apache-2.0
import { homedir } from "node:os";
import { join } from "node:path";

/** Where Belljar keeps things on this computer: rooms that are open, folders of a server's rooms, saved logins. */
export const HOME = process.env.BELLJAR_HOME ?? join(homedir(), ".belljar");
