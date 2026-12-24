# Belljar

A room for an AI agent: a real Chrome and a folder, with a wall around both.

The agent gets a shell in the room and works as it likes, in Playwright, plain CDP or anything else that runs there. Belljar keeps the boundary:

- **Sites.** The browser reaches the sites you list and nothing else. The agent's own programs reach only the browser.
- **Secrets.** The agent gets a stand-in for a password. The real value is put in as the request leaves, for its own site only and only into a field for secrets, and is taken out of whatever that site sends back.
- **Files.** Programs see the computer's tools and what is in the room's folder, also what you had there before. None of your other files.
- **A record.** Every request is written down before it leaves, even one that Chrome then answers from its cache, with the site's answer to each write: its status, and the beginning of its text as far as Chrome still has it, which it may not after very long answers. The record says where it is missing. A text in an old encoding that it does not name can have wrong letters there. What goes over a WebSocket is written down as it leaves. Its opening has two lines: one when a page asks for it, with the whole address, and one when the wall lets it through, whoever asked. A frame in a sandbox can be so quick that only the second is there, which has the site and not the whole address. After a crash, the next run knows what was already sent.
- **A budget.** Minutes, and requests if you like. When it is used up, nothing more leaves. With `--read-only`, nothing leaves that is meant to change something.

> Belljar has not been released yet, and anything in it can change.

## Start

