// SPDX-License-Identifier: Apache-2.0
// What an agent or a person has to know to work in a room, without advice on how to work.
import type { RoomRequest } from "./options.ts";
import { REQUEST_LOG } from "./storage/request-log.ts";
import type { RoomState } from "./supervision/rooms.ts";

/** What this computer has of the programs that agents use most. Rooms run on it, so they have the same. */
const PROGRAMS = ["bun", "node", "python3"].filter((name) => Bun.which(name));

/** `runner` says how to run a command in the room. Without a `room`, the text describes one that is not open yet. */
export function instructions(
  { start, allow = [], secrets = [], requests, login }: RoomRequest,
  runner: string,
  room?: Pick<RoomState, "page" | "login">,
): string {
  const { page } = room ?? {};
  const title = page?.title ? `, "${page.title}"` : "";
  const failure = (page?.status ?? 0) >= 400 ? `, which answered ${page?.status}` : "";
  const place = page
    ? `The browser is at ${page.url}${title}${failure}.`
    : room
      ? `The browser is on its way to ${start}: that takes long, or is a file.`
      : `The browser starts at ${start}.`;
  const reach = allow.includes("*")
    ? "every public site"
    : `${[...new Set([new URL(start).origin, ...allow])].join(", ")} and nothing else`;
  const names = secrets.map(({ name, site }) => `$${name} for ${site}`).join(", ");
  const parts = [
    `You have a browser and a folder, in a sandbox. ${place}`,
    `${runner} runs anything in there: ${PROGRAMS.join(", ")}, a shell line.
In a script, import { page } from "belljar" is the browser's Playwright page; $BROWSER is its CDP address for anything
else. The browser stays as you leave it between runs.`,
    `It reaches ${reach}, and only the browser does: a script's own fetch or
page.request goes nowhere, a fetch inside the page does. Keep scripts and
files in the folder, because nothing outside it exists in there.`,
    requests && `The browser may send ${requests} requests in all.`,
    login &&
      (room?.login?.isNew
        ? `There is no saved login "${login}" yet: what you sign in to is saved under that name when the room ends.`
        : `It starts from the saved login "${login}"${room ? "" : ", if there is one"}, so you may be signed in already.`),
    room?.login?.isSavedHere === false &&
      `Another open room has the login "${login}" too and will save it. What changes in it here is not saved.`,
    names &&
      `Secrets: ${names}. The variable holds a placeholder: use it like the real value, which takes
its place on the way out, in fields for passwords, keys and tokens.`,
    `${REQUEST_LOG} has every request the browser sent and what the site said to each write, also from before you came.`,
    "How you work is up to you.",
  ];
  return parts.filter(Boolean).join("\n");
}
