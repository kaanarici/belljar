# Belljar

A browser for an AI agent, on your own computer or server: a real Chrome and a folder, with a sandbox around both. We call that a room.

The agent gets a shell in the room and works as it likes, in Playwright, plain CDP or anything else that runs there. Belljar keeps the boundary:

- **Sites.** The browser reaches the sites you list and nothing else. The agent's own programs reach only the browser.
- **Secrets.** The agent gets a placeholder for a password. The real value takes its place after the request has left the page, for its own site only and only in a field for passwords, keys or tokens.
- **Files.** Programs can read the computer's tools and everything in the room's folder, including what was there before, but none of your other files.
- **A log.** Every request of the browser is logged before it leaves, with the site's response to each write and to each read that failed. After a crash, the next run knows what was already sent.
- **A budget.** A number of minutes, and of requests if you like. When either is used up, nothing more leaves the room.

[Where the sandbox ends](docs/boundary.md) has the exact limits of each. Coming from Browserbase, Stagehand or Browser Use? [Moving](docs/moving.md) shows what changes in your code.

> Belljar has not been released yet, and anything in it can change.

## Start

You need [Bun](https://bun.sh) 1.4.4 or later and [Google Chrome](https://www.google.com/chrome/), on macOS or Linux. On Linux also bubblewrap (`apt install bubblewrap`).

```bash
bun add -g github:kaanarici/belljar
mkdir ~/try && cd ~/try
belljar open https://news.ycombinator.com
```

That prints what an agent needs to know, in a few lines. Many pages load their scripts and pictures from other sites: if the first page asked for some, `belljar open` names them, ready to be added with `--allow`. `--allow "*"` is every public site.

Then the agent works:

```bash
cat > top.ts <<'EOF'
import { page } from "belljar";
console.log(await page.locator(".titleline > a").first().innerText());
EOF
belljar run bun top.ts
```

The browser stays as the script left it, so the next command continues from there. Downloaded files are in `downloads/`, under the name that the site gives them; a second `report.csv` becomes `report (1).csv`. `belljar close` ends the room; the folder is yours and stays.

## Signing in

```bash
export SHOP_PASSWORD=...   # in your shell, not the agent's
belljar open https://shop.example --secret SHOP_PASSWORD@https://shop.example --login shop
```

- **A password** is `$SHOP_PASSWORD` in the room, something like `SHOP_PASSWORD_hTr4kWzNx7`. A script types it into the form as if it were real. It goes into fields with names such as `password`, `user[pwd]` or `X-Api-Key`. In a comment or a search the site gets the placeholder, so an agent cannot be tricked into publishing the password. If your site uses another name for the field, add it after a `#`: `SHOP_PASSWORD@https://shop.example#kod`. A longer address limits further where the password may go. Use the address that the form posts to, which is often not that of the page: `requests.jsonl` shows it, and `belljar run` tells you when a placeholder was sent without being replaced.
- **A one-time code** works the same way. Give the variable the `otpauth://` address from the site's QR code: programs in the room get a placeholder number, and the current code replaces it as the request leaves.
- **`--login shop`** starts from the saved login of that name, if there is one, and saves it when the room ends. If several rooms use one login at the same time, the first saves it, and the others say when they open that they do not. Whoever can read `~/.belljar/logins` is signed in, so protect it as you would a browser profile.
- **Session cookies** stay in the browser. The ones a site marks HttpOnly are sent as always, but no program in the room can read their value.
- **What only a person can do**, such as a CAPTCHA or a code sent to their phone: `belljar show` prints an address where they see the browser live, take it over and hand it back, and then ends. Let your script end first and start the next one afterwards. A program that uses the browser meanwhile waits too, but Playwright gives up on what takes longer than its timeout.

## Seeing what happened

`--recording` saves a picture whenever a page changes, at most twice a second. `recording/index.html` plays them next to the log: what was sent, when, and how the site responded. No program in the room can change the pictures or the log. While a person has taken over the browser, nothing is recorded.

## In an assistant without a shell

Over the [Model Context Protocol](https://modelcontextprotocol.io) Belljar has one tool, `run`. You choose the room's options in the assistant's settings:

```json
{
  "mcpServers": {
    "belljar": {
      "command": "belljar",
      "args": ["mcp", "https://news.ycombinator.com", "--folder", "/Users/me/room"]
    }
  }
}
```

It takes the options of `belljar open`. If a command prints a picture, the assistant sees it. When a person has to do something, run `belljar show` in the folder of the room. The room opens when the assistant first uses it, and ends when the assistant does.

If an app says that it cannot find `belljar`, give it the whole path, which `which belljar` prints: apps that you do not start from a terminal often do not know where your programs are.

## On a server

```bash
export BELLJAR_KEY=$(openssl rand -hex 24)
belljar serve &
```

One call opens a room, and the response has everything that is needed to use it:

```bash
curl -X POST localhost:8790/rooms -H "Authorization: Bearer $BELLJAR_KEY" \
  -d '{"start": "https://news.ycombinator.com", "minutes": 20, "idle": 2, "note": "job 17"}'
# {"link": "http://localhost:8790/r/3v…", "browser": "ws://localhost:8790/r/3v…/browser", "instructions": "You have a browser…", …}
```

- **`browser`** goes into `connectOverCDP` of Playwright (`connect_over_cdp` in Python), or `connect` of Puppeteer, from anywhere. There is no SDK to install. Playwright uploads files from your computer. It sends 50 MB at most: put a larger file into the room, and let a script there [connect in another way](docs/boundary.md#size). Puppeteer sends only the path of a file, which has to be in the room: **`folder`** is where the room's files are.
- **Downloads** are at `$LINK/files/downloads/` followed by `download.suggestedFilename()`. Wait until one is complete: `await download.failure()` returns `null` then. `saveAs` does not work here, because it looks for the file on your computer.
- **`instructions`** is what an agent has to know about its room, for your prompt. **`secrets`** has the placeholder to type for each secret.
- **`page`** is the page that the browser is on, with the status of the response. If the site cannot be loaded, no room opens, and the error says why. If it takes more than ten seconds, or is a file, `page` is `null`. **`refused`** has the sites that the page requested but the room does not allow: if the page is empty or broken, `allow` those too.
- **`login`** says whether the saved login is new (`isNew`), and whether this room will save it (`isSavedHere`).
- **`link`** gives full access to this room, and to nothing else:

```bash
curl -T job.ts "$LINK/files/job.ts"                       # write a file
curl -X POST "$LINK/run?command=bun%20job.ts"             # run a command: lines of JSON with out, err, exit; "base64": true if out or err is not text
curl "$LINK/files/result.csv"                             # read a file
curl -L "$LINK/recording"                                 # what happened, if it was opened with "recording": true
curl "$LINK"                                              # until when it is open, when a person was done, or why it was closed
curl -X DELETE "$LINK"                                    # end it; its files can still be read for a week
curl -X DELETE "$LINK/files"                              # and do away with them sooner
```

**When a person has to do something,** send them `show` from the response. At that address they see the browser live, take it over and hand it back, and nothing else of the room is open to them. Ask `$LINK` every second or so: once they hand the browser back, `handedBack` has the time of that.

```ts
const handedBack = async () => (await (await fetch(link)).json()).handedBack;
const before = await handedBack();
while ((await handedBack()) === before) await new Promise((next) => setTimeout(next, 1000));
```

`BELLJAR_ROOM=$LINK belljar run bun job.ts` runs a command from a shell, and `belljar show` waits for a person there too. In the room, Bun and Node have Playwright ready; Python has it if the environment that was active when you started the server has it.

| When it opens, a room also takes |                                                                                                                                                                       |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allow`                          | sites besides that of `start`; `["*"]` is every public site                                                                                                           |
| `secrets`                        | a list of `{"name", "site", "value"}`                                                                                                                                 |
| `login`                          | the name of a saved login                                                                                                                                             |
| `recording`                      | `true`                                                                                                                                                                |
| `minutes`, `idle`, `requests`    | its budget: how long at most (60), how long unused, how many requests                                                                                                 |
| `note`                           | your own text, to find the room by                                                                                                                                    |
| `proxy`                          | `http://user:password@host:port`                                                                                                                                      |
| `extension`                      | the name of a Chrome extension that the server's owner put into `~/.belljar/extensions/`, for [Stagehand 4](docs/moving.md#stagehand). No programs run in such a room |

Files and recordings stay for a week after the room has ended, or for as many days as `--keep` says, and are deleted within an hour of that.

With the key, `GET /rooms` lists the open rooms with their links, notes and addresses for a person, `DELETE /rooms/<id>` ends one, and `GET /logins` and `DELETE /logins/<name>` are about saved logins. A full server answers 503.

**When something went wrong,** `GET /rooms/closed` lists the rooms of the last week with their notes, why each one closed, and the links to their files and recordings. The server prints a line of JSON when a room opens, closes or cannot open, when a key is wrong, and in a container when it has crashed, for whatever collects your logs. `GET /` answers for as long as the server runs.

**How many rooms fit** depends on their pages. With small ones, thirty rooms at once worked on a Linux server with four processors and 16 GB: they opened in about ten seconds and took some 200 MB each. Unless `--rooms` sets another limit, it is one room for every 700 MB of memory, and at most eight for each processor. All rooms share the disk. When less than 2 GB are left, a room that takes more than that itself is closed, so that the others can go on. Its files stay like those of any closed room, until you delete them.

**Sites in your own network** are refused unless the server was started with `--private`. A room still has to name each one. If the name could also be a public one, the room has to list the address that it leads to as well, because whoever owns such a name can point it anywhere: `{"start": "https://wiki.acme.example", "allow": ["10.0.0.5"]}`. Names such as `shop` or `wiki.internal` need no address.

Each room is a separate process: you can stop, update and restart the server while rooms keep running. Remote programs then have to reconnect.

**Put a proxy with TLS in front of it** before you open it to a network. [Caddy](https://caddyserver.com) gets the certificate itself and needs no settings: `caddy reverse-proxy --from rooms.example --to localhost:8790`. Any other proxy has to pass on the `Host` header, `X-Forwarded-Proto` and WebSockets.

**In a container:**

```bash
docker build -t belljar https://github.com/kaanarici/belljar.git
docker run -d --init --restart unless-stopped -p 127.0.0.1:8790:8790 -v belljar:/data -e BELLJAR_KEY \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined belljar
```

Options for the server, such as `--private`, go at the end. Its rooms have Bun and Python 3; build your own image on this one to add more. Rooms end with their container, and `docker stop` closes them properly and saves their logins. If only the server crashes, it starts again and the rooms go on.

**To update Belljar or Chrome,** build again with `--pull --no-cache`, then `docker stop` and `docker rm` the old container, and run the new one with the same volume. Saved logins, files and recordings are in there, and old links to them keep working.

The three security options let the container create the sandboxes for its rooms. An Ubuntu host has to allow that once as well: the error of the first room that does not open says how. For a container, leave out its first line, `sudo install`.

**Several servers** do not have to share anything. Start each with its own address, such as `--address https://rooms-1.example`, and let any load balancer distribute `POST /rooms` among them: the link leads to the server that has the room. Each server knows only its own rooms, their files and saved logins. So send jobs with the same `login` to the same one, and ask every server at its own address for `/rooms` and `/logins`.

## What it does not do

- **It solves no CAPTCHAs** and does not pretend to be a person: `navigator.webdriver` is `true`. A site that turns away automated browsers turns this one away.
- **It does not search responses for secrets.** If a site displays a password that it received, the page has it, and so does the agent.
- **A page that checks or hashes the password itself**, before it sends it, gets the placeholder and fails. In that case a person signs in once with `belljar show`, and `--login` keeps it.
- **What a person types** while they have the browser goes into the page like anything else: a program that was already listening there could read it.
- **Rooms of one server** run as one user. They are separated by Chrome's sandbox and Linux namespaces, not by virtual machines: give customers who must not trust each other a server each.
- **On macOS** Belljar puts no sandbox of its own around Chrome. Run servers on Linux.

## License

[Apache 2.0](LICENSE). Google Chrome is yours to install, under Google's terms.
