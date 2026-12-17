# SPDX-License-Identifier: Apache-2.0
"""Standalone verification script run from a fresh venv outside the Belljar checkout."""
from __future__ import annotations

import argparse
import hashlib
import http.server
import json
import os
import subprocess
import sys
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import belljar
from belljar import BelljarHttpError, CatalogOpError, create_browser, stop_local_daemon
from belljar.transport import is_process_alive, resolve_binary_path


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def list_daemons_for(tag: str) -> list[int]:
    out = subprocess.check_output(["ps", "-axo", "pid,command"], text=True)
    pids: list[int] = []
    for line in out.splitlines():
        if tag in line and "daemon" in line and "verify_installed" not in line:
            parts = line.strip().split(None, 1)
            if parts and parts[0].isdigit():
                pids.append(int(parts[0]))
    return pids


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


def probe_shared_daemon(runtime_root: str, binary_path: str) -> dict[str, Any]:
    # S1a: closing starter client keeps shared daemon alive and healthy for other clients
    rt_shared = os.path.join(runtime_root, "shared-kill")
    a = create_browser(binary_path=binary_path, runtime_dir=rt_shared, allow_loopback_egress=True)
    b = create_browser(binary_path=binary_path, runtime_dir=rt_shared, allow_loopback_egress=True)
    try:
        a.version()
        pid = a._resolved.daemon_pid if a._resolved else None
        b.version()
        a.close()
        b_healthy_after_a_close = False
        try:
            b.version()
            b_healthy_after_a_close = True
        except Exception:
            b_healthy_after_a_close = False
        pid_alive_after_a_close = bool(pid and is_process_alive(pid))
        b.close()
        stop_res = stop_local_daemon(runtime_dir=rt_shared, binary_path=binary_path, pid=pid)
        pid_alive_after_stop = bool(pid and is_process_alive(pid))
    finally:
        stop_local_daemon(runtime_dir=rt_shared, binary_path=binary_path)

    # S1b: 5 concurrent dual-client starts -> 0 401s, 0 errors, 0 orphans
    runs_401 = 0
    runs_err = 0
    total_orphans = 0
    for run in range(5):
        rt_conc = os.path.join(runtime_root, f"concurrent-{run}")
        try:
            def worker(_: int) -> tuple[int, int | None]:
                c = create_browser(binary_path=binary_path, runtime_dir=rt_conc, allow_loopback_egress=True)
                try:
                    resolved, http = c._ensure_endpoint()
                    try:
                        http.request_json("GET", "/v1/leases/nonexistent-check", bearer=resolved.api_key, timeout=5.0)
                        return (200, resolved.daemon_pid)
                    except BelljarHttpError as exc:
                        return (exc.status, resolved.daemon_pid)
                finally:
                    c.close()

            with ThreadPoolExecutor(max_workers=2) as pool:
                outcomes = list(pool.map(worker, [0, 1]))
            statuses = [st for st, _ in outcomes]
            pids = {p for _, p in outcomes if p}
            if 401 in statuses:
                runs_401 += 1
            if any(st not in (200, 404) for st in statuses) or len(pids) != 1:
                runs_err += 1
            live_daemons = list_daemons_for(rt_conc)
            total_orphans += max(0, len(live_daemons) - 1)
        finally:
            stop_local_daemon(runtime_dir=rt_conc, binary_path=binary_path)
            if list_daemons_for(rt_conc):
                total_orphans += len(list_daemons_for(rt_conc))

    # S1c: health-checked CLI stop never kills a reused/non-daemon PID
    rt_reuse = Path(runtime_root) / "pid-reuse"
    rt_reuse.mkdir(parents=True, exist_ok=True)
    decoy = subprocess.Popen(["sleep", "30"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        locator_path = rt_reuse / "daemon.json"
        locator_path.write_text(
            json.dumps({"url": "http://127.0.0.1:1", "pid": decoy.pid, "nodeId": "fake", "bootId": "fake", "startedAtMs": 0}),
            encoding="utf-8",
        )
        reuse_res = stop_local_daemon(runtime_dir=rt_reuse, binary_path=binary_path)
        decoy_still_alive = decoy.poll() is None and is_process_alive(decoy.pid)
        stale_locator_removed = not locator_path.exists()
    finally:
        decoy.terminate()
        decoy.wait(timeout=5)

    return {
        "bHealthyAfterAClose": b_healthy_after_a_close,
        "pidAliveAfterAClose": pid_alive_after_a_close,
        "stoppedByCli": bool(stop_res.get("stopped")),
        "pidAliveAfterStop": pid_alive_after_stop,
        "concurrentRuns401": runs_401,
        "concurrentRunsErr": runs_err,
        "concurrentOrphans": total_orphans,
        "reuseDecoyAlive": decoy_still_alive,
        "reuseStaleRemoved": stale_locator_removed,
        "reuseStopped": bool(reuse_res.get("stopped")),
    }


def probe_state_reply_growth(daemon_origin: str, daemon_key: str, fixture_origin: str) -> dict[str, Any]:
    act_bytes: list[int] = []
    saw_state_key = False
    lock = threading.Lock()

    class CountingProxy(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args: Any) -> None:
            pass

        def _proxy(self) -> None:
            nonlocal saw_state_key
            length = int(self.headers.get("Content-Length", "0"))
            req_body = self.rfile.read(length) if length > 0 else None
            is_act = False
            if req_body and self.path.endswith("/ops"):
                try:
                    if json.loads(req_body).get("op") == "act":
                        is_act = True
                except Exception:
                    pass
            req_headers = {k: v for k, v in self.headers.items() if k.lower() != "host"}
            req = urllib.request.Request(f"{daemon_origin}{self.path}", data=req_body, headers=req_headers, method=self.command)
            opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                with opener.open(req, timeout=30) as resp:
                    raw = resp.read()
                    status = resp.status
                    hdrs = resp.headers
            except urllib.error.HTTPError as e:
                raw = e.read()
                status = e.code
                hdrs = e.headers
            if is_act:
                with lock:
                    act_bytes.append(len(raw))
                    try:
                        if "state" in json.loads(raw):
                            saw_state_key = True
                    except Exception:
                        pass
            self.send_response(status)
            for k, v in hdrs.items():
                if k.lower() not in ("transfer-encoding", "connection", "content-length"):
                    self.send_header(k, v)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        do_GET = _proxy
        do_POST = _proxy
        do_DELETE = _proxy

    srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), CountingProxy)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        proxy_origin = f"http://127.0.0.1:{srv.server_port}"
        with create_browser(endpoint=proxy_origin, api_key=daemon_key) as browser:
            with browser.open(allow=[fixture_origin], ttl_ms=120_000) as sess:
                sess.goto(f"{fixture_origin}/form")
                snap = sess.snapshot()
                btn_ref = next(n["ref"] for n in snap["nodes"].values() if n.get("name") == "Increment")
                for _ in range(40):
                    sess.act({"op": "click", "target": btn_ref})
    finally:
        srv.shutdown()
        srv.server_close()

    first_b = act_bytes[0]
    last_b = act_bytes[-1]
    growth_pct = ((last_b - first_b) / first_b) * 100.0
    return {
        "count": len(act_bytes),
        "firstBytes": first_b,
        "lastBytes": last_b,
        "growthPct": round(growth_pct, 4),
        "sawStateKey": saw_state_key,
    }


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
    parser.add_argument("--expected-binary-sha256", default="")
    args = parser.parse_args()

    pkg_file = Path(belljar.__file__).resolve()
    repo_root = Path(args.repo_root).resolve()
    if repo_root in pkg_file.parents:
        raise AssertionError(f"belljar was imported from checkout ({pkg_file}), not installed venv!")
    if Path(sys.prefix).resolve() not in pkg_file.parents:
        raise AssertionError(f"belljar ({pkg_file}) is not inside active venv ({sys.prefix})")

    resolved_bin = Path(resolve_binary_path(args.binary_path or None)).resolve()
    bin_sha256 = sha256_file(resolved_bin)
    if args.expected_binary_sha256 and bin_sha256 != args.expected_binary_sha256:
        raise AssertionError(
            f"Pinned binary sha256 mismatch: got {bin_sha256}, expected {args.expected_binary_sha256}"
        )

    results: dict[str, Any] = {
        "importedFrom": str(pkg_file),
        "pythonExecutable": sys.executable,
        "catalogVersion": belljar.CATALOG_CLIENT_VERSION,
        "pinnedBinaryPath": str(resolved_bin),
        "pinnedBinarySha256": bin_sha256,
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
            kwargs["binary_path"] = str(resolved_bin)
            kwargs["stop_daemon_on_close"] = True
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
        raise AssertionError(f"Local daemon PID {local_daemon_pid} still alive after stop_daemon_on_close=True")
    results["localDaemonPidStopped"] = local_daemon_pid
    results["sharedDaemon"] = probe_shared_daemon(args.runtime_dir, str(resolved_bin))
    results["stateGrowth"] = probe_state_reply_growth(args.daemon_origin, args.daemon_key, args.fixture_origin)

    print(json.dumps(results))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
