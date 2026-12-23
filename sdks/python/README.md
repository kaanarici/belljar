# Belljar for Python

The [ten jobs](../../README.md#ten-jobs) in Python 3.10 or later, with nothing but the standard library. Steps are the same JSON as in [every other client](../../docs/STEPS.md), and [CI runs these samples](../../tests/readme-examples.test.ts), too.

```bash
pip install ./sdks/python
```

Or leave that out, and run scripts from the clone with `PYTHONPATH=sdks/python/src`. The first session starts a private server that ends a minute after the last one. In a clone that needs [Bun](https://bun.sh); elsewhere, the `belljar` program on `PATH` or in `BELLJAR_BIN`.

## 1. Read a page

Start the practice shop with `bun run shop` in another terminal.

```python
from belljar import create_browser

shop = "http://127.0.0.1:4000"
browser = create_browser()
session = browser.open(allow=[shop])

session.goto(shop)
print(session.snapshot()["tree"])
browser.close()
```

```text
page "Practice shop" (http://127.0.0.1:4000/)
...
  text "[Desk lamp @e5 /item/lamp] $49"
...
```

Both also work as `with create_browser() as browser, browser.open(allow=[shop]) as session:`, which closes them whatever happens. **The other samples go below the `open` line.**

A picture of the page is in `data`, as PNG:

```python
session.goto(shop)
picture = session.screenshot()
with open("shop.png", "wb") as file:
    file.write(picture.data)
print(picture.mime_type)  # image/png
```

## 2. Fill in a form

```python
session.goto(f"{shop}/order")
session.act({"op": "fill", "target": {"name": "Name"}, "value": "Ada"})
session.act({"op": "click", "target": {"role": "button", "name": "Send"}})
print(session.act({"op": "extract", "selector": "h1"})["value"])  # Thank you, Ada
```

## 3. and 4. Sign in without showing the password, and stay signed in

```python
import os

mine = browser.open(allow=[shop], profile="acct")
mine.goto(f"{shop}/account")
if mine.profile.is_new:
    mine.register_secret("pw", os.environ.get("PW"), allowed_origins=[shop])
    mine.act({"op": "fill", "target": {"name": "User"}, "value": "ada"})
    mine.act({"op": "fill", "target": {"name": "Password"}, "secret": "pw"})
    mine.act({"op": "click", "target": {"role": "button", "name": "Sign in"}})
    mine.save_profile()
print(mine.act({"op": "extract", "selector": "h1"})["value"])  # Hello, ada
```

Run it with `PW="correct horse 9"`. [What is hidden, and where logins are kept](../../docs/LOGINS.md).

## 5. Upload and download

```python
from pathlib import Path

Path("resume.txt").write_text("my resume")
session.goto(f"{shop}/files")
resume = session.upload_file("resume.txt")
session.act({"op": "upload", "target": {"name": "Resume"}, "files": [resume.path]})
session.act({"op": "click", "target": {"name": "Get CSV"}})
file = session.wait_for_download()  # each call returns the next one
print(file.filename, session.download_file(file.filename, "./report.csv", replace=True).bytes)  # report.csv 17
```

`upload_file(name, content)` takes bytes or an open file. Both directions stream, up to 100 MiB.

## 6. and 7. With your own model

Not in Python. Use [TypeScript, the shell or MCP](../../docs/AGENT-TOOLS.md#with-your-own-model). In a loop of your own, pass `options={"throwOnRefusal": False}` to `act()` and hand every receipt to your model.

## 8. Ask a person

```python
session.goto(f"{shop}/pay")
session.pause_handoff()
live = session.create_live_view_grant(mode="interactive", ttl_ms=300_000)
print(f"Pay at {live.url} and press Enter here")  # Pay at http://127.0.0.1:... and press Enter here
input()
print(session.resume_handoff(reviewed=True).state)  # resumed
```

## 9. Give the browser to another program

```python
cdp = session.create_cdp_grant(scope="cdp_owner", ttl_ms=30_000)
print(cdp.ws_url)  # ws://127.0.0.1:...
```

Any program that speaks Chrome's DevTools protocol can connect there. `compatibility="playwright"` is for Playwright.

## 10. Run it on a server

Set `BELLJAR_ENDPOINT` and `BELLJAR_API_KEY`. The script stays the same. [Start one](../../README.md#10-run-it-on-a-server).

## When a step is refused

```python
from belljar import ActionRefusalError

try:
    session.goto("https://example.com")
except ActionRefusalError as error:
    print(error.reason)  # origin_not_allowed
```

The message says what to do next, and `error.receipt` is the receipt. A step that may have worked doesn't raise: [every outcome](../../docs/STEPS.md#did-it-work). `browser.close()` raises `SessionsLeftOpenError` when a server doesn't say that a session has ended; call it again to try again. When a step gets no answer and may have begun, `BelljarHttpError` has the code `action_unknown_after_dispatch`: look at the page before you repeat it.

Every method says what it does: `help(belljar.BrowserSession)`.
