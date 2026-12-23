# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import base64
from email.message import Message
import hashlib
import http.server
import io
import json
import os
import re
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
from collections.abc import Callable
from pathlib import Path
from typing import Any

from belljar import (
    ActionRefusalError,
    Belljar,
    BelljarHttpError,
    BrowserSession,
    CdpGrant,
    create_browser,
    DownloadEntry,
    HandoffCancelResult,
    HandoffDetection,
    HandoffPauseResult,
    HandoffResumeResult,
    LiveViewGrant,
    OpenedProfile,
    ProfileMetadata,
    ScreenshotResult,
    Snapshot,
    TabInfo,
    UploadReceipt,
)
from belljar.refusals import UNREVIEWED
from belljar.held import HeldSession
from belljar.transport import HttpClient, HttpSessionTransport, MAX_RESPONSE_BYTES

PNG_HEADER_BYTES = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01"
JPEG_HEADER_BYTES = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01"


class _StubServer:
    def __init__(self, handler_fn: Callable[[http.server.BaseHTTPRequestHandler], None]) -> None:
        self.requests: list[dict[str, Any]] = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args: Any) -> None:
                pass

            def _handle(self) -> None:
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length) if length > 0 else b""
                parsed_body: Any = None
                if raw:
                    try:
                        parsed_body = json.loads(raw.decode("utf-8"))
                    except Exception:
                        parsed_body = raw
                outer.requests.append(
                    {
                        "method": self.command,
                        "path": self.path,
                        "headers": {k.lower(): v for k, v in self.headers.items()},
                        "body": parsed_body,
                    }
                )
                self._parsed_body = parsed_body  # type: ignore[attr-defined]
                handler_fn(self)

            do_GET = _handle
            do_POST = _handle
            do_DELETE = _handle

        self._srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._srv.serve_forever, daemon=True)
        self._thread.start()

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self._srv.server_port}"

    def close(self) -> None:
        self._srv.shutdown()
        self._srv.server_close()


def _send_json(handler: http.server.BaseHTTPRequestHandler, status: int, payload: Any) -> None:
    raw = json.dumps(payload).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json")
    handler.send_header("Content-Length", str(len(raw)))
    handler.end_headers()
    handler.wfile.write(raw)


def _send_bytes(
    handler: http.server.BaseHTTPRequestHandler,
    status: int,
    raw: bytes,
    content_type: str = "application/octet-stream",
) -> None:
    handler.send_response(status)
    handler.send_header("Content-Type", content_type)
    handler.send_header("Content-Length", str(len(raw)))
    handler.end_headers()
    handler.wfile.write(raw)


def _make_session(origin: str, *, handle: str = "lease-1", generation: int = 3, token: str = "sess_tok") -> BrowserSession:
    http_client = HttpClient(origin)
    transport = HttpSessionTransport(
        http_client,
        handle=handle,
        generation=generation,
        grant_token=token,
        transport_kind="remote",
    )
    return BrowserSession(
        http=http_client,
        held=HeldSession(http_client, "api_key_1", {}, set()),
        lease_id=handle,
        handle=handle,
        generation=generation,
        transport=transport,
    )


