# Module Map

Compact owner index for all 11 workspace packages in Belljar. Every backticked path under `packages/`, `scripts/`, or `tests/` is verified on disk by `scripts/check-docs.ts`. For threat model and DAG rules, see [ARCHITECTURE.md](ARCHITECTURE.md).

## Layer Overview

- **L0**: `@belljar/contracts`
- **L1**: `@belljar/engine`, `@belljar/fleet`
- **L2**: `@belljar/bridge`, `@belljar/oracle`, `@belljar/runtime`, `@belljar/sandbox`
- **L3**: `@belljar/daemon`, `@belljar/sdk`
- **L4**: `@belljar/evals`
- **L5**: `@belljar/cli`

## Workspace Packages

### `@belljar/contracts` (L0)

- **Purpose**: Shared types, error hierarchy, lease state machine, scoped-token hashing, and HTTP security primitives (zero deps).
- **Entrypoint**: `packages/contracts/src/index.ts`
- **Single-owner modules**: `packages/contracts/src/state-machine.ts` (lease states & generation fencing), `packages/contracts/src/http-security.ts` (loopback check, private secret files, bounded JSON, bearer & HMAC principal helpers), `packages/contracts/src/scoped-token.ts` (SHA-256 token hashing), `packages/contracts/src/admission.ts` (host slot admission), `packages/contracts/src/http-v1.ts` (wire routes, limits, WS close codes), `packages/contracts/src/catalog.ts` & `packages/contracts/src/catalog.v1.0.json` (data-only operation catalog & frozen 1.0 contract), `packages/contracts/src/catalog-dispatch.ts` (version -> auth -> rights -> schema dispatcher), `packages/contracts/src/access-audit.ts` (dual-lane authenticated & 10 s coalesced anonymous denial audit log), `packages/contracts/src/generated/catalog-types.ts` & `packages/contracts/src/generated/catalog-validators.ts` & `packages/contracts/src/generated/catalog-cli.ts` & `packages/contracts/src/generated/catalog-mcp.ts` (generated operation surfaces), `packages/contracts/src/graduated-reads.ts` (pre-lease graduated-read plan wire types, canonical digest & fail-closed decoders), `packages/contracts/src/control-auth.ts`, `packages/contracts/src/errors.ts`, `packages/contracts/src/secrets.ts`, `packages/contracts/src/hooks.ts`, `packages/contracts/src/session-capabilities.ts` (per-session feature support shared by SDK, CLI and MCP), `packages/contracts/src/dialogs.ts` (JS dialog policy and its serializable wire form for daemon `/ops`, CLI and MCP).
- **Zero-Chrome tests**: `packages/contracts/test/state-machine.test.ts`, `packages/contracts/test/http-security-unit.test.ts`, `packages/contracts/test/egress-policy-parity.test.ts`, `packages/contracts/test/errors.test.ts`, `packages/contracts/test/catalog-and-audit.test.ts`.
- **Chrome tests**: None.

### `@belljar/engine` (L1 -> contracts)

