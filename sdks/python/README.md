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
    with browser.open(allow=["https://example.com"]) as session:
        session.goto("https://example.com")
        snap = session.snapshot(include_provenance=True)
        print(snap["tree"])

        # Tabs and screenshots
        tab2 = session.open_tab("https://example.com/about")
        print(len(session.list_tabs()))
        shot = session.screenshot()
        print(shot.format, shot.bytes, shot.sha256)
        session.switch_tab(tab2.target_id)
        session.close_tab(tab2.target_id)

        # Watch changes
        initial = session.watch_poll(after=0, wait_ms=0)
        print(initial["cursor"], len(initial["events"]))
```

For an explicit daemon or routed fleet endpoint (with profiles, files, handoff, live view, and CDP grants):

```python
from belljar import ProfileOptions, create_browser

with create_browser(endpoint="http://127.0.0.1:8787", api_key="...") as browser:
    with browser.open(
        allow=["https://example.com"],
        profile=ProfileOptions(profile_id="acct", allowed_origins=["https://example.com"]),
    ) as session:
        session.goto("https://example.com")
        receipt = session.upload("hello.txt", b"hello")
        downloads = session.list_downloads()
        if downloads:
            raw = session.download(downloads[0].filename)
        session.save_profile("acct", allowed_origins=["https://example.com"])

        live = session.create_live_view_grant(mode="watch", ttl_ms=30_000)
        frame = session.fetch_live_frame(live)

        cdp = session.create_cdp_grant(scope="cdp_owner", ttl_ms=30_000)
        print(cdp.discovery_url, cdp.ws_url)

        session.pause_handoff(reason="manual")
        session.resume_handoff(reviewed=True)
```

## When the connection breaks

A session is yours until the server says it is gone. `open()` and `close()` ask again, under the same key, when an answer is lost. `browser.close()` ends every session it opened and raises `SessionsLeftOpenError` if one may still be open; call it again to try again. `act(step, timeout=5)` gives up after that many seconds. When an action gets no answer, the client asks the server whether it had begun. If not, it never will, and you get a retryable `network_error`. If it had begun, or nobody can say, it raises `BelljarHttpError` with code `action_unknown_after_dispatch`: look at the page before you repeat it. `session.profile_version` is the version of the saved profile it was opened with.
