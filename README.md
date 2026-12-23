# Belljar

A room for an AI agent: a real Chrome and a folder, with a wall around both.

The agent gets a shell in the room and works as it likes, in Playwright, plain CDP or anything else that runs there. Belljar keeps the boundary:

- **Sites.** The browser reaches the sites you list and nothing else. The agent's own programs reach only the browser.
- **Secrets.** A password never enters the room. The agent sees a stand-in; the real value is put in as the request leaves, for its own site only, and taken out of whatever comes back.
- **Files.** Programs see the room's folder and the computer's tools, not your files.
- **A record.** Every request is written down before it leaves, with the site's answer to each write. After a crash, the next run knows what was already sent.
- **A budget.** Minutes, and requests if you like. When it is used up, nothing more leaves.

> This branch is Belljar rebuilt around that idea. It has not been released, and anything in it can change.

## Start

You need [Bun](https://bun.sh) 1.4.4 or later and [Google Chrome](https://www.google.com/chrome/), on macOS or Linux. On Linux also bubblewrap (`apt install bubblewrap`).

```bash
git clone --branch room https://github.com/kaanarici/belljar.git && cd belljar && bun install && bun link
mkdir ~/try && cd ~/try
belljar open https://news.ycombinator.com
```

That prints what an agent needs to know, in a few lines. Then it works:

```bash
cat > top.ts <<'EOF'
import { page } from "./page.ts";
console.log(await page.locator(".titleline > a").first().innerText());
process.exit();
EOF
belljar run bun top.ts
```

The browser stays as the script left it, so the next command goes on from there. `belljar close` ends the room; the folder is yours and stays.

## Signing in

```bash
export SHOP_PASSWORD=...   # in your shell, not the agent's
belljar open https://shop.example --secret SHOP_PASSWORD@https://shop.example/login --login shop
```

- **A password** is `$SHOP_PASSWORD` in the room, something like `SHOP_PASSWORD_hTr4kWzNx7`. A script types it into the form as if it were real. Name the sign-in address rather than the whole site, as above: then the value goes nowhere else on it either.
- **A one-time code** works the same way. Give the variable the `otpauth://` address from the site's QR code: the room has a number, and the code of that moment is put in as it leaves.
- **`--login shop`** starts from the saved login of that name, if there is one, and saves it when the room ends. Whoever can read `~/.belljar/logins` is signed in, so keep it as you keep a browser's profile.
- **Session cookies** stay in the browser. The ones a site marks HttpOnly are sent as always, but no program in the room can read their value.
- **What only a person can do**, such as a CAPTCHA or a code sent to their phone: `belljar show` prints an address where they see the browser live, take it over while programs wait, and hand it back.

A page that checks or hashes the password itself, before it sends it, gets the stand-in and fails. There a person signs in once with `belljar show`, and `--login` keeps it.

What a person types while they have the browser is typed into the page like anything else: a program that was already listening there could read it.

## On a server

```bash
BELLJAR_KEY=$(openssl rand -hex 24) belljar serve
```

One call opens a room, and the answer is all that anyone needs to use it:

```bash
curl -X POST localhost:8790/rooms -H "Authorization: Bearer $BELLJAR_KEY" \
  -d '{"start": "https://news.ycombinator.com", "minutes": 20}'
# {"link": "http://localhost:8790/r/3v…", "browser": "ws://localhost:8790/r/3v…/browser", "until": "…"}
```

- **`browser`** goes into `connectOverCDP` of Playwright, or `connect` of Puppeteer, in any language and from anywhere. There is no SDK to install.
- **`link`** is the room: `POST …/run?command=…` runs a command in it, `…/files/…` reads and writes its files, `…/show` is the live view for a person, and `DELETE` ends it. Whoever has the link has that room and nothing else.
- **More in the call that opens it:** `sites`, `secrets` (`[{"name", "site", "value"}]`), `login`, `requests`, and `proxy` (`http://user:password@host:port`).
- `BELLJAR_ROOM=<link> belljar run …` is the same command line as at home.

Rooms are processes of their own: the server can stop, be updated and start again while they go on. Put a proxy with TLS in front of it before you open it to a network.

All rooms of a server run as one user. The walls between them are Chrome's sandbox and Linux namespaces, not virtual machines: give customers who must not trust each other a server each.

## License

[Apache 2.0](LICENSE). Google Chrome is yours to install, under Google's terms.
