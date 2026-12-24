// SPDX-License-Identifier: Apache-2.0
// The guard of a room runs this once the room's process is gone: see startGuard in room-main.ts.
import { cleanUpAfter } from "./rooms.ts";

const [, , home = "", folder = "", id = ""] = process.argv;
cleanUpAfter(home, folder, id);
