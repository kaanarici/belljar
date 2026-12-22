# Belljar Python SDK

Python client for Belljar sessions, covering the unified operation catalog (`snapshot` and `watch`), navigation, actions, tabs, screenshots, human handoff, downloads and uploads, encrypted profiles, live view grants, and CDP endpoint grants.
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
        receipt = session.upload("hello.txt", b"hello")  # or an open binary file, up to 100 MiB
        downloads = session.list_downloads()
        if downloads:
            raw = session.download(downloads[0].filename)
            session.download_to(downloads[0].filename, "report.bin")  # streams; never replaces a file
        session.save_profile("acct", allowed_origins=["https://example.com"])

        live = session.create_live_view_grant(mode="watch", ttl_ms=30_000)
        frame = session.fetch_live_frame(live)

        cdp = session.create_cdp_grant(scope="cdp_owner", ttl_ms=30_000)
        print(cdp.discovery_url, cdp.ws_url)

        session.pause_handoff(reason="manual")
        session.resume_handoff(reviewed=True)
```

`goto()` raises `EgressRefusedError` when the session may not reach the site, and waits up to 30 s for a page. A session lasts 5 minutes unless you pass `ttl_ms` (at most 30 minutes). An interactive live view link keeps the session alive for its own `ttl_ms`.
