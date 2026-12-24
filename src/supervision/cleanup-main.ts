// SPDX-License-Identifier: Apache-2.0
// What the guard of a room becomes once the room's process is gone.
import { clearAfter } from "./rooms.ts";

const [, , home = "", folder = "", id = ""] = process.argv;
clearAfter(home, folder, id);
