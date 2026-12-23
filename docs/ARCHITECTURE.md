# Architecture and threat model

## Glossary

| Term              | Meaning                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Session / lease   | One browser (a Chrome process or a microVM) for one caller. The SDK calls it a session; the daemon and router call the same thing a lease.                                                                                                                   |
| Generation        | A counter on each lease that goes up on every state change. Calls carrying an older generation are refused, so a stale caller can't act on a reused browser.                                                                                                 |
| Receipt           | A structured record of an action or network request (what ran, where, result, redacted headers). Receipts can be signed with a caller-supplied Ed25519 key.                                                                                                  |
| Self-check oracle | `bun run oracle`: launches the same Chrome binary with and without Belljar and diffs 55 signals. It checks that Belljar adds no automation traces. It is not an external detector.                                                                           |
| Quiet CDP         | Belljar never calls `Runtime.enable` in the page's main world. DOM reads and actions run in an isolated world, so page scripts can't see the automation.                                                                                                     |
| Handle            | Either a session handle (where a router finds the session, sealed so that any replica can read it; the session's name is its lease ID everywhere) or a secret handle (a name that stands for a registered secret value, usable only on its allowed origins). |
| Secret tripwire   | The scan that blocks and reports requests carrying a registered secret (or a common encoding of it) to an origin the secret isn't scoped to.                                                                                                                 |
| Fork              | Clone a live session for the same principal: fresh isolated browsers (local Chrome or new microVMs) replay its cookies, storage and tabs.                                                                                                                    |
| Checkout          | Take a fresh, never-used microVM from the warm `base_snapshot` pool. This is the tenant-safe path: no state is shared with any other session.                                                                                                                |
| Intent            | The router's record of a create request, keyed by `Idempotency-Key`, so retries return the same lease instead of starting a second browser.                                                                                                                  |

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
          │  Create intents: SQLite (single router) or Postgres (HA)          │
          │  Forwards to daemons with nodeServiceToken + X-Belljar-Principal     │
          └──────────────────────────────┬────────────────────────────────────┘
                                         │  HTTPS or WireGuard mesh
                                         ▼
          ┌── Host Daemon (@belljar/daemon, Bun, 1 per host) ────────────┐
          │  4-verb LeaseProvider (acquire -> ready -> openControl -> end)    │
          │  4-state lifecycle (healthy | not_ready | draining | shutting_down)│
          │  LocalLeaseProvider (Chrome fd 3/4) or Firecracker (vsock 5001)   │
          │  HostEgressBroker: deny-by-default, DNS-pinned, SSRF guard        │
          │  /livez · /readyz · /metrics · /v1/admin/drain · /v1/leases       │
          │  /v1/fetch · /v1/effects · /v1/webhooks · /live/recording · /cdp/ws │
          └──────────────────────────────┬────────────────────────────────────┘
                                         │
                                         ▼  internet (only allow-listed origins)
```

Local sessions serve their CDP endpoint and their live view on `127.0.0.1` only. Daemons and routers enforce five grant scopes (`packages/contracts/src/http-types.ts`):

- `owner_bootstrap`: initial owner credential returned by `POST /v1/leases` for `/control` (`attach`, `issue`, `revoke`) and lease lifecycle (`GET`/`DELETE`).
- `session`: attached session grant for `/ops`, `/control`, file uploads/downloads, and recording routes, bounded by the lease capability ceiling (`read`, `interact`, or `full`).
- `cdp_owner`: raw CDP control grant; requires the `full` capability ceiling (the same level that permits `eval`), supports optional `compatibility: "playwright"`, and currently refuses extensions (`extension_confinement_unavailable`).
- `cdp_observer`: read-only raw CDP observer grant.
- `live_view`: scoped viewer grant (`watch` or `interactive`; `interactive` requires at least `interact` capability) backing `/v1/leases/:id/live` (token in the URL fragment), `/live/stream`, `/live/frame`, and, for `interactive` only, `/live/input`, all proxied by `FleetRouter`. A `live_view` token cannot read lease status or reach any other lease route.

`openHandoffEndpoint()` is an interactive live view of a local session with a **Resume** button. It stays **local-only** and throws `UnsupportedRemoteOperationError` on remote sessions.

### Daemon routes, loopback CDP tickets, and split-owner state

- **Session directory (`GET /v1/leases`)**: principal-scoped listing of active leases with optional label filters; in split-owner mode it asks every owner process.
- **Loopback CDP tickets**: `POST /v1/leases/:id/control` (`op: "issue"`) can mint short-lived HMAC-signed URL query tickets (`belljar_t1_<ticketId>_<mac>`) for headerless CDP drivers (`cdp_owner` or `cdp_observer`) only when the daemon's `publicOrigin` is loopback (`127.0.0.1`, `localhost`, or `::1`; non-loopback requests fail with `403 loopback_ticket_requires_loopback`). Only SHA-256 hashes are stored, and raw API keys (`belljar_sk_*`) in URLs are always rejected.
- **Screencast recordings (`/v1/leases/:id/live/recording`)**: `POST /start` and `POST /stop` require `full` capability; `GET` status and `GET /export` (streaming MP4 output with per-lease and per-node concurrency caps and duration bounds) require `read`.
- **Durable effects (`/v1/effects/:run` and `/v1/effects/:run/:key[/settle]`)**: a log of what each keyed action did (`prepare`, then `confirm`, `aborted_before_dispatch` or `settle`) that outlives the lease and the daemon. A row is on disk before its action is sent, in a database that all daemons of one user on one machine share, and has no automatic retention TTL. A router has no part in it: it refuses `x-belljar-effect-run` and `/v1/effects` with `501 durable_actions_unsupported_by_router`. Actions with only an `Idempotency-Key` work everywhere.
- **Calling off an operation (`DELETE /v1/leases/:id/ops/:attempt`)**: a client names each request in `x-belljar-attempt`. One that got no answer asks for it by that name: `{"begun": false}` means it had not begun and never will, also if it is still on its way. An operation whose caller hung up while it waited in the queue is left undone too. One that has begun runs to its end.
- **Repeated actions**: the session itself remembers the keys of its last 512 keyed `act` and `run` calls, for local, daemon and routed sessions alike. A repeat gets the first receipt with `idempotentReplay: true`; the same key with another action is refused (`idempotency_conflict`). For a durable action the log above decides instead.
- **Webhooks (`/v1/webhooks`, `/v1/webhooks/dlq`)**: principal-scoped subscriptions delivering HMAC-SHA256 signed payloads (`t=<unix>,v1=<hex>`) for `lease.created`, `lease.ended`, `lease.lost`, `handoff.paused`, `handoff.resumed`, and `recording.ready`, checked against actor egress origin/loopback rules. In split-owner mode every owner process delivers the events of its own session from one shared store. Without a durable control store, subscriptions and a bounded 100-entry dead-letter queue stay in memory; with `--control-db` (SQLite) or Postgres on `FleetRouter`, subscriptions, pending deliveries, dead letters, and graduated-read plans survive restarts (with optional AES-256-GCM encryption at rest for webhook secrets). In fleet deployments, `FleetRouter` owns the webhook `--control-db` so each lifecycle, handoff, and `recording.ready` event is emitted once with the session's lease ID (worker daemons do not share the router's webhook control store).
- **Upstream proxies, mid-session rotation, and corporate CA bundles (`POST /v1/leases/:id/proxy`, `--ca-bundle`)**: `HostEgressBroker` supports `http://`, `https://`, `socks5://` (host-resolved DNS-pinned IPv4/IPv6), and `socks5h://` (remote DNS over SOCKS5) upstreams, plus per-domain routing rules (`routes`: exact host, `*.domain` on dot boundaries, `*`, or `"direct"` bypass) and ordered failover. Callers with a `full` session grant and live `If-Match` generation can rotate a live lease's upstream exit (an explicit proxy, or `proxy: null` for direct) without restarting Chrome; non-public proxy hosts fail closed with `403 proxy_host_forbidden` unless the operator opts into loopback proxies, and validated proxy host IPs are pinned through to the broker dial to prevent DNS-rebinding TOCTOU. Explicit rotations enabling remote DNS (`socks5h://` or `allowUpstreamHostnameResolution: true`) are refused with `403 remote_proxy_dns_forbidden` unless the operator opts into `allowRemoteProxyDns` (since remote DNS relies on proxy-side egress filtering). `--ca-bundle <path>` / `caBundlePem` validates PEM roots at startup, adds them to `HostEgressBroker` and `POST /v1/fetch` TLS verification on top of system roots, seeds an isolated per-launch NSS DB (`<userDataDir>/.pki/nssdb`) on Linux when `certutil` is installed for full X.509 verification of leaf-only servers, and falls back to SPKI-pin matching on macOS/hosts without `certutil`.
- **Stateless remote fetch (`POST /v1/fetch`, `browser.fetch()`, MCP `browser_fetch`)**: no-browser HTTP fetch held to the same egress rules, proxies and metering as a browser session (with SSRF guards on every hop, redirect header stripping, optional BYO `EncryptedProfileStore` cookies via `loadAsync`, corporate CA bundle trust, and `egressMeteringStats`). `FleetRouter` round-robins `/v1/fetch` across healthy daemons and fails over transport/5xx errors on read-only (`GET`/`HEAD`) requests only: up to 3 daemons answer, no new attempt starts after 10 seconds, and when all fail the first answer is returned.
- **Confined Manifest V3 Chrome extensions (`/v1/extensions`, `extensionIds`, `belljar extension`)**: principal-scoped `.zip` archives stored in `ArtifactStore` (BYO S3/R2/MinIO or local dir) and validated both on upload and again before unpacking into per-lease `0700` temp directories (`checkExtension` enforces CRC-32, zip-slip/symlink/encryption/zip-bomb bounds, `manifest_version: 3`, and a hard permission/field blocklist refusing `proxy`, `debugger`, `nativeMessaging`, `vpnProvider`, `webRequestBlocking`, `privacy`, `management`, `update_url`, and unsafe CSP). Leases requesting extensions bypass the warm pool, launch single-use non-reusable Chrome with `--enable-unsafe-extension-debugging` (which stays reserved against caller `extraArgs` and omitted on default launches), and load validated bundles via CDP `Extensions.loadUnpacked({ enableInIncognito: true })` after the lease's egress policy is bound so extension traffic stays confined by `HostEgressBroker`. Raw CDP bridge clients remain blocked from calling `Extensions.*` (`extension_confinement_unavailable`), and `FirecrackerLeaseProvider` fails closed on `stagedExtensionDirs` (`extensions_unsupported_on_firecracker`).
- **Opt-in split-owner mode (`BELLJAR_SESSION_OWNERS=1`, `--owner-dir <runtimeDir>/o`)**: honored uniformly by the TS CLI, Python SDK, and Go SDK local daemon launchers, which also keep the shell's proxy (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and lowercase forms) out of the way between client and daemon. Each lease runs in a detached process of its own: a daemon with room for one session that listens on `127.0.0.1` and outlives the one that started it. The front passes requests and sockets on, and finds its owners again after a crash. The sessions keep running; clients whose connection went with the front connect again. `<runtimeDir>/o` holds one `<slot>.json` (where an owner listens) and `<slot>.log` per owner, and the SQLite files all of them share.

### Runtime layers: spending cap, semantic, and agent

- **Spending cap (`packages/runtime/src/model/budget.ts`)**: `SpendingCapLedger` enforces pre-call reserve/settle/cancel limits in exact integer micro-USD (`1 USD = 1,000,000 micro-USD`, accepting either `maxMicroUsd` or `maxCostUsd`) from explicit operator-supplied `ModelPricing`, throwing `BudgetExceededError` before over-cap model calls. Model calls currently execute caller-side (SDK/CLI/MCP); proxy egress byte accounting in `HostEgressBroker` (`maxBytes` and `estimatedTrafficCostUsd`) meters HTTP request/response headers and bodies, CONNECT tunnel payloads, and upstream proxy-CONNECT handshake framing.
- **Semantic layer (`packages/runtime/src/model/semantic.ts`)**: natural-language `act`, `observe`, and schema-validated `extract` built on quiet snapshots and typed executor receipts, emitting reproducible transcripts for model-free replay. Secret steps fail closed (`secret_not_authorized`) without explicit caller `authorizeSecrets` bindings, and MCP exposes no raw `secret` action parameter.
- **Agent runner (`packages/runtime/src/model/agent.ts`)**: bounded multi-step goal loop (`maxSteps`, action cache with drift policy, optional judge, follow-up turns, and human-handoff pause) metered through `SpendingCapLedger`.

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
L4  evals      -> contracts, engine, oracle, sdk
L5  cli        -> contracts, daemon, engine, evals, fleet, oracle, sdk
```

Rules:

- `bun run check:boundaries` mechanically enforces: zero runtime npm dependencies (workspace `@belljar/*` only in `packages/*/package.json`, none in root `package.json`), Bun-only lockfile hygiene (no `package-lock.json` or `yarn.lock`), zero cross-package `/src/` deep imports (including from `tests/`), declared-dependency `@belljar/*` specifiers across `packages/<pkg>/{src,test}`, zero L2 cross-sibling edges (`bridge`, `oracle`, `runtime`, `sandbox`), zero package-level and file-level import cycles across `packages/*/src/**`, zero `*.test.ts`/`*.spec.ts` files inside `packages/*/src/`, a hand-picked SDK entry point (no `export *` in `packages/sdk/src/index.ts`), quiet CDP (`Runtime.enable` restricted to the explicit policy/gateway/torture allowlist), type/lint suppression bans in `packages/*/src/**` (`@ts-ignore`, `@ts-nocheck`, `@ts-expect-error`, `biome-ignore`, `eslint-disable`, explicit `any`, or `process.exit()` outside CLI/daemon/router/bench entrypoints), and no hardcoded local home-directory paths in tracked files.
- Same-package unit tests live in `packages/<pkg>/test/` (importing only declared deps and `../src/`). Cross-package integration tests live in `tests/integration/` and import strictly through `@belljar/*` package entrypoints.
- The DAG in this file and `CONTRIBUTING.md` must match every `package.json`, and all relative markdown links and heading anchors across tracked `.md` files must resolve. Checked by `bun run check:docs`. `bun run check` runs the static checks and unit tests; `bun run check:ci` adds the Chrome-based gates.
- Router principal assertions live in `@belljar/contracts` (L0). Shared internal engine primitives live in `@belljar/engine/internal` (L1).

## Lease lifecycle

Source of truth: [packages/engine/src/lease.ts](../packages/engine/src/lease.ts).

| State       | Entered by                                                               | Allowed next           | Fails closed when                                                                                     |
| ----------- | ------------------------------------------------------------------------ | ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `allocated` | `acquire()`: a browser that waited, or room on the host for a new one    | `rebinding`, `revoked` | no room -> `capacity_refused` (with `retryAfterMs`); the browser does not start; deadline passes      |
| `rebinding` | egress policy, secrets and identity bound to the browser (generation +1) | `leased`, `revoked`    | the browser is not what it should be; deadline passes                                                 |
| `leased`    | readiness receipt issued, session attached                               | `revoked`              | stale generation, revoked grant, deadline                                                             |
| `revoked`   | `end()`, deadline, failed start, shutdown, host out of memory            | `reaped`               | the process does not exit: the lease keeps its place on the host, and it is tried again until it does |
| `reaped`    | process/VM confirmed gone, temp dirs removed                             | terminal               | n/a. `end()` is idempotent on a matching generation. Leaked PIDs fail tests, oracle, and bench.       |

## Daemon node lifecycle

Source of truth: [packages/daemon/src/leases.ts](../packages/daemon/src/leases.ts).

- `not_ready`: startup or degraded state (`/readyz` = `503`, `/livez` = `200`, new creates refused).
- `healthy`: accepting leases (`/readyz` = `200`, `/livez` = `200`).
- `draining`: reversible maintenance state entered via `POST /v1/admin/drain` (`/readyz` = `503`, `/livez` = `200`, refills stopped, existing leases and same-key replays still served during grace window).
- `shutting_down`: **terminal** state entered once drain finishes or on `SIGTERM` shutdown; cannot transition back to `healthy` or `draining`.

## Data lifetime

After a crash, session directories stay until the next Belljar process starts on that host. It removes the ones whose process is gone. The container image empties its own temporary directory each time it starts, so never share `/var/tmp/belljar` between containers and do not override `TMPDIR` there.

| Data                                            | Where it lives                                                                                   | Who can read it                                                                    | Lifetime                       | Destroyed by                                | Proving test                                                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Chrome user-data dir                            | `$TMPDIR/belljar-profile-*` (host) or guest tmpfs                                                | That lease's Chrome process only                                                   | Lease                          | `end()` -> `rmSync`                         | [pool.test.ts](../packages/engine/test/pool.test.ts)                                                                                |
| Uploads, downloads, video exports               | `$TMPDIR/belljar-files-*`, `belljar-downloads-*`, `belljar-export-*`                             | Session owner; CDP bridge confined to it                                           | Lease                          | `end()`                                     | [runtime.test.ts](../packages/runtime/test/runtime.test.ts), [gateway.test.ts](../packages/bridge/test/gateway.test.ts)             |
| Recordings                                      | `$TMPDIR/belljar-rec-*` until `exportRecording(dest)`                                            | Session owner                                                                      | Lease (unless exported)        | `end()`                                     | [recorder.test.ts](../packages/runtime/test/recorder.test.ts)                                                                       |
| Network / API receipts                          | Process memory (1,000-entry ring; evictions counted in `droppedReceipts`)                        | Session owner; sensitive query, fragment, and headers redacted                     | Session object                 | GC after `close()`                          | [egress.test.ts](../packages/engine/test/egress.test.ts), [runtime.test.ts](../packages/runtime/test/runtime.test.ts)               |
| Control / observer / live-view / handoff tokens | Raw token returned once; only SHA-256 hash stored                                                | Holder of raw token, within its single scope                                       | TTL <= lease deadline          | Revoke, expiry, or `end()`                  | [gateway.test.ts](../packages/bridge/test/gateway.test.ts), [live-view.test.ts](../packages/runtime/test/live-view.test.ts)         |
| Fleet create intents                            | SQLite `intents.sqlite` (`0600`, OS-kernel exclusive lock) or Postgres; also the placed sessions | Router replicas only; never holds an `owner.token`                                 | 24 h or longer, refusals 1 min | TTL compaction                              | [router.test.ts](../packages/fleet/test/router.test.ts)                                                                             |
| Encrypted profiles                              | `EncryptedProfileStore`: AES-256-GCM, AAD = `principalId\|profileId\|version\|allowedOrigins`    | Same `principalId`; origin binding applies when the caller passes `allowedOrigins` | TTL / `revoke()`               | `revoke()` (ciphertext wiped) or `delete()` | [profiles.test.ts](../packages/daemon/test/profiles.test.ts)                                                                        |
| Profile master keys                             | Caller-supplied 32-byte `Uint8Array`; never written by Belljar                                   | Caller                                                                             | Caller                         | Caller                                      | [profiles.test.ts](../packages/daemon/test/profiles.test.ts)                                                                        |
| Signed evidence receipts                        | Caller (Ed25519 key supplied by caller)                                                          | Anyone with public key                                                             | Caller                         | Caller                                      | [sdk.test.ts](../packages/sdk/test/sdk.test.ts)                                                                                     |
| Loopback CDP tickets                            | Daemon memory, SHA-256 hash only                                                                 | Holder on loopback origin within bound lease/grant                                 | Clamped TTL <= grant expiry    | Expiry, revoke, or `end()`                  | [daemon.test.ts](../packages/daemon/test/daemon.test.ts)                                                                            |
| Owner records                                   | `<runtimeDir>/o/<slot>.{json,log}` and shared SQLite files (`0600`, folder `0700`)               | Local OS user / daemon and owners                                                  | While the owner runs           | Owner exit                                  | [owners.test.ts](../packages/daemon/test/owners.test.ts)                                                                            |
| Durable effects                                 | `~/.belljar/effects/effects.sqlite` (`0600`), or in `BELLJAR_EFFECTS_DIR`                        | Same principal via `/v1/effects`                                                   | Persistent (no auto-TTL)       | Operator cleanup                            | [effects.test.ts](../packages/daemon/test/effects.test.ts)                                                                          |
| Host credentials / secrets                      | Loaded from `0600` files or env (never argv); Chrome receives a strict minimal env allowlist     | Host operator / service process                                                    | Host config                    | Operator rotation                           | [chrome-env-unit.test.ts](../packages/engine/test/chrome-env-unit.test.ts), [router.test.ts](../packages/fleet/test/router.test.ts) |

## Threat model summary

### Defended boundaries

1. **Untrusted page content -> Host network (SSRF)**: An empty egress policy (`{}`) fails closed (**deny all**) on every transport. Local Chrome and default Firecracker (`vsock_connect`) traffic exits through `HostEgressBroker`. Private, loopback, link-local, cloud metadata (`169.254.169.254`) and IPv4-mapped IPv6 targets are checked both syntactically and after DNS resolution, even with `allow: ["*"]` / `allowPublicInternet: true`. For HTTPS the broker enforces the `CONNECT` target (`host:port`) with DNS pinning; it does not see SNI, the `Host` header or paths inside TLS. Off-site redirects fail closed unless `followOffsiteRedirects: true`. For HTTPS this check runs in the browser, via CDP `Fetch`, not on the host. Opt-in `netns_tap` bypasses the broker and enforces policy in the kernel instead ([SANDBOX.md](SANDBOX.md#opt-in-per-vm-netns_tap-egress-native-http3-and-quic)).
2. **Secrets leaving for the wrong origin**: when secrets are registered, two scan points check outgoing requests for each secret's literal value and its URL-encoded, double-URL-encoded, base64 and base64url forms. Plain HTTP through `HostEgressBroker` is scanned on the host: the first 256 KiB of the body is buffered and scanned before the upstream connection opens, and the rest is scanned as it streams. HTTPS is opaque to the broker, so it is scanned in the browser: CDP `Fetch.requestPaused` pauses each request on the session's pages and child targets and scans the URL, headers and full body. Cross-origin iframes, shared workers and service workers attach paused (`waitForDebuggerOnStart`), get their own `Fetch` and socket rules, and only then run, so their first request is scanned too; dedicated workers' requests pause on their parent's `Fetch`. If a body can't be read (a file- or blob-backed upload, or a failed `Network.getRequestPostData`), the request is refused if any registered secret is not allowed at that origin. Secrets that are encrypted, compressed or split across requests are not detected; the allow-list is the real containment. In screenshots, `SecretCover` in the engine finds secrets in `DOMSnapshot` layout text and paints over them on the host ([limits](../SECURITY.md#secrets-in-pictures)).
3. **TLS trust**: Belljar does not modify Chrome's certificate verification by default. For `HostEgressBroker` and `fetchPage`, `caBundlePem` (`--ca-bundle`) appends corporate PEM roots to the system root store with full X.509 validation (including leaf-only server chains). For local Chrome, on Linux with `certutil` installed, Belljar seeds a per-launch NSS DB (`<userDataDir>/.pki/nssdb` via `HOME`) so Chrome validates corporate leaf-only chains with full X.509 checks (hostname, expiry, chain) without `--ignore-certificate-errors-spki-list`; on macOS or hosts without `certutil`, `caBundlePem` falls back to `--ignore-certificate-errors-spki-list` (which matches only SPKIs sent on the wire and requires OS keychain trust for leaf-only servers). The `spkiPins` policy field maps directly to `--ignore-certificate-errors-spki-list` for self-signed test origins. Firecracker guests never get `--ignore-certificate-errors-spki-list`, and `netns_tap` rejects `spkiPins`.
4. **External attachers -> Browser control plane**: The CDP endpoint and the live view of a local session bind exclusively to `127.0.0.1`, require SHA-256 verified scoped tokens compared with `timingSafeEqual`, re-check auth/lease state after every `await`, and terminate active streams/WebSockets immediately on revocation or lease end.
5. **Multi-host router <-> daemon transport**: `FleetRouter` refuses plaintext non-loopback `http://` node origins unless explicitly opted in, loads all secrets from files/env (never CLI argv), and supports router-to-daemon service token authentication with HMAC-signed `X-Belljar-Principal` assertions so client API keys never fan out to nodes.
6. **Cross-tenant data leakage**: Leases default to single-use browser processes (`process_single_use`) or microVMs (`microvm_single_use`). Remote in-daemon `/script` execution is disabled so untrusted tenant JS cannot OOM the daemon process; `session.script()` executes caller-side in the SDK.
7. **Main-world CDP detection**: Belljar never calls `Runtime.enable` on a page main world; DOM snapshots and actions run in `Page.createIsolatedWorld` with pristine DOM getters. The one exception is a `cdp_owner` grant that opts into `compatibility: "playwright"`, which lets the attached client enable `Runtime` itself.

### Non-goals

- Defeating Chrome renderer 0-days inside `LocalLeaseProvider`. Local leases are separate Chrome processes on one host and are **not a multi-tenant isolation boundary**. Use `FirecrackerLeaseProvider` on Linux `/dev/kvm` when tenants must not share a kernel.
- Solving or bypassing challenges or WAF blocks. `detectHandoff()` reports the block. `withHumanControl()` coordinates review on local and remote sessions. `openHandoffEndpoint()` remains local-only.
