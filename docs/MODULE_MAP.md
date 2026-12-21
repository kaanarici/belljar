# Module Map

Owner index for all 11 workspace packages in Belljar. Each package lists its TypeScript sources, excluding declarations and generated clients. The check includes new files before staging. Every backticked path under `packages/`, `scripts/`, or `tests/` is verified on disk by `scripts/check-docs.ts`. For threat model and DAG rules, see [ARCHITECTURE.md](ARCHITECTURE.md).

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
- **Egress, transfer and audit** `packages/contracts/src/egress-policy.ts`, `packages/contracts/src/file-transfer.ts`, `packages/contracts/src/hook-audit.ts`.
- **HTTP, leases, PDF and rendering** `packages/contracts/src/http-types.ts`, `packages/contracts/src/lease-decoder.ts`, `packages/contracts/src/pdf-types.ts`, `packages/contracts/src/render-profile.ts`.
- **Routing and session types** `packages/contracts/src/router-assertion.ts`, `packages/contracts/src/runtime.ts`, `packages/contracts/src/session-state.ts`, `packages/contracts/src/types.ts`.
- **Webhooks** `packages/contracts/src/webhooks.ts` (registry, SSRF-safe DNS-pinned target resolution and signed delivery shared with SIEM).
- **Audit log** (`@belljar/contracts/audit`) `packages/contracts/src/audit-types.ts` (event types, zero-secret redaction, hash chain, export manifest and archive verification), `packages/contracts/src/audit-store.ts` (memory, SQLite and Postgres hash-chained stores, cursors, access-denial bridge), `packages/contracts/src/audit-siem.ts` (artifact-store export, signed batched SIEM webhook, `AuditService`), `packages/contracts/src/audit-http.ts` (audit CLI flags and `/v1/audit` routes for daemon and fleet), `packages/contracts/src/audit-index.ts` (curated subpath barrel).
- **Artifact store** `packages/contracts/src/artifact-types.ts` (artifact errors, key rules, tenant key builders, workspace and archived-download wire types), `packages/contracts/src/artifact-store.ts` (memory and local stores, `createArtifactStore`), `packages/contracts/src/artifact-http.ts` (shared artifact CLI config and HTTP route handlers for daemon and fleet), `packages/contracts/src/s3-artifact-store.ts` (BYO S3, R2 or MinIO store with SSE-KMS and ETag CAS), `packages/contracts/src/s3-sigv4.ts` (zero-dependency AWS SigV4 signing and S3 XML parsing).
- **Zero-Chrome tests**: `packages/contracts/test/state-machine.test.ts`, `packages/contracts/test/http-security-unit.test.ts`, `packages/contracts/test/egress-policy-parity.test.ts`, `packages/contracts/test/errors.test.ts`, `packages/contracts/test/catalog-and-audit.test.ts`, `packages/contracts/test/artifact-store-unit.test.ts`.
- **Chrome tests**: None.

### `@belljar/engine` (L1 -> contracts)

