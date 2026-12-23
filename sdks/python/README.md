# Belljar Python SDK

Python client for Belljar sessions, covering snapshots, watching page changes, navigation, actions, tabs, screenshots, human handoff, downloads and uploads, encrypted profiles, live view grants, and CDP endpoint grants.
Zero third-party runtime dependencies (Python 3.10+ standard library only).

## Install

```bash
pip install ./sdks/python
```

For local sessions, make sure the compiled `belljar` binary is on `PATH` (or pass `binary_path=...` / set `BELLJAR_BIN`).

## Usage

```python
from belljar import ProfileOptions, create_browser

with create_browser() as browser:
    with browser.open(allow=["https://news.ycombinator.com"]) as session:
        session.goto("https://news.ycombinator.com")
        snap = session.snapshot(include_provenance=True)
        print(snap["tree"])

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

Start a server on your own machine, or point at a router:

```bash
BELLJAR_DAEMON_API_KEY=dev-secret belljar daemon --port 8790
```

Log in once and save it, then open later sessions already signed in. The server keeps saved logins encrypted in `~/.belljar/profiles`, with their key beside them, so anyone who can read both files can use the logins. [Saved logins](../../docs/DEPLOYMENT.md#saved-logins) says how to keep the key elsewhere, and what to do behind a router.

```python
from belljar import ProfileOptions, create_browser

SITE = "https://example.com"

with create_browser(endpoint="http://127.0.0.1:8790", api_key="dev-secret") as browser:
    with browser.open(allow=[SITE]) as session:
        session.goto(SITE)
        # Sign in here, then keep the login. A session with nothing to keep is refused.
        session.save_profile("acct", allowed_origins=[SITE])

    saved = ProfileOptions(profile_id="acct", allowed_origins=[SITE])
    with browser.open(allow=[SITE], profile=saved) as session:
        session.goto(SITE)  # already signed in
        receipt = session.upload("hello.txt", b"hello")  # or an open binary file, up to 100 MiB
        downloads = session.list_downloads()
        if downloads:
            raw = session.download(downloads[0].filename)
            session.download_to(downloads[0].filename, "report.bin")  # streams; never replaces a file

        live = session.create_live_view_grant(mode="watch", ttl_ms=30_000)
        frame = session.fetch_live_frame(live)

        cdp = session.create_cdp_grant(scope="cdp_owner", ttl_ms=30_000)
        print(cdp.discovery_url, cdp.ws_url)

        session.pause_handoff(reason="manual")
        session.resume_handoff(reviewed=True)
```

`goto()` raises `EgressRefusedError` when the session may not reach the site, and waits up to 30 s for a page. A session lasts 5 minutes unless you pass `ttl_ms` (at most 24 hours; it ends sooner after 30 minutes without use). An interactive live view link keeps the session alive for its own `ttl_ms`.

## When the connection breaks

A session is yours until the server says it is gone. `open()` and `close()` ask again, under the same key, when an answer is lost. `browser.close()` ends every session it opened and raises `SessionsLeftOpenError` if one may still be open; call it again to try again. `act(step, timeout=5)` gives up after that many seconds. When an action gets no answer, the client asks the server whether it had begun. If not, it never will, and you get a retryable `network_error`. If it had begun, or nobody can say, it raises `BelljarHttpError` with code `action_unknown_after_dispatch`: look at the page before you repeat it. `session.profile_version` is the version of the saved profile it was opened with.
