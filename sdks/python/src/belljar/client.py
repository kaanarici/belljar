# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import base64
import binascii
import hashlib
import io
import os
import re
import time
import urllib.parse
import uuid
from collections.abc import Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, BinaryIO, Literal

from ._generated import CatalogClient
from .errors import BelljarHttpError, SessionsLeftOpenError
from .held import HeldSession
from .refusals import UNREVIEWED, ActionRefusalError, assert_arrived, assert_done
from .snapshot import Snapshot
from .transport import (
    MAX_UPLOAD_BYTES,
    HttpClient,
    HttpSessionTransport,
    ResolvedEndpoint,
    format_generation_etag,
    is_loopback_host,
    is_process_alive,
    resolve_or_start_local_daemon,
    stop_local_daemon,
)
from .types import (
    CdpCompatibility,
    CdpGrant,
    CdpScope,
    DownloadedFile,
    DownloadEntry,
    HandoffCancelResult,
    HandoffDetection,
    HandoffPauseResult,
    HandoffReason,
    HandoffResumeResult,
    LiveViewGrant,
    LiveViewMode,
    LoopbackCdpTicket,
    OpenedProfile,
    ProfileMetadata,
    ScreenshotResult,
    SecretHandle,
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
    """An open browser session, from ``browser.open()``. Leaving its ``with`` block closes it.

    What to call: ``goto``, ``snapshot`` and ``act`` for the page; ``register_secret`` for a password; ``upload_file``,
    ``wait_for_download`` and ``download_file`` for files; ``save_profile`` to stay signed in.
    """

    def __init__(
        self,
        *,
        http: HttpClient,
        held: HeldSession,
        id: str,
        handle: str,
        generation: int,
        transport: HttpSessionTransport,
        profile: OpenedProfile | None = None,
    ) -> None:
        self._http = http
        self._held = held
        # Names this session to the shell and the audit log.
        self.id = id
        self.handle = handle
        self.generation = generation
        # The saved login of open(profile=...). Its is_new says that the session began empty.
        self.profile = profile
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
        if isinstance(receipt.get("snapshot"), dict):
            receipt["snapshot"] = Snapshot(receipt["snapshot"])
        return assert_done(receipt, step) if _throws(options) else receipt

    def extract(self, what: str | dict[str, dict[str, Any]], *, all: bool = False) -> Any:
        """The text of what a CSS selector matches; with ``all=True`` a list of everything it matches.

        Raises ``ActionRefusalError`` when a lone selector matches nothing. With a selector for each field, such as
        ``{"title": {"selector": "h1"}, "links": {"selector": "a", "attr": "href", "all": True}}``, it returns a value
        for each, and ``None`` for what is not there.
        """
        wanted = {"selector": what, "all": all} if isinstance(what, str) else {"schema": what}
        return self.act({"op": "extract", **wanted}).get("value")

    def snapshot(self, **kwargs: Any) -> Snapshot:
        """What is on the page: ``["tree"]`` to read, and ``.find(role="button", name="Send")`` for one element.

        After the first one the tree says only what changed; ``diff=False`` gives all of it. Other options are those
        of ``session.catalog.snapshot``, such as ``budget_tokens`` and ``search``.
        """
        return Snapshot(self.catalog.snapshot(**kwargs))

    def watch_poll(self, **kwargs: Any) -> dict[str, Any]:
        """Changes on the page since cursor ``after``, waiting up to ``wait_ms`` for one."""
        return self.catalog.watch(**kwargs)

    def watch(
        self,
        *,
        after: int = 0,
        wait_ms: int = 5_000,
        **kwargs: Any,
    ) -> Iterator[dict[str, Any]]:
        """What changes on the page, as it changes, until the session is closed."""
        cursor = after
        while not self._closed:
            reply = self.catalog.watch(after=cursor, wait_ms=wait_ms, **kwargs)
            cursor = int(reply.get("cursor", cursor))
            for event in reply.get("events", []):
                yield event

    def list_tabs(self) -> list[TabInfo]:
        """The open tabs. ``active`` is the one that steps go to."""
        raw = self.transport.call_op("tabList", {})
        if not isinstance(raw, list):
            return []
        return [TabInfo.from_wire(item) for item in raw if isinstance(item, dict)]

    def tabs(self) -> list[TabInfo]:
        """The same as ``list_tabs``."""
        return self.list_tabs()

    def open_tab(self, url: str | None = None) -> TabInfo:
        """Opens a tab and switches to it."""
        args: dict[str, Any] = {"url": url} if url is not None else {}
        raw = self.transport.call_op("tabOpen", args, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected tabOpen reply: {raw!r}")
        return TabInfo.from_wire(raw)

    def switch_tab(self, target_id: str) -> TabInfo:
        """Sends the next steps to another tab."""
        raw = self.transport.call_op("tabSwitch", {"targetId": target_id}, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected tabSwitch reply: {raw!r}")
        return TabInfo.from_wire(raw)

    def close_tab(self, target_id: str) -> None:
        """Closes a tab. The last one cannot be closed."""
        self.transport.call_op("tabClose", {"targetId": target_id}, idempotency_key=str(uuid.uuid4()))

    def screenshot(self) -> ScreenshotResult:
        """A picture of the page. Its content is in ``data``."""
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
        """Whether the page needs a person, such as for a login or a challenge."""
        raw = self.transport.call_op("handoffDetect", {})
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected handoffDetect reply: {raw!r}")
        return HandoffDetection.from_wire(raw)

    def pause_handoff(self, *, reason: HandoffReason = "manual") -> HandoffPauseResult:
        """Refuses every step until ``resume_handoff``, so that a person can act."""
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
        """Gives control back to the steps. ``reviewed`` says that a person approved the page."""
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
        """Ends a pause of your own that nobody acted in."""
        raw = self.transport.call_op("handoffCancel", {}, idempotency_key=str(uuid.uuid4()))
        if not isinstance(raw, dict):
            raise ValueError(f"Unexpected handoffCancel reply: {raw!r}")
        return HandoffCancelResult.from_wire(raw)

    def register_secret(
        self,
        name: str,
        value: str | None,
        *,
        allowed_origins: Sequence[str],
        type: Literal["literal", "totp"] = "literal",
        min_length: int | None = None,
    ) -> SecretHandle:
        """Gives this session a secret for steps such as ``{"op": "fill", "target": ..., "secret": name}``.

        It is filled only on its ``allowed_origins``, sent nowhere else, and hidden in what the session returns.
        ``os.environ.get("PW")`` that is not set is refused by name. ``type="totp"`` takes the seed of a one-time
        code and fills today's code.
        """
        if not value:
            raise ValueError(f"{name} is empty. Is its environment variable set?")
        body: dict[str, Any] = {"name": name, "value": value, "allowedOrigins": list(allowed_origins), "type": type}
        if min_length is not None:
            body["minLength"] = int(min_length)
        _, data, _ = self.transport.request_lease_json(
            "POST", "/secrets", body=body, include_if_match=True, timeout=20.0
        )
        return SecretHandle.from_wire(data)

    def list_secrets(self) -> list[SecretHandle]:
        """The registered secrets, without their values."""
        _, data, _ = self.transport.request_lease_json("GET", "/secrets", timeout=20.0)
        return [SecretHandle.from_wire(raw) for raw in data["secrets"]]

    def delete_secret(self, name: str) -> bool:
        """Forgets a secret. False when there was none."""
        path = f"/secrets/{urllib.parse.quote(name, safe='')}"
        _, data, _ = self.transport.request_lease_json("DELETE", path, include_if_match=True, timeout=20.0)
        return bool(data["deleted"])

    def list_downloads(self) -> list[DownloadEntry]:
        """Every file the page has downloaded. Two of the same name stay apart."""
        _, data, _ = self.transport.request_lease_json("GET", "/downloads", timeout=20.0)
        raw_list = data.get("downloads") if isinstance(data, dict) else None
        if not isinstance(raw_list, list):
            return []
        return [DownloadEntry.from_wire(item) for item in raw_list if isinstance(item, dict)]

    def wait_for_download(self, timeout: float = 10.0) -> DownloadEntry:
        """The next finished download that no earlier call returned. ``download_file`` fetches it."""
        raw = self.transport.call_op(
            "waitForDownload",
            {"timeoutMs": int(timeout * 1000)},
            idempotency_key=str(uuid.uuid4()),
            timeout=timeout + 15.0,
        )
        return DownloadEntry.from_wire(raw)

    def download_file(
        self, filename: str, dest_path: str | os.PathLike[str] | None = None, *, replace: bool = False
    ) -> DownloadedFile:
        """Fetches a download by its name: into ``data``, or to ``dest_path``, however large.

        Where a file is already it raises ``FileExistsError``, unless ``replace`` is true.
        """
        path = f"/downloads/{urllib.parse.quote(filename, safe='')}"
        if dest_path is None:
            held = io.BytesIO()
            self.transport.stream_lease_download(path, held)
            data = held.getvalue()
            return DownloadedFile(filename, len(data), hashlib.sha256(data).hexdigest(), data=data)
        dest = Path(dest_path)
        taken = f"{dest} already exists and was left as it is. To replace it, pass replace=True"
        if not replace and os.path.lexists(dest):
            raise FileExistsError(taken)
        # Not named after the file, whose name may be as long as names can be.
        draft = dest.with_name(f".{uuid.uuid4().hex}.partial")
        digest = hashlib.sha256()
        try:
            with open(draft, "w+b") as file:
                self.transport.stream_lease_download(path, file)
                size = file.tell()
                file.seek(0)
                while chunk := file.read(1 << 20):
                    digest.update(chunk)
            if not replace:
                try:
                    os.link(draft, dest)
                except OSError:
                    # Taken meanwhile, or a drive without links.
                    if os.path.lexists(dest):
                        raise FileExistsError(taken) from None
                    os.replace(draft, dest)
            else:
                os.replace(draft, dest)
        finally:
            draft.unlink(missing_ok=True)
        return DownloadedFile(filename, size, digest.hexdigest(), path=str(dest))

    def upload_file(self, path: str | os.PathLike[str], content: bytes | BinaryIO | None = None) -> UploadReceipt:
        """Gives the session a file of yours, or ``content`` under that name, up to 100 MiB.

        An ``upload`` step takes the ``path`` this returns, and no other file:
        ``session.act({"op": "upload", "target": "input[type=file]", "files": [receipt.path]})``.
        """
        name = Path(path).name
        if content is None:
            with open(path, "rb") as file:
                return self.upload_file(name, file)
        source = io.BytesIO(content) if isinstance(content, bytes) else content
        start = source.tell()
        size = source.seek(0, os.SEEK_END) - start
        source.seek(start)
        if size > MAX_UPLOAD_BYTES:
            raise BelljarHttpError(
                status=413,
                code="payload_too_large",
                reason=f"{name} is {size} bytes (limit {MAX_UPLOAD_BYTES})",
            )
        data = self.transport.stream_lease_upload(
            f"/uploads?filename={urllib.parse.quote(name, safe='')}", source, size
        )
        return UploadReceipt.from_wire(data)

    def save_profile(
        self, *, allowed_origins: Sequence[str] | None = None, expected_version: int | None = None
    ) -> ProfileMetadata:
        """Saves this session's login, encrypted, under the name it was opened with: ``open(profile="acct")``.

        It keeps the cookies and storage of every site in ``allow`` and, with ``"*"``, of the site it is on.
        ``allowed_origins`` names others. ``expected_version`` refuses when somebody saved it since that version.
        """
        if self.profile is None:
            raise ValueError('This session has no profile to save: open it with open(profile="a-name")')
        body: dict[str, Any] = {"profileId": self.profile.name}
        if allowed_origins is not None:
            body["allowedOrigins"] = list(allowed_origins)
        if expected_version is not None:
            body["expectedVersion"] = int(expected_version)
        _, data, _ = self.transport.request_lease_json("POST", "/profile/save", body=body, timeout=30.0)
        saved = ProfileMetadata.from_wire(data)
        self.profile = OpenedProfile(self.profile.name, saved.version)
        return saved

    def create_live_view_grant(
        self,
        *,
        mode: LiveViewMode = "watch",
        ttl_ms: int | None = None,
        fps: int | None = None,
        idempotency_key: str | None = None,
    ) -> LiveViewGrant:
        """A link to the live page, for a person. ``mode="interactive"`` lets them click and type."""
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
        """One picture from a live view, or ``None`` when there is none yet."""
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
        """An address for a CDP driver. ``compatibility="playwright"`` lets an unmodified Playwright connect."""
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
        """Ends a live view or a CDP address before its time."""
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
                message=f"{error}. Session {self._held.lease_id} may still be open on it",
            ) from error


class Belljar:
    """Opens sessions, on a server or on this machine. ``create_browser()`` makes one."""

    def __init__(
        self,
        *,
        endpoint: str | None = None,
        api_key: str | None = None,
        binary_path: str | os.PathLike[str] | None = None,
        runtime_dir: str | os.PathLike[str] | None = None,
        idle_shutdown_ms: int | None = None,
        stop_daemon_on_close: bool = False,
    ) -> None:
        self._endpoint = endpoint.strip() if endpoint else os.environ.get("BELLJAR_ENDPOINT", "").strip() or None
        self._api_key = api_key.strip() if api_key else os.environ.get("BELLJAR_API_KEY", "").strip() or None
        self._binary_path = binary_path
        self._runtime_dir = runtime_dir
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
        pid = self._resolved.daemon_pid if self._resolved is not None else None
        # A private server that somebody stopped is started again.
        is_there = pid is None or is_process_alive(pid)
        if self._resolved is not None and self._http is not None and is_there:
            return self._resolved, self._http
        if self._endpoint:
            if not self._api_key:
                raise ValueError(f"{self._endpoint} needs a key: set BELLJAR_API_KEY or pass api_key")
            resolved = ResolvedEndpoint(endpoint=self._endpoint, api_key=self._api_key, is_local=False)
        else:
            resolved = resolve_or_start_local_daemon(
                binary_path=self._binary_path,
                runtime_dir=self._runtime_dir,
                idle_shutdown_ms=self._idle_shutdown_ms,
            )
        http = HttpClient(resolved.endpoint)
        self._resolved = resolved
        self._http = http
        return resolved, http

    def version(self) -> dict[str, Any]:
        """What the server runs."""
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
        profile: str | None = None,
    ) -> BrowserSession:
        """Opens a session that reaches only the sites in ``allow``, or the public internet with ``["*"]``.

        ``profile`` names a saved login, such as ``"acct"``. The session starts with its cookies and storage, or empty
        the first time: ``session.profile.is_new`` says which, and ``session.save_profile()`` saves it. The session
        ends after ``ttl_ms`` at the latest.
        """
        resolved, http = self._ensure_endpoint()
        payload: dict[str, Any] = {"ttlMs": int(ttl_ms)}
        merged_egress = _split_egress(allow, egress)
        if merged_egress is not None:
            payload["egress"] = merged_egress
        if profile is not None:
            payload["profileId"] = profile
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
            id=held.lease_id or handle,
            handle=handle,
            generation=grant_gen,
            transport=transport,
            profile=OpenedProfile(**opened) if (opened := status_obj.get("profile")) else None,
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
    idle_shutdown_ms: int | None = None,
    stop_daemon_on_close: bool = False,
) -> Belljar:
    """Opens sessions on the server that ``endpoint`` or ``BELLJAR_ENDPOINT`` names, or else on this machine.

    A server wants the key in ``api_key`` or ``BELLJAR_API_KEY``. On this machine a private server of your own starts
    with the first session and ends a minute after the last; it runs this clone of Belljar or the ``belljar`` on
    ``PATH``, or what ``binary_path`` or ``BELLJAR_BIN`` names.
    """
    return Belljar(
        endpoint=endpoint,
        api_key=api_key,
        binary_path=binary_path,
        runtime_dir=runtime_dir,
        idle_shutdown_ms=idle_shutdown_ms,
        stop_daemon_on_close=stop_daemon_on_close,
    )
