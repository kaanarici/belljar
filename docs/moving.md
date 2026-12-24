# Moving from Browserbase, Stagehand or Browser Use

A room takes the place of a session. `POST /rooms` opens it, and `browser` in the answer is the address to connect to.

| You have                                | Here                                                             |
| --------------------------------------- | ---------------------------------------------------------------- |
| a session and its connect URL           | `POST /rooms` and `browser`                                      |
| a context, to stay signed in            | `"login": "a-name"`                                              |
| a password in your code, a TOTP library | `"secrets"`, and in the code the placeholders from the answer    |
| the live view                           | `$LINK/show`, where a person can take over                       |
| the session's recording and inspector   | `"recording": true`, and `$LINK/files/requests.jsonl`            |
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

Version 4 (tried: 4.5.0) works through an extension in the browser. The owner of the server copies it there once, from the package of the same version. In the Python package it is `stagehand/_extension`:

```bash
mkdir -p ~/.belljar/extensions
cp -R node_modules/@browserbasehq/stagehand/dist/extension ~/.belljar/extensions/stagehand
```

A room that is opened with `"extension": "stagehand"` has `inside` in its answer, the address of its browser for the extension:

```ts
const browser = await localBrowser.connect({ cdpUrl: room.browser, extensionCdpUrl: room.inside });
const stagehand = await Stagehand.create({ browser, model: { generate } });
```

In Python these are `local_browser.connect(cdp_url=…, extension_cdp_url=…)`.

`generate` is your own function that asks a model, from your program. With a `modelName` instead, Stagehand calls the model from the browser: allow its site, such as `https://api.openai.com`, and give its key as a secret for that site. Then `apiKey` is the placeholder from `room.secrets`.

Version 3 (tried: 3.7.5) and its Python version 0.5 (tried: 0.5.14) need no extension:

```ts
const stagehand = new Stagehand({
  env: "LOCAL",
  localBrowserLaunchOptions: { cdpUrl: room.browser },
});
```

## Browser Use

```python
agent = Agent(task="…", llm=llm, browser=Browser(cdp_url=room["browser"]))  # tried: 1.0.12
```

Its agent writes Python that runs where your program runs, which is outside the room: the browser can reach only the room's sites, but that Python is not restricted. Downloaded files are in `$LINK/files/downloads/`, and not in the agent's own list.