- **Purpose**: Local Chrome launcher, Quiet CDP client, warm pool, deny-by-default egress broker, secret tripwire, and shared screencast/input engines.
- **Entrypoints**: `packages/engine/src/index.ts` (public), `packages/engine/src/internal.ts` (`@belljar/engine/internal`).
- **Single-owner modules**: `packages/engine/src/pool.ts` (lease lifecycle), `packages/engine/src/browser-slots.ts` (warm slots and boot), `packages/engine/src/slot-binding.ts` (binding), `packages/engine/src/lease-custody.ts` (shared lease retirement & custody), `packages/engine/src/cdp.ts` & `packages/engine/src/control.ts` (client and public control), `packages/engine/src/isolated-lib.ts` (installed per-context isolated-world JS library & 1-RTT fused calls), `packages/engine/src/control-state.ts` (per-control state and guards), `packages/engine/src/navigation.ts`, `packages/engine/src/control-tabs.ts`, `packages/engine/src/control-frames.ts`, `packages/engine/src/control-dialogs.ts`, `packages/engine/src/control-fetch.ts` and `packages/engine/src/control-network.ts` (protocol operations), `packages/engine/src/chrome.ts` & `packages/engine/src/chrome-binary.ts` & `packages/engine/src/process-group.ts` (binary discovery, version probe, extra-arg guard & whole-group reaping), `packages/engine/src/egress/broker.ts` (listener and binding lifecycle), `packages/engine/src/egress/broker-state.ts` (accounting), `packages/engine/src/egress/http-forwarding.ts` and `packages/engine/src/egress/connect-tunnel.ts` (proxy protocols), `packages/engine/src/egress/target-policy.ts`, `packages/engine/src/egress/secret-tripwire.ts` (DNS-pinned SSRF guard & secret scanner), `packages/engine/src/screencast-hub.ts` (`ScreencastHub` frame fan-out), `packages/engine/src/human-input.ts` & `packages/engine/src/keyboard.ts` (mouse/keyboard/nav dispatch), `packages/engine/src/persona.ts`, `packages/engine/src/dom-snapshot.ts`.
- **Zero-Chrome tests**: `packages/engine/test/chrome-args.test.ts`, `packages/engine/test/egress.test.ts`, `packages/engine/test/lease-custody.test.ts`, `packages/engine/test/proxy-geo.test.ts`, `packages/engine/test/screencast-shared-unit.test.ts`, `packages/engine/test/isolated-lib-unit.test.ts`, `packages/engine/test/cdp-framing-unit.test.ts`, `packages/engine/test/lazy-secret-guard-unit.test.ts`.
- **Chrome tests**: `packages/engine/test/pool.test.ts`, `packages/engine/test/secret-tripwire.test.ts`, `packages/engine/test/stealth-persona.test.ts`.

### `@belljar/fleet` (L1 -> contracts)

- **Purpose**: Multi-host `FleetRouter` reverse proxy, edge API-key auth, HMAC-signed route handles, best-of-K placement, and idempotent intent stores.
- **Entrypoints**: `packages/fleet/src/index.ts`, bin `packages/fleet/src/main.ts`.
- **Single-owner modules**: `packages/fleet/src/placement.ts` (`NodePlacementPool` health, capacity, and in-flight tracking), `packages/fleet/src/lease-placement.ts` (lease routing), `packages/fleet/src/graduated-reads.ts` (pre-lease fleet graduated-read registry, failover & fleet-wide drift quarantine), `packages/fleet/src/intent-rules.ts` (shared transitions), `packages/fleet/src/intents.ts` (SQLite single-writer intent store), `packages/fleet/src/postgres-intents.ts` (HA Postgres intent store), `packages/fleet/src/route-token.ts` (HMAC route handles & keyring), `packages/fleet/src/ingress-auth.ts` (edge auth & principal headers), `packages/fleet/src/router.ts`, `packages/fleet/src/router-server.ts`, `packages/fleet/src/proxy.ts`, `packages/fleet/src/reconciler.ts`.
- **Zero-Chrome tests**: `packages/fleet/test/fleet-unit.test.ts`, `packages/fleet/test/placement-inflight.test.ts`, `packages/fleet/test/router-boot-replay.test.ts`, `packages/fleet/test/ws-keepalive.test.ts`, `packages/fleet/test/proxy-streaming-unit.test.ts`, `packages/fleet/test/graduated-reads-fleet.test.ts`.
- **Chrome tests**: Cross-package in `tests/integration/fleet.test.ts` and `tests/integration/postgres-and-security.test.ts`.

### `@belljar/bridge` (L2 -> contracts, engine)

- **Purpose**: Policy-enforced raw CDP WebSocket gateway/server and loopback visible-handoff server.
- **Entrypoint**: `packages/bridge/src/index.ts`
- **Single-owner modules**: `packages/bridge/src/policy.ts` (`evaluateCdpPolicy` method/domain/download gating), `packages/bridge/src/cdp-gateway.ts` (per-socket CDP filter & revocation close), `packages/bridge/src/server.ts` (`CdpBridgeServer` loopback WS server), `packages/bridge/src/handoff-server.ts` & `packages/bridge/src/handoff-ui.html` (local-only human handoff UI).
- **Zero-Chrome tests**: None (exercised via Chrome-backed bridge tests).
- **Chrome tests**: `packages/bridge/test/bridge.test.ts`, `packages/bridge/test/handoff.test.ts`.

