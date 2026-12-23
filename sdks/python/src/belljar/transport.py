# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import hashlib
import http.client
import ipaddress
import json
import os
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, BinaryIO, Literal

from ._generated import (
    CATALOG_ERRORS,
    DAEMON_DEFAULT_IDLE_SHUTDOWN_MS,
    DAEMON_HEALTH_PATH,
    DAEMON_JOURNAL_FILE,
    DAEMON_KEY_FILE,
    DAEMON_LOCATOR_FILE,
    DAEMON_LOCK_TIMEOUT_S,
    DAEMON_LOG_FILE,
    DAEMON_STARTUP_POLL_S,
    DAEMON_STARTUP_TIMEOUT_S,
    DAEMON_STOP_TIMEOUT_S,
    ENV_BIN,
    ENV_HOME,
    ENV_IDLE_SHUTDOWN_MS,
    ENV_RUNTIME_DIR,
    ENV_XDG_RUNTIME_DIR,
    MAX_RESPONSE_BYTES,
    STATE_HEADER,
    STATE_HEADER_NONE,
    build_daemon_start_args,
    is_process_alive,
    run_cli_daemon_stop,
    with_daemon_lock,
)
from .errors import BelljarHttpError, CatalogOpError


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str) -> None:
        # The 3xx response is never returned to a caller, so nothing else would close its socket.
        if fp is not None:
            fp.close()
        raise BelljarHttpError(
            status=code,
            code="unexpected_redirect",
            retryable=False,
            reason=f"redirect_to_{newurl}",
        )


@contextmanager
def _network_errors(server: str = "", *, ends_sessions: bool = False) -> Iterator[None]:
    try:
        yield
    except (OSError, http.client.HTTPException) as exc:
        reason = str(getattr(exc, "reason", None) or exc) or type(exc).__name__
        if ends_sessions and isinstance(getattr(exc, "reason", None), ConnectionRefusedError):
            words = f"The Belljar server at {server} is gone, so this session ended. Open a new one"
            raise BelljarHttpError(status=0, code="lease_lost", reason=reason, message=words) from exc
        silent = f"The Belljar server at {server} does not answer. Check that it runs there, then try again"
        words = silent if server and not _may_be_sent(exc) else None
        raise BelljarHttpError(status=0, code="network_error", retryable=True, reason=reason, message=words) from exc


class _EarlyReply:
    """Reads the server's answer when it refuses an upload before all of it was sent."""

    def request(self, *args: Any, **kwargs: Any) -> None:
        try:
            super().request(*args, **kwargs)  # type: ignore[misc]
        except (BrokenPipeError, ConnectionResetError):
            if self.sock is None:  # type: ignore[attr-defined]
                raise


class _EarlyReplyHandler:
    def do_open(self, http_class: Any, req: Any, **kwargs: Any) -> Any:
        connection = type("Connection", (_EarlyReply, http_class), {})
        return super().do_open(connection, req, **kwargs)  # type: ignore[misc]


class _HTTPHandler(_EarlyReplyHandler, urllib.request.HTTPHandler):
    pass


class _HTTPSHandler(_EarlyReplyHandler, urllib.request.HTTPSHandler):
    pass


def is_loopback_host(host: str) -> bool:
    clean = host.strip().strip("[]").lower()
    if clean == "localhost":
        return True
    try:
        return ipaddress.ip_address(clean).is_loopback
    except ValueError:
        return False


def validate_endpoint_url(raw: str, *, allow_insecure_loopback: bool = True) -> tuple[str, bool]:
    parsed = urllib.parse.urlsplit(raw.strip())
    if parsed.scheme not in ("http", "https") or not parsed.netloc or not parsed.hostname:
        raise ValueError(f"Invalid Belljar endpoint URL: {raw!r}")
    loopback = is_loopback_host(parsed.hostname)
    if parsed.scheme == "http" and not (allow_insecure_loopback and loopback):
        raise ValueError(f"Endpoint must use HTTPS for non-loopback origins: {raw!r}")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    return origin, loopback


def format_generation_etag(generation: int) -> str:
    return f'"g{generation}"'


