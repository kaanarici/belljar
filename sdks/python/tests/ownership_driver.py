# SPDX-License-Identifier: Apache-2.0
# Does what it is told on stdin, one word a line, and says how that went. packages/sdk/test/ownership.test.ts
# runs the same commands through every client.
from __future__ import annotations

import json
import sys

from belljar import create_browser

browser = create_browser(endpoint=sys.argv[1], api_key=sys.argv[2])
session = None
for line in sys.stdin:
    word, _, given = line.strip().partition(" ")
    receipt = None
    try:
        if word == "open":
            session = browser.open(allow=sys.argv[3:])
        elif word == "open-for":
            session = browser.open(allow=sys.argv[3:], ttl_ms=int(given))
        elif word == "open-with-profile":
            session = browser.open(profile="work")
        elif word == "step":
            receipt = session.act(json.loads(given))
        elif word == "act":
            session.act({"op": "press", "key": "Enter"})
        elif word == "click":
            session.act({"op": "click", "target": "#go"})
        elif word == "click-briefly":
            session.act({"op": "click", "target": "#go"}, timeout=0.5)
        elif word == "end":
            session.close()
        elif word == "close":
            browser.close()
        said = {"ok": True, "profile": session.profile.version if session and session.profile else None, "receipt": receipt}
    except Exception as error:
        said = {
            "error": str(error),
            "code": getattr(error, "code", type(error).__name__),
            "retryable": getattr(error, "retryable", False),
        }
    print(json.dumps(said), flush=True)
