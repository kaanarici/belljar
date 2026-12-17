# Belljar Python SDK

Generated Python client for Belljar's unified operation catalog (`snapshot` and `watch`).
Zero third-party runtime dependencies (Python 3.10+ standard library only).

## Install

```bash
pip install ./sdks/python
```

For local sessions, make sure the compiled `belljar` binary is on `PATH` (or pass `binary_path=...` / set `BELLJAR_BIN`).

## Usage

```python
from belljar import create_browser

with create_browser() as browser:
    with browser.open(allow=["https://example.com"]) as session:
        session.goto("https://example.com")
        snap = session.snapshot(include_provenance=True)
        print(snap["tree"])

        initial = session.watch_poll(after=0, wait_ms=0)
        print(initial["cursor"], len(initial["events"]))
```

For an explicit daemon or routed fleet endpoint:

```python
from belljar import create_browser

with create_browser(endpoint="http://127.0.0.1:8787", api_key="...") as browser:
    with browser.open(allow=["https://example.com"]) as session:
        session.goto("https://example.com")
        print(session.snapshot()["tree"])
```