### `@belljar/oracle` (L2 -> contracts, engine)

- **Purpose**: 55-signal self-check oracle comparing Belljar Chrome against plain Chrome on the same binary.
- **Entrypoint**: `packages/oracle/src/index.ts`
- **Single-owner modules**: `packages/oracle/src/diff.ts` (55-signal diff & strict-failure evaluator), `packages/oracle/src/server.ts` & `packages/oracle/src/tls.ts` (local HTTPS probe server & certs), `packages/oracle/src/golden.ts` & `packages/oracle/src/suite.ts` (plain-Chrome golden vs candidate capture).
- **Zero-Chrome tests**: `packages/oracle/test/diff.test.ts`, `packages/oracle/test/oracle-self-check.test.ts`, `packages/oracle/test/tls.test.ts`.
- **Chrome tests**: Live suite via `bun run oracle -- --strict` (`packages/oracle/src/suite.ts`).

### `@belljar/runtime` (L2 -> contracts, engine)

- **Purpose**: Per-session execution engine for DOM snapshots, actions, sandboxed scripts, signed receipts, traces, live view, recording, and encrypted profiles.
- **Entrypoint**: `packages/runtime/src/index.ts`
- **Single-owner modules**: `packages/runtime/src/session.ts` (operation queue, snapshots and tabs), `packages/runtime/src/session-steps.ts` (dialog policy and receipt step helpers), `packages/runtime/src/session-resources.ts` (resource lifetime), `packages/runtime/src/executor.ts` (single and batch actions), `packages/runtime/src/executor/action-lib.ts` (installed renderer action library), `packages/runtime/src/snapshot.ts` (tree scan, search, diff), `packages/runtime/src/watch.ts` & `packages/runtime/src/watch-journal.ts` (cursor-bounded read-only watch journal & stream helper), `packages/runtime/src/catalog-handlers.ts` (generated-catalog runtime handler table), `packages/runtime/src/graduated-read.ts` (policy-bound direct HTTP graduation & drift quarantine), `packages/runtime/src/live-view.ts` (tokens, SSE/frame/input handlers), `packages/runtime/src/live-view-page.ts` (viewer HTML), `packages/runtime/src/recorder.ts` (`HeadlessScreencastRecorder`), `packages/runtime/src/profiles.ts` (`EncryptedProfileStore` AES-256-GCM), `packages/runtime/src/handoff.ts` (cookies/storage/IndexedDB export & restore), `packages/runtime/src/network-capture.ts`, `packages/runtime/src/captured-traffic.ts` (byte-bounded FIFO exchange store), `packages/runtime/src/receipts.ts`, `packages/runtime/src/trace.ts`, `packages/runtime/src/trace-compiler.ts`, `packages/runtime/src/api-exporter.ts`, `packages/runtime/src/script.ts` (host), `packages/runtime/src/script-worker.ts` (worker).
- **Execution order**. Both `act` and `run` enter `packages/runtime/src/executor/batch.ts`, which owns continuation and the final receipt. A failed step may continue when requested. An unknown result after dispatch always stops the batch. `packages/runtime/src/executor/idempotency.ts` owns replay.
- **One step**. `packages/runtime/src/executor/step.ts` checks access, pins the human interaction sequence and closes observers. `packages/runtime/src/executor/dispatch.ts` classifies operations and marks non-repeatable input after validation. `packages/runtime/src/executor/target.ts` resolves actionable targets. Input operations live in `packages/runtime/src/executor/ops.ts`; `packages/runtime/src/executor/humanize.ts` owns CDP key dispatch (plain and humanized) and pointer paths. Document operations live in `packages/runtime/src/executor/page-ops.ts`.
- **Evidence**. `packages/runtime/src/executor/action-dom.ts` builds the isolated page probes. `packages/runtime/src/executor/settle.ts` waits for the page. `packages/runtime/src/executor/effects.ts` evaluates the observed change and `packages/runtime/src/executor/expectations.ts` matches explicit caller expectations.
- **Zero-Chrome tests**: `packages/runtime/test/runtime-unit.test.ts`, `packages/runtime/test/screencast-coexistence-unit.test.ts`, `packages/runtime/test/session-concurrency-unit.test.ts`, `packages/runtime/test/trace-compiler-unit.test.ts`, `packages/runtime/test/indexeddb-state.test.ts`, `packages/runtime/test/live-view-controls.test.ts`, `packages/runtime/test/script-isolation.test.ts`, `packages/runtime/test/snapshot-search.test.ts`, `packages/runtime/test/trace-params.test.ts`.
- **Chrome tests**: `packages/runtime/test/runtime.test.ts`, `packages/runtime/test/agent-primitives.test.ts`, `packages/runtime/test/proven-actions.test.ts`, `packages/runtime/test/secret-fill.test.ts`, `packages/runtime/test/humanize-physics.test.ts`, `packages/runtime/test/keyboard-fidelity.test.ts`, `packages/runtime/test/action-latency-budget.test.ts`, `packages/runtime/test/trace-and-watch.test.ts`, `packages/runtime/test/trace-compiler.test.ts`.