def _parse_retry_after_ms(header_value: str | None) -> int | None:
    if not header_value:
        return None
    try:
        seconds = float(header_value.strip())
        if seconds >= 0:
            return int(round(seconds * 1000))
    except ValueError:
        return None
    return None


def _read_bounded(stream: Any, max_bytes: int = MAX_RESPONSE_BYTES) -> bytes:
    raw = stream.read(max_bytes + 1)
    if len(raw) > max_bytes:
        raise BelljarHttpError(
            status=413,
            code="payload_too_large",
            retryable=False,
            reason=f"response_exceeded_{max_bytes}_bytes",
        )
    return raw


def _raise_http_error(status: int, raw_body: bytes, retry_after_header: str | None) -> None:
    parsed: Any = None
    if raw_body:
        try:
            parsed = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            parsed = None
    err = parsed.get("error") if isinstance(parsed, dict) and isinstance(parsed.get("error"), dict) else {}
    raw_code = err.get("code")
    has_code = isinstance(raw_code, str) and bool(raw_code.strip())
    code = raw_code.strip() if has_code else f"http_{status}"
    reason = err.get("reason") if isinstance(err.get("reason"), str) else None
    retryable = err.get("retryable") if isinstance(err.get("retryable"), bool) else None
    retry_after_ms = (
        int(err["retryAfterMs"])
        if isinstance(err.get("retryAfterMs"), (int, float))
        else _parse_retry_after_ms(retry_after_header)
    )
    request_id = err.get("requestId") if isinstance(err.get("requestId"), str) else None
    message = err.get("message") if isinstance(err.get("message"), str) else None
    if has_code and code in CATALOG_ERRORS:
        raise CatalogOpError(
            code,
            reason,
            status=status,
            retryable=retryable,
            retry_after_ms=retry_after_ms,
            request_id=request_id,
            message=message,
        )
    raise BelljarHttpError(
        status=status,
        code=code,
        retryable=bool(retryable) if retryable is not None else False,
        reason=reason,
        retry_after_ms=retry_after_ms,
        request_id=request_id,
        message=message,
    )


MAX_UPLOAD_BYTES = 100 * 1024 * 1024


