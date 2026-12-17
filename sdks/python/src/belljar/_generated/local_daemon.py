# SPDX-License-Identifier: Apache-2.0
# GENERATED from scripts/catalog-gen-daemon.ts (CLI browse-state.ts protocol). Do not edit.
from __future__ import annotations

import json
import os
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

DAEMON_LOCK_FILE: str = "daemon.lock"
DAEMON_LOCATOR_FILE: str = "daemon.json"
DAEMON_KEY_FILE: str = "daemon.key"
DAEMON_JOURNAL_FILE: str = "daemon-journal.sqlite"
DAEMON_HEALTH_PATH: str = "/v1/health"
DAEMON_LOCK_TIMEOUT_S: float = 20
DAEMON_LOCK_RETRY_S: float = 0.03
DAEMON_STALE_EMPTY_LOCK_AGE_S: float = 2
DAEMON_DEFAULT_IDLE_SHUTDOWN_MS: int = 60000
DAEMON_STARTUP_TIMEOUT_S: float = 15
DAEMON_STARTUP_POLL_S: float = 0.04
DAEMON_STOP_TIMEOUT_S: float = 20
DAEMON_STOP_ARGS: tuple[str, ...] = ("daemon", "stop", "--json",)
DAEMON_START_BASE_ARGS: tuple[str, ...] = ("daemon", "--host", "127.0.0.1", "--port", "0", "--backend", "local", "--warm-pool", "0",)
ENV_RUNTIME_DIR: str = "BELLJAR_RUNTIME_DIR"
ENV_HOME: str = "BELLJAR_HOME"
ENV_XDG_RUNTIME_DIR: str = "XDG_RUNTIME_DIR"
ENV_BIN: str = "BELLJAR_BIN"
ENV_ALLOW_LOOPBACK_EGRESS: str = "BELLJAR_ALLOW_LOOPBACK_EGRESS"
ENV_IDLE_SHUTDOWN_MS: str = "BELLJAR_DAEMON_IDLE_MS"


def is_process_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


@contextmanager
def with_daemon_lock(runtime_dir: Path, timeout_s: float = DAEMON_LOCK_TIMEOUT_S) -> Iterator[None]:
    runtime_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(runtime_dir, 0o700)
    lock_path = runtime_dir / DAEMON_LOCK_FILE
    deadline = time.monotonic() + timeout_s
    fd: int | None = None
    while time.monotonic() < deadline:
        try:
            fd = os.open(lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            os.write(fd, f"{os.getpid()}\n".encode("utf-8"))
            break
        except FileExistsError:
            try:
                raw = lock_path.read_text("utf-8").strip()
                if raw:
                    owner_pid = int(raw)
                    if owner_pid > 0 and not is_process_alive(owner_pid):
                        lock_path.unlink(missing_ok=True)
                        continue
                elif (time.time() - lock_path.stat().st_mtime) >= DAEMON_STALE_EMPTY_LOCK_AGE_S:
                    lock_path.unlink(missing_ok=True)
                    continue
            except (OSError, ValueError):
                pass
            time.sleep(DAEMON_LOCK_RETRY_S)
    if fd is None:
        raise TimeoutError(f"Timed out waiting for lock {lock_path}")
    try:
        yield
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
        lock_path.unlink(missing_ok=True)


def build_daemon_start_args(
    binary: str,
    *,
    idle_shutdown_ms: int,
    key_path: Path,
    locator_path: Path,
    journal_path: Path,
    allow_loopback_egress: bool,
) -> list[str]:
    cmd = [
        binary,
        *DAEMON_START_BASE_ARGS,
        "--idle-shutdown-ms",
        str(idle_shutdown_ms),
        "--api-key-file",
        str(key_path),
        "--locator-file",
        str(locator_path),
        "--journal-db",
        str(journal_path),
    ]
    if allow_loopback_egress:
        cmd.append("--allow-loopback-egress")
    return cmd


def run_cli_daemon_stop(
    binary: str,
    runtime_dir: Path,
    *,
    env: dict[str, str],
    timeout_s: float = DAEMON_STOP_TIMEOUT_S,
) -> dict[str, Any]:
    stop_env = dict(env)
    stop_env[ENV_RUNTIME_DIR] = str(runtime_dir)
    res = subprocess.run(
        [binary, *DAEMON_STOP_ARGS],
        env=stop_env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=timeout_s,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"belljar daemon stop failed ({res.returncode}): {res.stderr.strip() or res.stdout.strip()}")
    out = res.stdout.strip()
    return json.loads(out) if out else {"ok": True, "stopped": False, "stale": False}
