# SPDX-License-Identifier: Apache-2.0
"""Standalone verification script run from a fresh venv outside the Belljar checkout."""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any

import belljar
from belljar import CatalogOpError, create_browser
from belljar.transport import is_process_alive


def probe_page(
    browser: belljar.Belljar,
    *,
    origin: str,
    page_path: str,
    button_label: str,
    expected_after_mutate: str,
) -> dict[str, Any]:
    url = f"{origin}{page_path}"
    with browser.open(allow=[origin], ttl_ms=60_000) as session:
        session.goto(url)
        snap = session.snapshot(include_provenance=True)
        owner_snap_id = int(snap["snapshotId"])
        w0 = session.watch_poll(after=0, wait_ms=0)
        init_ev = w0["events"][0]
        if init_ev.get("kind") != "initial":
            raise AssertionError(f"Expected initial watch event, got {init_ev!r}")
        if "@w" not in init_ev.get("tree", ""):
            raise AssertionError(f"Expected @w refs in watch initial tree: {init_ev!r}")

        btn_ref = None
        for node in snap["nodes"].values():
            if node.get("name") == button_label:
                btn_ref = node.get("ref")
                break
        if not btn_ref:
            raise AssertionError(f"Button {button_label!r} not found in snapshot nodes")

        session.act({"op": "click", "target": btn_ref})
        w1 = session.watch_poll(after=int(w0["cursor"]), wait_ms=1500, poll_interval_ms=25, debounce_ms=0)
        diffs = [ev.get("diff", "") for ev in w1.get("events", []) if ev.get("kind") == "diff"]
        watch_diff = "\n".join(diffs)
        if expected_after_mutate not in watch_diff:
            raise AssertionError(f"Expected {expected_after_mutate!r} in watch diff, got {w1!r}")

        snap_after = session.snapshot(diff=False)
        if int(snap_after["snapshotId"]) < owner_snap_id + 1:
            raise AssertionError(
                f"Expected snapshotId >= {owner_snap_id + 1}, got {snap_after['snapshotId']}"
            )

        return {
            "tree": snap["tree"],
            "provenance": snap.get("provenance"),
            "watchInitialKind": init_ev["kind"],
            "watchInitialCursor": w0["cursor"],
            "watchDiff": watch_diff,
            "watchDiffCursor": w1["cursor"],
            "ownerSnapshotId": owner_snap_id,
            "afterSnapshotId": snap_after["snapshotId"],
        }


def probe_negotiation(browser: belljar.Belljar, *, origin: str) -> dict[str, Any]:
    ver = browser.version()
    out: dict[str, Any] = {"version": ver}
    with browser.open(allow=[origin], ttl_ms=60_000) as session:
        session.goto(f"{origin}/form")

        snap_v10 = session.catalog_v10.snapshot(interactive=True)
        w0_v10 = session.catalog_v10.watch(after=0, wait_ms=0)
        out["v10SnapshotOk"] = bool(snap_v10.get("tree"))
        out["v10WatchOk"] = bool(w0_v10.get("events"))

        unsupported_statuses: dict[str, int] = {}
        for bad_ver in ("0.9", "1.2", "2.0", ""):
            try:
                session.transport.call_op("snapshot", {}, catalog_version=bad_ver)
                unsupported_statuses[bad_ver] = 200
            except CatalogOpError as exc:
                unsupported_statuses[bad_ver] = exc.status
                if exc.code != "version_unsupported" or exc.retryable is not False:
                    raise AssertionError(f"Bad error for version {bad_ver!r}: {exc.code} {exc.retryable}")
        out["unsupportedStatuses"] = unsupported_statuses

        try:
            session.transport.call_op("snapshot", {"includeProvenance": True}, catalog_version="1.0")
            out["v11FieldUnderV10Status"] = 200
        except CatalogOpError as exc:
            out["v11FieldUnderV10Status"] = exc.status
            out["v11FieldUnderV10Code"] = exc.code

        try:
            session.transport.call_op("watch", {"cursor": 0}, catalog_version="1.1")
            out["unknownFieldStatus"] = 200
        except CatalogOpError as exc:
            out["unknownFieldStatus"] = exc.status
            out["unknownFieldCode"] = exc.code

    return out


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo-root", required=True)
    parser.add_argument("--fixture-origin", required=True)
    parser.add_argument("--daemon-origin", required=True)
    parser.add_argument("--daemon-key", required=True)
    parser.add_argument("--router-origin", required=True)
    parser.add_argument("--router-key", required=True)
    parser.add_argument("--runtime-dir", required=True)
    parser.add_argument("--binary-path", default="")
    args = parser.parse_args()

    pkg_file = Path(belljar.__file__).resolve()
    repo_root = Path(args.repo_root).resolve()
    if repo_root in pkg_file.parents:
        raise AssertionError(f"belljar was imported from checkout ({pkg_file}), not installed venv!")
    if Path(sys.prefix).resolve() not in pkg_file.parents:
        raise AssertionError(f"belljar ({pkg_file}) is not inside active venv ({sys.prefix})")

    results: dict[str, Any] = {
        "importedFrom": str(pkg_file),
        "pythonExecutable": sys.executable,
        "catalogVersion": belljar.CATALOG_CLIENT_VERSION,
        "tiers": {},
    }

    local_daemon_pid: int | None = None
    tiers = [
        ("local", None, None),
        ("daemon", args.daemon_origin, args.daemon_key),
        ("routed", args.router_origin, args.router_key),
    ]
    for tier_name, endpoint, api_key in tiers:
        kwargs: dict[str, Any] = {}
        if endpoint is None:
            kwargs["runtime_dir"] = os.path.join(args.runtime_dir, "local-rt")
            kwargs["allow_loopback_egress"] = True
            if args.binary_path:
                kwargs["binary_path"] = args.binary_path
        else:
            kwargs["endpoint"] = endpoint
            kwargs["api_key"] = api_key

        with create_browser(**kwargs) as browser:
            form = probe_page(
                browser,
                origin=args.fixture_origin,
                page_path="/form",
                button_label="Increment",
                expected_after_mutate="count=1",
            )
            changed = probe_page(
                browser,
                origin=args.fixture_origin,
                page_path="/changed",
                button_label="Mutate",
                expected_after_mutate="rev=1",
            )
            tier_out: dict[str, Any] = {"form": form, "changed": changed}
            if tier_name in ("daemon", "routed"):
                tier_out["negotiation"] = probe_negotiation(browser, origin=args.fixture_origin)
            if tier_name == "local" and browser._resolved is not None:
                local_daemon_pid = browser._resolved.daemon_pid
            results["tiers"][tier_name] = tier_out

    if local_daemon_pid is not None and is_process_alive(local_daemon_pid):
        raise AssertionError(f"Local daemon PID {local_daemon_pid} still alive after browser.close()")
    results["localDaemonPidStopped"] = local_daemon_pid

    print(json.dumps(results))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