- **Purpose**: Local Chrome launcher, Quiet CDP client, warm pool, deny-by-default egress broker, secret tripwire, and shared screencast/input engines.
- **Entrypoints**: `packages/engine/src/index.ts` (public), `packages/engine/src/internal.ts` (`@belljar/engine/internal`).
- **Single-owner modules**: `packages/engine/src/pool.ts` (lease lifecycle), `packages/engine/src/browser-slots.ts` (warm slots and boot), `packages/engine/src/slot-binding.ts` (binding), `packages/engine/src/lease-custody.ts` (shared lease retirement & custody), `packages/engine/src/cdp.ts` & `packages/engine/src/control.ts` (client and public control), `packages/engine/src/isolated-lib.ts` (installed per-context isolated-world JS library & 1-RTT fused calls), `packages/engine/src/control-state.ts` (per-control state and guards), `packages/engine/src/navigation.ts`, `packages/engine/src/control-tabs.ts`, `packages/engine/src/control-frames.ts`, `packages/engine/src/control-dialogs.ts`, `packages/engine/src/control-fetch.ts` and `packages/engine/src/control-network.ts` (protocol operations), `packages/engine/src/chrome.ts` & `packages/engine/src/chrome-binary.ts` & `packages/engine/src/process-group.ts` (binary discovery, version probe, extra-arg guard & whole-group reaping), `packages/engine/src/egress/broker.ts` (listener and binding lifecycle), `packages/engine/src/egress/broker-state.ts` (accounting), `packages/engine/src/egress/http-forwarding.ts` and `packages/engine/src/egress/connect-tunnel.ts` (proxy protocols), `packages/engine/src/egress/target-policy.ts`, `packages/engine/src/egress/secret-tripwire.ts` (DNS-pinned SSRF guard & secret scanner), `packages/engine/src/screencast-hub.ts` (`ScreencastHub` frame fan-out), `packages/engine/src/human-input.ts` & `packages/engine/src/keyboard.ts` (mouse/keyboard/nav dispatch), `packages/engine/src/persona.ts`, `packages/engine/src/dom-snapshot.ts`.
- **Bench and browser controls** `packages/engine/src/bench.ts`, `packages/engine/src/chrome-version-sync.ts`, `packages/engine/src/control-pdf.ts`, `packages/engine/src/dom-primitives.ts`.
- **Targets and egress streams** `packages/engine/src/dom-targets.ts`, `packages/engine/src/egress/broker-streams.ts`, `packages/engine/src/egress/exchange-streams.ts`.
- **Egress addressing and proxies** `packages/engine/src/egress/ip.ts`, `packages/engine/src/egress/proxy-config.ts`, `packages/engine/src/egress/proxy-pool.ts`, `packages/engine/src/egress/ring.ts`.
- **Egress and session identity** `packages/engine/src/egress.ts`, `packages/engine/src/guarded-cdp.ts`, `packages/engine/src/identity.ts`.
- **Leases, persona catalog and tracing** `packages/engine/src/lease-capacity.ts`, `packages/engine/src/lease-status.ts`, `packages/engine/src/persona-catalog.ts`, `packages/engine/src/pipe-trace.ts`.
- **Proxy geography, probes, slots and snapshots** `packages/engine/src/proxy-geo.ts`, `packages/engine/src/read-only-probes.ts`, `packages/engine/src/slot-setup.ts`, `packages/engine/src/snapshot-traversal.ts`.
- **Event streams, targets and writer access** `packages/engine/src/sse-sink.ts`, `packages/engine/src/target-policy.ts`, `packages/engine/src/writer-gate.ts`.
- **Zero-Chrome tests**: `packages/engine/test/chrome-args.test.ts`, `packages/engine/test/egress.test.ts`, `packages/engine/test/lease-custody.test.ts`, `packages/engine/test/proxy-geo.test.ts`, `packages/engine/test/screencast-shared-unit.test.ts`, `packages/engine/test/isolated-lib-unit.test.ts`, `packages/engine/test/cdp-framing-unit.test.ts`, `packages/engine/test/lazy-secret-guard-unit.test.ts`.
- **Chrome tests**: `packages/engine/test/pool.test.ts`, `packages/engine/test/secret-tripwire.test.ts`, `packages/engine/test/stealth-persona.test.ts`.

### `@belljar/fleet` (L1 -> contracts)

- **Purpose**: Multi-host `FleetRouter` reverse proxy, edge API-key auth, HMAC-signed route handles, best-of-K placement, and idempotent intent stores.
- **Entrypoints**: `packages/fleet/src/index.ts`, bin `packages/fleet/src/main.ts`.
- **Single-owner modules**: `packages/fleet/src/placement.ts` (`NodePlacementPool` health, capacity, and in-flight tracking), `packages/fleet/src/lease-placement.ts` (lease routing), `packages/fleet/src/graduated-reads.ts` (pre-lease fleet graduated-read registry, failover & fleet-wide drift quarantine), `packages/fleet/src/intent-rules.ts` (shared transitions), `packages/fleet/src/intents.ts` (SQLite single-writer intent store), `packages/fleet/src/postgres-intents.ts` (HA Postgres intent store), `packages/fleet/src/route-token.ts` (HMAC route handles & keyring), `packages/fleet/src/ingress-auth.ts` (edge auth & principal headers), `packages/fleet/src/router.ts`, `packages/fleet/src/router-server.ts`, `packages/fleet/src/proxy.ts`, `packages/fleet/src/reconciler.ts`.
- **Storage, directory and routing** `packages/fleet/src/bun-postgres.ts`, `packages/fleet/src/lease-directory.ts`, `packages/fleet/src/node-client.ts`, `packages/fleet/src/router-config.ts`.
- **Router options and proxy routes** `packages/fleet/src/artifact-routes.ts`, `packages/fleet/src/audit-routes.ts`, `packages/fleet/src/router-options.ts`, `packages/fleet/src/sse-proxy.ts`, `packages/fleet/src/webhook-route.ts`, `packages/fleet/src/ws-proxy.ts`.
- **Zero-Chrome tests**: `packages/fleet/test/router-webhook-policy-unit.test.ts`, `packages/fleet/test/fleet-unit.test.ts`, `packages/fleet/test/placement-inflight.test.ts`, `packages/fleet/test/router-boot-replay.test.ts`, `packages/fleet/test/ws-keepalive.test.ts`, `packages/fleet/test/proxy-streaming-unit.test.ts`, `packages/fleet/test/graduated-reads-fleet.test.ts`.
- **Chrome tests**: Cross-package in `tests/integration/fleet.test.ts` and `tests/integration/postgres-and-security.test.ts`.