### `@belljar/sandbox` (L2 -> contracts, engine)

- **Purpose**: Firecracker microVM lease provider, warm snapshot pool, vsock guest protocol, kernel `netns_tap` egress, and orphan host reclaim.
- **Entrypoints**: `packages/sandbox/src/index.ts` (public), `packages/sandbox/src/mock-vmm.ts` (`@belljar/sandbox/testing`).
- **Single-owner modules**: `packages/sandbox/src/provider.ts` (`FirecrackerLeaseProvider`), `packages/sandbox/src/warm-pool.ts` & `packages/sandbox/src/prewarm.ts` (parallel snapshot refill pool & page-cache prewarm), `packages/sandbox/src/microvm.ts` (guest boot), `packages/sandbox/src/vm-snapshots.ts` (snapshot ownership), `packages/sandbox/src/vm-retirement.ts` (cleanup), `packages/sandbox/src/firecracker-client.ts`, `packages/sandbox/src/vsock-protocol.ts` & `packages/sandbox/src/vsock-transport.ts` (VMM API, linear vsock framing & egress bridge), `packages/sandbox/guest/init.c` & `packages/sandbox/guest/init-proxy.h` (static PID 1, 64 KiB CDP relay & non-forking poll egress multiplexer), `packages/sandbox/src/netns-egress.ts`, `packages/sandbox/src/netns-nft.ts`, `packages/sandbox/src/dns-policy-proxy.ts` (kernel egress), `packages/sandbox/src/host-lock.ts`, `packages/sandbox/src/host-reclaim.ts`, `packages/sandbox/src/vm-cgroup.ts` (per-VM `+cpu +memory` cgroup v2), `packages/sandbox/src/manifest.ts`.
- **Zero-Chrome tests**: `packages/sandbox/test/admission.test.ts`, `packages/sandbox/test/firecracker-warmup.test.ts`, `packages/sandbox/test/host-lifecycle.test.ts`, `packages/sandbox/test/netns-egress.test.ts`, `packages/sandbox/test/prewarm.test.ts`, `packages/sandbox/test/teardown-custody.test.ts`, `packages/sandbox/test/warm-pool-parallel-unit.test.ts`, `packages/sandbox/test/init-proxy-mux.test.ts`, `packages/sandbox/test/vsock-egress-drain.test.ts`.
- **Chrome tests**: `packages/sandbox/test/sandbox-unit.test.ts` (runs mock-VMM cases plus a `LocalLeaseProvider` owner-race parity check).

### `@belljar/daemon` (L3 -> bridge, contracts, engine, runtime, sandbox)

