# SPDX-License-Identifier: Apache-2.0
from __future__ import annotations

import inspect
import json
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
    CatalogClient,
    CatalogClientV10,
    CatalogOpError,
)
from belljar.client import _split_egress
from belljar.transport import _raise_http_error, validate_endpoint_url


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

    def test_error_mapping(self) -> None:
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

    def test_zero_runtime_dependencies_in_pyproject(self) -> None:
        pyproject = Path(__file__).resolve().parents[1] / "pyproject.toml"
        if pyproject.is_file():
            data = tomllib.loads(pyproject.read_text("utf-8"))
            self.assertEqual(data["project"]["dependencies"], [])


if __name__ == "__main__":
    unittest.main()