class WorkflowParityUnitTest(unittest.TestCase):
    def test_tabs_lifecycle_and_errors(self) -> None:
        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            body = req._parsed_body  # type: ignore[attr-defined]
            op = body["op"]
            args = body["args"]
            if op == "tabList":
                self.assertEqual(args, {})
                _send_json(
                    req,
                    200,
                    {
                        "value": [
                            {"targetId": "t1", "url": "http://127.0.0.1/a", "title": "A", "active": True},
                            {"targetId": "t2", "url": "http://127.0.0.1/b", "title": "B", "active": False, "openerId": "t1"},
                        ],
                        "meta": {"seq": 1},
                    },
                )
            elif op == "tabOpen":
                url = args.get("url", "about:blank")
                _send_json(
                    req,
                    200,
                    {"value": {"targetId": "t3", "url": url, "title": "New", "active": True}, "meta": {"seq": 2}},
                )
            elif op == "tabSwitch":
                if args["targetId"] == "missing":
                    _send_json(req, 404, {"error": {"code": "not_found", "reason": "tab_not_found"}})
                    return
                _send_json(
                    req,
                    200,
                    {"value": {"targetId": args["targetId"], "url": "http://127.0.0.1/a", "title": "A", "active": True}, "meta": {"seq": 3}},
                )
            elif op == "tabClose":
                if args["targetId"] == "t1":
                    _send_json(req, 409, {"error": {"code": "bad_request", "reason": "last_tab"}})
                    return
                _send_json(req, 200, {"value": None, "meta": {"seq": 4}})
            else:
                _send_json(req, 400, {"error": {"code": "unknown_op"}})

        srv = _StubServer(handle)
        try:
            sess = _make_session(srv.origin)
            tabs = sess.list_tabs()
            self.assertEqual(len(tabs), 2)
            self.assertEqual(tabs[0], TabInfo(target_id="t1", url="http://127.0.0.1/a", title="A", active=True))
            self.assertEqual(tabs[1].opener_id, "t1")
            self.assertEqual(sess.tabs(), tabs)

            opened = sess.open_tab("http://127.0.0.1/c")
            self.assertEqual(opened.target_id, "t3")
            self.assertEqual(opened.url, "http://127.0.0.1/c")

            opened_blank = sess.open_tab()
            self.assertEqual(opened_blank.url, "about:blank")
            self.assertEqual(srv.requests[-1]["body"]["args"], {})

            switched = sess.switch_tab("t1")
            self.assertEqual(switched.target_id, "t1")

            sess.close_tab("t3")

            with self.assertRaises(BelljarHttpError) as ctx_404:
                sess.switch_tab("missing")
            self.assertEqual(ctx_404.exception.status, 404)
            self.assertEqual(ctx_404.exception.reason, "tab_not_found")

            with self.assertRaises(BelljarHttpError) as ctx_409:
                sess.close_tab("t1")
            self.assertEqual(ctx_409.exception.status, 409)
            self.assertEqual(ctx_409.exception.reason, "last_tab")

            for req_info in srv.requests:
                self.assertEqual(req_info["path"], "/v1/leases/lease-1/ops")
                self.assertEqual(req_info["headers"]["authorization"], "Bearer sess_tok")
                self.assertEqual(req_info["headers"]["if-match"], '"g3"')
                self.assertEqual(req_info["headers"]["x-belljar-state"], "none")
                if req_info["body"]["op"] in ("tabOpen", "tabSwitch", "tabClose"):
                    self.assertTrue(req_info["headers"].get("idempotency-key"))
        finally:
            srv.close()

    def test_screenshot_decodes_png_jpeg_and_rejects_bad_base64(self) -> None:
        replies = [
            {"value": {"base64": base64.b64encode(PNG_HEADER_BYTES).decode("ascii")}, "meta": {"seq": 5, "handoffState": "active"}},
            {"value": {"base64": base64.b64encode(JPEG_HEADER_BYTES).decode("ascii")}, "meta": {"seq": 6}},
            {"value": {"base64": "!!!not-base64!!!"}, "meta": {"seq": 7}},
        ]
        idx = 0

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            nonlocal idx
            body = req._parsed_body  # type: ignore[attr-defined]
            self.assertEqual(body, {"op": "controlScreenshot", "args": {}})
            # Counted first: the client may ask again as soon as it has the answer.
            idx += 1
            _send_json(req, 200, replies[idx - 1])

        srv = _StubServer(handle)
        try:
            sess = _make_session(srv.origin)
            png = sess.screenshot()
            self.assertIsInstance(png, ScreenshotResult)
            self.assertEqual(png.data, PNG_HEADER_BYTES)
            self.assertEqual(bytes(png), PNG_HEADER_BYTES)
            self.assertEqual(png.format, "png")
            self.assertEqual(png.mime_type, "image/png")
            self.assertEqual(png.bytes, len(PNG_HEADER_BYTES))
            self.assertEqual(png.sha256, hashlib.sha256(PNG_HEADER_BYTES).hexdigest())
            self.assertEqual(png.meta["seq"], 5)

            jpg = sess.screenshot()
            self.assertEqual(jpg.format, "jpeg")
            self.assertEqual(jpg.mime_type, "image/jpeg")
            self.assertEqual(jpg.data, JPEG_HEADER_BYTES)

            with self.assertRaises(ValueError):
                sess.screenshot()
        finally:
            srv.close()

    def test_handoff_detect_pause_resume_cancel(self) -> None:
        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            body = req._parsed_body  # type: ignore[attr-defined]
            op = body["op"]
            args = body["args"]
            if op == "handoffDetect":
                self.assertEqual(args, {})
                _send_json(
                    req,
                    200,
                    {
                        "value": {
                            "needed": True,
                            "kind": "auth_required",
                            "reason": "auth_required",
                            "url": "http://127.0.0.1/login",
                        },
                        "meta": {"seq": 1},
                    },
                )
            elif op == "goto":
                error = {"code": "bad_request", "reason": "action_refused:controller_busy", "message": UNREVIEWED}
                _send_json(req, 409, {"error": error})
            elif op == "handoffPause":
                _send_json(req, 200, {"value": {"state": "paused_for_human"}, "meta": {"seq": 2}})
            elif op == "handoffResume":
                if not args.get("reviewed"):
                    _send_json(req, 409, {"error": {"code": "bad_request", "reason": "action_refused:review_required"}})
                    return
                _send_json(
                    req,
                    200,
                    {
                        "value": {
                            "state": "resumed",
                            "turn": 4,
                            "interval": {"writer": "human", "writes": 1, "outcome": "held"},
                            "snapshot": {"snapshotId": 9, "tree": "root"},
                        },
                        "meta": {"seq": 3},
                    },
                )
            elif op == "handoffCancel":
                self.assertEqual(args, {})
                _send_json(req, 200, {"value": {"state": "active"}, "meta": {"seq": 4}})

        srv = _StubServer(handle)
        try:
            sess = _make_session(srv.origin)
            with self.assertRaisesRegex(ActionRefusalError, r"session\.resume_handoff\(reviewed=True\)"):
                sess.goto("http://127.0.0.1/")
            det = sess.detect_handoff()
            self.assertIsInstance(det, HandoffDetection)
            self.assertTrue(det.needed)
            self.assertEqual(det.reason, "auth_required")
            self.assertEqual(det.url, "http://127.0.0.1/login")

            paused = sess.pause_handoff(reason="auth_required")
            self.assertEqual(paused, HandoffPauseResult(state="paused_for_human"))
            self.assertEqual(srv.requests[-1]["body"]["args"], {"reason": "auth_required"})
            self.assertTrue(srv.requests[-1]["headers"].get("idempotency-key"))

            with self.assertRaises(BelljarHttpError) as ctx:
                sess.resume_handoff()
            self.assertEqual(ctx.exception.status, 409)
            self.assertEqual(srv.requests[-1]["body"]["args"], {})

            resumed = sess.resume_handoff(reviewed=True)
            self.assertIsInstance(resumed, HandoffResumeResult)
            self.assertEqual(resumed.state, "resumed")
            self.assertEqual(resumed.turn, 4)
            self.assertIsNotNone(resumed.interval)
            assert resumed.interval is not None
            self.assertEqual(resumed.interval.writer, "human")
            self.assertEqual(resumed.interval.writes, 1)
            self.assertEqual(resumed.snapshot, {"snapshotId": 9, "tree": "root"})
            self.assertEqual(srv.requests[-1]["body"]["args"], {"reviewed": True})

            cancelled = sess.cancel_handoff()
            self.assertEqual(cancelled, HandoffCancelResult(state="active"))
            self.assertTrue(srv.requests[-1]["headers"].get("idempotency-key"))
        finally:
            srv.close()

    def test_files_upload_list_download_binary_and_errors(self) -> None:
        raw_blob = bytes(range(256)) * 16
        blob_sha = hashlib.sha256(raw_blob).hexdigest()

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            if req.command == "POST" and req.path.startswith("/v1/leases/lease-1/uploads?"):
                filename = urllib.parse.parse_qs(urllib.parse.urlsplit(req.path).query)["filename"][0]
                if filename == "../bad":
                    _send_json(req, 400, {"error": {"code": "bad_request", "reason": "invalid_filename"}})
                    return
                self.assertEqual(req.headers["content-type"], "application/octet-stream")
                decoded = req._parsed_body  # type: ignore[attr-defined]
                _send_json(
                    req,
                    201,
                    {
                        "uploadId": "up-1",
                        "filename": filename,
                        "path": f"/tmp/lease/uploads/{filename}",
                        "bytes": len(decoded),
                        "sha256": hashlib.sha256(decoded).hexdigest(),
                    },
                )
            elif req.command == "GET" and req.path == "/v1/leases/lease-1/downloads":
                _send_json(
                    req,
                    200,
                    {
                        "downloads": [
                            {
                                "filename": "report final.bin",
                                "bytes": len(raw_blob),
                                "suggestedFilename": "report final.bin",
                                "sha256": blob_sha,
                                "url": "https://example.com/report",
                            }
                        ]
                    },
                )
            elif req.command == "GET" and req.path == "/v1/leases/lease-1/downloads/report%20final.bin":
                _send_bytes(req, 200, raw_blob)
            elif req.command == "GET" and req.path == "/v1/leases/lease-1/downloads/a%2Fb":
                _send_json(req, 400, {"error": {"code": "bad_request", "reason": "invalid_filename"}})
            else:
                _send_json(req, 404, {"error": {"code": "not_found", "reason": "download_not_found"}})

        srv = _StubServer(handle)
        try:
            sess = _make_session(srv.origin)
            receipt = sess.upload_file("payload.bin", raw_blob)
            self.assertEqual(
                receipt,
                UploadReceipt(
                    upload_id="up-1",
                    filename="payload.bin",
                    path="/tmp/lease/uploads/payload.bin",
                    bytes=len(raw_blob),
                    sha256=blob_sha,
                ),
            )
            self.assertEqual(srv.requests[-1]["headers"]["authorization"], "Bearer sess_tok")

            with tempfile.TemporaryDirectory() as tmp:
                mine = Path(tmp) / "payload.bin"
                mine.write_bytes(raw_blob)
                self.assertEqual(sess.upload_file(mine), receipt)
                with self.assertRaises(FileNotFoundError):
                    sess.upload_file(Path(tmp) / "missing.bin")
                saved = sess.download_file("report final.bin", Path(tmp) / "out.bin")
                self.assertEqual((saved.bytes, saved.sha256, saved.data), (len(raw_blob), blob_sha, None))
                self.assertEqual(Path(saved.path or "").read_bytes(), raw_blob)
                self.assertEqual(sorted(os.listdir(tmp)), ["out.bin", "payload.bin"])

            entries = sess.list_downloads()
            self.assertEqual(
                entries,
                [
                    DownloadEntry(
                        filename="report final.bin",
                        bytes=len(raw_blob),
                        suggested_filename="report final.bin",
                        sha256=blob_sha,
                        url="https://example.com/report",
                    )
                ],
            )

            got = sess.download_file("report final.bin")
            self.assertEqual((got.data, got.sha256), (raw_blob, blob_sha))

            with self.assertRaises(BelljarHttpError) as bad_dl:
                sess.download_file("a/b")
            self.assertEqual(bad_dl.exception.status, 400)
            self.assertEqual(bad_dl.exception.reason, "invalid_filename")

            with self.assertRaises(BelljarHttpError) as missing_dl:
                sess.download_file("missing.bin")
            self.assertEqual(missing_dl.exception.status, 404)
        finally:
            srv.close()

    def test_profiles_open_option_and_save_profile(self) -> None:
        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            if req.command == "POST" and req.path.startswith("/v1/leases?"):
                _send_json(
                    req,
                    201,
                    {
                        "handle": "lease-p",
                        "acquired": {"leaseId": "lease-p"},
                        "status": {
                            "ready": True,
                            "generation": 1,
                            "owner": {"token": "owner_tok"},
                            "profile": {"name": "acct-1", "version": 0},
                        },
                    },
                )
            elif req.command == "POST" and req.path == "/v1/leases/lease-p/control":
                _send_json(req, 200, {"grant": {"generation": 1, "token": "sess_tok"}, "meta": {"seq": 1}})
            elif req.command == "POST" and req.path == "/v1/leases/lease-p/profile/save":
                body = req._parsed_body  # type: ignore[attr-defined]
                if body.get("expectedVersion") == 0:
                    _send_json(req, 409, {"error": {"code": "bad_request", "reason": "profile_version_conflict"}})
                    return
                _send_json(
                    req,
                    200,
                    {
                        "principalId": "tenant-1",
                        "profileId": body["profileId"],
                        "version": 2,
                        "keyId": "k1",
                        "algorithm": "aes-256-gcm",
                        "allowedOrigins": body.get("allowedOrigins", []),
                        "createdAtMs": 100,
                        "updatedAtMs": 200,
                    },
                )
            elif req.command == "DELETE":
                req.send_response(204)
                req.end_headers()

        srv = _StubServer(handle)
        try:
            with create_browser(endpoint=srv.origin, api_key="api-key") as browser:
                with browser.open(
                    allow=["http://127.0.0.1:9000"],
                    profile="acct-1",
                ) as sess:
                    self.assertEqual(srv.requests[0]["body"]["profileId"], "acct-1")
                    self.assertEqual(sess.profile, OpenedProfile("acct-1", 0))
                    self.assertTrue(sess.profile.is_new)

                    meta = sess.save_profile(
                        allowed_origins=["http://127.0.0.1:9000"],
                        expected_version=1,
                    )
                    self.assertEqual(
                        meta,
                        ProfileMetadata(
                            principal_id="tenant-1",
                            profile_id="acct-1",
                            version=2,
                            key_id="k1",
                            algorithm="aes-256-gcm",
                            allowed_origins=("http://127.0.0.1:9000",),
                            created_at_ms=100,
                            updated_at_ms=200,
                        ),
                    )
                    save_req = srv.requests[-1]
                    self.assertEqual(save_req["headers"]["authorization"], "Bearer sess_tok")
                    self.assertEqual(save_req["body"]["expectedVersion"], 1)
                    self.assertEqual((sess.profile.version, sess.profile.is_new), (2, False))

                    with self.assertRaises(BelljarHttpError) as conflict:
                        sess.save_profile(expected_version=0)
                    self.assertEqual(conflict.exception.status, 409)
                    self.assertEqual(conflict.exception.reason, "profile_version_conflict")
                    self.assertEqual(srv.requests[-1]["body"]["expectedVersion"], 0)

        finally:
            srv.close()

    def test_a_secret_that_is_not_set_and_a_profile_that_was_not_named_say_so(self) -> None:
        sess = _make_session("http://127.0.0.1:1")
        for value in (None, ""):
            with self.assertRaisesRegex(ValueError, "pw is empty"):
                sess.register_secret("pw", value, allowed_origins=["https://example.com"])
        with self.assertRaisesRegex(ValueError, "open it with open"):
            sess.save_profile()

    def test_find_means_the_one_that_has_exactly_this_name(self) -> None:
        nodes = {
            "@e1": {"ref": "@e1", "role": "button", "name": "Send"},
            "@e2": {"ref": "@e2", "role": "button", "name": "Send later"},
            "@e3": {"ref": "@e3", "role": "link", "name": "Go  home", "tag": "a"},
        }
        snap = Snapshot(tree="", nodes=nodes)
        self.assertEqual(snap.find(role="button", name="send"), nodes["@e1"])
        self.assertEqual(snap.find(name="go home"), nodes["@e3"])
        self.assertEqual(snap.find(name=re.compile("later$")), nodes["@e2"])
        self.assertIsNone(snap.find(role="button", name="Cancel"))
        self.assertEqual(len(snap.find_all(role="button")), 2)
        with self.assertRaisesRegex(ActionRefusalError, '2 elements match: button "Send" @e1') as several:
            snap.find(role="button")
        self.assertEqual(several.exception.reason, "ambiguous_ref")

    def test_every_public_method_says_what_it_does(self) -> None:
        for owner in (Belljar, BrowserSession, Snapshot):
            silent = [name for name, one in vars(owner).items() if not name.startswith("_") and callable(one) and not one.__doc__]
            self.assertEqual((owner.__name__, silent, bool(owner.__doc__)), (owner.__name__, [], True))

    def test_live_view_and_cdp_grants_frame_and_revoke(self) -> None:
        frame_calls = 0

        def handle(req: http.server.BaseHTTPRequestHandler) -> None:
            nonlocal frame_calls
            if req.command == "POST" and req.path == "/v1/leases/lease-1/control":
                body = req._parsed_body  # type: ignore[attr-defined]
                self.assertEqual(req.headers.get("If-Match"), '"g3"')
                self.assertEqual(req.headers.get("Authorization"), "Bearer sess_tok")
                if body["op"] == "revoke":
                    req.send_response(204)
                    req.end_headers()
                    return
                self.assertTrue(req.headers.get("Idempotency-Key"))
                scope = body["scope"]
                if scope == "live_view":
                    _send_json(
                        req,
                        201,
                        {
                            "grant": {
                                "grantId": "lv-1",
                                "token": "lv_secret_tok",
                                "generation": 3,
                                "scope": "live_view",
                                "capability": "interact" if body.get("mode") == "interactive" else "read",
                                "expiresAtMs": 999999,
                            },
                            "endpoint": {
                                "scope": "live_view",
                                "mode": body.get("mode", "watch"),
                                "url": f"{srv.origin}/v1/leases/lease-1/live",
                                "livePath": "/v1/leases/lease-1/live",
                                "streamPath": "/v1/leases/lease-1/live/stream",
                                "framePath": "/v1/leases/lease-1/live/frame",
                                "inputPath": "/v1/leases/lease-1/live/input",
                            },
                        },
                    )
                elif scope in ("cdp_owner", "cdp_observer"):
                    if body.get("extensions"):
                        _send_json(
                            req,
                            403,
                            {"error": {"code": "forbidden", "reason": "extension_confinement_unavailable"}},
                        )
                        return
                    reply: dict[str, Any] = {
                        "grant": {
                            "grantId": "cdp-1",
                            "token": "cdp_secret_tok",
                            "generation": 3,
                            "scope": scope,
                            "capability": "full" if scope == "cdp_owner" else "read",
                            "expiresAtMs": 888888,
                        },
                        "endpoint": {
                            "scope": scope,
                            "cdpBasePath": "/v1/leases/lease-1/cdp",
                            "discoveryPath": "/v1/leases/lease-1/cdp/json/version",
                            "wsPath": "/v1/leases/lease-1/cdp/ws",
                        },
                    }
                    if "ticketTtlMs" in body:
                        reply["ticket"] = {
                            "token": "ticket_secret_tok",
                            "expiresAtMs": 777777,
                            "discoveryUrl": f"{srv.origin}/v1/leases/lease-1/cdp?ticket=ticket_secret_tok",
                            "wsUrl": f"{srv.origin.replace('http', 'ws', 1)}/v1/leases/lease-1/cdp/ws?ticket=ticket_secret_tok",
                        }
                    _send_json(req, 201, reply)
            elif req.command == "GET" and req.path == "/v1/leases/lease-1/live/frame":
                self.assertEqual(req.headers.get("Authorization"), "Bearer lv_secret_tok")
                frame_calls += 1
                if frame_calls == 1:
                    _send_bytes(req, 200, JPEG_HEADER_BYTES, content_type="image/jpeg")
                else:
                    req.send_response(204)
                    req.end_headers()

        srv = _StubServer(handle)
        try:
            sess = _make_session(srv.origin)
            lv = sess.create_live_view_grant(mode="interactive", ttl_ms=30_000, fps=10)
            self.assertIsInstance(lv, LiveViewGrant)
            self.assertEqual(lv.grant_id, "lv-1")
            self.assertEqual(lv.scope, "live_view")
            self.assertEqual(lv.mode, "interactive")
            self.assertEqual(lv.capability, "interact")
            self.assertEqual(lv.expires_at_ms, 999999)
            self.assertEqual(lv.token, "lv_secret_tok")
            self.assertEqual(lv.url, f"{srv.origin}/v1/leases/lease-1/live#token=lv_secret_tok")
            self.assertEqual(lv.frame_url, f"{srv.origin}/v1/leases/lease-1/live/frame")
            self.assertEqual(lv.stream_url, f"{srv.origin}/v1/leases/lease-1/live/stream")
            self.assertEqual(lv.input_url, f"{srv.origin}/v1/leases/lease-1/live/input")
            self.assertEqual(lv.headers, {"Authorization": "Bearer lv_secret_tok"})
            self.assertNotIn("lv_secret_tok", repr(lv))
            self.assertEqual(
                srv.requests[-1]["body"],
                {"op": "issue", "scope": "live_view", "mode": "interactive", "ttlMs": 30_000, "fps": 10},
            )

            self.assertEqual(sess.fetch_live_frame(lv), JPEG_HEADER_BYTES)
            self.assertIsNone(sess.fetch_live_frame(lv.token))

            cdp = sess.create_cdp_grant(scope="cdp_owner", ttl_ms=25_000, compatibility="playwright", ticket_ttl_ms=5000)
            self.assertIsInstance(cdp, CdpGrant)
            self.assertEqual(cdp.grant_id, "cdp-1")
            self.assertEqual(cdp.scope, "cdp_owner")
            self.assertEqual(cdp.capability, "full")
            self.assertEqual(cdp.expires_at_ms, 888888)
            self.assertEqual(cdp.discovery_url, f"{srv.origin}/v1/leases/lease-1/cdp/json/version")
            self.assertEqual(cdp.ws_url, f"{srv.origin.replace('http', 'ws', 1)}/v1/leases/lease-1/cdp/ws")
            self.assertEqual(cdp.headers, {"Authorization": "Bearer cdp_secret_tok"})
            self.assertIsNotNone(cdp.ticket)
            assert cdp.ticket is not None
            self.assertEqual(cdp.ticket.token, "ticket_secret_tok")
            self.assertNotIn("cdp_secret_tok", repr(cdp))
            self.assertNotIn("ticket_secret_tok", repr(cdp))
            self.assertNotIn("ticket_secret_tok", repr(cdp.ticket))

            from belljar.client import _ws_origin_from_http

            self.assertEqual(_ws_origin_from_http("https://fleet.example.com:8443"), "wss://fleet.example.com:8443")

            with self.assertRaises(BelljarHttpError) as ext_err:
                sess.create_cdp_grant(extensions=["ext-a"])
            self.assertEqual(ext_err.exception.status, 403)
            self.assertEqual(ext_err.exception.reason, "extension_confinement_unavailable")

            sess.revoke_grant("lv-1")
            self.assertEqual(srv.requests[-1]["body"], {"op": "revoke", "grantId": "lv-1"})
        finally:
            srv.close()

    def test_closed_session_rejects_new_methods(self) -> None:
        sess = _make_session("http://127.0.0.1:1")
        sess._closed = True
        sess.transport.closed = True
        for fn in (
            lambda: sess.list_tabs(),
            lambda: sess.open_tab(),
            lambda: sess.switch_tab("t1"),
            lambda: sess.close_tab("t1"),
            lambda: sess.screenshot(),
            lambda: sess.detect_handoff(),
            lambda: sess.pause_handoff(),
            lambda: sess.resume_handoff(),
            lambda: sess.cancel_handoff(),
            lambda: sess.list_downloads(),
            lambda: sess.wait_for_download(),
            lambda: sess.download_file("a.bin"),
            lambda: sess.upload_file("a.bin", b"hi"),
            lambda: sess.register_secret("pw", "longer", allowed_origins=[]),
            lambda: sess.list_secrets(),
            lambda: sess.delete_secret("pw"),
            lambda: sess.create_live_view_grant(),
            lambda: sess.fetch_live_frame("tok"),
            lambda: sess.create_cdp_grant(),
            lambda: sess.revoke_grant("g1"),
        ):
            with self.assertRaises(RuntimeError):
                fn()

    def test_http_error_response_closed_on_standard_and_oversize_errors(self) -> None:
        class _TrackedBody(io.BytesIO):
            def __init__(self, data: bytes) -> None:
                super().__init__(data)
                self.close_calls = 0

            def close(self) -> None:
                self.close_calls += 1
                super().close()

        # 1. Standard JSON HTTPError closes exc and its underlying stream.
        std_body = _TrackedBody(b'{"error":{"code":"bad_request","reason":"nope"}}')
        std_err = urllib.error.HTTPError("http://127.0.0.1/x", 400, "Bad Request", Message(), std_body)
        std_close_calls = 0
        orig_std_close = std_err.close

        def _track_std_close() -> None:
            nonlocal std_close_calls
            std_close_calls += 1
            orig_std_close()

        std_err.close = _track_std_close  # type: ignore[method-assign]
        client = HttpClient("http://127.0.0.1:1")
        client._opener.open = lambda *a, **k: (_ for _ in ()).throw(std_err)  # type: ignore[method-assign]
        with self.assertRaises(BelljarHttpError) as std_ctx:
            client.request_bytes("GET", "/x")
        self.assertEqual(std_ctx.exception.status, 400)
        self.assertEqual(std_ctx.exception.code, "bad_request")
        self.assertEqual(std_close_calls, 1)
        self.assertTrue(std_body.closed)
        self.assertGreaterEqual(std_body.close_calls, 1)

        # 2. Oversize HTTPError where _read_bounded(exc) raises 413 still closes exc in finally.
        big_body = _TrackedBody(b"x" * (MAX_RESPONSE_BYTES + 16))
        big_err = urllib.error.HTTPError("http://127.0.0.1/x", 500, "Server Error", Message(), big_body)
        big_close_calls = 0
        orig_big_close = big_err.close

        def _track_big_close() -> None:
            nonlocal big_close_calls
            big_close_calls += 1
            orig_big_close()

        big_err.close = _track_big_close  # type: ignore[method-assign]
        client._opener.open = lambda *a, **k: (_ for _ in ()).throw(big_err)  # type: ignore[method-assign]
        with self.assertRaises(BelljarHttpError) as big_ctx:
            client.request_bytes("GET", "/x")
        self.assertEqual(big_ctx.exception.status, 413)
        self.assertEqual(big_ctx.exception.code, "payload_too_large")
        self.assertEqual(big_close_calls, 1)
        self.assertTrue(big_body.closed)
        self.assertGreaterEqual(big_body.close_calls, 1)


class RedirectRefusalTest(unittest.TestCase):
    def test_refused_redirect_closes_its_response(self) -> None:
        from belljar.transport import _NoRedirectHandler

        body = io.BytesIO(b"<html>moved</html>")
        with self.assertRaises(BelljarHttpError) as caught:
            _NoRedirectHandler().redirect_request(None, body, 302, "Found", Message(), "http://elsewhere.test/")
        self.assertEqual(caught.exception.code, "unexpected_redirect")
        self.assertTrue(body.closed)


if __name__ == "__main__":
    unittest.main()
