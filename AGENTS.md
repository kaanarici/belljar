# Belljar

A room is one Chrome and one folder with a sandbox around both. The room sets the limits: which sites, which secrets, how long. How to work within them is up to the agent.

- Use Bun, never npm.
- `bun run check` runs everything: types, lint, docs and the tests, which start your local Google Chrome.
- No em dashes (U+2014) in Markdown or HTML.

## Rules every change keeps

1. **A new feature does more than a plain script could, and is described in the README or docs.** What a script in the room can do in a few lines does not belong here. No new commands, layers or advice for the model.
2. **Nothing leaves the room unchecked.** A new way for bytes to leave (a CDP command, a Chrome feature, a file) has to pass the request gate or the egress proxy, and gets a test in `test/ways-out.test.ts` that checks at the receiving server what arrived.
3. **The real value of a secret never enters the room.** Not in a variable, an argument, a file or an event.
4. **Nothing is left behind.** No Chrome, process or profile outlives its room.
5. **Say what happened.** A refusal names the site and the reason, and an error says what to do next. Code that has to recognize a reason compares constants, never wording.
6. **Each rule is in one place, and does no input or output.** That place is `src/policy/`, and the rule is tested without a browser.

## How a request leaves the room

1. A page makes a request. Chrome pauses it and notifies `browser/request-gate.ts`.
2. `policy/allowlist.ts` decides whether the site is allowed, and `policy/secrets.ts` which placeholders are replaced with real values.
3. `storage/request-log.ts` logs the request. Only then does Chrome send it.
4. Chrome can connect only to `network/egress-proxy.ts`, which checks the host against the allowlist again. This also covers what the gate does not see, such as WebSockets.
5. Chrome reports the status of the response as an event. It is logged for writes and for reads that failed. The response itself reaches the page unchanged.

## Where things are

`test/structure.test.ts` enforces the last column. It also lists the files that may start a process, open a connection or read environment variables.

A value that has been checked says so in its type: `Redacted` for the request log, `AllowedAddress` for the egress proxy. Only the check itself may write `as Redacted` or `as AllowedAddress`.

| Place in `src/`                 | Contents                                                                                                                     | What it may import              |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| `policy/`                       | rules: sites, addresses, secrets, one-time codes, cookies, commands that programs may send                                   | only each other                 |
| `storage/`                      | the request log, locks between processes, where Belljar keeps things                                                         | `policy/`                       |
| `network/`                      | the egress proxy, and the lookup of a site's addresses                                                                       | `policy/`                       |
| `sandbox/`                      | a macOS profile and Linux namespaces, the programs that run in them, and copies of files out of a room                       | `storage/`, types of `network/` |
| `browser/`                      | Chrome, the room's connection to it, the request gate, the proxy for programs, downloads, recording, live view, saved logins | all of the above                |
| `room.ts`                       | assembles a room and shuts it down                                                                                           | all of the above                |
| `supervision/`                  | the separate process of a room, and the cleanup after one is killed                                                          | `room.ts`                       |
| `options.ts`                    | the options for opening a room, shared by all entry points                                                                   | `policy/`                       |
| `cli.ts`, `server.ts`, `mcp.ts` | the three entry points; `instructions.ts` is the text that an agent gets, `room-records.ts` what a server knows of its rooms | everything                      |

`bin/belljar` starts all of it in `/`, because Bun runs what the settings in its folder name, and a room's folder is not to be trusted. Start no process outside the sandbox in a room's folder.

`page/` is the package behind `import { page } from "belljar"` in a room. `docs/` has the exact limits of the sandbox, and says how to move here from other browser services.
