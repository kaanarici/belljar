# SPDX-License-Identifier: Apache-2.0
# GENERATED from packages/contracts/src/catalog.ts. Do not edit.
from __future__ import annotations

from typing import Any, Literal, Protocol, TypedDict

GENERATED_CATALOG_VERSION: str = "1.1"
GENERATED_CATALOG_MIN_CLIENT: str = "1.0"
CATALOG_VERSION_HEADER: str = "x-belljar-catalog-version"
STATE_HEADER: str = "x-belljar-state"
STATE_HEADER_NONE: str = "none"
MAX_RESPONSE_BYTES: int = 8388608

CatalogOpName = Literal["snapshot", "watch"]
CATALOG_OP_NAMES: tuple[str, ...] = ("snapshot", "watch",)

CATALOG_ERRORS: dict[str, tuple[int, bool]] = {
    "unauthenticated": (401, False),
    "unauthorized": (401, False),
    "forbidden": (403, False),
    "not_found": (404, False),
    "unknown_op": (404, False),
    "invalid_argument": (400, False),
    "version_unsupported": (426, False),
    "stale_generation": (409, False),
    "lease_not_ready": (409, True),
    "lease_expired": (410, False),
    "operation_busy": (429, True),
    "payload_too_large": (413, False),
    "internal_error": (500, True),
}

CATALOG_OP_FIELDS: dict[str, dict[str, str]] = {
    "snapshot": {
        "max_nodes": "maxNodes",
        "max_text_length": "maxTextLength",
        "include_text": "includeText",
        "interactive": "interactive",
        "diff": "diff",
        "diff_only": "diffOnly",
        "query": "query",
        "reset_diff": "resetDiff",
        "budget_tokens": "budgetTokens",
        "read_only": "readOnly",
        "search": "search",
        "context_lines": "contextLines",
        "include_provenance": "includeProvenance",
    },
    "watch": {
        "after": "after",
        "limit": "limit",
        "wait_ms": "waitMs",
        "poll_interval_ms": "pollIntervalMs",
        "debounce_ms": "debounceMs",
        "query": "query",
        "budget_tokens": "budgetTokens",
        "interactive": "interactive",
    },
}

class SnapshotCatalogInput(TypedDict, total=False):
    maxNodes: int
    maxTextLength: int
    includeText: bool
    interactive: bool
    diff: bool
    diffOnly: bool
    query: str
    resetDiff: bool
    budgetTokens: int
    readOnly: bool
    search: str
    contextLines: int
    includeProvenance: bool


class WatchCatalogInput(TypedDict, total=False):
    after: int
    limit: int
    waitMs: int
    pollIntervalMs: int
    debounceMs: int
    query: str
    budgetTokens: int
    interactive: bool


class CatalogTransport(Protocol):
    transport_kind: Literal["local", "remote"]

    def invoke(
        self,
        op: str,
        args: dict[str, Any],
        *,
        client_version: str | None = None,
    ) -> dict[str, Any]: ...
