# Moving from Browserbase, Stagehand or Browser Use

A room takes the place of a session. `POST /rooms` opens it, and `browser` in the answer is the address to connect to.

| You have                                | Here                                                             |
| --------------------------------------- | ---------------------------------------------------------------- |
| a session and its connect URL           | `POST /rooms` and `browser`                                      |
| a context, to stay signed in            | `"login": "a-name"`                                              |
| a password in your code, a TOTP library | `"secrets"`, and in the code the stand-ins from the answer       |
| the live view                           | `$LINK/show`, where a person can take over                       |
| the session's recording and inspector   | `"film": true`, and `$LINK/files/record.jsonl`                   |
| the downloads API                       | `$LINK/files/downloads/`                                         |
| a timeout and keep-alive                | `"minutes"` and `"idle"`                                         |
| managed proxies                         | `"proxy"`, one of your own                                       |
| solved CAPTCHAs, disguised browsers     | not here: a person does it in `$LINK/show`, and `login` keeps it |
| a model behind an API, hosted agents    | not here: bring your own, in the room or outside                 |

## Playwright and Puppeteer

Only the address changes.

```python
room = httpx.post(f"{SERVER}/rooms", headers=KEY, json={"start": "https://shop.example"}, timeout=60).json()
browser = playwright.chromium.connect_over_cdp(room["browser"])
page = browser.contexts[0].pages[0]

with page.expect_download() as started:
    page.click("#export")
download = started.value
assert download.failure() is None  # waits until it is complete
report = httpx.get(f"{room['link']}/files/downloads/{download.suggested_filename}").content
```

End the room with `httpx.delete(room["link"])`, also when your script fails. One that is forgotten ends when its `minutes` are over, or sooner with `idle`.

## Stagehand

Version 3 (tried: 3.7.5) and its Python version 0.5 (tried: 0.5.14) connect:

```ts
const stagehand = new Stagehand({
  env: "LOCAL",
  localBrowserLaunchOptions: { cdpUrl: room.browser },
});
```

**Version 4 does not connect yet.** It installs an extension in the browser, which a room does not allow.

## Browser Use

```python
agent = Agent(task="…", llm=llm, browser=Browser(cdp_url=room["browser"]))  # tried: 1.0.12
```

Its agent writes Python that runs where your program runs, which is outside the room: the browser is behind the wall, that Python is not. Files it downloads are in `$LINK/files/downloads/`, and not in its own list.
