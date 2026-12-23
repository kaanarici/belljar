# SPDX-License-Identifier: Apache-2.0
# A session on a server is ours from before it is asked for until the server says it is gone. What was sent and
# not answered is not a failure: it is asked again until somebody knows. TypeScript and Go do the same.
from __future__ import annotations

import random
import threading
import time
import urllib.parse
import uuid
from collections.abc import Callable
from typing import Any, TypeVar

from .errors import BelljarHttpError
from .transport import HttpClient, format_generation_etag, is_unanswered

_T = TypeVar("_T")
# Longer than a router waits for its daemon.
_ATTEMPT_S = 12.0
_WITHIN_S = 30.0


def _is_unclear(error: BelljarHttpError, asked_again: bool) -> bool:
    """Whether it settles nothing. A gateway's 502 and 504 say that it asked and was not answered."""
    if error.status == 0:
        return error.code != "lease_lost" and (asked_again or is_unanswered(error))
    return error.code in ("placement_unknown", "owner_unreachable") or (error.status >= 500 if asked_again else error.status in (502, 504))


class _Unanswered(Exception):
    """The time is up, and nobody knows. Its cause is why."""


def _until_answered(send: Callable[[float], _T]) -> _T:
    """``send`` must be safe to repeat: the same body under the same key, or the end of the same session."""
    give_up_at = time.monotonic() + _WITHIN_S
    why: BelljarHttpError | None = None
    pause = 0.25
    while True:
        try:
            return send(max(0.001, min(_ATTEMPT_S, give_up_at - time.monotonic())))
        except BelljarHttpError as error:
            if not _is_unclear(error, why is not None):
                raise
            # The server's own word for it says more than a silence.
            if why is None or why.status == 0:
                why = error
            if time.monotonic() + pause > give_up_at:
                raise _Unanswered from why
        time.sleep(pause * random.uniform(0.5, 1.0))
        pause = min(pause * 2, 2.0)


class HeldSession:
    """``by`` holds it until it is gone."""

    def __init__(self, http: HttpClient, api_key: str, body: dict[str, Any], by: set[HeldSession]) -> None:
        self._http = http
        self._api_key = api_key
        self._body = body
        self._key = str(uuid.uuid4())
        self._by = by
        self._lock = threading.RLock()
        self._path: str | None = None
        self._generation = 0
        self.lease_id: str | None = None
        by.add(self)

    def open(self) -> dict[str, Any]:
        """Has it made, or raises. Unless the server said no, there may be one all the same: this still holds it."""

        def ask(timeout: float) -> Any:
            return self._http.request_json(
                "POST",
                "/v1/leases?waitMs=1000",
                bearer=self._api_key,
                headers={"idempotency-key": self._key},
                body=self._body,
                timeout=timeout,
            )[1]

        with self._lock:
            try:
                created = _until_answered(ask)
            except _Unanswered as error:
                raise error.__cause__ from None  # type: ignore[misc]
            except BelljarHttpError:
                self._by.discard(self)
                raise
            self._http.learn_place(created.get("endsWith"))
            self._path = f"/v1/leases/{urllib.parse.quote(str(created['handle']), safe='')}"
            self._generation = int(created["status"]["generation"])
            self.lease_id = str(created.get("acquired", {}).get("leaseId") or created["handle"])
            return created

    def close(self, reason: str) -> None:
        """Returns once the server has it back, no longer knows it, or is gone with it. Raises when nobody can say."""
        with self._lock:
            if self not in self._by:
                return
            try:
                if self._path is None:
                    # Only its key can say which one it is.
                    self.open()
                _until_answered(lambda timeout: self._end(reason, timeout))
            except _Unanswered as error:
                raise error.__cause__ from None  # type: ignore[misc]
            except BelljarHttpError as error:
                if error.code not in ("not_found", "lease_lost", "lease_expired"):
                    raise
            self._by.discard(self)

    def _end(self, reason: str, timeout: float) -> None:
        path = f"{self._path}?reason={urllib.parse.quote(reason, safe='')}"
        for is_last in (False, True):
            try:
                etag = {"if-match": format_generation_etag(self._generation)}
                self._http.request_json("DELETE", path, bearer=self._api_key, headers=etag, timeout=timeout)
                return
            except BelljarHttpError as error:
                if is_last or error.code != "stale_generation":
                    raise
            # Its browser came up after we last looked.
            _, status, _ = self._http.request_json("GET", str(self._path), bearer=self._api_key, timeout=timeout)
            self._generation = int(status["generation"])