### `@belljar/bridge` (L2 -> contracts, engine)

- **Purpose**: Policy-enforced raw CDP WebSocket gateway/server and loopback visible-handoff server.
- **Entrypoint**: `packages/bridge/src/index.ts`
- **Single-owner modules**: `packages/bridge/src/policy.ts` (`evaluateCdpPolicy` method/domain/download gating), `packages/bridge/src/cdp-gateway.ts` (per-socket CDP filter & revocation close), `packages/bridge/src/server.ts` (`CdpBridgeServer` loopback WS server), `packages/bridge/src/handoff-server.ts` & `packages/bridge/src/handoff-ui.html` (local-only human handoff UI).
- **Gateway and handoff** `packages/bridge/src/gateway-channel.ts`, `packages/bridge/src/gateway-protocol.ts`, `packages/bridge/src/handoff-http.ts`, `packages/bridge/src/handoff-session.ts`.
- **Targets and WebSocket flow control** `packages/bridge/src/target-commands.ts`, `packages/bridge/src/ws-backpressure.ts`.
- **Zero-Chrome tests**: None (exercised via Chrome-backed bridge tests).
- **Chrome tests**: `packages/bridge/test/bridge.test.ts`, `packages/bridge/test/handoff.test.ts`.

### `@belljar/oracle` (L2 -> contracts, engine)

- **Purpose**: 55-signal self-check oracle comparing Belljar Chrome against plain Chrome on the same binary.
- **Entrypoint**: `packages/oracle/src/index.ts`
- **Single-owner modules**: `packages/oracle/src/diff.ts` (55-signal diff & strict-failure evaluator), `packages/oracle/src/server.ts` & `packages/oracle/src/tls.ts` (local HTTPS probe server & certs), `packages/oracle/src/golden.ts` & `packages/oracle/src/suite.ts` (plain-Chrome golden vs candidate capture).
- **Capture validity, certificates and page checks** `packages/oracle/src/capture-validity.ts`, `packages/oracle/src/cert.ts`, `packages/oracle/src/oracle-page.ts`.
- **Zero-Chrome tests**: `packages/oracle/test/diff.test.ts`, `packages/oracle/test/oracle-self-check.test.ts`, `packages/oracle/test/tls.test.ts`.
- **Chrome tests**: Live suite via `bun run oracle -- --strict` (`packages/oracle/src/suite.ts`).

### `@belljar/runtime` (L2 -> contracts, engine)

