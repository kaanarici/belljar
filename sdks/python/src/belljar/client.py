# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import base64
import binascii
import io
import os
import re
import time
import urllib.parse
import uuid
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from typing import Any, BinaryIO, Literal

from ._generated import CatalogClient
from .errors import BelljarHttpError, SessionsLeftOpenError
from .held import HeldSession
from .refusals import UNREVIEWED, ActionRefusalError, assert_arrived, assert_done
from .transport import (
    MAX_UPLOAD_BYTES,
    HttpClient,
    HttpSessionTransport,
    ResolvedEndpoint,
    format_generation_etag,
    is_loopback_host,
    resolve_or_start_local_daemon,
    stop_local_daemon,
)
from .types import (
    CdpCompatibility,
    CdpGrant,
    CdpScope,
    DownloadEntry,
    HandoffCancelResult,
    HandoffDetection,
    HandoffPauseResult,
    HandoffReason,
    HandoffResumeResult,
    LiveViewGrant,
    LiveViewMode,
    LoopbackCdpTicket,
    ProfileMetadata,
    ProfileOptions,
    ScreenshotResult,
    TabInfo,
    UploadReceipt,
)


def _split_egress(allow: Sequence[str] | None, egress: dict[str, Any] | None) -> dict[str, Any] | None:
    out: dict[str, Any] = dict(egress) if egress else {}
    if allow:
        allowed: list[str] = list(out.get("allowedOrigins", []))
        loopback: list[str] = list(out.get("allowLoopbackOrigins", []))
        for raw in allow:
            origin = raw.strip()
            if not origin:
                continue
            if origin == "*":
                out["allowPublicInternet"] = True
                continue
            host = urllib.parse.urlsplit(origin).hostname or ""
            if is_loopback_host(host):
                if origin not in loopback:
                    loopback.append(origin)
            elif origin not in allowed:
                allowed.append(origin)
        if allowed:
            out["allowedOrigins"] = allowed
        if loopback:
            out["allowLoopbackOrigins"] = loopback
    return out if out else None


def _login_origins(origins: Sequence[str]) -> list[str]:
    """The addresses a login is for. Cookies are looked up by these, so a partial one would find none."""
    if isinstance(origins, str):
        raise ValueError("allowed_origins must be a list of addresses, not one string")
    for origin in origins:
        if not re.match(r"https?://[^\s/?#*]+", origin, re.IGNORECASE):
            raise ValueError(
                f"allowed origin {origin!r} is not a full address such as https://example.com"
                " or http://127.0.0.1:8080"
            )
    return list(origins)


def _resolve_profile_fields(
    profile: str | ProfileOptions | dict[str, Any] | None,
    profile_allowed_origins: Sequence[str] | None,
) -> dict[str, Any]:
    if profile is None:
        if profile_allowed_origins is not None:
            raise ValueError("profile_allowed_origins requires profile")
        return {}
    profile_id: str | None = None
    origins: Sequence[str] | None = profile_allowed_origins
    if isinstance(profile, str):
        profile_id = profile
    elif isinstance(profile, ProfileOptions):
        profile_id = profile.profile_id
        if origins is None:
            origins = profile.allowed_origins
    elif isinstance(profile, dict):
        raw_id = profile.get("profileId", profile.get("profile_id"))
        profile_id = raw_id if isinstance(raw_id, str) else None
        if origins is None:
            raw_origins = profile.get(
                "allowedOrigins",
                profile.get("allowed_origins", profile.get("profileAllowedOrigins")),
            )
            if isinstance(raw_origins, Sequence) and not isinstance(raw_origins, (str, bytes)):
                origins = raw_origins
    else:
        raise TypeError("profile must be a str, ProfileOptions, or dict")
    if not profile_id:
        raise ValueError("profile must specify a non-empty profile_id")
    out: dict[str, Any] = {"profileId": profile_id}
    if origins is not None:
        out["profileAllowedOrigins"] = _login_origins(origins)
    return out


def _origin_from_url(raw_url: str, fallback: str) -> str:
    parsed = urllib.parse.urlsplit(raw_url)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}"
    return fallback


def _ws_origin_from_http(http_origin: str) -> str:
    parsed = urllib.parse.urlsplit(http_origin)
    ws_scheme = "wss" if parsed.scheme == "https" else "ws"
    return f"{ws_scheme}://{parsed.netloc}"


