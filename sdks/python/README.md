# Belljar Python SDK

Python client for Belljar sessions, covering snapshots, watching page changes, navigation, actions, tabs, screenshots, human handoff, downloads and uploads, encrypted profiles, live view grants, and CDP endpoint grants.
Zero third-party runtime dependencies (Python 3.10+ standard library only).

## Install

```bash
pip install ./sdks/python
```

It also works straight from a clone, without installing: `PYTHONPATH=sdks/python/src python3 script.py`.

**On this machine** the first session starts a private server that ends a minute after the last one. In a clone it runs the clone itself, with [Bun](https://bun.sh). Installed elsewhere it needs the `belljar` program on `PATH`, or its path in `BELLJAR_BIN`. **On a server** set `BELLJAR_ENDPOINT` and `BELLJAR_API_KEY`. The script stays the same.

## Usage

```python
from belljar import create_browser

with create_browser() as browser:
    with browser.open(allow=["https://news.ycombinator.com"]) as session:
        session.goto("https://news.ycombinator.com")
        snap = session.snapshot()
        print(snap["tree"])
        print(snap.find(role="link", name="login"))

        # A step names its target as the page does. It raises when it was refused or failed.
        session.act({"op": "click", "target": {"role": "link", "name": "More"}})
        # Also: {"op": "drag", "target": "#card", "to": "#done"}, {"op": "click", "target": {"x": 420, "y": 130}},
        # "button": "right", "count": 2, "modifiers": ["Shift"], and "reload"

        # Tabs and screenshots
        tab2 = session.open_tab("https://news.ycombinator.com/newest")
        print(len(session.list_tabs()))
        shot = session.screenshot()
        print(shot.format, shot.bytes, shot.sha256)
        session.switch_tab(tab2.target_id)
        session.close_tab(tab2.target_id)

        # Watch changes
        initial = session.watch_poll(after=0, wait_ms=0)
        print(initial["cursor"], len(initial["events"]))
```

`goto()` and `act()` raise `ActionRefusalError`, or its subclass `EgressRefusedError` for a site the session may not reach. The message says what to do next, `error.reason` is a code and `error.receipt` is the receipt. A step that may have worked does not raise: its receipt has the `effect` `unverifiable` or `suspected_noop`. A loop that hands every receipt to a model passes `options={"throwOnRefusal": False}`. A click that opens a tab names it: `session.switch_tab(receipt["openedTab"]["targetId"])`.

## Sign in once

```python
import os

from belljar import create_browser

site = "https://app.example.com"
with create_browser() as browser:
    with browser.open(allow=[site], profile="acct") as session:
        session.goto(f"{site}/account")
        if session.profile.is_new:  # Nothing was saved under this name yet.
            session.register_secret("pw", os.environ.get("PW"), allowed_origins=[site])
            session.act({"op": "fill", "target": {"name": "Email"}, "value": "ada@example.com"})
            session.act({"op": "fill", "target": {"name": "Password"}, "secret": "pw"})
            session.act({"op": "click", "target": {"role": "button", "name": "Sign in"}})
            session.save_profile()
```

A secret is filled only on its `allowed_origins`, sent nowhere else, and hidden in what the session returns. [Where logins are kept, and what the key protects](../../SECURITY.md#the-key-of-saved-logins).

## Files

```python
resume = session.upload_file("./resume.pdf")
session.act({"op": "upload", "target": "input[type=file]", "files": [resume.path]})

session.act({"op": "click", "target": {"name": "Get CSV"}})
file = session.wait_for_download()  # each call returns the next one
session.download_file(file.filename, "./report.csv")
```

An `upload` step sends only files the session was given, and its own downloads. `upload_file(name, content)` takes bytes or an open file instead. Both stream, up to 100 MiB.

## People and drivers

```python
live = session.create_live_view_grant(mode="watch", ttl_ms=30_000)
frame = session.fetch_live_frame(live)

cdp = session.create_cdp_grant(scope="cdp_owner", ttl_ms=30_000)
print(cdp.discovery_url, cdp.ws_url)

session.pause_handoff(reason="manual")
session.resume_handoff(reviewed=True)
```

Every method says what it does: `help(belljar.BrowserSession)`.

`goto()` waits up to 30 s for a page. A session lasts 5 minutes unless you pass `ttl_ms` (at most 24 hours; it ends sooner after 30 minutes without use). An interactive live view link keeps the session alive for its own `ttl_ms`.

## When the connection breaks

A session is yours until the server says it is gone. `open()` and `close()` ask again, under the same key, when an answer is lost. `browser.close()` ends every session it opened and raises `SessionsLeftOpenError` if one may still be open; call it again to try again. `act(step, timeout=5)` gives up after that many seconds. When an action gets no answer, the client asks the server whether it had begun. If not, it never will, and you get a retryable `network_error`. If it had begun, or nobody can say, it raises `BelljarHttpError` with code `action_unknown_after_dispatch`: look at the page before you repeat it.