- **Purpose**: Per-session execution engine for DOM snapshots, actions, sandboxed scripts, signed receipts, traces, live view, recording, and encrypted profiles.
- **Entrypoint**: `packages/runtime/src/index.ts`
- **Single-owner modules**: `packages/runtime/src/session.ts` (operation queue, snapshots and tabs), `packages/runtime/src/session-steps.ts` (dialog policy and receipt step helpers), `packages/runtime/src/session-resources.ts` (resource lifetime), `packages/runtime/src/executor.ts` (single and batch actions), `packages/runtime/src/executor/action-lib.ts` (installed renderer action library), `packages/runtime/src/snapshot.ts` (tree scan, search, diff), `packages/runtime/src/watch.ts` & `packages/runtime/src/watch-journal.ts` (cursor-bounded read-only watch journal & stream helper), `packages/runtime/src/catalog-handlers.ts` (generated-catalog runtime handler table), `packages/runtime/src/graduated-read.ts` (policy-bound direct HTTP graduation & drift quarantine), `packages/runtime/src/live-view.ts` (tokens, SSE/frame/input handlers), `packages/runtime/src/live-view-page.ts` (viewer HTML), `packages/runtime/src/recorder.ts` (`HeadlessScreencastRecorder`), `packages/runtime/src/profiles.ts` (`EncryptedProfileStore` AES-256-GCM), `packages/runtime/src/handoff.ts` (cookies/storage/IndexedDB export & restore), `packages/runtime/src/network-capture.ts`, `packages/runtime/src/captured-traffic.ts` (byte-bounded FIFO exchange store), `packages/runtime/src/receipts.ts`, `packages/runtime/src/trace.ts`, `packages/runtime/src/trace-compiler.ts`, `packages/runtime/src/api-exporter.ts`, `packages/runtime/src/script.ts` (host), `packages/runtime/src/script-worker.ts` (worker).
- **Execution order**. Both `act` and `run` enter `packages/runtime/src/executor/batch.ts`, which owns continuation and the final receipt. A failed step may continue when requested. An unknown result after dispatch always stops the batch. `packages/runtime/src/executor/idempotency.ts` owns replay.
- **One step**. `packages/runtime/src/executor/step.ts` checks access, pins the human interaction sequence and closes observers. `packages/runtime/src/executor/dispatch.ts` classifies operations and marks non-repeatable input after validation. `packages/runtime/src/executor/target.ts` resolves actionable targets. Input operations live in `packages/runtime/src/executor/ops.ts`; `packages/runtime/src/executor/humanize.ts` owns CDP key dispatch (plain and humanized) and pointer paths. Document operations live in `packages/runtime/src/executor/page-ops.ts`.
- **Evidence**. `packages/runtime/src/executor/action-dom.ts` builds the isolated page probes. `packages/runtime/src/executor/settle.ts` waits for the page. `packages/runtime/src/executor/effects.ts` evaluates the observed change and `packages/runtime/src/executor/expectations.ts` matches explicit caller expectations.
- **Agent planning, cache and judge** `packages/runtime/src/agent/cache.ts`, `packages/runtime/src/agent/index.ts`, `packages/runtime/src/agent/judge.ts`, `packages/runtime/src/agent/runner.ts`.
- **API schema, budget and traffic** `packages/runtime/src/api-schema.ts`, `packages/runtime/src/budget/index.ts`, `packages/runtime/src/budget/ledger.ts`, `packages/runtime/src/captured-traffic-utils.ts`.
- **CDP, cookies and actions** `packages/runtime/src/cdp-bridge.ts`, `packages/runtime/src/cookie-import.ts`, `packages/runtime/src/cookie-snapshot.ts`, `packages/runtime/src/executor/action-dom-observers.ts`.
- **Executor evidence and listeners** `packages/runtime/src/executor/evidence-expect.ts`, `packages/runtime/src/executor/evidence-settle.ts`, `packages/runtime/src/executor/evidence-shared.ts`, `packages/runtime/src/executor/listener-probe.ts`.
- **Fetch and content conversion** `packages/runtime/src/fetch/fetch.ts`, `packages/runtime/src/fetch/index.ts`, `packages/runtime/src/fetch/markdown.ts`, `packages/runtime/src/fetch/policies.ts`.
- **Fetch transport and handoff** `packages/runtime/src/fetch/transport.ts`, `packages/runtime/src/handback.ts`, `packages/runtime/src/handoff-detection.ts`, `packages/runtime/src/live-tokens.ts`.
- **Network, profiles and recording** `packages/runtime/src/network-downloads.ts`, `packages/runtime/src/network-redaction.ts`, `packages/runtime/src/profile-artifact-storage.ts`, `packages/runtime/src/profile-storage.ts`, `packages/runtime/src/recording-export.ts`, `packages/runtime/src/recording-temp.ts` (stamped frame directories and their boot sweep).
- **Refusals, scripts, metering and model access** `packages/runtime/src/refusals.ts`, `packages/runtime/src/script-host.ts`, `packages/runtime/src/semantic/metered-model.ts`, `packages/runtime/src/semantic/model.ts`.
- **Semantic planning, schema, sessions and files** `packages/runtime/src/semantic/plan.ts`, `packages/runtime/src/semantic/schema.ts`, `packages/runtime/src/semantic/session.ts`, `packages/runtime/src/session-files.ts`.
- **Session tracing and snapshots** `packages/runtime/src/session-tracing.ts`, `packages/runtime/src/snapshot-budget.ts`, `packages/runtime/src/snapshot-diff.ts`, `packages/runtime/src/snapshot-tree.ts`.
- **Trace format, reader and workflow model** `packages/runtime/src/trace-format.ts`, `packages/runtime/src/trace-reader.ts`, `packages/runtime/src/workflow-model.ts`.
- **Workflow parameters and replay** `packages/runtime/src/workflow-params.ts`, `packages/runtime/src/workflow-replay.ts`.
- **Zero-Chrome tests**: `packages/runtime/test/recorder-sweep-unit.test.ts`, `packages/runtime/test/runtime-unit.test.ts`, `packages/runtime/test/screencast-coexistence-unit.test.ts`, `packages/runtime/test/session-concurrency-unit.test.ts`, `packages/runtime/test/trace-compiler-unit.test.ts`, `packages/runtime/test/indexeddb-state.test.ts`, `packages/runtime/test/live-view-controls.test.ts`, `packages/runtime/test/script-isolation.test.ts`, `packages/runtime/test/snapshot-search.test.ts`, `packages/runtime/test/trace-params.test.ts`.
- **Chrome tests**: `packages/runtime/test/runtime.test.ts`, `packages/runtime/test/agent-primitives.test.ts`, `packages/runtime/test/proven-actions.test.ts`, `packages/runtime/test/secret-fill.test.ts`, `packages/runtime/test/humanize-physics.test.ts`, `packages/runtime/test/keyboard-fidelity.test.ts`, `packages/runtime/test/action-latency-budget.test.ts`, `packages/runtime/test/trace-and-watch.test.ts`, `packages/runtime/test/trace-compiler.test.ts`.

