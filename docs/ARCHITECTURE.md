# Architecture and threat model

## Glossary

| Term              | Meaning                                                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Session / lease   | One browser (a Chrome process or a microVM) for one caller. The SDK calls it a session; the daemon and router call the same thing a lease.                                                              |
| Generation        | A counter on each lease that goes up on every state change. Calls carrying an older generation are refused, so a stale caller can't act on a reused browser.                                            |
| Receipt           | A structured record of an action or network request (what ran, where, result, redacted headers). Receipts can be signed with a caller-supplied Ed25519 key.                                             |
| Self-check oracle | `bun run oracle`: launches the same Chrome binary with and without Belljar and diffs 55 signals. It checks that Belljar adds no automation traces. It is not an external detector.                      |
| Quiet CDP         | Belljar never calls `Runtime.enable` in the page's main world. DOM reads and actions run in an isolated world, so page scripts can't see the automation.                                                |
| Handle            | Either a signed session handle (HMAC-signed routing info that any router replica can verify) or a secret handle (a name that stands for a registered secret value, usable only on its allowed origins). |
| Secret tripwire   | The scan that blocks and reports requests carrying a registered secret (or a common encoding of it) to an origin the secret isn't scoped to.                                                            |
| Fork              | Clone a live session for the same principal. On Firecracker it copies the whole microVM (RAM, JS heap, DOM) copy-on-write; on local Chrome it opens new browsers and replays cookies, storage and tabs. |
| Checkout          | Take a fresh, never-used microVM from the warm `base_snapshot` pool. This is the tenant-safe path: no state is shared with any other session.                                                           |
| Hibernate         | Save a session to disk and free its RAM, then resume it later. On Firecracker the whole microVM is snapshotted; elsewhere cookies, storage and tabs are sealed into an encrypted handle.                |
| Intent            | The router's record of a create request, keyed by `Idempotency-Key`, so retries return the same lease instead of starting a second browser.                                                             |

## Topology

```text
          your code / CLI (SDK works in Bun >= 1.4.4 and Node.js v24+ ESM)
             │
             ├── local: createBrowser() ──► LocalLeaseProvider / FirecrackerLeaseProvider
             │
             └── remote: createBrowser({ endpoint, apiKey }) / browse
                    │  HTTPS via Caddy or Cloud LB
                    ▼
          ┌── FleetRouter (@belljar/fleet, Bun) ─────────────────────────┐
          │  Edge API-key auth · HMAC signed handles · best-of-K placement    │
          │  CreateIntentStore: SQLite (single router) or Postgres (HA)       │
          │  Forwards to daemons with nodeServiceToken + X-Belljar-Principal     │
          └──────────────────────────────┬────────────────────────────────────┘
                                         │  HTTPS or WireGuard mesh
                                         ▼
          ┌── Host Daemon (@belljar/daemon, Bun, 1 per host) ────────────┐
          │  4-verb LeaseProvider (acquire -> ready -> openControl -> end)    │
          │  4-state lifecycle (healthy | not_ready | draining | shutting_down)│
          │  LocalLeaseProvider (Chrome fd 3/4) or Firecracker (vsock 5001)   │
          │  HostEgressBroker: deny-by-default, DNS-pinned, SSRF guard        │
          │  /livez · /readyz · /metrics · /v1/admin/drain · /cdp/ws          │
          └──────────────────────────────┬────────────────────────────────────┘
                                         │
                                         ▼  internet (only allow-listed origins)
```

Local sessions serve `CdpBridgeServer`, `LiveViewServer`, and `HandoffServer` on `127.0.0.1` only. Remote daemons and routers mint three grant kinds: `cdp_owner`, `cdp_observer`, and `live_view`. A `cdp_owner` grant can run arbitrary script over raw CDP, so issuing one requires the `full` capability, the same level that permits `eval` ops. A `live_view` grant (`watch` or `interactive`) backs `openLiveView()` on remote sessions: an iframe-embeddable viewer at `/v1/leases/:id/live` (token in the URL fragment) plus `/live/stream`, `/live/frame`, and, for `interactive` only, `/live/input`, all proxied by `FleetRouter`. A `live_view` token cannot read lease status or reach any other lease route. `openHandoffEndpoint()` stays **local-only** and throws `UnsupportedRemoteOperationError` on remote sessions.

