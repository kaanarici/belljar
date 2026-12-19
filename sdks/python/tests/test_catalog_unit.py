# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import http.server
import inspect
import io
import json
import os
import stat
import tempfile
import threading
import time
import tomllib
import unittest
from pathlib import Path
from typing import Any

from belljar import (
    CATALOG_CLIENT_VERSION,
    CATALOG_ERRORS,
    CATALOG_OP_FIELDS,
    CATALOG_OP_NAMES,
    CATALOG_VERSION_HEADER,
    GENERATED_CATALOG_MIN_CLIENT,
    GENERATED_CATALOG_VERSION,
    BelljarHttpError,
    BrowserSession,
    CatalogClient,
    CatalogClientV10,
    CatalogOpError,
    create_browser,
    stop_local_daemon,
)
from belljar._generated import STATE_HEADER, STATE_HEADER_NONE, with_daemon_lock
from belljar._generated.local_daemon import (
    DAEMON_NO_PROXY_VALUE,
    DAEMON_OWNER_DIR,
    ENV_SESSION_OWNERS,
    build_daemon_start_args,
    clean_local_daemon_env,
)
from belljar.client import _split_egress
from belljar.transport import (
    HttpClient,
    HttpSessionTransport,
    ResolvedEndpoint,
    _raise_http_error,
    _read_bounded,
    validate_endpoint_url,
)


class RecordingTransport:
    def __init__(self, reply: dict[str, Any] | None = None) -> None:
        self.transport_kind = "remote"
        self.calls: list[tuple[str, dict[str, Any], str | None]] = []
        self.reply = reply or {}

    def invoke(
        self,
        op: str,
        args: dict[str, Any],
        *,
        client_version: str | None = None,
    ) -> dict[str, Any]:
        self.calls.append((op, dict(args), client_version))
        return dict(self.reply)