### `@belljar/sandbox` (L2 -> contracts, engine)

- **Purpose**: Firecracker microVM lease provider, warm snapshot pool, vsock guest protocol, kernel `netns_tap` egress, and orphan host reclaim.
- **Entrypoints**: `packages/sandbox/src/index.ts` (public), `packages/sandbox/src/mock-vmm.ts` (`@belljar/sandbox/testing`).
- **Single-owner modules**: `packages/sandbox/src/provider.ts` (`FirecrackerLeaseProvider`), `packages/sandbox/src/warm-pool.ts` & `packages/sandbox/src/prewarm.ts` (parallel snapshot refill pool & page-cache prewarm), `packages/sandbox/src/microvm.ts` (guest boot), `packages/sandbox/src/vm-snapshots.ts` (snapshot ownership), `packages/sandbox/src/vm-retirement.ts` (cleanup), `packages/sandbox/src/firecracker-client.ts`, `packages/sandbox/src/vsock-protocol.ts` & `packages/sandbox/src/vsock-transport.ts` (VMM API, linear vsock framing & egress bridge), `packages/sandbox/guest/init.c` & `packages/sandbox/guest/init-proxy.h` (static PID 1, 64 KiB CDP relay & non-forking poll egress multiplexer), `packages/sandbox/src/netns-egress.ts`, `packages/sandbox/src/netns-nft.ts`, `packages/sandbox/src/dns-policy-proxy.ts` (kernel egress), `packages/sandbox/src/host-lock.ts`, `packages/sandbox/src/host-reclaim.ts`, `packages/sandbox/src/vm-cgroup.ts` (per-VM `+cpu +memory` cgroup v2), `packages/sandbox/src/manifest.ts`.
- **DNS and guest communication** `packages/sandbox/src/dns-packet.ts`, `packages/sandbox/src/dns-resolver.ts`, `packages/sandbox/src/guest-messages.ts`, `packages/sandbox/src/host-filter.ts`.
- **Lease binding, guest and network types** `packages/sandbox/src/lease-binding.ts`, `packages/sandbox/src/microvm-types.ts`, `packages/sandbox/src/mock-guest.ts`, `packages/sandbox/src/netns-types.ts`.
- **Namespace networking, provider types, tap rules and CPU affinity** `packages/sandbox/src/netns-upstream.ts`, `packages/sandbox/src/provider-types.ts`, `packages/sandbox/src/tap-rules.ts`, `packages/sandbox/src/vcpu-affinity.ts`.
- **VM admission and lifecycle** `packages/sandbox/src/vm-admission.ts`, `packages/sandbox/src/vmm-spawner.ts`.
- **Zero-Chrome tests**: `packages/sandbox/test/admission.test.ts`, `packages/sandbox/test/firecracker-warmup.test.ts`, `packages/sandbox/test/host-lifecycle.test.ts`, `packages/sandbox/test/netns-egress.test.ts`, `packages/sandbox/test/prewarm.test.ts`, `packages/sandbox/test/teardown-custody.test.ts`, `packages/sandbox/test/warm-pool-parallel-unit.test.ts`, `packages/sandbox/test/init-proxy-mux.test.ts`, `packages/sandbox/test/vsock-egress-drain.test.ts`.
- **Chrome tests**: `packages/sandbox/test/sandbox-unit.test.ts` (runs mock-VMM cases plus a `LocalLeaseProvider` owner-race parity check).

### `@belljar/daemon` (L3 -> bridge, contracts, engine, runtime, sandbox)