You need [Bun](https://bun.sh) 1.4.4 or later and [Google Chrome](https://www.google.com/chrome/), on macOS or Linux. On Linux also bubblewrap (`apt install bubblewrap`).

```bash
bun add -g github:kaanarici/belljar
mkdir ~/try && cd ~/try
belljar open https://news.ycombinator.com
```

That prints what an agent needs to know, in a few lines. Then it works:

```bash
cat > top.ts <<'EOF'
import { page } from "belljar";
console.log(await page.locator(".titleline > a").first().innerText());
EOF
belljar run bun top.ts
```

The browser stays as the script left it, so the next command goes on from there. What it downloads is in `downloads/`, under the name its site gives it. `belljar close` ends the room; the folder is yours and stays.

## Signing in

```bash
export SHOP_PASSWORD=...   # in your shell, not the agent's
belljar open https://shop.example --secret SHOP_PASSWORD@https://shop.example --login shop
```

- **A password** is `$SHOP_PASSWORD` in the room, something like `SHOP_PASSWORD_hTr4kWzNx7`. A script types it into the form as if it were real. It goes into fields for passwords, keys and tokens, which their names tell: `password`, `user[pwd]`, `X-Api-Key`. In a comment or a search the site gets the stand-in, so nobody can be made to publish the password. If your site has another name for its field, put that behind a `#`: `SHOP_PASSWORD@https://shop.example#kod`. A longer address narrows further where it may go. That has to be the address the form posts to, which is often not the one of the page: `record.jsonl` shows it, and `belljar run` says so when a stand-in went out unfilled.
- **A one-time code** works the same way. Give the variable the `otpauth://` address from the site's QR code: the room has a number, and the code of that moment is put in as it leaves.
- **`--login shop`** starts from the saved login of that name, if there is one, and saves it when the room ends. Of two rooms with one login at once, each saves the cookies it changed, and the first to end saves the page storage. Whoever can read `~/.belljar/logins` is signed in, so keep it as you keep a browser's profile.
- **Session cookies** stay in the browser. The ones a site marks HttpOnly are sent as always, but no program in the room can read their value.
- **What only a person can do**, such as a CAPTCHA or a code sent to their phone: `belljar show` prints an address where they see the browser live, take it over while programs wait, and hand it back.

## Seeing what happened

`--film` keeps a picture whenever a page looks different, twice a second at most, and one as it was left, however soon. `film/index.html` plays them beside the record: what was sent, when, and what the site said. Nothing in the room can change either. While a person has the browser, nothing is filmed.

## In an assistant without a shell

Over the [Model Context Protocol](https://modelcontextprotocol.io) it is one tool, `run`. You decide in the settings what the room is:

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

It takes the options of `belljar open`. A command that prints a picture shows it to the assistant, and the room ends with it.

## On a server

```bash
export BELLJAR_KEY=$(openssl rand -hex 24)
belljar serve &
```

One call opens a room, and the answer is all that anyone needs to use it:

```bash
curl -X POST localhost:8790/rooms -H "Authorization: Bearer $BELLJAR_KEY" \
  -d '{"start": "https://news.ycombinator.com", "minutes": 20, "idle": 2, "note": "job 17"}'
# {"link": "http://localhost:8790/r/3v…", "browser": "ws://localhost:8790/r/3v…/browser", "about": "You have a browser…", …}
```

- **`browser`** goes into `connectOverCDP` of Playwright (`connect_over_cdp` in Python), or `connect` of Puppeteer, from anywhere. There is no SDK to install. Playwright uploads files from your side (Puppeteer only names one, which has to be in the room); a download is `$LINK/files/downloads/` and the name its site gives it, as soon as your script hears that it is there (`saveAs` looks for it on your side).
- **`about`** is what an agent has to know about its room, for your prompt. **`secrets`** is what to type for each.
- **`page`** is where the browser is, with the status the site answered. A site that cannot be had opens no room, and the error says why. For one that takes more than ten seconds, or is a file, it is `null`.
- **`link`** is all of the room. Whoever has it has that room and nothing else:

```bash
curl -T job.ts "$LINK/files/job.ts"                       # write a file
curl -X POST "$LINK/run?command=bun%20job.ts"             # run a command: lines of JSON with out, err, exit
curl "$LINK/files/result.csv"                             # read a file
open "$LINK/show"                                         # a person watches, or takes over
curl -L "$LINK/film"                                      # what happened, if the room was opened with "film": true
curl -X DELETE "$LINK"                                    # end it; its files can still be read for a week
curl -X DELETE "$LINK/files"                              # and do away with them sooner
```

`BELLJAR_ROOM=$LINK belljar run bun job.ts` does the same from a shell. In the room, Bun and Node have Playwright ready; Python has it if the server does (`pip install playwright`).

| When it opens, a room also takes |                                                                  |
| -------------------------------- | ---------------------------------------------------------------- |
| `allow`                          | sites besides that of `start`; `["*"]` is every public site      |
| `secrets`                        | a list of `{"name", "site", "value"}`                            |
| `login`                          | the name of a saved login                                        |
| `readOnly`                       | `true`: nothing that is meant to change something leaves         |
| `film`                           | `true`                                                           |
| `minutes`, `idle`, `requests`    | its budget: how long at most, how long unused, how many requests |
| `note`                           | your words, to find it again by                                  |
| `proxy`                          | `http://user:password@host:port`                                 |

With the key, `GET /rooms` lists the open rooms with their notes, `DELETE /rooms/<id>` ends one, and `GET /logins` and `DELETE /logins/<name>` are about saved logins. A full server answers 503.

Rooms are processes of their own: the server can stop, be updated and start again while they go on. Programs that were connected from elsewhere connect again. Put a proxy with TLS in front of it before you open it to a network.

**In a container:**

```bash
docker build -t belljar https://github.com/kaanarici/belljar.git
docker run -d --init -p 127.0.0.1:8790:8790 -v belljar:/data -e BELLJAR_KEY \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined belljar
```

The three options let it make the boxes its rooms run in. An Ubuntu host also has to allow that once: the first room that does not open says how.

**Several servers** need nothing between them. Start each with `--address https://rooms-1.example`, its own name, and let any load balancer spread `POST /rooms` over them: the link leads to the server that has the room.

## What it does not do

- **A page that checks or hashes the password itself**, before it sends it, gets the stand-in and fails. There a person signs in once with `belljar show`, and `--login` keeps it.
- **It solves no CAPTCHAs** and does not pretend to be a person: `navigator.webdriver` is `true`. A site that turns away automated browsers turns this one away.
- **A download** larger than 64 MB, or of a size the site does not say, is not looked through for secrets that the site might send back. A page of a site that has a secret cannot fetch that much itself, unless it is a film or a picture.
- **Chrome looks by itself** now and then whether the script of a service worker is new, which is not in the record, and fetches a film in pieces, which stands there once. Both only read.
- **Chrome's own services** are off, its list of dangerous sites among them: what would talk to its maker stays in the room.
- **An upload** of more than some 200 MB cannot be looked through before it leaves, and closes the room. For a moment one takes some twelve times its size in memory.
- **An answer that comes as a stream** (`text/event-stream` and lines of JSON) goes on as it comes, and is not looked through either. Nor is what comes over a WebSocket. Any other answer of a site that has a secret reaches the page in one piece, once it is complete, and one that is itself a piece (status 206) does not, unless it is a film or a picture.
- **A site that shows a password it was given** has it hidden in any usual spelling, but not if it shows a part of it, or turns it round.
- **A site where each request names its own fields**, as with GraphQL, can be asked to put what is called a password into a comment. Let a person sign in there with `belljar show`, and `--login` keeps it.
- **Another site** that shows a secret is not looked through: only the one the secret is for.
- **What a person types** while they have the browser goes into the page like anything else: a program that was already listening there could read it.
- **`--read-only`** goes by the method of a request, so a site that changes something on a GET still does. Pages in such a room have no WebSockets. A program that goes out of its way can still open one on a site that takes them over HTTP/2; the record shows it.
- **Rooms of one server** run as one user. The walls between them are Chrome's sandbox and Linux namespaces, not virtual machines: give customers who must not trust each other a server each.
- **On macOS** Chrome has no box of its own, and a program that leaves its process group outlives its room, though without the browser. Run servers on Linux.

## License

[Apache 2.0](LICENSE). Google Chrome is yours to install, under Google's terms.