def _reply_timeout(options: dict[str, Any] | None) -> float:
    """Outlast the server's own limit, so its answer arrives instead of a client timeout."""
    return max(35.0, float((options or {}).get("timeoutMs", 0)) / 1000 + 15.0)


def _throws(options: dict[str, Any] | None) -> bool:
    return (options or {}).get("throwOnRefusal", True) is not False


class BrowserSession:
    def __init__(
        self,
        *,
        http: HttpClient,
        held: HeldSession,
        lease_id: str,
        handle: str,
        generation: int,
        transport: HttpSessionTransport,
        profile_version: int | None = None,
    ) -> None:
        self._http = http
        self._held = held
        self.lease_id = lease_id
        self.handle = handle
        self.generation = generation
        # Of the saved profile it was opened with.
        self.profile_version = profile_version
        self.transport = transport
        self.catalog = CatalogClient(transport)
        self._closed = False

    def __enter__(self) -> BrowserSession:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def goto(
        self,
        url: str,
        *,
        options: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        """Goes to a page and waits up to 30 s for it (``options={"timeoutMs": ...}`` changes that).

        Raises ``ActionRefusalError`` when it did not load, and its subclass ``EgressRefusedError`` when the session
        may not reach it.
        """
        args: dict[str, Any] = {"url": url}
        if options:
            args["options"] = options
        timeout = _reply_timeout(options) if timeout is None else timeout
        try:
            result = self.transport.call_op("goto", args, idempotency_key=str(uuid.uuid4()), timeout=timeout)
        except BelljarHttpError as exc:
            kind, _, reason = (exc.reason or "").partition(":")
            if kind != "action_refused":
                raise
            detail = UNREVIEWED if exc.said == UNREVIEWED else f"{url} was not opened ({reason})"
            raise ActionRefusalError(reason, detail, {}) from exc
        return assert_arrived(result, url) if _throws(options) else result

    def act(
        self, step: dict[str, Any], *, options: dict[str, Any] | None = None, timeout: float | None = None
    ) -> dict[str, Any]:
        """Takes one step, such as ``{"op": "click", "target": {"role": "button", "name": "Send"}}``.

        Raises ``ActionRefusalError`` when it was refused or failed. A step that may have worked returns a receipt
        that says so. A loop that hands every receipt to a model passes ``options={"throwOnRefusal": False}``.

        Gives up after ``timeout`` seconds: ``network_error`` when it did not happen and never will, or
        ``action_unknown_after_dispatch`` when it may have.
        """
        args: dict[str, Any] = {"step": step}
        if options:
            args["options"] = options
        timeout = _reply_timeout(step) if timeout is None else timeout
        receipt = self.transport.call_op("act", args, idempotency_key=str(uuid.uuid4()), timeout=timeout)
        return assert_done(receipt, step) if _throws(options) else receipt

    def snapshot(self, **kwargs: Any) -> dict[str, Any]:
        return self.catalog.snapshot(**kwargs)

    def watch_poll(self, **kwargs: Any) -> dict[str, Any]:
        return self.catalog.watch(**kwargs)

    def watch(
        self,
        *,
        after: int = 0,
        wait_ms: int = 5_000,
        **kwargs: Any,
    ) -> Iterator[dict[str, Any]]:
        cursor = after
        while not self._closed:
            reply = self.catalog.watch(after=cursor, wait_ms=wait_ms, **kwargs)
            cursor = int(reply.get("cursor", cursor))
            for event in reply.get("events", []):
                yield event

    def list_tabs(self) -> list[TabInfo]:
        raw = self.transport.call_op("tabList", {})
        if not isinstance(raw, list):
            return []
        return [TabInfo.from_wire(item) for item in raw if isinstance(item, dict)]

    def tabs(self) -> list[TabInfo]:
        return self.list_tabs()

    def open_tab(self, url: str | None = None) -> TabInfo:
        args: dict[str, Any] = {"url": url} if url is not None else {}
        raw = self.transport.call_op("tabOpen", args, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected tabOpen reply: {raw!r}")
        return TabInfo.from_wire(raw)

    def switch_tab(self, target_id: str) -> TabInfo:
        raw = self.transport.call_op("tabSwitch", {"targetId": target_id}, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected tabSwitch reply: {raw!r}")
        return TabInfo.from_wire(raw)

    def close_tab(self, target_id: str) -> None:
        self.transport.call_op("tabClose", {"targetId": target_id}, idempotency_key=str(uuid.uuid4()))

    def screenshot(self) -> ScreenshotResult:
        raw, meta = self.transport.call_op_envelope("controlScreenshot", {})
        b64 = raw.get("base64") if isinstance(raw, dict) else None
        if not isinstance(b64, str) or not b64:
            raise ValueError("Missing base64 image payload in controlScreenshot reply")
        try:
            image_bytes = base64.b64decode(b64, validate=True)
        except (binascii.Error, ValueError) as exc:
            raise ValueError("Invalid base64 image payload in controlScreenshot reply") from exc
        return ScreenshotResult.from_bytes(image_bytes, meta=meta)

    def detect_handoff(self) -> HandoffDetection:
        raw = self.transport.call_op("handoffDetect", {})
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected handoffDetect reply: {raw!r}")
        return HandoffDetection.from_wire(raw)

    def pause_handoff(self, *, reason: HandoffReason = "manual") -> HandoffPauseResult:
        args: dict[str, Any] = {"reason": reason}
        raw = self.transport.call_op("handoffPause", args, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected handoffPause reply: {raw!r}")
        return HandoffPauseResult.from_wire(raw)

    def resume_handoff(
        self,
        *,
        reviewed: bool = False,
        updated_state: dict[str, Any] | None = None,
    ) -> HandoffResumeResult:
        args: dict[str, Any] = {}
        if reviewed:
            args["reviewed"] = True
        if updated_state is not None:
            args["updatedState"] = updated_state
        raw = self.transport.call_op("handoffResume", args, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected handoffResume reply: {raw!r}")
        return HandoffResumeResult.from_wire(raw)

    def cancel_handoff(self) -> HandoffCancelResult:
        raw = self.transport.call_op("handoffCancel", {}, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected handoffCancel reply: {raw!r}")
        return HandoffCancelResult.from_wire(raw)

    def list_downloads(self) -> list[DownloadEntry]:
        _, data, _ = self.transport.request_lease_json("GET", "/downloads", timeout=20.0)
        raw_list = data.get("downloads") if isinstance(data, dict) else None
        if not isinstance(raw_list, list):
            return []
        return [DownloadEntry.from_wire(item) for item in raw_list if isinstance(item, dict)]

    def download(self, filename: str) -> bytes:
        """The whole file in memory; ``download_to`` streams a large one to disk."""
        out = io.BytesIO()
        self._stream_download(filename, out)
        return out.getvalue()

    def download_to(self, filename: str, path: str | os.PathLike[str]) -> None:
        """Stream a download into a new file at ``path``; an existing file is never replaced."""
        with open(path, "xb") as out:
            try:
                self._stream_download(filename, out)
            except BaseException:
                os.unlink(path)
                raise

    def _stream_download(self, filename: str, out: BinaryIO) -> None:
        encoded_name = urllib.parse.quote(filename, safe="")
        self.transport.stream_lease_download(f"/downloads/{encoded_name}", out)

    def upload(self, filename: str, content: bytes | bytearray | memoryview | BinaryIO) -> UploadReceipt:
        """Send bytes, or an open binary file without loading it, up to 100 MiB."""
        source: BinaryIO = content if hasattr(content, "read") else io.BytesIO(content)  # type: ignore[assignment]
        start = source.tell()
        size = source.seek(0, os.SEEK_END) - start
        source.seek(start)
        if size > MAX_UPLOAD_BYTES:
            raise BelljarHttpError(
                status=413,
                code="payload_too_large",
                reason=f"{filename} is {size} bytes (limit {MAX_UPLOAD_BYTES})",
            )
        data = self.transport.stream_lease_upload(
            f"/uploads?filename={urllib.parse.quote(filename, safe='')}", source, size
        )
        if not isinstance(data, dict):
            raise ValueError(f"Unexpected upload reply: {data!r}")
        return UploadReceipt.from_wire(data)

    def save_profile(
        self,
        profile_id: str,
        *,
        allowed_origins: Sequence[str] | None = None,
        expected_version: int | None = None,
    ) -> ProfileMetadata:
        body: dict[str, Any] = {"profileId": profile_id}
        if allowed_origins is not None:
            body["allowedOrigins"] = _login_origins(allowed_origins)
        if expected_version is not None:
            body["expectedVersion"] = int(expected_version)
        _, data, _ = self.transport.request_lease_json(
            "POST",
            "/profile/save",
            body=body,
            timeout=30.0,
        )
        if not isinstance(data, dict):
            raise ValueError(f"Unexpected save_profile reply: {data!r}")
        return ProfileMetadata.from_wire(data)

    def create_live_view_grant(
        self,
        *,
        mode: LiveViewMode = "watch",
        ttl_ms: int | None = None,
        fps: int | None = None,
        idempotency_key: str | None = None,
    ) -> LiveViewGrant:
        body: dict[str, Any] = {"op": "issue", "scope": "live_view", "mode": mode}
        if ttl_ms is not None:
            body["ttlMs"] = int(ttl_ms)
        if fps is not None:
            body["fps"] = int(fps)
        _, data, _ = self.transport.control(body, idempotency_key=idempotency_key or str(uuid.uuid4()))
        if not isinstance(data, dict):
            raise ValueError(f"Unexpected live_view grant reply: {data!r}")
        grant = data.get("grant")
        endpoint = data.get("endpoint")
        if not isinstance(grant, dict) or not isinstance(endpoint, dict):
            raise ValueError(f"Malformed live_view grant reply: {data!r}")
        if endpoint.get("scope") != "live_view":
            raise ValueError(f"Unexpected endpoint scope for live_view grant: {endpoint.get('scope')!r}")
        token = str(grant["token"])
        live_path = str(endpoint["livePath"])
        stream_path = str(endpoint["streamPath"])
        frame_path = str(endpoint["framePath"])
        input_path = str(endpoint["inputPath"])
        raw_page_url = str(endpoint.get("url") or f"{self._http.origin}{live_path}")
        origin = _origin_from_url(raw_page_url, self._http.origin)
        embed_url = f"{raw_page_url}#token={urllib.parse.quote(token, safe='')}"
        return LiveViewGrant(
            grant_id=str(grant["grantId"]),
            scope=str(grant["scope"]),
            mode=str(endpoint["mode"]),
            capability=str(grant["capability"]),
            generation=int(grant["generation"]),
            expires_at_ms=int(grant["expiresAtMs"]),
            page_url=raw_page_url,
            url=embed_url,
            stream_url=f"{origin}{stream_path}",
            frame_url=f"{origin}{frame_path}",
            input_url=f"{origin}{input_path}",
            live_path=live_path,
            stream_path=stream_path,
            frame_path=frame_path,
            input_path=input_path,
            token=token,
            headers={"Authorization": f"Bearer {token}"},
        )

    def fetch_live_frame(
        self,
        grant_or_token: LiveViewGrant | str,
        *,
        timeout: float = 15.0,
    ) -> bytes | None:
        self.transport._ensure_open()
        token = grant_or_token.token if isinstance(grant_or_token, LiveViewGrant) else grant_or_token
        if isinstance(grant_or_token, LiveViewGrant) and grant_or_token.frame_path:
            status, raw, _ = self._http.request_bytes(
                "GET",
                grant_or_token.frame_path,
                bearer=token,
                timeout=timeout,
            )
            return None if status == 204 or not raw else raw
        status, raw, _ = self.transport.request_lease_bytes(
            "GET",
            "/live/frame",
            bearer=token,
            timeout=timeout,
        )
        return None if status == 204 or not raw else raw

    def create_cdp_grant(
        self,
        *,
        scope: CdpScope = "cdp_owner",
        ttl_ms: int | None = None,
        compatibility: CdpCompatibility | None = None,
        ticket_ttl_ms: int | None = None,
        extensions: Sequence[str] | None = None,
        idempotency_key: str | None = None,
    ) -> CdpGrant:
        body: dict[str, Any] = {"op": "issue", "scope": scope}
        if ttl_ms is not None:
            body["ttlMs"] = int(ttl_ms)
        if compatibility is not None:
            body["compatibility"] = compatibility
        if ticket_ttl_ms is not None:
            body["ticketTtlMs"] = int(ticket_ttl_ms)
        if extensions is not None:
            body["extensions"] = list(extensions)
        _, data, _ = self.transport.control(body, idempotency_key=idempotency_key or str(uuid.uuid4()))
        if not isinstance(data, dict):
            raise ValueError(f"Unexpected cdp grant reply: {data!r}")
        grant = data.get("grant")
        endpoint = data.get("endpoint")
        if not isinstance(grant, dict) or not isinstance(endpoint, dict):
            raise ValueError(f"Malformed cdp grant reply: {data!r}")
        ep_scope = endpoint.get("scope")
        if ep_scope not in ("cdp_owner", "cdp_observer"):
            raise ValueError(f"Unexpected endpoint scope for CDP grant: {ep_scope!r}")
        token = str(grant["token"])
        cdp_base_path = str(endpoint["cdpBasePath"])
        discovery_path = str(endpoint["discoveryPath"])
        ws_path = str(endpoint["wsPath"])
        http_origin = self._http.origin
        ws_origin = _ws_origin_from_http(http_origin)
        raw_ticket = data.get("ticket")
        ticket = LoopbackCdpTicket.from_wire(raw_ticket) if isinstance(raw_ticket, dict) else None
        return CdpGrant(
            grant_id=str(grant["grantId"]),
            scope=str(grant["scope"]),
            capability=str(grant["capability"]),
            generation=int(grant["generation"]),
            expires_at_ms=int(grant["expiresAtMs"]),
            cdp_base_url=f"{http_origin}{cdp_base_path}",
            discovery_url=f"{http_origin}{discovery_path}",
            ws_url=f"{ws_origin}{ws_path}",
            cdp_base_path=cdp_base_path,
            discovery_path=discovery_path,
            ws_path=ws_path,
            token=token,
            headers={"Authorization": f"Bearer {token}"},
            ticket=ticket,
        )

    def revoke_grant(self, grant_id: str) -> None:
        self.transport.control({"op": "revoke", "grantId": grant_id})

    def close(self, *, reason: str = "client_ended") -> None:
        """Ends the session. Raises if it may still be open; call it again to try again."""
        self._closed = True
        self.transport.closed = True
        try:
            self._held.close(reason)
        except BelljarHttpError as error:
            if error.status:
                raise
            raise BelljarHttpError(
                status=0,
                code=error.code,
                retryable=True,
                reason=error.reason,
                message=f"{error}, so session {self._held.lease_id} may still be open on it",
            ) from error


class Belljar:
    def __init__(
        self,
        *,
        endpoint: str | None = None,
        api_key: str | None = None,
        binary_path: str | os.PathLike[str] | None = None,
        runtime_dir: str | os.PathLike[str] | None = None,
        allow_loopback_egress: bool = False,
        idle_shutdown_ms: int | None = None,
        stop_daemon_on_close: bool = False,
    ) -> None:
        self._endpoint = endpoint.strip() if endpoint else os.environ.get("BELLJAR_ENDPOINT", "").strip() or None
        self._api_key = api_key.strip() if api_key else os.environ.get("BELLJAR_API_KEY", "").strip() or None
        self._binary_path = binary_path
        self._runtime_dir = runtime_dir
        self._allow_loopback_egress = allow_loopback_egress
        self._idle_shutdown_ms = idle_shutdown_ms
        self._stop_daemon_on_close = stop_daemon_on_close
        self._resolved: ResolvedEndpoint | None = None
        self._http: HttpClient | None = None
        # Every session that is not known to be gone, also while it is being asked for.
        self._held: set[HeldSession] = set()

    def __enter__(self) -> Belljar:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def _ensure_endpoint(self) -> tuple[ResolvedEndpoint, HttpClient]:
        if self._resolved is not None and self._http is not None:
            return self._resolved, self._http
        if self._endpoint:
            if not self._api_key:
                raise ValueError("Remote endpoint requires api_key or BELLJAR_API_KEY")
            resolved = ResolvedEndpoint(endpoint=self._endpoint, api_key=self._api_key, is_local=False)
        else:
            resolved = resolve_or_start_local_daemon(
                binary_path=self._binary_path,
                runtime_dir=self._runtime_dir,
                allow_loopback_egress=self._allow_loopback_egress,
                idle_shutdown_ms=self._idle_shutdown_ms,
            )
        http = HttpClient(resolved.endpoint)
        self._resolved = resolved
        self._http = http
        return resolved, http

    def version(self) -> dict[str, Any]:
        _, http = self._ensure_endpoint()
        _, data, _ = http.request_json("GET", "/v1/version", timeout=10.0)
        return data

    def open(
        self,
        *,
        allow: Sequence[str] | None = None,
        egress: dict[str, Any] | None = None,
        ttl_ms: int = 300_000,
        capability: Literal["read", "interact", "full"] = "full",
        ready_timeout_s: float = 30.0,
        profile: str | ProfileOptions | dict[str, Any] | None = None,
        profile_allowed_origins: Sequence[str] | None = None,
    ) -> BrowserSession:
        resolved, http = self._ensure_endpoint()
        payload: dict[str, Any] = {"ttlMs": int(ttl_ms)}
        merged_egress = _split_egress(allow, egress)
        if merged_egress is not None:
            payload["egress"] = merged_egress
        payload.update(_resolve_profile_fields(profile, profile_allowed_origins))
        held = HeldSession(http, resolved.api_key, payload, self._held)
        created = held.open()
        try:
            return self._attach(resolved, http, created, held, capability, ready_timeout_s)
        except BaseException:
            try:
                held.close("engine_crash")
            except BelljarHttpError:
                pass  # Still held, so close() tries again and says so.
            raise

    @staticmethod
    def _attach(
        resolved: ResolvedEndpoint,
        http: HttpClient,
        created: dict[str, Any],
        held: HeldSession,
        capability: str,
        ready_timeout_s: float,
    ) -> BrowserSession:
        handle = str(created["handle"])
        status_obj = created["status"]
        encoded = urllib.parse.quote(handle, safe="")
        deadline = time.monotonic() + ready_timeout_s
        while (not status_obj.get("ready") or not status_obj.get("owner")) and time.monotonic() < deadline:
            if status_obj.get("failureCode"):
                raise RuntimeError(f"Lease readiness failed: {status_obj['failureCode']}")
            _, status_obj, _ = http.request_json(
                "GET",
                f"/v1/leases/{encoded}?waitMs=2000&include=owner",
                bearer=resolved.api_key,
                timeout=20.0,
            )
        if not status_obj.get("ready") or not status_obj.get("owner"):
            raise TimeoutError(f"Timed out waiting for lease {handle} to become ready")
        generation = int(status_obj["generation"])
        owner_token = str(status_obj["owner"]["token"])
        _, attached, _ = http.request_json(
            "POST",
            f"/v1/leases/{encoded}/control",
            bearer=owner_token,
            headers={"if-match": format_generation_etag(generation)},
            body={"op": "attach", "capability": capability},
            timeout=20.0,
        )
        grant = attached["grant"]
        grant_gen = int(grant["generation"])
        transport = HttpSessionTransport(
            http,
            handle=handle,
            generation=grant_gen,
            grant_token=str(grant["token"]),
            transport_kind="local" if resolved.is_local else "remote",
        )
        return BrowserSession(
            http=http,
            held=held,
            lease_id=held.lease_id or handle,
            handle=handle,
            generation=grant_gen,
            transport=transport,
            profile_version=status_obj.get("profileVersion"),
        )

    def close(self) -> None:
        """Ends every session it opened. Raises if one may still be open; call it again to try again."""

        def end(held: HeldSession) -> BelljarHttpError | None:
            try:
                held.close("pool_shutdown")
                return None
            except BelljarHttpError as error:
                return error

        with ThreadPoolExecutor(max_workers=16) as pool:
            errors = [error for error in pool.map(end, list(self._held)) if error is not None]
        if self._resolved is not None:
            if self._stop_daemon_on_close and self._resolved.is_local:
                stop_local_daemon(
                    runtime_dir=self._resolved.runtime_dir,
                    binary_path=self._resolved.binary_path,
                    pid=self._resolved.daemon_pid,
                )
            self._resolved = None
            self._http = None
        if errors:
            raise SessionsLeftOpenError([held.lease_id for held in self._held], errors) from errors[0]


def create_browser(
    *,
    endpoint: str | None = None,
    api_key: str | None = None,
    binary_path: str | os.PathLike[str] | None = None,
    runtime_dir: str | os.PathLike[str] | None = None,
    allow_loopback_egress: bool = False,
    idle_shutdown_ms: int | None = None,
    stop_daemon_on_close: bool = False,
) -> Belljar:
    return Belljar(
        endpoint=endpoint,
        api_key=api_key,
        binary_path=binary_path,
        runtime_dir=runtime_dir,
        allow_loopback_egress=allow_loopback_egress,
        idle_shutdown_ms=idle_shutdown_ms,
        stop_daemon_on_close=stop_daemon_on_close,
    )