- **Purpose**: Single-host HTTP/WS daemon managing leases, grants, file transfers, live view, metrics, and 4-state drain/shutdown lifecycle.
- **Entrypoints**: `packages/daemon/src/index.ts`, bin `packages/daemon/src/main.ts`.
- **Single-owner modules**: `packages/daemon/src/leases.ts` (`DaemonLeaseManager` node lifecycle & lease table), `packages/daemon/src/auth.ts` (`DaemonAuthStore` API keys, service tokens, scoped grants & pruning), `packages/daemon/src/journal.ts` (SQLite crash-recovery journal), `packages/daemon/src/http.ts` (HTTP routes & admin drain), `packages/daemon/src/graduated-reads.ts` (pre-lease tenant graduated-read store & stateless `/run`), `packages/daemon/src/state-view.ts` (evidence delta streaming memo), `packages/daemon/src/daemon-sockets.ts` (socket lifecycle), `packages/daemon/src/lease-create.ts`, `packages/daemon/src/lease-access.ts`, `packages/daemon/src/lease-files.ts`, `packages/daemon/src/lease-reaper.ts`, `packages/daemon/src/ops.ts` & `packages/daemon/src/op-errors.ts` (single-pass JSON op dispatcher & catalog error mapping).
- **Admission and CDP routing** `packages/daemon/src/actor-policy.ts`, `packages/daemon/src/admission.ts`, `packages/daemon/src/agent-front.ts`, `packages/daemon/src/audit-wiring.ts`, `packages/daemon/src/cdp-route.ts`, `packages/daemon/src/cdp-tickets.ts`.
- **Daemon and effect lifecycle** `packages/daemon/src/daemon-options.ts`, `packages/daemon/src/effect-disk.ts`, `packages/daemon/src/effect-gate.ts`, `packages/daemon/src/effect-route.ts`.
- **Effect storage, daemon startup, descriptor passing and HTTP routing** `packages/daemon/src/effect-store.ts`, `packages/daemon/src/factory.ts`, `packages/daemon/src/fdpass.ts`, `packages/daemon/src/http-lease-routes.ts`.
- **HTTP requests, lease directory and access** `packages/daemon/src/http-request.ts`, `packages/daemon/src/lease-artifacts.ts`, `packages/daemon/src/lease-directory.ts`, `packages/daemon/src/lease-grants.ts`.
- **Lease model, live view and owner processes** `packages/daemon/src/lease-model.ts`, `packages/daemon/src/live-recording.ts`, `packages/daemon/src/live-route.ts`, `packages/daemon/src/owner-process.ts`.
- **Owner protocol and webhooks** `packages/daemon/src/owner-registry.ts`, `packages/daemon/src/owner-wire.ts`, `packages/daemon/src/webhook-route.ts`, `packages/daemon/src/webhooks.ts`.
- **Zero-Chrome tests**: `packages/daemon/test/grant-prune-unit.test.ts`, `packages/daemon/test/handoff-control.test.ts`, `packages/daemon/test/daemon-async-reap.test.ts`, `packages/daemon/test/state-delta-unit.test.ts`, `packages/daemon/test/ops-single-pass-unit.test.ts`, `packages/daemon/test/graduated-reads-http.test.ts`.
- **Chrome tests**: `packages/daemon/test/daemon.test.ts`, `packages/daemon/test/remote-files-and-profiles.test.ts`.

### `@belljar/sdk` (L3 -> bridge, contracts, engine, runtime)

- **Purpose**: Public Bun/Node TypeScript SDK (`createBrowser`, `BrowserSession`), remote HTTP/WS provider, speculative branching, and refusal hooks.
- **Entrypoint**: `packages/sdk/src/index.ts` (bundled by `scripts/build-sdk.ts`).
- **Single-owner modules**: `packages/sdk/src/browser.ts` & `packages/sdk/src/local-session.ts` (`BelljarBrowser` local/remote factory & catalog-backed local session), `packages/sdk/src/generated/catalog-client.ts` & `packages/sdk/src/generated/v1_0/catalog-client.ts` (generated current & N-1 catalog SDK clients), `packages/sdk/src/graduated-reads.ts` (SDK pre-lease graduated-read client & error types), `packages/sdk/src/session.ts` & `packages/sdk/src/session-ops.ts` (public facade and remote operations), `packages/sdk/src/session-actions.ts` (actions), `packages/sdk/src/session-access.ts` (handoff), `packages/sdk/src/session-endpoints.ts` (live view and bridges), `packages/sdk/src/remote-provider.ts` and `packages/sdk/src/remote-control.ts` (remote leases and control), `packages/sdk/src/branch.ts` (branch/race helpers), `packages/sdk/src/hooks.ts` (refusal & baton hooks).
- **Agent, browser options and fetch** `packages/sdk/src/agent.ts`, `packages/sdk/src/browser-options.ts`, `packages/sdk/src/errors.ts`, `packages/sdk/src/fetch.ts`.
- **Session state, network and semantic calls** `packages/sdk/src/fork-state.ts`, `packages/sdk/src/network-inspection.ts`, `packages/sdk/src/remote-artifacts.ts`, `packages/sdk/src/remote-audit.ts`, `packages/sdk/src/remote-files.ts`, `packages/sdk/src/semantic.ts`.
- **Session search and webhooks** `packages/sdk/src/session-search.ts`, `packages/sdk/src/webhooks.ts`.
- **Zero-Chrome tests**: `packages/sdk/test/human-control.test.ts`, `packages/sdk/test/remote-evidence-unit.test.ts`, `packages/sdk/test/graduated-reads-sdk.test.ts`.
- **Chrome tests**: `packages/sdk/test/sdk.test.ts`, `packages/sdk/test/dx-surface.test.ts`, `packages/sdk/test/remote.test.ts`, `packages/sdk/test/branch-and-race.test.ts`, `packages/sdk/test/hooks-and-baton.test.ts`, `packages/sdk/test/secrets-watch-trace.test.ts`, `packages/sdk/test/stealth-sdk.test.ts`, `packages/sdk/test/capabilities-conformance.test.ts` (live probes for every declared capability).