- **Purpose**: Single-host HTTP/WS daemon managing leases, grants, file transfers, live view, metrics, and 4-state drain/shutdown lifecycle.
- **Entrypoints**: `packages/daemon/src/index.ts`, bin `packages/daemon/src/main.ts`.
- **Single-owner modules**: `packages/daemon/src/leases.ts` (`DaemonLeaseManager` node lifecycle & lease table), `packages/daemon/src/auth.ts` (`DaemonAuthStore` API keys, service tokens, scoped grants & pruning), `packages/daemon/src/journal.ts` (SQLite crash-recovery journal), `packages/daemon/src/http.ts` (HTTP routes & admin drain), `packages/daemon/src/graduated-reads.ts` (pre-lease tenant graduated-read store & stateless `/run`), `packages/daemon/src/state-view.ts` (evidence delta streaming memo), `packages/daemon/src/daemon-sockets.ts` (socket lifecycle), `packages/daemon/src/lease-create.ts`, `packages/daemon/src/lease-access.ts`, `packages/daemon/src/lease-files.ts`, `packages/daemon/src/lease-reaper.ts`, `packages/daemon/src/ops.ts` & `packages/daemon/src/op-errors.ts` (single-pass JSON op dispatcher & catalog error mapping).
- **Zero-Chrome tests**: `packages/daemon/test/grant-prune-unit.test.ts`, `packages/daemon/test/handoff-control.test.ts`, `packages/daemon/test/daemon-async-reap.test.ts`, `packages/daemon/test/state-delta-unit.test.ts`, `packages/daemon/test/ops-single-pass-unit.test.ts`, `packages/daemon/test/graduated-reads-http.test.ts`.
- **Chrome tests**: `packages/daemon/test/daemon.test.ts`, `packages/daemon/test/remote-files-and-profiles.test.ts`.

### `@belljar/sdk` (L3 -> bridge, contracts, engine, runtime)

- **Purpose**: Public Bun/Node TypeScript SDK (`createBrowser`, `BrowserSession`), remote HTTP/WS provider, speculative branching, and refusal hooks.
- **Entrypoint**: `packages/sdk/src/index.ts` (bundled by `scripts/build-sdk.ts`).
- **Single-owner modules**: `packages/sdk/src/browser.ts` & `packages/sdk/src/local-session.ts` (`BelljarBrowser` local/remote factory & catalog-backed local session), `packages/sdk/src/generated/catalog-client.ts` & `packages/sdk/src/generated/v1_0/catalog-client.ts` (generated current & N-1 catalog SDK clients), `packages/sdk/src/graduated-reads.ts` (SDK pre-lease graduated-read client & error types), `packages/sdk/src/session.ts` & `packages/sdk/src/session-ops.ts` (public facade and remote operations), `packages/sdk/src/session-actions.ts` (actions), `packages/sdk/src/session-access.ts` (handoff), `packages/sdk/src/session-endpoints.ts` (live view and bridges), `packages/sdk/src/remote-provider.ts` and `packages/sdk/src/remote-control.ts` (remote leases and control), `packages/sdk/src/branch.ts` (branch/race helpers), `packages/sdk/src/hooks.ts` (refusal & baton hooks).
- **Zero-Chrome tests**: `packages/sdk/test/human-control.test.ts`, `packages/sdk/test/remote-evidence-unit.test.ts`, `packages/sdk/test/graduated-reads-sdk.test.ts`.
- **Chrome tests**: `packages/sdk/test/sdk.test.ts`, `packages/sdk/test/dx-surface.test.ts`, `packages/sdk/test/remote.test.ts`, `packages/sdk/test/branch-and-race.test.ts`, `packages/sdk/test/hooks-and-baton.test.ts`, `packages/sdk/test/secrets-watch-trace.test.ts`, `packages/sdk/test/stealth-sdk.test.ts`, `packages/sdk/test/capabilities-conformance.test.ts` (live probes for every declared capability).

### `@belljar/evals` (L4 -> contracts, engine, oracle, sandbox, sdk)

