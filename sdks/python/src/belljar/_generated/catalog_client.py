# SPDX-License-Identifier: Apache-2.0
# GENERATED from packages/contracts/src/catalog.ts (v1.1). Do not edit.
from __future__ import annotations

from typing import Any

from .catalog_types import CatalogTransport

CATALOG_CLIENT_VERSION: str = "1.1"


class CatalogClient:
    def __init__(self, transport: CatalogTransport) -> None:
        self._transport = transport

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
        args: dict[str, Any] = {}
        if max_nodes is not None:
            args["maxNodes"] = max_nodes
        if max_text_length is not None:
            args["maxTextLength"] = max_text_length
        if include_text is not None:
            args["includeText"] = include_text
        if interactive is not None:
            args["interactive"] = interactive
        if diff is not None:
            args["diff"] = diff
        if diff_only is not None:
            args["diffOnly"] = diff_only
        if query is not None:
            args["query"] = query
        if reset_diff is not None:
            args["resetDiff"] = reset_diff
        if budget_tokens is not None:
            args["budgetTokens"] = budget_tokens
        if read_only is not None:
            args["readOnly"] = read_only
        if search is not None:
            args["search"] = search
        if context_lines is not None:
            args["contextLines"] = context_lines
        if include_provenance is not None:
            args["includeProvenance"] = include_provenance
        return self._transport.invoke("snapshot", args, client_version=CATALOG_CLIENT_VERSION)

    def watch(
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
        args: dict[str, Any] = {}
        if after is not None:
            args["after"] = after
        if limit is not None:
            args["limit"] = limit
        if wait_ms is not None:
            args["waitMs"] = wait_ms
        if poll_interval_ms is not None:
            args["pollIntervalMs"] = poll_interval_ms
        if debounce_ms is not None:
            args["debounceMs"] = debounce_ms
        if query is not None:
            args["query"] = query
        if budget_tokens is not None:
            args["budgetTokens"] = budget_tokens
        if interactive is not None:
            args["interactive"] = interactive
        return self._transport.invoke("watch", args, client_version=CATALOG_CLIENT_VERSION)