### `@belljar/evals` (L4 -> contracts, engine, oracle, sandbox, sdk)

- **Purpose**: 16-scenario Tier-1 torture suite, latency benchmarks, and live-web diagnostic matrix.
- **Entrypoint**: `packages/evals/src/index.ts`
- **Single-owner modules**: `packages/evals/src/torture.ts` & `packages/evals/src/torture/scenarios/index.ts` (Tier-1 scenario registry), `packages/evals/src/bench.ts` (cold/warm benchmark), `packages/evals/src/bench-oracle.ts` (post-runtime oracle check), `packages/evals/src/ruler/index.ts` (Clean Ruler `belljar-bench-v2` open-loop loadgen, cgroup v2 sampler, sentinels, wire meter & reaper audit), `packages/evals/src/live-web.ts` (diagnostic matrix), `packages/evals/src/live-visit.ts` (visits), `packages/evals/src/live-flows.ts` (interactive checks), `packages/evals/src/live-savings.ts` (paired measurements), `packages/evals/src/fixtures.ts` (local deterministic fixture server).
- **Benchmark pipeline** `packages/evals/src/bench-baseline.ts`, `packages/evals/src/bench-ops.ts`, `packages/evals/src/bench-results.ts`, `packages/evals/src/bench-verdict.ts`.
- **Fixtures and live diagnostics** `packages/evals/src/fixture-apps.ts`, `packages/evals/src/fixture-pages.ts`, `packages/evals/src/live-diagnostics.ts`, `packages/evals/src/live-sites.ts`.
- **Ruler sampling and fixtures** `packages/evals/src/ruler/cgroup-sampler.ts`, `packages/evals/src/ruler/fixtures-v2.ts`, `packages/evals/src/ruler/histogram.ts`, `packages/evals/src/ruler/host-fingerprint.ts`.
- **Ruler ledger and load** `packages/evals/src/ruler/ledger.ts`, `packages/evals/src/ruler/loadgen.ts`, `packages/evals/src/ruler/reaper-audit.ts`, `packages/evals/src/ruler/runner.ts`.
- **Wire metering and scenario setup** `packages/evals/src/ruler/wire-meter.ts`, `packages/evals/src/torture/context.ts`.
- **Browser scenarios 1 to 4** `packages/evals/src/torture/scenarios/01-shadow-dom.ts`, `packages/evals/src/torture/scenarios/02-nested-iframe.ts`, `packages/evals/src/torture/scenarios/03-virtual-scroll.ts`, `packages/evals/src/torture/scenarios/04-react-form.ts`.
- **Browser scenarios 5 to 8** `packages/evals/src/torture/scenarios/05-graduated-determinism.ts`, `packages/evals/src/torture/scenarios/06-downloads.ts`, `packages/evals/src/torture/scenarios/07-multi-tenant-security.ts`, `packages/evals/src/torture/scenarios/08-screencast-recording.ts`.
- **Browser scenarios 9 to 12** `packages/evals/src/torture/scenarios/09-signed-receipts.ts`, `packages/evals/src/torture/scenarios/10-scoped-tokens-firecracker.ts`, `packages/evals/src/torture/scenarios/11-cdp-bridge.ts`, `packages/evals/src/torture/scenarios/12-encrypted-profiles-live-view.ts`.
- **Browser scenarios 13 to 16** `packages/evals/src/torture/scenarios/13-visible-handoff.ts`, `packages/evals/src/torture/scenarios/14-rerender-receipts.ts`, `packages/evals/src/torture/scenarios/15-diff-occlusion.ts`, `packages/evals/src/torture/scenarios/16-webmcp-yield.ts`.
- **Zero-Chrome tests**: `packages/evals/test/bench-honesty.test.ts`, `packages/evals/test/ruler-unit.test.ts`.
- **Chrome tests**: Suites via `bun run eval`, `bun run bench`, and `bun run bench:live`.

