# Browser Architecture Comparison Suite

A local, architecture-independent comparison harness for evaluating fundamentally different browser-control architectures against identical workloads, ops requirements, and failure scenarios.

## Design

- Everything in `src/` has zero `@belljar/*` imports.
- Candidate architectures plug in through `ArchAdapter` in [src/adapter.ts](src/adapter.ts): a small session lifecycle API (`createSession`, `close`, optional file/profile endpoints) plus a standard CDP WebSocket URL.
- All pages are served by an ephemeral local HTTP fixture server (`127.0.0.1`) with an authoritative server-side effect ledger to detect lost or duplicated effects. No external sites are touched.
- Process-tree RSS and CPU are sampled across control-plane, host, and Chrome helper/renderer descendants.

## Workloads

1. `cold_start`: Cold session start (`warmPoolSize=0`) through CDP ready + page load.
2. `warm_start`: Warm session start (`warmPoolSize=4`) with hit-rate accounting.
3. `cdp_rtt`: 1,000 sequential CDP round-trips (`p50`, `p99`, `p99.9`, throughput, wire bytes, heap allocations).
4. `scripted_flow_20`: 20-step interactive form/click/navigation flow verified against the server effect ledger.
5. `extraction_heavy`: 2,500-row (~15,000 DOM nodes) catalog page extraction with checksum verification and `DOM.getOuterHTML`.
6. `idle_density`: Concurrent idle sessions held open to measure per-session RSS and liveness.
7. `burst_admission`: Concurrent burst above capacity plus duplicate idempotency-key replays.
8. `long_lived_session`: 70s sustained session hold (5m requested TTL) probing liveness and RSS slope.
9. `file_up_down`: 128 KiB file upload (`DOM.setFileInputFiles`) + 256 KiB download with SHA-256 verification.
10. `profile_save_restore`: Cookie + `localStorage` save on Session A and verified restore on Session B.

## Failure Scenarios

1. `kill_chrome`: `SIGKILL` the Chrome browser process mid-session; measure detection and recovery.
2. `kill_host_process`: `SIGKILL` a host process mid-session; measure detection, failover, and orphan Chrome PIDs.
3. `control_plane_restart`: Restart the control-plane process mid-session; check live session continuity, reconnect, idempotency replay, and recovery.
4. `db_unavailable`: Inject control-plane DB outage; verify fail-closed creates, readiness probe, active session survival, and recovery.
5. `slow_client_backpressure`: Paused raw TCP WebSocket client requesting 256 KiB replies while measuring healthy canary latency and RSS.
6. `disk_full`: Real `ENOSPC` via a tiny mounted volume (`hdiutil` on macOS) for host temp/upload/profile paths.
7. `clock_skew`: +120s host clock skew via process preload while control plane and client keep real wall clock.
8. `network_partition`: Local transparent TCP blackhole proxy between control plane and host; measure detection, failover, and heal.

## Running

```bash
bun bench/arch-suite/run.ts --adapter belljar --out-json /tmp/arch-baseline.json --out-md /tmp/arch-baseline.md
```

Use `--scale fast` for quick iteration or `--only <id1,id2>` to run a subset.
