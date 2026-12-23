# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import http.server
import inspect
import io
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import tomllib
import unittest
from pathlib import Path
from typing import Any

import belljar
from belljar import (
    CATALOG_ERRORS,
    CATALOG_OP_FIELDS,
    CATALOG_OP_NAMES,
    BelljarHttpError,
    BrowserSession,
    CatalogClient,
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
from belljar.held import HeldSession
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
        self.calls: list[tuple[str, dict[str, Any]]] = []
        self.reply = reply or {}

    def invoke(
        self,
        op: str,
        args: dict[str, Any],
    ) -> dict[str, Any]:
        self.calls.append((op, dict(args)))
        return dict(self.reply)


class CatalogUnitTest(unittest.TestCase):
    def test_generated_metadata(self) -> None:
        self.assertEqual(STATE_HEADER, "x-belljar-state")
        self.assertEqual(STATE_HEADER_NONE, "none")
        self.assertEqual(CATALOG_OP_NAMES, ("snapshot", "watch"))
        self.assertEqual(CATALOG_ERRORS["operation_busy"], (429, True))

    def test_client_serializes_wire_keys_and_omits_none(self) -> None:
        transport = RecordingTransport({"tree": "root"})
        client = CatalogClient(transport)
        res = client.snapshot(max_nodes=50, include_provenance=True, interactive=False, query=None)
        self.assertEqual(res, {"tree": "root"})
        self.assertEqual(
            transport.calls,
            [("snapshot", {"maxNodes": 50, "includeProvenance": True, "interactive": False})],
        )

        transport.calls.clear()
        client.watch(after=3, wait_ms=1500, poll_interval_ms=25, debounce_ms=0, interactive=True)
        self.assertEqual(
            transport.calls,
            [
                (
                    "watch",
                    {"after": 3, "waitMs": 1500, "pollIntervalMs": 25, "debounceMs": 0, "interactive": True},
                )
            ],
        )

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
        http_client = HttpClient("http://127.0.0.1:1")
        session = BrowserSession(
            http=http_client,
            held=HeldSession(http_client, "k", {}, set()),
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
                ("snapshot", {"maxNodes": 10, "includeProvenance": True}),
                ("watch", {"after": 0, "interactive": True}),
            ],
        )
        with self.assertRaises(TypeError):
            session.snapshot(nonexistent_field=True)
        with self.assertRaises(TypeError):
            session.watch_poll(cursor=0)

    def test_error_mapping_and_non_json_http_errors(self) -> None:
        body = json.dumps(
            {"error": {"code": "invalid_argument", "reason": "bad_ver", "retryable": False}}
        ).encode("utf-8")
        with self.assertRaises(CatalogOpError) as ctx:
            _raise_http_error(426, body, None)
        self.assertEqual(ctx.exception.status, 426)
        self.assertEqual(ctx.exception.code, "invalid_argument")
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

    def test_a_clone_runs_itself_and_an_installed_package_runs_what_is_on_path(self) -> None:
        sdk = Path(belljar.__file__).resolve().parent
        with tempfile.TemporaryDirectory() as tmp:
            shutil.copytree(sdk, Path(tmp) / "site" / "belljar")
            tools = Path(tmp) / "bin"
            tools.mkdir()

            def found(where: Path, *programs: str) -> str:
                for old in tools.iterdir():
                    old.unlink()
                for name in programs:
                    (tools / name).write_text("#!/bin/sh\n")
                    (tools / name).chmod(0o755)
                code = "from belljar.transport import resolve_command; print(*resolve_command())"
                env = {"PATH": str(tools), "PYTHONPATH": str(where), "PYTHONDONTWRITEBYTECODE": "1"}
                run = subprocess.run([sys.executable, "-c", code], env=env, capture_output=True, text=True, check=False)
                return run.stdout.strip() or run.stderr.strip().splitlines()[-1]

            cli = sdk.parents[3] / "packages/cli/src/cli.ts"
            self.assertEqual(found(sdk.parent, "bun", "belljar"), f"{tools / 'bun'} {cli}")
            self.assertEqual(found(sdk.parent, "belljar"), str(tools / "belljar"))
            self.assertIn("needs Bun, which runs this clone", found(sdk.parent))
            self.assertEqual(found(Path(tmp) / "site", "bun", "belljar"), str(tools / "belljar"))
            self.assertIn("set BELLJAR_ENDPOINT and BELLJAR_API_KEY to use a server", found(Path(tmp) / "site"))

    def test_daemon_launch_spec_owners_and_proxy_strip(self) -> None:
        rt = Path("/tmp/belljar-rt")
        locator = rt / "daemon.json"
        key = rt / "daemon.key"
        journal = rt / "daemon-journal.sqlite"
        prev = os.environ.get(ENV_SESSION_OWNERS)
        try:
            os.environ.pop(ENV_SESSION_OWNERS, None)
            args_off = build_daemon_start_args(
                ["/bin/belljar"],
                idle_shutdown_ms=60_000,
                key_path=key,
                locator_path=locator,
                journal_path=journal,
            )
            self.assertNotIn("--owner-dir", args_off)
            self.assertIn("--allow-loopback-egress", args_off)

            os.environ[ENV_SESSION_OWNERS] = "1"
            args_on = build_daemon_start_args(
                ["/bin/belljar"],
                idle_shutdown_ms=60_000,
                key_path=key,
                locator_path=locator,
                journal_path=journal,
            )
            idx = args_on.index("--owner-dir")
            self.assertEqual(args_on[idx + 1], str(rt / DAEMON_OWNER_DIR))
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
