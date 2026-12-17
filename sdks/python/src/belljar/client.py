# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import os
import time
import urllib.parse
import uuid
from collections.abc import Iterator, Sequence
from typing import Any, Literal

from ._generated import CatalogClient
from ._generated.v1_0 import CatalogClientV10
from .errors import BelljarHttpError
from .transport import (
    HttpClient,
    HttpSessionTransport,
    ResolvedEndpoint,
    format_generation_etag,
    is_loopback_host,
    resolve_or_start_local_daemon,
    stop_local_daemon,
)


def _split_egress(allow: Sequence[str] | None, egress: dict[str, Any] | None) -> dict[str, Any] | None:
    out: dict[str, Any] = dict(egress) if egress else {}
    if allow:
        allowed: list[str] = list(out.get("allowedOrigins", []))
        loopback: list[str] = list(out.get("allowLoopbackOrigins", []))
        for origin in allow:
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


class BrowserSession:
    def __init__(
        self,
        *,
        http: HttpClient,
        api_key: str,
        lease_id: str,
        handle: str,
        generation: int,
        transport: HttpSessionTransport,
    ) -> None:
        self._http = http
        self._api_key = api_key
        self.lease_id = lease_id
        self.handle = handle
        self.generation = generation
        self.transport = transport
        self.catalog = CatalogClient(transport)
        self.catalog_v10 = CatalogClientV10(transport)
        self._closed = False

    def __enter__(self) -> BrowserSession:
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    def goto(self, url: str, *, options: dict[str, Any] | None = None) -> dict[str, Any]:
        args: dict[str, Any] = {"url": url}
        if options:
            args["options"] = options
        return self.transport.call_op("goto", args, idempotency_key=str(uuid.uuid4()))

    def act(self, step: dict[str, Any], *, options: dict[str, Any] | None = None) -> dict[str, Any]:
        args: dict[str, Any] = {"step": step}
        if options:
            args["options"] = options
        return self.transport.call_op("act", args, idempotency_key=str(uuid.uuid4()))

    def snapshot(
        self,
        *,
        max_nodes: int | None = None,
        max_text_length: int | None = None,
        include_text: bool | None = None,
        interactive: bool | None = None,
        diff: bool | None = None,
        diff_only: bool | None = None,
        query: str | None = None,
        reset_diff: bool | None = None,
        budget_tokens: int | None = None,
        read_only: bool | None = None,
        search: str | None = None,
        context_lines: int | None = None,
        include_provenance: bool | None = None,
    ) -> dict[str, Any]:
        return self.catalog.snapshot(
            max_nodes=max_nodes,
            max_text_length=max_text_length,
            include_text=include_text,
            interactive=interactive,
            diff=diff,
            diff_only=diff_only,
            query=query,
            reset_diff=reset_diff,
            budget_tokens=budget_tokens,
            read_only=read_only,
            search=search,
            context_lines=context_lines,
            include_provenance=include_provenance,
        )

    def watch_poll(
        self,
        *,
        after: int | None = None,
        limit: int | None = None,
        wait_ms: int | None = None,
        poll_interval_ms: int | None = None,
        debounce_ms: int | None = None,
        query: str | None = None,
        budget_tokens: int | None = None,
        interactive: bool | None = None,
    ) -> dict[str, Any]:
        return self.catalog.watch(
            after=after,
            limit=limit,
            wait_ms=wait_ms,
            poll_interval_ms=poll_interval_ms,
            debounce_ms=debounce_ms,
            query=query,
            budget_tokens=budget_tokens,
            interactive=interactive,
        )

    def watch(
        self,
        *,
        after: int = 0,
        limit: int | None = None,
        wait_ms: int = 5_000,
        poll_interval_ms: int | None = None,
        debounce_ms: int | None = None,
        query: str | None = None,
        budget_tokens: int | None = None,
        interactive: bool | None = None,
    ) -> Iterator[dict[str, Any]]:
        cursor = after
        while not self._closed:
            reply = self.catalog.watch(
                after=cursor,
                limit=limit,
                wait_ms=wait_ms,
                poll_interval_ms=poll_interval_ms,
                debounce_ms=debounce_ms,
                query=query,
                budget_tokens=budget_tokens,
                interactive=interactive,
            )
            cursor = int(reply.get("cursor", cursor))
            for event in reply.get("events", []):
                yield event

    def close(self, *, reason: str = "client_ended") -> None:
        if self._closed:
            return
        self._closed = True
        self.transport.closed = True
        encoded = urllib.parse.quote(self.handle, safe="")
        path = f"/v1/leases/{encoded}?reason={urllib.parse.quote(reason, safe='')}"
        for _ in range(20):
            try:
                status, _, headers = self._http.request_json(
                    "DELETE",
                    path,
                    bearer=self._api_key,
                    headers={"if-match": format_generation_etag(self.generation)},
                    timeout=15.0,
                )
            except BelljarHttpError as exc:
                if exc.status in (404, 410):
                    return
                raise
            if status in (200, 204):
                return
            retry_after = headers.get("retry-after") if headers else None
            try:
                delay = min(0.5, max(0.025, float(retry_after))) if retry_after else 0.1
            except ValueError:
                delay = 0.1
            time.sleep(delay)


class Belljar:
    def __init__(
        self,
        *,
        endpoint: str | None = None,
        api_key: str | None = None,
        binary_path: str | os.PathLike[str] | None = None,
        runtime_dir: str | os.PathLike[str] | None = None,
        allow_loopback_egress: bool = False,
        idle_shutdown_ms: int = 60_000,
        stop_daemon_on_close: bool | None = None,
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
        ttl_ms: int = 60_000,
        capability: Literal["read", "write", "full"] = "full",
        ready_timeout_s: float = 30.0,
    ) -> BrowserSession:
        resolved, http = self._ensure_endpoint()
        payload: dict[str, Any] = {"ttlMs": int(ttl_ms)}
        merged_egress = _split_egress(allow, egress)
        if merged_egress is not None:
            payload["egress"] = merged_egress
        _, created, _ = http.request_json(
            "POST",
            "/v1/leases?waitMs=2000",
            bearer=resolved.api_key,
            headers={"idempotency-key": str(uuid.uuid4())},
            body=payload,
            timeout=30.0,
        )
        handle = str(created["handle"])
        status_obj = created["status"]
        lease_id = str(created.get("acquired", {}).get("leaseId") or handle)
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
            api_key=resolved.api_key,
            lease_id=lease_id,
            handle=handle,
            generation=grant_gen,
            transport=transport,
        )

    def close(self) -> None:
        if self._resolved is not None:
            should_stop = (
                self._stop_daemon_on_close
                if self._stop_daemon_on_close is not None
                else (self._resolved.is_local and self._resolved.started_by_us)
            )
            if should_stop:
                stop_local_daemon(self._resolved.daemon_pid, self._resolved.locator_path)
            self._resolved = None
            self._http = None


def create_browser(
    *,
    endpoint: str | None = None,
    api_key: str | None = None,
    binary_path: str | os.PathLike[str] | None = None,
    runtime_dir: str | os.PathLike[str] | None = None,
    allow_loopback_egress: bool = False,
    idle_shutdown_ms: int = 60_000,
    stop_daemon_on_close: bool | None = None,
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
