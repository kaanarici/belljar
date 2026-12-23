# SPDX-License-Identifier: Apache-2.0
"""Finds elements in a snapshot, by the same rule as the TypeScript client."""

from __future__ import annotations

import json
import re
from typing import Any

from .refusals import ActionRefusalError


def _plain(value: Any, case_sensitive: bool) -> str:
    text = " ".join(str(value or "").split())
    return text if case_sensitive else text.lower()


class Snapshot(dict[str, Any]):
    """What was on the page: ``snapshot["tree"]`` to read, ``snapshot["nodes"]`` by ref, and ``find`` to look in it.

    ``find`` returns an element that a step takes as its target:
    ``session.act({"op": "click", "target": snapshot.find(role="button", name="Send")})``.
    """

    def find_all(
        self,
        *,
        role: str | None = None,
        name: str | re.Pattern[str] | None = None,
        tag: str | None = None,
        exact: bool = False,
        case_sensitive: bool = False,
    ) -> list[dict[str, Any]]:
        """Every element that fits. ``name`` is part of its name, the whole of it with ``exact``, or a pattern."""

        def fits(node: dict[str, Any]) -> bool:
            for wanted, own in ((role, node.get("role")), (tag, node.get("tag"))):
                if wanted is not None and _plain(wanted, False) != _plain(own, False):
                    return False
            if name is None:
                return True
            if isinstance(name, re.Pattern):
                return name.search(_plain(node.get("name"), True)) is not None
            wanted, label = _plain(name, case_sensitive), _plain(node.get("name"), case_sensitive)
            return wanted == label if exact else wanted in label

        return [node for node in self.get("nodes", {}).values() if fits(node)]

    def find(
        self,
        *,
        role: str | None = None,
        name: str | re.Pattern[str] | None = None,
        tag: str | None = None,
        exact: bool = False,
        case_sensitive: bool = False,
    ) -> dict[str, Any] | None:
        """The element that fits, or ``None``. Raises ``ActionRefusalError`` when several fit equally well.

        One that has exactly this name is meant, whatever else contains it.
        """
        fitting = self.find_all(role=role, name=name, tag=tag, exact=exact, case_sensitive=case_sensitive)
        if len(fitting) > 1 and isinstance(name, str):
            named = self.find_all(role=role, name=name, tag=tag, exact=True, case_sensitive=case_sensitive)
            fitting = named if len(named) == 1 else fitting
        if len(fitting) < 2:
            return fitting[0] if fitting else None
        shown = ", ".join(
            f"{node.get('role')} {json.dumps(node.get('name') or '', ensure_ascii=False)} {node.get('ref')}"
            for node in fitting[:5]
        )
        more = ", ..." if len(fitting) > 5 else ""
        raise ActionRefusalError("ambiguous_ref", f"{len(fitting)} elements match: {shown}{more}", {})