- **Purpose**: 16-scenario Tier-1 torture suite, latency benchmarks, and live-web diagnostic matrix.
- **Entrypoint**: `packages/evals/src/index.ts`
- **Single-owner modules**: `packages/evals/src/torture.ts` & `packages/evals/src/torture/scenarios/index.ts` (Tier-1 scenario registry), `packages/evals/src/bench.ts` (cold/warm benchmark), `packages/evals/src/bench-oracle.ts` (post-runtime oracle check), `packages/evals/src/ruler/index.ts` (Clean Ruler `belljar-bench-v2` open-loop loadgen, cgroup v2 sampler, sentinels, wire meter & reaper audit), `packages/evals/src/live-web.ts` (diagnostic matrix), `packages/evals/src/live-visit.ts` (visits), `packages/evals/src/live-flows.ts` (interactive checks), `packages/evals/src/live-savings.ts` (paired measurements), `packages/evals/src/fixtures.ts` (local deterministic fixture server).
- **Zero-Chrome tests**: `packages/evals/test/bench-honesty.test.ts`, `packages/evals/test/ruler-unit.test.ts`.
- **Chrome tests**: Suites via `bun run eval`, `bun run bench`, and `bun run bench:live`.

### `@belljar/cli` (L5 -> contracts, daemon, engine, evals, fleet, oracle, sdk)

- **Purpose**: User-facing `belljar` CLI (`browse`, `mcp`, `doctor`, `oracle`, `eval`, `bench`, `view`, `skill`, `daemon`, `router`).
- **Entrypoints**: `packages/cli/src/index.ts`, bin `packages/cli/src/cli.ts`.
- **Single-owner modules**: `packages/cli/src/allow.ts` (origin allow-list parsing & loopback classification), `packages/cli/src/browse.ts` & `packages/cli/src/browse-state.ts` & `packages/cli/src/browse-wire.ts` & `packages/cli/src/self-exec.ts` (stateful `browse` client, private daemon locator & compiled self-exec), `packages/cli/src/doctor.ts` & `packages/cli/src/doctor-probes.ts` (host, state, sandbox, egress & process-group diagnostics), `packages/cli/src/mcp.ts` (stdio JSON-RPC MCP server & session registry), `packages/cli/src/mcp-tools.ts` (MCP tool definitions & dispatch), `packages/cli/src/mcp-yield.ts` (`browser_yield` handoff flow & cleanup), `packages/cli/src/args.ts`, `packages/cli/src/stealth-flags.ts`, `packages/cli/src/view.ts`.
- **Zero-Chrome tests**: `packages/cli/test/allow-unit.test.ts`, `packages/cli/test/mcp-unit.test.ts`.
- **Chrome tests**: `packages/cli/test/cli.test.ts`, `packages/cli/test/commands.test.ts`, `packages/cli/test/doctor-and-packaging.test.ts`, `packages/cli/test/mcp.test.ts`.

## Cross-Package Integration & Guardrails

- **Zero-Chrome integration**: `tests/integration/sandbox.test.ts` (mock VMM), `tests/catalog-mutations.test.ts` (P06 drift & I26 boundary mutation suite).
- **Chrome integration**: `tests/integration/catalog-conformance.test.ts` (I01 TS/CLI/MCP parity & 500-action bounded replies), `tests/integration/catalog-security-and-changed-page.test.ts` (I06 access matrix & I09 changed page), `tests/integration/fleet.test.ts`, `tests/integration/idempotency.test.ts`, `tests/integration/live-preview-and-tabs.test.ts`, `tests/integration/playwright-cdp-compat.test.ts`, `tests/integration/postgres-and-security.test.ts`, `tests/integration/script-and-diff.test.ts`.
- **Repo verification scripts**: `scripts/check-boundaries.ts` & `scripts/catalog-boundaries.ts` (layer DAG, cycles, quiet CDP, suppression bans, catalog & runner boundaries), `scripts/catalog-gen.ts` (operation catalog codegen & frozen-contract verifier), `scripts/check-docs.ts` (DAG parity, em-dash ban, links, and module map verification), `scripts/build-sdk.ts` (SDK bundle), `scripts/build-binary.ts` (compiled single-executable CLI builder), `scripts/ci-boat.ts` (remote CI offload).