## 11-package dependency DAG

Generated from `packages/*/package.json` and verified by `scripts/check-docs.ts` and `scripts/check-boundaries.ts`:

```text
L0  contracts  (zero workspace deps, zero runtime deps)
L1  engine     -> contracts
L1  fleet      -> contracts
L2  bridge     -> contracts, engine
L2  oracle     -> contracts, engine
L2  runtime    -> contracts, engine
L2  sandbox    -> contracts, engine
L3  daemon     -> bridge, contracts, engine, runtime, sandbox
L3  sdk        -> bridge, contracts, engine, runtime
L4  evals      -> contracts, engine, oracle, sandbox, sdk
L5  cli        -> contracts, daemon, engine, evals, fleet, oracle, sdk
```

Rules:

- `bun run check:boundaries` mechanically enforces: zero runtime npm dependencies (workspace `@belljar/*` only in `packages/*/package.json`, none in root `package.json`), Bun-only lockfile hygiene (no `package-lock.json` or `yarn.lock`), zero cross-package `/src/` deep imports (including from `tests/`), declared-dependency `@belljar/*` specifiers across `packages/<pkg>/{src,test}`, zero L2 cross-sibling edges (`bridge`, `oracle`, `runtime`, `sandbox`), zero package-level and file-level import cycles across `packages/*/src/**`, zero `*.test.ts`/`*.spec.ts` files inside `packages/*/src/`, curated package barrels (no `export *` in `packages/*/src/index.ts`), quiet CDP (`Runtime.enable` restricted to the explicit policy/gateway/torture allowlist), type/lint suppression bans in `packages/*/src/**` (`@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, `biome-ignore`, `eslint-disable`, explicit `any`, or `process.exit()` outside CLI/daemon/router/bench entrypoints), and no hardcoded local home-directory paths in tracked files.
- Same-package unit tests live in `packages/<pkg>/test/` (importing only declared deps and `../src/`). Cross-package integration tests live in `tests/integration/` and import strictly through `@belljar/*` package entrypoints.
- The DAG in this file and `CONTRIBUTING.md` must match every `package.json`, and all relative markdown links and heading anchors across tracked `.md` files must resolve. Checked by `bun run check:docs`. `bun run check` runs the static checks and unit tests; `bun run check:ci` adds the Chrome-based gates.
- Shared scoped-token hashing and router principal assertions live in `@belljar/contracts` (L0). Shared internal engine primitives live in `@belljar/engine/internal` (L1).

## Lease lifecycle

Source of truth: [packages/contracts/src/state-machine.ts](../packages/contracts/src/state-machine.ts).

| State       | Entered by                                                   | Allowed next           | Fails closed when                                            |
| ----------- | ------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------ |
| `pending`   | `acquire()`                                                  | `allocated`, `revoked` | capacity reached -> `capacity_refused` (with `retryAfterMs`) |
| `allocated` | slot assigned (warm or cold)                                 | `rebinding`, `revoked` | deadline passes                                              |
| `rebinding` | egress policy and identity bound to the slot (generation +1) | `ready`, `revoked`     | stale generation                                             |
| `ready`     | readiness receipt issued, owner token minted                 | `leased`, `revoked`    | token TTL or deadline                                        |
| `leased`    | `openControl()`                                              | `revoked`              | stale generation, revoked token, egress violation            |
| `revoked`   | `end()`, deadline, crash, shutdown                           | `reaped`               | n/a. `end()` is idempotent on a matching generation.         |
| `reaped`    | process/VM killed, temp dirs removed                         | terminal               | leaked PIDs fail tests, oracle, and bench                    |

## Daemon node lifecycle

Source of truth: [packages/daemon/src/leases.ts](../packages/daemon/src/leases.ts).

- `not_ready`: startup or degraded state (`/readyz` = `503`, `/livez` = `200`, new creates refused).
- `healthy`: accepting leases (`/readyz` = `200`, `/livez` = `200`).
- `draining`: reversible maintenance state entered via `POST /v1/admin/drain` (`/readyz` = `503`, `/livez` = `200`, refills stopped, existing leases and same-key replays still served during grace window).
- `shutting_down`: **terminal** state entered once drain finishes or on `SIGTERM` shutdown; cannot transition back to `healthy` or `draining`.

## Data lifetime

| Data                                            | Where it lives                                                                                      | Who can read it                                                                        | Lifetime                      | Destroyed by                                | Proving test                                                                                                                                                                      |
| ----------------------------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chrome user-data dir                            | `$TMPDIR/belljar-chrome-*` (host) or guest tmpfs                                                    | That lease's Chrome process only                                                       | Lease                         | `end()` -> `rmSync`                         | [pool.test.ts](../packages/engine/test/pool.test.ts)                                                                                                                              |
| Downloads                                       | `$TMPDIR/belljar-dl-*` or `$TMPDIR/belljar-lease-dl-*`                                              | Session owner; CDP bridge confined to it                                               | Lease                         | `end()`                                     | [runtime.test.ts](../packages/runtime/test/runtime.test.ts), [bridge.test.ts](../packages/bridge/test/bridge.test.ts)                                                             |
| Recordings                                      | `$TMPDIR/belljar-rec-*` until `exportRecording(dest)`                                               | Session owner                                                                          | Lease (unless exported)       | `end()`                                     | [sdk.test.ts](../packages/sdk/test/sdk.test.ts)                                                                                                                                   |
| Network / API receipts                          | Process memory (1,000-entry ring; evictions counted in `droppedReceipts`)                           | Session owner; sensitive query, fragment, and headers redacted                         | Session object                | GC after `close()`                          | [egress.test.ts](../packages/engine/test/egress.test.ts), [runtime.test.ts](../packages/runtime/test/runtime.test.ts)                                                             |
| Control / observer / live-view / handoff tokens | Raw token returned once; only SHA-256 hash stored                                                   | Holder of raw token, within its single scope                                           | TTL <= lease deadline         | Revoke, expiry, or `end()`                  | [bridge.test.ts](../packages/bridge/test/bridge.test.ts), [handoff.test.ts](../packages/bridge/test/handoff.test.ts), [runtime.test.ts](../packages/runtime/test/runtime.test.ts) |
| Fleet create intents                            | SQLite `intents-v2.sqlite` (`0600`, OS-kernel exclusive lock) or Postgres `fleet_create_intents_v3` | Router replicas only; stores non-secret `AcceptedIntentMeta` only (zero `owner.token`) | >= 24h (`IDEMPOTENCY_TTL_MS`) | TTL compaction                              | [fleet.test.ts](../tests/integration/fleet.test.ts), [fleet-unit.test.ts](../packages/fleet/test/fleet-unit.test.ts)                                                              |
| Encrypted profiles                              | `EncryptedProfileStore`: AES-256-GCM, AAD = `principalId\|profileId\|version\|allowedOrigins`       | Same `principalId`; origin binding applies when the caller passes `allowedOrigins`     | TTL / `revoke()`              | `revoke()` (ciphertext wiped) or `delete()` | [runtime.test.ts](../packages/runtime/test/runtime.test.ts)                                                                                                                       |
| Profile master keys                             | Caller-supplied 32-byte `Uint8Array`; never written by Belljar                                      | Caller                                                                                 | Caller                        | Caller                                      | [runtime.test.ts](../packages/runtime/test/runtime.test.ts)                                                                                                                       |
| Signed evidence receipts                        | Caller (Ed25519 key supplied by caller)                                                             | Anyone with public key                                                                 | Caller                        | Caller                                      | [sdk.test.ts](../packages/sdk/test/sdk.test.ts)                                                                                                                                   |
| Host credentials / secrets                      | Loaded from `0600` files or env (never argv); scrubbed from child Chrome env                        | Host operator / service process                                                        | Host config                   | Operator rotation                           | [pool.test.ts](../packages/engine/test/pool.test.ts), [postgres-and-security.test.ts](../tests/integration/postgres-and-security.test.ts)                                         |

## Threat model summary

### Defended boundaries

1. **Untrusted page content -> Host network (SSRF)**: An empty egress policy (`{}`) fails closed (**deny all**) on every transport. Local Chrome and default Firecracker (`vsock_connect`) traffic exits through `HostEgressBroker`. Private, loopback, link-local, cloud metadata (`169.254.169.254`) and IPv4-mapped IPv6 targets are checked both syntactically and after DNS resolution, even with `allow: ["*"]` / `allowPublicInternet: true`. For HTTPS the broker enforces the `CONNECT` target (`host:port`) with DNS pinning; it does not see SNI, the `Host` header or paths inside TLS. Off-site redirects fail closed unless `followOffsiteRedirects: true`. For HTTPS this check runs in the browser, via CDP `Fetch`, not on the host. Opt-in `netns_tap` bypasses the broker and enforces policy in the kernel instead ([SANDBOX.md](SANDBOX.md#opt-in-per-vm-netns_tap-egress-native-http3-and-quic)).
2. **Secrets leaving for the wrong origin**: when secrets are registered, two scan points check outgoing requests for each secret's literal value and its URL-encoded, double-URL-encoded, base64 and base64url forms. Plain HTTP through `HostEgressBroker` is scanned on the host: the first 256 KiB of the body is buffered and scanned before the upstream connection opens, and the rest is scanned as it streams. HTTPS is opaque to the broker, so it is scanned in the browser: CDP `Fetch.requestPaused` pauses each request on the session's pages and child targets and scans the URL, headers and full body. Cross-origin iframes, shared workers and service workers attach paused (`waitForDebuggerOnStart`), get their own `Fetch` and socket rules, and only then run, so their first request is scanned too; dedicated workers' requests pause on their parent's `Fetch`. If a body can't be read (a file- or blob-backed upload, or a failed `Network.getRequestPostData`), the request is refused if any registered secret is not allowed at that origin. Secrets that are encrypted, compressed or split across requests are not detected; the allow-list is the real containment.
3. **TLS trust**: Belljar does not modify Chrome's certificate verification by default. The `spkiPins` policy field maps to Chrome's `--ignore-certificate-errors-spki-list` flag, which makes Chrome _accept_ certificates with matching keys (for self-signed test origins). It is not certificate pinning. It applies to local Chrome only: Firecracker guests never get the flag, and `netns_tap` rejects the field.
4. **External attachers -> Browser control plane**: Local `CdpBridgeServer`, `LiveViewServer`, and `HandoffServer` bind exclusively to `127.0.0.1`, require SHA-256 verified scoped tokens compared with `timingSafeEqual`, re-check auth/lease state after every `await`, and terminate active streams/WebSockets immediately on revocation or lease end.
5. **Multi-host router <-> daemon transport**: `FleetRouter` refuses plaintext non-loopback `http://` node origins unless explicitly opted in, loads all secrets from files/env (never CLI argv), and supports router-to-daemon service token authentication with HMAC-signed `X-Belljar-Principal` assertions so client API keys never fan out to nodes.
6. **Cross-tenant data leakage**: Leases default to single-use browser processes (`process_single_use`) or microVMs (`microvm_single_use`). Remote in-daemon `/script` execution is disabled so untrusted tenant JS cannot OOM the daemon process; `session.script()` executes caller-side in the SDK.
7. **Main-world CDP detection**: Belljar never calls `Runtime.enable` on a page main world; DOM snapshots and actions run in `Page.createIsolatedWorld` with pristine DOM getters. The one exception is a `cdp_owner` grant that opts into `compatibility: "playwright"`, which lets the attached client enable `Runtime` itself.

### Non-goals

- Defeating Chrome renderer 0-days inside `LocalLeaseProvider`. Local leases are separate Chrome processes on one host and are **not a multi-tenant isolation boundary**. Use `FirecrackerLeaseProvider` on Linux `/dev/kvm` when tenants must not share a kernel.
- Solving or bypassing CAPTCHAs, Turnstile, DataDome, or WAF blocks. Belljar detects challenges/blocks via `detectHandoff()`; human interactive handoff via `openHandoffEndpoint()` is **local-only** today (remote sessions throw `UnsupportedRemoteOperationError` and can export/import cookies & storage via `handoff().pause()` / `handoff().resume()`).