class CatalogUnitTest(unittest.TestCase):
    def test_generated_metadata(self) -> None:
        self.assertEqual(GENERATED_CATALOG_VERSION, "1.1")
        self.assertEqual(GENERATED_CATALOG_MIN_CLIENT, "1.0")
        self.assertEqual(CATALOG_CLIENT_VERSION, "1.1")
        self.assertEqual(CATALOG_VERSION_HEADER, "x-belljar-catalog-version")
        self.assertEqual(STATE_HEADER, "x-belljar-state")
        self.assertEqual(STATE_HEADER_NONE, "none")
        self.assertEqual(CATALOG_OP_NAMES, ("snapshot", "watch"))
        self.assertIn("version_unsupported", CATALOG_ERRORS)
        self.assertEqual(CATALOG_ERRORS["version_unsupported"], (426, False))

    def test_v11_client_serializes_wire_keys_and_omits_none(self) -> None:
        transport = RecordingTransport({"tree": "root"})
        client = CatalogClient(transport)
        res = client.snapshot(max_nodes=50, include_provenance=True, interactive=False, query=None)
        self.assertEqual(res, {"tree": "root"})
        self.assertEqual(
            transport.calls,
            [("snapshot", {"maxNodes": 50, "includeProvenance": True, "interactive": False}, "1.1")],
        )

        transport.calls.clear()
        client.watch(after=3, wait_ms=1500, poll_interval_ms=25, debounce_ms=0, interactive=True)
        self.assertEqual(
            transport.calls,
            [
                (
                    "watch",
                    {"after": 3, "waitMs": 1500, "pollIntervalMs": 25, "debounceMs": 0, "interactive": True},
                    "1.1",
                )
            ],
        )

    def test_v10_client_excludes_v11_fields(self) -> None:
        transport = RecordingTransport()
        client_v10 = CatalogClientV10(transport)
        snap_params = set(inspect.signature(client_v10.snapshot).parameters)
        watch_params = set(inspect.signature(client_v10.watch).parameters)
        self.assertNotIn("include_provenance", snap_params)
        self.assertNotIn("interactive", watch_params)

        client_v10.snapshot(interactive=True)
        self.assertEqual(transport.calls, [("snapshot", {"interactive": True}, "1.0")])

        with self.assertRaises(TypeError):
            client_v10.snapshot(include_provenance=True)  # type: ignore[call-arg]

    def test_unknown_kwarg_rejected(self) -> None:
        client = CatalogClient(RecordingTransport())
        with self.assertRaises(TypeError):
            client.watch(cursor=0)  # type: ignore[call-arg]

    def test_op_fields_match_method_signatures(self) -> None:
        for op_name, mapping in CATALOG_OP_FIELDS.items():
            method = getattr(CatalogClient, op_name)
            params = {k for k in inspect.signature(method).parameters if k != "self"}
            self.assertEqual(params, set(mapping.keys()))

    def test_browser_session_forwards_all_catalog_fields(self) -> None:
        transport = RecordingTransport({"tree": "root", "cursor": 1, "events": []})
        session = BrowserSession(
            http=HttpClient("http://127.0.0.1:1"),
            api_key="k",
            lease_id="l",
            handle="h",
            generation=1,
            transport=transport,  # type: ignore[arg-type]
        )
        session.snapshot(max_nodes=10, include_provenance=True)
        session.watch_poll(after=0, interactive=True)
        self.assertEqual(
            transport.calls,
            [
                ("snapshot", {"maxNodes": 10, "includeProvenance": True}, "1.1"),
                ("watch", {"after": 0, "interactive": True}, "1.1"),
            ],
        )
        with self.assertRaises(TypeError):
            session.snapshot(nonexistent_field=True)
        with self.assertRaises(TypeError):
            session.watch_poll(cursor=0)

    def test_error_mapping_and_non_json_http_errors(self) -> None:
        body = json.dumps(
            {"error": {"code": "version_unsupported", "reason": "bad_ver", "retryable": False}}
        ).encode("utf-8")
        with self.assertRaises(CatalogOpError) as ctx:
            _raise_http_error(426, body, None)
        self.assertEqual(ctx.exception.status, 426)
        self.assertEqual(ctx.exception.code, "version_unsupported")
        self.assertFalse(ctx.exception.retryable)
        self.assertEqual(ctx.exception.reason, "bad_ver")

        body2 = json.dumps({"error": {"code": "capacity_refused", "retryable": True}}).encode("utf-8")
        with self.assertRaises(BelljarHttpError) as ctx2:
            _raise_http_error(503, body2, "2")
        self.assertNotIsInstance(ctx2.exception, CatalogOpError)
        self.assertEqual(ctx2.exception.status, 503)
        self.assertTrue(ctx2.exception.retryable)
        self.assertEqual(ctx2.exception.retry_after_ms, 2000)

        # S3: non-JSON HTML 401 from a proxy must not become retryable internal_error
        with self.assertRaises(BelljarHttpError) as ctx3:
            _raise_http_error(401, b"<html><body>Unauthorized</body></html>", None)
        self.assertNotIsInstance(ctx3.exception, CatalogOpError)
        self.assertEqual(ctx3.exception.status, 401)
        self.assertEqual(ctx3.exception.code, "http_401")
        self.assertFalse(ctx3.exception.retryable)

        # S3: message without reason must not be dropped
        err = BelljarHttpError(status=400, code="bad_request", message="explicit server message")
        self.assertIn("explicit server message", str(err))

    def test_response_size_bound_and_redacted_repr(self) -> None:
        self.assertEqual(_read_bounded(io.BytesIO(b"abcd"), max_bytes=4), b"abcd")
        with self.assertRaises(BelljarHttpError) as ctx:
            _read_bounded(io.BytesIO(b"abcde"), max_bytes=4)
        self.assertEqual(ctx.exception.status, 413)
        self.assertEqual(ctx.exception.code, "payload_too_large")
        self.assertFalse(ctx.exception.retryable)

        ep = ResolvedEndpoint(endpoint="http://127.0.0.1:9999", api_key="secret_token_xyz", is_local=True)
        self.assertNotIn("secret_token_xyz", repr(ep))

    def test_call_op_sends_state_none_header(self) -> None:
        seen_headers: list[dict[str, str]] = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def do_POST(self) -> None:
                seen_headers.append({k.lower(): v for k, v in self.headers.items()})
                payload = json.dumps({"value": {"ok": True}}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            http_client = HttpClient(f"http://127.0.0.1:{srv.server_port}")
            transport = HttpSessionTransport(
                http_client,
                handle="h1",
                generation=1,
                grant_token="grant",
                transport_kind="local",
            )
            transport.call_op("goto", {"url": "http://127.0.0.1/"})
            transport.call_op("act", {"step": {"op": "click", "target": "@e1"}})
            self.assertEqual(len(seen_headers), 2)
            for hdrs in seen_headers:
                self.assertEqual(hdrs.get("x-belljar-state"), "none")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_daemon_lock_serializes_and_recovers_stale_pid(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            rt = Path(td)
            # Stale lock pointing to a non-existent PID is recovered
            (rt / "daemon.lock").write_text("99999999\n", encoding="utf-8")
            with with_daemon_lock(rt, timeout_s=2.0):
                self.assertTrue((rt / "daemon.lock").is_file())
            self.assertFalse((rt / "daemon.lock").exists())

            # Mutual exclusion across concurrent threads
            active = 0
            max_active = 0
            guard = threading.Lock()

            def worker() -> None:
                nonlocal active, max_active
                with with_daemon_lock(rt, timeout_s=5.0):
                    with guard:
                        active += 1
                        max_active = max(max_active, active)
                    time.sleep(0.05)
                    with guard:
                        active -= 1

            threads = [threading.Thread(target=worker) for _ in range(3)]
            for th in threads:
                th.start()
            for th in threads:
                th.join()
            self.assertEqual(max_active, 1)

    def test_stop_local_daemon_delegates_to_cli_and_default_close_does_not_stop(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            rt = Path(td) / "rt"
            rt.mkdir()
            record = Path(td) / "invoked.json"
            stub = Path(td) / "belljar"
            stub.write_text(
                "#!/usr/bin/env python3\n"
                "import json, os, sys\n"
                f"open({str(record)!r}, 'w').write(json.dumps({{'argv': sys.argv[1:], 'rt': os.environ.get('BELLJAR_RUNTIME_DIR')}}))\n"
                "print(json.dumps({'ok': True, 'stopped': True, 'pid': 12345, 'stale': False}))\n",
                encoding="utf-8",
            )
            stub.chmod(stub.stat().st_mode | stat.S_IXUSR)

            # Default Belljar.close() leaves shared daemon running
            b = create_browser(runtime_dir=rt, binary_path=stub)
            b._resolved = ResolvedEndpoint(
                endpoint="http://127.0.0.1:9999",
                api_key="k",
                is_local=True,
                daemon_pid=12345,
                runtime_dir=rt,
                binary_path=str(stub),
                started_by_us=True,
            )
            b.close()
            self.assertFalse(record.exists())

            # Explicit stop_local_daemon invokes CLI `daemon stop --json` with BELLJAR_RUNTIME_DIR
            res = stop_local_daemon(runtime_dir=rt, binary_path=stub)
            self.assertTrue(res["stopped"])
            invoked = json.loads(record.read_text("utf-8"))
            self.assertEqual(invoked["argv"], ["daemon", "stop", "--json"])
            self.assertEqual(invoked["rt"], str(rt))

    def test_endpoint_validation_and_egress_split(self) -> None:
        self.assertEqual(validate_endpoint_url("http://127.0.0.1:8787/"), ("http://127.0.0.1:8787", True))
        self.assertEqual(validate_endpoint_url("https://api.example.com"), ("https://api.example.com", False))
        with self.assertRaises(ValueError):
            validate_endpoint_url("http://api.example.com")

        egress = _split_egress(["http://127.0.0.1:9000", "https://docs.example.com"], None)
        self.assertEqual(
            egress,
            {
                "allowedOrigins": ["https://docs.example.com"],
                "allowLoopbackOrigins": ["http://127.0.0.1:9000"],
            },
        )
        # "*" means the public web, as in the TypeScript SDK; the daemon rejects it as an origin.
        self.assertEqual(
            _split_egress(["*", " https://docs.example.com ", ""], None),
            {"allowPublicInternet": True, "allowedOrigins": ["https://docs.example.com"]},
        )
        self.assertEqual(_split_egress(["*"], None), {"allowPublicInternet": True})

    def test_daemon_launch_spec_owners_and_proxy_strip(self) -> None:
        rt = Path("/tmp/belljar-rt")
        locator = rt / "daemon.json"
        key = rt / "daemon.key"
        journal = rt / "daemon-journal.sqlite"
        prev = os.environ.get(ENV_SESSION_OWNERS)
        try:
            os.environ.pop(ENV_SESSION_OWNERS, None)
            args_off = build_daemon_start_args(
                "/bin/belljar",
                idle_shutdown_ms=60_000,
                key_path=key,
                locator_path=locator,
                journal_path=journal,
                allow_loopback_egress=True,
            )
            self.assertNotIn("--owner-dir", args_off)
            self.assertIn("--allow-loopback-egress", args_off)

            os.environ[ENV_SESSION_OWNERS] = "1"
            args_on = build_daemon_start_args(
                "/bin/belljar",
                idle_shutdown_ms=60_000,
                key_path=key,
                locator_path=locator,
                journal_path=journal,
                allow_loopback_egress=False,
            )
            idx = args_on.index("--owner-dir")
            self.assertEqual(args_on[idx + 1], str(rt / DAEMON_OWNER_DIR))
            self.assertNotIn("--allow-loopback-egress", args_on)
        finally:
            if prev is None:
                os.environ.pop(ENV_SESSION_OWNERS, None)
            else:
                os.environ[ENV_SESSION_OWNERS] = prev

        cleaned = clean_local_daemon_env(
            {
                "PATH": "/usr/bin",
                "HTTP_PROXY": "http://u:p@proxy:8080",
                "HTTPS_PROXY": "http://u:p@proxy:8080",
                "ALL_PROXY": "socks5://proxy:1080",
                "http_proxy": "http://proxy:8080",
                "https_proxy": "http://proxy:8080",
                "all_proxy": "socks5://proxy:1080",
                "NO_PROXY": "example.com",
            }
        )
        self.assertEqual(cleaned["PATH"], "/usr/bin")
        for k in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            self.assertNotIn(k, cleaned)
        self.assertEqual(cleaned["NO_PROXY"], DAEMON_NO_PROXY_VALUE)
        self.assertEqual(cleaned["no_proxy"], DAEMON_NO_PROXY_VALUE)

    def test_zero_runtime_dependencies_in_pyproject(self) -> None:
        pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
        if pyproject.is_file():
            data = tomllib.loads(pyproject.read_text("utf-8"))
            self.assertEqual(data["project"]["dependencies"], [])


if __name__ == "__main__":
    unittest.main()
