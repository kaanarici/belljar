# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

from ._generated import CATALOG_ERRORS


class BelljarHttpError(Exception):
    def __init__(
        self,
        *,
        status: int,
        code: str,
        retryable: bool = False,
        reason: str | None = None,
        retry_after_ms: int | None = None,
        request_id: str | None = None,
        message: str | None = None,
    ) -> None:
        detail = message or (f"{code}: {reason}" if reason else code)
        super().__init__(f"{detail} (HTTP {status})")
        self.status = status
        self.code = code
        self.retryable = retryable
        self.reason = reason
        self.retry_after_ms = retry_after_ms
        self.request_id = request_id


class EgressRefusedError(BelljarHttpError):
    """The session's allow-list refused a navigation. ``result`` is the navigation result."""

    def __init__(self, url: str, reason: str, detail: str | None, result: dict[str, object]) -> None:
        super().__init__(status=403, code="egress_refused", reason=reason)
        # No website answered 403, so the text leaves the status out.
        self.args = (detail or f"Navigation to {url} refused: {reason}",)
        self.url = url
        self.result = result


class CatalogOpError(BelljarHttpError):
    def __init__(
        self,
        code: str,
        reason: str | None = None,
        *,
        status: int | None = None,
        retryable: bool | None = None,
        retry_after_ms: int | None = None,
        request_id: str | None = None,
        message: str | None = None,
    ) -> None:
        default_status, default_retryable = CATALOG_ERRORS.get(code, (500, False))
        super().__init__(
            status=default_status if status is None else status,
            code=code,
            retryable=default_retryable if retryable is None else retryable,
            reason=reason,
            retry_after_ms=retry_after_ms,
            request_id=request_id,
            message=message,
        )