class HttpClient:
    def __init__(self, endpoint: str, *, allow_insecure_loopback: bool = True) -> None:
        self.origin, self.is_loopback = validate_endpoint_url(
            endpoint, allow_insecure_loopback=allow_insecure_loopback
        )
        handlers: list[urllib.request.BaseHandler] = [_NoRedirectHandler(), _HTTPHandler(), _HTTPSHandler()]
        if self.is_loopback:
            handlers.append(urllib.request.ProxyHandler({}))
        self._opener = urllib.request.build_opener(*handlers)
        # Whether the sessions end when nobody listens there any more: not behind a tunnel, a router or a container.
        self.sessions_end_with_it = False

    def learn_place(self, ends_with: object) -> None:
        """``ends_with`` is what the server says of a session: a digest of its machine and port."""
        place = f"{socket.gethostname()}:{urllib.parse.urlsplit(self.origin).port}"
        self.sessions_end_with_it = self.is_loopback and ends_with == hashlib.sha256(place.encode()).hexdigest()

    def request_bytes(
        self,
        method: str,
        path: str,
        *,
        bearer: str | None = None,
        headers: dict[str, str] | None = None,
        body: Any = None,
        timeout: float = 35.0,
        max_bytes: int = MAX_RESPONSE_BYTES,
    ) -> tuple[int, bytes, Any]:
        req_headers: dict[str, str] = {}
        if bearer is not None:
            req_headers["authorization"] = f"Bearer {bearer}"
        data: bytes | None = None
        if body is not None:
            req_headers["content-type"] = "application/json"
            data = json.dumps(body, separators=(",", ":")).encode("utf-8")
        if headers:
            req_headers.update(headers)
        with self._open(method, path, data, req_headers, timeout) as res, _network_errors():
            return res.status, _read_bounded(res, max_bytes=max_bytes), res.headers

    def _open(
        self, method: str, path: str, data: bytes | BinaryIO | None, headers: dict[str, str], timeout: float
    ) -> Any:
        """The open response; any failure or non-2xx reply is raised as ``BelljarHttpError``."""
        req = urllib.request.Request(f"{self.origin}{path}", data=data, headers=headers, method=method)
        is_lost = self.sessions_end_with_it and path.startswith("/v1/leases/")
        with _network_errors(self.origin, ends_sessions=is_lost):
            try:
                return self._opener.open(req, timeout=timeout)
            except urllib.error.HTTPError as exc:
                try:
                    raw = _read_bounded(exc)
                    retry_after = exc.headers.get("retry-after") if exc.headers else None
                    status_code = exc.code
                finally:
                    exc.close()
                _raise_http_error(status_code, raw, retry_after)
                raise  # unreachable

    def download(self, path: str, out: BinaryIO, *, bearer: str) -> None:
        with self._open("GET", path, None, {"authorization": f"Bearer {bearer}"}, 60.0) as res:
            expected = res.headers.get("content-length")
            received = 0
            while True:
                with _network_errors():
                    chunk = res.read(1024 * 1024)
                if not chunk:
                    break
                out.write(chunk)
                received += len(chunk)
            if expected is not None and received != int(expected):
                raise BelljarHttpError(
                    status=0,
                    code="network_error",
                    retryable=True,
                    reason=f"download stopped after {received} of {expected} bytes",
                )

    def upload(self, path: str, source: BinaryIO, size: int, *, bearer: str) -> Any:
        headers = {
            "authorization": f"Bearer {bearer}",
            "content-type": "application/octet-stream",
            "content-length": str(size),
        }
        with self._open("POST", path, source, headers, 60.0) as res, _network_errors():
            return json.loads(_read_bounded(res).decode("utf-8"))

    def request_json(
        self,
        method: str,
        path: str,
        *,
        bearer: str | None = None,
        headers: dict[str, str] | None = None,
        body: Any = None,
        timeout: float = 35.0,
    ) -> tuple[int, Any, Any]:
        status, raw, resp_headers = self.request_bytes(
            method,
            path,
            bearer=bearer,
            headers=headers,
            body=body,
            timeout=timeout,
            max_bytes=MAX_RESPONSE_BYTES,
        )
        if status == 204 or not raw:
            return status, None, resp_headers
        try:
            return status, json.loads(raw.decode("utf-8")), resp_headers
        except ValueError as exc:
            # Cut off on the way.
            raise BelljarHttpError(status=0, code="network_error", retryable=True, reason=str(exc)) from exc


def _may_be_sent(error: BaseException | None) -> bool:
    return not isinstance(getattr(error, "reason", None), (ConnectionRefusedError, socket.gaierror, ssl.SSLError))


def is_unanswered(error: BelljarHttpError) -> bool:
    """Whether the server may have done what it was asked: it was sent, and nothing came back."""
    if error.status:
        # A router's word for it: its daemon did not answer.
        return error.code == "owner_unreachable"
    return _may_be_sent(error.__cause__)