### `@belljar/cli` (L5 -> contracts, daemon, engine, evals, fleet, oracle, sdk)

- **Purpose**: User-facing `belljar` CLI (`browse`, `mcp`, `doctor`, `oracle`, `eval`, `bench`, `view`, `skill`, `daemon`, `router`).
- **Entrypoints**: `packages/cli/src/index.ts`, bin `packages/cli/src/cli.ts`.
- **Single-owner modules**: `packages/cli/src/allow.ts` (origin allow-list parsing & loopback classification), `packages/cli/src/browse.ts` & `packages/cli/src/browse-state.ts` & `packages/cli/src/browse-wire.ts` & `packages/cli/src/self-exec.ts` (stateful `browse` client, private daemon locator & compiled self-exec), `packages/cli/src/doctor.ts` & `packages/cli/src/doctor-probes.ts` (host, state, sandbox, egress & process-group diagnostics), `packages/cli/src/mcp.ts` (stdio JSON-RPC MCP server & session registry), `packages/cli/src/mcp-tools.ts` (MCP tool definitions & dispatch), `packages/cli/src/mcp-yield.ts` (`browser_yield` handoff flow & cleanup), `packages/cli/src/args.ts`, `packages/cli/src/stealth-flags.ts`, `packages/cli/src/view.ts`.
- **Browse commands and daemon** `packages/cli/src/browse-agent.ts`, `packages/cli/src/browse-args.ts`, `packages/cli/src/browse-daemon.ts`, `packages/cli/src/browse-effect.ts`.
- **Browse files, sessions and recording** `packages/cli/src/browse-files.ts`, `packages/cli/src/browse-open.ts`, `packages/cli/src/browse-recording.ts`.
- **Semantic commands and local startup** `packages/cli/src/browse-semantic.ts`, `packages/cli/src/fetch-command.ts`, `packages/cli/src/local-daemon-gen.ts`.
- **MCP actions and registry** `packages/cli/src/mcp-actions.ts`, `packages/cli/src/mcp-files.ts`, `packages/cli/src/mcp-page-tools.ts`, `packages/cli/src/mcp-registry.ts`.
- **MCP transport and command entrypoints** `packages/cli/src/mcp-semantic.ts`, `packages/cli/src/mcp-transport.ts`, `packages/cli/src/open-command.ts`, `packages/cli/src/profile-command.ts`.
- **Timeline parsing, audit and workspaces** `packages/cli/src/audit-command.ts`, `packages/cli/src/view-parse.ts`, `packages/cli/src/workspace-command.ts`.
- **Zero-Chrome tests**: `packages/cli/test/view-unit.test.ts`, `packages/cli/test/allow-unit.test.ts`, `packages/cli/test/mcp-unit.test.ts`.
- **Chrome tests**: `packages/cli/test/cli.test.ts`, `packages/cli/test/commands.test.ts`, `packages/cli/test/doctor-and-packaging.test.ts`, `packages/cli/test/mcp.test.ts`.

## Cross-Package Integration & Guardrails

- **Zero-Chrome integration**: `tests/integration/sandbox.test.ts` (mock VMM), `tests/catalog-mutations.test.ts` (P06 drift & I26 boundary mutation suite).
- **Chrome integration**: `tests/integration/catalog-conformance.test.ts` (I01 TS/CLI/MCP parity & 500-action bounded replies), `tests/integration/catalog-security-and-changed-page.test.ts` (I06 access matrix & I09 changed page), `tests/integration/fleet.test.ts`, `tests/integration/idempotency.test.ts`, `tests/integration/live-preview-and-tabs.test.ts`, `tests/integration/postgres-and-security.test.ts`, `tests/integration/script-and-diff.test.ts`.
- **Repo verification scripts**: `scripts/check-boundaries.ts` & `scripts/catalog-boundaries.ts` (layer DAG, cycles, quiet CDP, suppression bans, catalog & runner boundaries), `scripts/catalog-gen.ts` (operation catalog codegen & frozen-contract verifier), `scripts/check-docs.ts` (DAG parity, em-dash ban, links, and module map verification), `scripts/build-sdk.ts` (SDK bundle), `scripts/build-binary.ts` (compiled single-executable CLI builder).
