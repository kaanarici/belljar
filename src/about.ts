// SPDX-License-Identifier: Apache-2.0
// What whoever works in a room has to know, and nothing on how to work.
import type { RoomOptions } from "./room.ts";
import type { RoomState } from "./rooms.ts";

export function aboutRoom(
  options: Pick<RoomOptions, "start" | "allow" | "readOnly" | "secrets" | "requests" | "login">,
  how: string,
  /** Nothing before there is a room. */
  room?: Pick<RoomState, "page" | "opening" | "isNewLogin">,
): string {
  const { start, allow, readOnly, requests, login, secrets = [] } = options;
  // Null if its first page takes long.
  const page = room && (room.page ?? null);
  const at = page
    ? `The browser is at ${page.url}${page.title && `, "${page.title}"`}${(page.status ?? 0) >= 400 ? `, which answered ${page.status}` : ""}.`
    : page === null
      ? `The browser is on its way to ${start}: that takes long, or is a file.`
      : `The browser starts at ${start}.`;
  const reach = allow.includes("*")
    ? "every public site"
    : `${[...new Set([new URL(start).origin, ...allow])].join(", ")} and nothing else`;
  const names = secrets.map(({ name, site }) => `$${name} for ${site}`).join(", ");
  const about = [
    `You have a browser and a folder, with a wall around both. ${at}`,
    `${how} runs anything in there: bun, node, python3, a shell line.
In a script, import { page } from "belljar" is the browser's Playwright page; $BROWSER is its CDP address for anything
else. The browser stays as you leave it between runs.`,
    `It reaches ${reach}, and only the browser does: a script's own fetch or
page.request goes nowhere, a fetch inside the page does. Files outside the folder do not exist in there.`,
    readOnly &&
      "This room only reads: a POST, PUT, PATCH or DELETE does not leave it, nor does a WebSocket open.",
    requests &&
      `The browser may send ${requests} requests in all.${room ? ` Opening the first page took ${room.opening} of them.` : ""}`,
    login &&
      (room?.isNewLogin
        ? `There is no saved login "${login}" yet: what you sign in to is saved under that name when the room ends.`
        : `It starts from the saved login "${login}"${room ? "" : ", if there is one"}, so you may be signed in already.`),
    names &&
      `Secrets: ${names}. The variable holds a stand-in: use it like the real value, which is put
in on its way out, in fields for secrets only.`,
    `record.jsonl has every request the browser sent and what the site said to each write, also from before you came.`,
    "How you work is up to you.",
  ];
  return about.filter(Boolean).join("\n");
}
