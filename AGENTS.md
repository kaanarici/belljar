# Belljar

A room is one Chrome and one folder with a wall around both. The room keeps the boundary: which sites, whose secrets, how long. How to work in it is up to whoever is inside.

- Use Bun, never npm.
- `bun run check` runs everything: types, lint, docs and the tests, which start your local Google Chrome.
- No em dashes (U+2014) in Markdown or HTML.

## Rules every change keeps

1. **A new thing beats a plain script.** What a script in the room can do for itself in a few lines does not belong here. No new verbs, layers or advice around the model.
2. **Nothing gets out another way.** A new way for bytes to leave (a CDP command, a Chrome feature, a file) passes the door or the wall, is in the record, and gets a test in `test/ways-out.test.ts` that asks the far side what arrived.
3. **A real secret value never comes in.** Not in a variable, an argument, a file, an event or an answer.
4. **Nothing is left behind.** No Chrome, process or profile outlives its room.
5. **Say what happened.** A refusal names the site and the reason, and an error says what to do next.

## Where things are

| File                                                    | What it keeps                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `src/room.ts`                                           | puts a room together                                                                |
| `src/folder.ts`, `src/first-page.ts`, `src/programs.ts` | what it puts into its folder, where its browser begins, the programs that run in it |
| `src/door.ts`                                           | every HTTP request of the browser: refused or written down, and its secrets put in  |
| `src/line.ts`                                           | the room's own line to Chrome; if it breaks, the room ends                          |
| `src/downloads.ts`                                      | what the browser downloads, under its own name                                      |
| `src/wall.ts`                                           | the only way from Chrome to a network, by site                                      |
| `src/relay.ts`                                          | the browser as programs in the room get it                                          |
| `src/shell.ts`, `src/box.ts`, `src/inside.ts`           | the shell: a sandbox profile on macOS, a box of namespaces on Linux                 |
| `src/secrets.ts`                                        | stand-ins and real values                                                           |
| `src/codes.ts`, `src/cookies.ts`, `src/login.ts`        | one-time codes, HttpOnly cookies, saved logins                                      |
| `src/show.ts`, `src/show.html`                          | the live view, and a person taking over                                             |
| `src/film.ts`, `src/film.html`                          | a film of the browser, and the page that plays it                                   |
| `src/record.ts`, `src/sockets.ts`                       | what left                                                                           |
| `src/rooms.ts`, `src/server.ts`, `src/cli.ts`           | rooms as processes, over HTTP, from a shell                                         |
| `src/mcp.ts`, `src/about.ts`, `src/asked.ts`            | one tool for assistants, what an agent is told, what a server is asked              |
| `page/`                                                 | what `import { page } from "belljar"` is in a room                                  |
| `docs/`                                                 | where the wall ends exactly, and moving here from other browser services            |