def _write_private_file(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(path.parent, 0o700)
    tmp = path.parent / f"{path.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, content.encode("utf-8"))
    finally:
        os.close(fd)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def resolve_runtime_dir(override: str | os.PathLike[str] | None = None) -> Path:
    if override is not None and str(override).strip():
        return Path(override)
    env_rt = os.environ.get(ENV_RUNTIME_DIR, "").strip()
    if env_rt:
        return Path(env_rt)
    env_home = os.environ.get(ENV_HOME, "").strip()
    if env_home:
        return Path(env_home) / "run"
    xdg = os.environ.get(ENV_XDG_RUNTIME_DIR, "").strip()
    if xdg:
        return Path(xdg) / "belljar"
    return Path.home() / ".belljar" / "run"


def resolve_command(override: str | os.PathLike[str] | None = None) -> list[str]:
    """How to run ``belljar``: what was named, this clone of the repository, or the one on ``PATH``."""
    if override is not None and str(override).strip():
        path = Path(override)
        if not path.is_file():
            raise FileNotFoundError(f"Belljar binary not found: {path}")
        return [str(path)]
    env_bin = os.environ.get(ENV_BIN, "").strip()
    if env_bin:
        path = Path(env_bin)
        if not path.is_file():
            raise FileNotFoundError(f"BELLJAR_BIN not found: {path}")
        return [str(path)]
    here = Path(__file__).resolve().parent
    cli = here / "../../../../packages/cli/src/cli.ts"
    is_clone = here.match("sdks/python/src/belljar") and cli.is_file()
    bun = shutil.which("bun")
    if bun and is_clone:
        return [bun, str(cli.resolve())]
    found = shutil.which("belljar")
    if not found:
        needs = "Bun, which runs this clone of Belljar" if is_clone else "the `belljar` program on PATH"
        raise FileNotFoundError(
            f"A browser on this machine needs {needs}. Install it, name the program in BELLJAR_BIN, "
            "or set BELLJAR_ENDPOINT and BELLJAR_API_KEY to use a server"
        )
    return [found]


def _resolve_idle_shutdown_ms(override: int | None) -> int:
    if override is not None and override > 0:
        return int(override)
    raw = os.environ.get(ENV_IDLE_SHUTDOWN_MS, "").strip()
    if raw:
        try:
            parsed = int(raw)
            if parsed > 0:
                return parsed
        except ValueError:
            pass
    return DAEMON_DEFAULT_IDLE_SHUTDOWN_MS


@dataclass
class ResolvedEndpoint:
    endpoint: str
    api_key: str = field(repr=False)
    is_local: bool
    daemon_pid: int | None = None
    locator_path: Path | None = None
    runtime_dir: Path | None = None
    binary_path: str | None = None
    started_by_us: bool = False


def _is_daemon_healthy(url: str) -> bool:
    try:
        status, _, _ = HttpClient(url).request_json("GET", DAEMON_HEALTH_PATH, timeout=2.0)
        return 200 <= status < 300
    except Exception:
        return False


def _clean_local_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy")}
    env["NO_PROXY"] = "127.0.0.1,localhost"
    env["no_proxy"] = "127.0.0.1,localhost"
    return env


def _kill_startup_child(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is None:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except PermissionError:
            try:
                proc.kill()
            except ProcessLookupError:
                pass
    try:
        proc.wait(timeout=2.0)
    except subprocess.TimeoutExpired:
        pass


def _assert_followed(settings: object) -> None:
    """Raises if a server with these ``settings`` ignores a variable that is set here. The shell and Go do the same."""
    for name, digest in settings.items() if isinstance(settings, dict) else ():
        value = os.environ.get(name, "").strip()
        if value and name.endswith(("_DIR", "_FILE", "_PATH", "_BUNDLE")):
            value = os.path.realpath(value) if os.path.exists(value) else os.path.abspath(value)
        if value and hashlib.sha256(value.encode()).hexdigest() != digest:
            raise RuntimeError(
                f"Your private Belljar server already runs, and was started without this {name}, so it would ignore it. "
                '"belljar daemon stop" ends it and its sessions, and the next one follows it. '
                "To keep both, set BELLJAR_RUNTIME_DIR to another folder"
            )


def resolve_or_start_local_daemon(
    *,
    binary_path: str | os.PathLike[str] | None = None,
    runtime_dir: str | os.PathLike[str] | None = None,
    idle_shutdown_ms: int | None = None,
    startup_timeout_s: float = DAEMON_STARTUP_TIMEOUT_S,
) -> ResolvedEndpoint:
    rt_dir = resolve_runtime_dir(runtime_dir)
    locator_path = rt_dir / DAEMON_LOCATOR_FILE
    key_path = rt_dir / DAEMON_KEY_FILE
    journal_path = rt_dir / DAEMON_JOURNAL_FILE
    idle_ms = _resolve_idle_shutdown_ms(idle_shutdown_ms)
    lock_timeout_s = max(DAEMON_LOCK_TIMEOUT_S, startup_timeout_s + 5.0)
    explicit_bin = str(binary_path) if binary_path is not None and str(binary_path).strip() else None

    with with_daemon_lock(rt_dir, timeout_s=lock_timeout_s):
        running: ResolvedEndpoint | None = None
        settings: object = None
        if locator_path.is_file() and key_path.is_file():
            try:
                locator = json.loads(locator_path.read_text("utf-8"))
                api_key = key_path.read_text("utf-8").strip()
                pid = int(locator.get("pid", 0))
                url = str(locator.get("url", ""))
                if url and api_key and is_process_alive(pid) and _is_daemon_healthy(url):
                    settings = locator.get("settings")
                    running = ResolvedEndpoint(
                        endpoint=url,
                        api_key=api_key,
                        is_local=True,
                        daemon_pid=pid,
                        locator_path=locator_path,
                        runtime_dir=rt_dir,
                        binary_path=explicit_bin,
                        started_by_us=False,
                    )
            except Exception:
                pass
        if running is not None:
            _assert_followed(settings)
            return running

        command = resolve_command(binary_path)
        api_key = f"belljar_local_{secrets.token_urlsafe(24)}"
        _write_private_file(key_path, f"{api_key}\n")
        locator_path.unlink(missing_ok=True)

        cmd = build_daemon_start_args(
            command,
            idle_shutdown_ms=idle_ms,
            key_path=key_path,
            locator_path=locator_path,
            journal_path=journal_path,
        )
        log_path = rt_dir / DAEMON_LOG_FILE
        with open(os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "wb") as log:
            proc = subprocess.Popen(
                cmd,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=log,
                start_new_session=True,
                env=_clean_local_env(),
            )

        deadline = time.monotonic() + startup_timeout_s
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                locator_path.unlink(missing_ok=True)
                said = log_path.read_text("utf-8", errors="replace").strip()[-2_000:]
                raise RuntimeError(f"The local Belljar daemon ended at once, with code {proc.returncode}. {said}")
            if locator_path.is_file():
                try:
                    locator = json.loads(locator_path.read_text("utf-8"))
                    url = str(locator.get("url", ""))
                    pid = int(locator.get("pid", proc.pid))
                    if url and pid == proc.pid and _is_daemon_healthy(url):
                        threading.Thread(
                            target=proc.wait,
                            name=f"belljar-reap-{proc.pid}",
                            daemon=True,
                        ).start()
                        return ResolvedEndpoint(
                            endpoint=url,
                            api_key=api_key,
                            is_local=True,
                            daemon_pid=pid,
                            locator_path=locator_path,
                            runtime_dir=rt_dir,
                            binary_path=explicit_bin,
                            started_by_us=True,
                        )
                except Exception:
                    pass
            time.sleep(DAEMON_STARTUP_POLL_S)

        _kill_startup_child(proc)
        locator_path.unlink(missing_ok=True)
        raise TimeoutError("Timed out starting private local belljar daemon")


def _reap_if_child(pid: int) -> None:
    try:
        os.waitpid(pid, os.WNOHANG)
    except ChildProcessError:
        pass


def stop_local_daemon(
    *,
    runtime_dir: str | os.PathLike[str] | None = None,
    binary_path: str | os.PathLike[str] | None = None,
    pid: int | None = None,
    timeout_s: float = DAEMON_STOP_TIMEOUT_S,
) -> dict[str, Any]:
    rt_dir = resolve_runtime_dir(runtime_dir)
    result = run_cli_daemon_stop(resolve_command(binary_path), rt_dir, env=_clean_local_env(), timeout_s=timeout_s)
    stopped_pid = pid or (int(result["pid"]) if isinstance(result.get("pid"), int) else None)
    if stopped_pid:
        _reap_if_child(stopped_pid)
    return result


# How long a caller who gave up waits to hear whether it had begun.
_CALL_OFF_S = 2.0


class HttpSessionTransport:
    def __init__(
        self,
        http: HttpClient,
        *,
        handle: str,
        generation: int,
        grant_token: str,
        transport_kind: Literal["local", "remote"],
    ) -> None:
        self._http = http
        self.handle = handle
        self.generation = generation
        self._grant_token = grant_token
        self.transport_kind: Literal["local", "remote"] = transport_kind
        self.closed = False

    def _ensure_open(self) -> None:
        if self.closed:
            raise RuntimeError(f"Session for handle {self.handle} is closed")

    def _lease_path(self, sub_path: str) -> str:
        encoded = urllib.parse.quote(self.handle, safe="")
        return f"/v1/leases/{encoded}{sub_path}"

    def call_op_envelope(
        self,
        op: str,
        args: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        timeout: float = 35.0,
    ) -> tuple[Any, dict[str, Any]]:
        self._ensure_open()
        attempt = str(uuid.uuid4())
        headers: dict[str, str] = {
            "x-belljar-attempt": attempt,
            "if-match": format_generation_etag(self.generation),
            STATE_HEADER: STATE_HEADER_NONE,
        }
        if idempotency_key is not None:
            headers["idempotency-key"] = idempotency_key
        try:
            _, data, _ = self._http.request_json(
                "POST",
                self._lease_path("/ops"),
                bearer=self._grant_token,
                headers=headers,
                body={"op": op, "args": args},
                timeout=timeout,
            )
        except BelljarHttpError as exc:
            # A look at the page can be repeated. Everything else that has a key may have happened.
            if idempotency_key is None or op == "snapshot" or not is_unanswered(exc) or self._call_off(attempt):
                raise
            raise BelljarHttpError(
                status=0, code="action_unknown_after_dispatch", retryable=False, reason=exc.reason
            ) from exc
        meta = data.get("meta") if isinstance(data, dict) and isinstance(data.get("meta"), dict) else {}
        value = data["value"] if isinstance(data, dict) else None
        return value, meta

    def _call_off(self, attempt: str) -> bool:
        """Has the server leave a request undone that nobody got an answer to. False when it had begun, or may have."""
        try:
            path = self._lease_path(f"/ops/{attempt}")
            _, said, _ = self._http.request_json("DELETE", path, bearer=self._grant_token, timeout=_CALL_OFF_S)
        except BelljarHttpError:
            return False
        return isinstance(said, dict) and said.get("begun") is False

    def call_op(
        self,
        op: str,
        args: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        timeout: float = 35.0,
    ) -> Any:
        value, _ = self.call_op_envelope(
            op,
            args,
            idempotency_key=idempotency_key,
            timeout=timeout,
        )
        return value

    def request_lease_json(
        self,
        method: str,
        sub_path: str,
        *,
        headers: dict[str, str] | None = None,
        body: Any = None,
        include_if_match: bool = False,
        idempotency_key: str | None = None,
        timeout: float = 35.0,
    ) -> tuple[int, Any, Any]:
        self._ensure_open()
        req_headers: dict[str, str] = dict(headers) if headers else {}
        if include_if_match:
            req_headers["if-match"] = format_generation_etag(self.generation)
        if idempotency_key is not None:
            req_headers["idempotency-key"] = idempotency_key
        return self._http.request_json(
            method,
            self._lease_path(sub_path),
            bearer=self._grant_token,
            headers=req_headers or None,
            body=body,
            timeout=timeout,
        )

    def request_lease_bytes(
        self,
        method: str,
        sub_path: str,
        *,
        bearer: str | None = None,
        headers: dict[str, str] | None = None,
        timeout: float = 60.0,
        max_bytes: int = MAX_RESPONSE_BYTES,
    ) -> tuple[int, bytes, Any]:
        self._ensure_open()
        return self._http.request_bytes(
            method,
            self._lease_path(sub_path),
            bearer=self._grant_token if bearer is None else bearer,
            headers=headers,
            timeout=timeout,
            max_bytes=max_bytes,
        )

    def stream_lease_download(self, sub_path: str, out: BinaryIO) -> None:
        self._ensure_open()
        self._http.download(self._lease_path(sub_path), out, bearer=self._grant_token)

    def stream_lease_upload(self, sub_path: str, source: BinaryIO, size: int) -> Any:
        self._ensure_open()
        return self._http.upload(self._lease_path(sub_path), source, size, bearer=self._grant_token)

    def control(
        self,
        body: dict[str, Any],
        *,
        idempotency_key: str | None = None,
        timeout: float = 20.0,
    ) -> tuple[int, Any, Any]:
        return self.request_lease_json(
            "POST",
            "/control",
            body=body,
            include_if_match=True,
            idempotency_key=idempotency_key,
            timeout=timeout,
        )

    def invoke(
        self,
        op: str,
        args: dict[str, Any],
    ) -> dict[str, Any]:
        wait_ms = args.get("waitMs", 0)
        timeout = max(35.0, (float(wait_ms) / 1000.0) + 15.0) if isinstance(wait_ms, (int, float)) else 35.0
        idem = str(uuid.uuid4()) if op == "snapshot" else None
        return self.call_op(
            op,
            args,
            idempotency_key=idem,
            timeout=timeout,
        )
