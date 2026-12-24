# Belljar

A room is one Chrome and one folder with a sandbox around both. The room keeps the boundary: which sites, whose secrets, how long. How to work in it is up to whoever is inside.

- Use Bun, never npm.
- `bun run check` runs everything: types, lint, docs and the tests, which start your local Google Chrome.
- No em dashes (U+2014) in Markdown or HTML.

## Rules every change keeps

1. **A new thing beats a plain script, and has a sentence in the README or docs.** What a script in the room can do for itself in a few lines does not belong here. No new verbs, layers or advice around the model.
2. **Nothing gets out another way.** A new way for bytes to leave (a CDP command, a Chrome feature, a file) passes the request gate or the egress proxy, and gets a test in `test/ways-out.test.ts` that asks the far side what arrived.
3. **A real secret value never comes in.** Not in a variable, an argument, a file or an event.
4. **Nothing is left behind.** No Chrome, process or profile outlives its room.
5. **Say what happened.** A refusal names the site and the reason, and an error says what to do next. Code decides by data, never by such a sentence.
6. **A rule has one home, without input or output.** It is in `src/policy/` and is tested without a browser.

## A request on its way

1. A page asks. Chrome holds the request, and `browser/request-gate.ts` hears of it.
2. `policy/allowlist.ts` says whether its site may be reached, and `policy/secrets.ts` which placeholders become real values.
3. `storage/request-log.ts` writes it down. Only then does Chrome go on.
4. Chrome connects to nothing but `network/egress-proxy.ts`, which asks the allowlist again, by host. That holds what the gate does not see too, such as WebSockets.
5. The status comes back as an event and goes into the log. The answer itself goes to the page untouched.

## Where things are

`test/structure.test.ts` holds the last column.

| Place in `src/`                 | What it has                                                                                                                  | What it may import  |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `policy/`                       | rules: sites, addresses, secrets, one-time codes, cookies, commands that programs may send                                   | only each other     |
| `storage/`                      | the request log, locks between processes, where Belljar keeps things                                                         | `policy/`           |
| `network/`                      | the proxy that Chrome goes through, and where a site is                                                                      | `policy/`           |
| `sandbox/`                      | a macOS profile and Linux namespaces, the programs that run in them, and copies of files out of a room                       | types of `network/` |
| `browser/`                      | Chrome, the room's connection to it, the request gate, the proxy for programs, downloads, recording, live view, saved logins | all of the above    |
| `room.ts`                       | puts a room together and takes it apart                                                                                      | all of the above    |
| `supervision/`                  | a room as a process of its own, and what is done when one is killed                                                          | `room.ts`           |
| `options.ts`                    | what somebody decides who opens a room, for every way in                                                                     | `policy/`           |
| `cli.ts`, `server.ts`, `mcp.ts` | the three ways in; `instructions.ts` is what an agent is told                                                                | everything          |

Besides, `page/` is what `import { page } from "belljar"` is in a room, and `docs/` says where the sandbox ends exactly and how to move here from other browser services.
