# SPDX-License-Identifier: Apache-2.0
"""A step that surely did not do what was asked raises, and says in Python what to do next."""

from __future__ import annotations

import json
import re
import urllib.parse
from typing import Any

from .transport import is_loopback_host

# What to do next about a refusal, in Python.
_LOOK = "session.snapshot() shows what is on the page"
_WORDS = re.compile(r"(?:text=)?([^\W\d_][\w ,'!?&-]*)")


# A driver, such as Playwright, acted on the page and is gone.
UNREVIEWED = (
    "A driver holds control (held): it acted on this page and is gone, and nobody has looked at the page since"
)


def _advice(reason: str | None, detail: str, target: Any, url: str) -> str | None:
    if reason == "target_not_found":
        words = _WORDS.fullmatch(target) if isinstance(target, str) else None
        if words:
            return f'To find it by its name, use "target": {{"name": {json.dumps(words[1], ensure_ascii=False)}}}'
        return _LOOK
    if reason == "ambiguous_ref":
        return f"Give its whole name or its role, or a ref. {_LOOK}"
    if reason in ("stale_snapshot", "node_detached"):
        return f"A ref is good until the page changes. {_LOOK}"
    if reason in ("page_not_responding", "page_not_ready"):
        return "Go to a page again to get away from it"
    if reason == "expect_unmet":
        return f"The step was sent, so look before you repeat it. {_LOOK}"
    if reason == "upload_path_refused":
        return "Give it one with session.upload_file(path), and use the path that returns"
    if reason == "controller_busy":
        if detail == UNREVIEWED:
            return "Look at it with session.snapshot(), then take control back with session.resume_handoff(reviewed=True)"
        if detail != "Session is paused for handoff":
            return None
        return (
            "If this pause is yours, end it with session.resume_handoff(); "
            "if a person is reviewing the page, wait for them"
        )
    parts = urllib.parse.urlsplit(url)
    is_self = reason == "ssrf_private_ip_blocked" and is_loopback_host(parts.hostname or "")
    if parts.netloc and (is_self or reason == "origin_not_allowed"):
        return f'To allow it, open the session with allow=["{parts.scheme}://{parts.netloc}", ...]'
    return None


class ActionRefusalError(Exception):
    """A step that was refused, or that failed. ``receipt`` is what the call would have returned."""

    def __init__(self, reason: str, detail: str, receipt: dict[str, Any], *, target: Any = None, url: str = "") -> None:
        advice = _advice(reason, detail, target, url)
        super().__init__(f"{detail}. {advice}" if advice else detail)
        self.reason = reason
        self.detail = detail
        self.receipt = receipt
        self.url = url


class EgressRefusedError(ActionRefusalError):
    """The session may not reach this site."""


def assert_done(receipt: dict[str, Any], step: dict[str, Any]) -> dict[str, Any]:
    """The receipt, unless its step surely did not do what was asked. One that may have says so itself."""
    outcome, effect = receipt.get("outcome"), receipt.get("effect")
    if receipt.get("ok") or (outcome == "action_unknown_after_dispatch" and effect != "refused"):
        return receipt
    evidence = receipt.get("evidence") or {}
    kind = EgressRefusedError if outcome == "egress_refused" else ActionRefusalError
    raise kind(
        evidence.get("reason") or str(outcome),
        receipt.get("error") or f"The step failed ({outcome})",
        receipt,
        target=step.get("target"),
        url=step.get("url") or receipt.get("url") or "",
    )


def assert_arrived(result: dict[str, Any], url: str) -> dict[str, Any]:
    """The same for ``goto``. A page that says 404 or 403 is a page."""
    receipt = result.get("receipt") or {}
    outcome, detail = receipt.get("outcome"), receipt.get("detail") or ""
    if outcome == "egress_refused":
        raise EgressRefusedError(receipt.get("refusalReason") or "origin_not_allowed", detail, receipt, url=url)
    # The proxy writes a page of its own when it finds no server, and says why. When the answer is a file to
    # download, Chrome gives up on the page.
    is_page = result.get("status") is not None and not detail
    is_there = outcome == "ok" or is_page or "ERR_ABORTED" in detail
    if is_there or outcome == "action_unknown_after_dispatch":
        return result
    raise ActionRefusalError("navigation_failed", f"{url} did not load: {detail or outcome}", receipt)
