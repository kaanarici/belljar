# Deployment and operations

Belljar runs the same router and daemon code in three setups: Local, Single router, and HA (Postgres).

## Setups

### Local

- `browse` (`bun packages/cli/src/cli.ts browse …`) starts a private daemon on `127.0.0.1` that shuts down when idle. The CLI enables loopback egress on that private daemon.
- `createBrowser()` in the SDK runs Chrome directly in your process (`LocalLeaseProvider`).
- Runtimes: Bun 1.4.4+ supports everything, including local `openCdpEndpoint()`. Node 24+ can use the bundled `packages/sdk/dist`: local `createBrowser()` without `openCdpEndpoint()`, remote `createBrowser({ endpoint, apiKey })`, and Playwright `connectOverCDP`. On Node 24, local sessions report `rawCdp` and `playwrightMode` as `{ supported: false, reason: "bun_runtime_required" }`.
- Platforms: Linux x86_64 with official Google Chrome is the primary platform, verified on every push and pull request by [GitHub Actions CI](../.github/workflows/ci.yml) and locally via `bun run check:ci`. macOS with local Chrome works for developer-local use. Firecracker/KVM (Linux x86_64 with `/dev/kvm`) stays experimental. [A workflow of its own](../.github/workflows/sandbox-kvm.yml) opens browsers in real microVMs whenever the sandbox, the engine, the daemon or their contracts change.
- Belljar is not on npm yet. Run scripts from inside the clone, or install the release tarballs (below) outside it.

To run a standalone daemon for local testing, give it a known key. Without one, the daemon generates a random key and never prints it, so every call returns `401`:

```bash
BELLJAR_API_KEY=dev-secret bun packages/cli/src/cli.ts daemon --host 127.0.0.1 --port 8790
BELLJAR_ENDPOINT=http://127.0.0.1:8790 BELLJAR_API_KEY=dev-secret bun hn.ts
```

Every client reads those two variables, so a script that ran on this machine runs on the server unchanged. A server reaches its own machine's services only with `--allow-loopback-egress`; without a server, naming them in `allow` is enough.

### Single router (SQLite, WireGuard, Caddy TLS)

- One `FleetRouter` on one host, with its create-intent ledger in a local SQLite file (mode `0600`).
- The router takes an exclusive lock on that file (`PRAGMA locking_mode = EXCLUSIVE`) at startup, and a second router on the same file stops with a message that says so. The kernel releases the lock when the process dies, so a crash leaves no stale lock file. Never put the SQLite WAL files on NFS or EFS.
- One `belljar-daemon` per browser host (bare metal or VM), reached over `https://` or a WireGuard mesh. The router refuses plaintext non-loopback `http://` node URLs unless you pass `--insecure-node-transport`.
- Caddy (or a cloud load balancer) terminates public TLS in front of the router. With Caddy, set `stream_close_delay 5m` on `reverse_proxy` so config reloads don't cut active CDP WebSockets.
- Client API keys stay on the router. Configure `--node-service-token-file` on the router and `--router-service-token-file` on every daemon. The router checks client keys at the edge, then calls daemons with its service token plus an HMAC-SHA256-signed `X-Belljar-Principal` header that each daemon verifies in constant time.

```bash
bun packages/cli/src/cli.ts router --host 127.0.0.1 --port 8780 \
  --nodes node-1=https://node1.internal:8790 \
  --intents-db /var/lib/belljar/intents.sqlite \
  --route-secret-file /etc/belljar/route-signing.key \
  --api-keys-file /etc/belljar/fleet-api-keys.txt \
  --capacity-key-file /etc/belljar/capacity.key \
  --node-service-token-file /etc/belljar/node-service.key \
  --admin-token-file /etc/belljar/admin.key
```

### HA (Postgres)

- Two or three stateless `FleetRouter` replicas share one PostgreSQL database (`--intent-store postgres` plus `--database-url-file` or `BELLJAR_FLEET_DATABASE_URL_FILE`). The adapter uses Bun's built-in `Bun.sql`, so there is no npm dependency.
- Every replica may take a create. The quota check and the `INSERT` for a new idempotency key run in one transaction behind an advisory lock, so of two routers one gets to place it and the other answers with the same lease.
- On boot the router creates its tables if they are missing. Until the database answers, `/readyz` is `503`.
- Every change to an intent names the version it was read at. A replica that was slow, or an intent that was deleted and made again, therefore cannot overwrite newer state.
- Each replica runs a reconciler (every `--reconcile-interval-ms`, default `15000`). It claims stale `pending` intents under its `--router-id` and closes them: `refused` if no lease was bound, `lost` if one was (the daemon's lease deadline cleans those up).
- All replicas need the same route signing keyring (`--route-secret-file` or `BELLJAR_FLEET_ROUTE_SECRET`) and the same node list. The store never holds an `owner.token`.

```bash
bun packages/cli/src/cli.ts router --host 0.0.0.0 --port 8780 \
  --nodes node-1=https://node1.internal:8790,node-2=https://node2.internal:8790 \
  --intent-store postgres \
  --database-url-file /etc/belljar/database.url \
  --route-secret-file /etc/belljar/route-signing.key \
  --api-keys-file /etc/belljar/fleet-api-keys.txt \
  --capacity-key-file /etc/belljar/capacity.key \
  --node-service-token-file /etc/belljar/node-service.key \
  --admin-token-file /etc/belljar/admin.key
```

#### Intent quotas

`POST /v1/leases` requires an `Idempotency-Key`, and every create stores an intent that is kept for at least 24 hours. The caps therefore limit creates per rolling day. A create that was refused for lack of room does not count and is forgotten after a minute. When a cap is hit, the router answers `429 operation_busy`.

- `--max-intents-per-tenant` / `BELLJAR_FLEET_MAX_INTENTS_PER_TENANT`: default `10000` per tenant.
- `--max-intents` / `BELLJAR_FLEET_MAX_INTENTS`: default `100000` across the fleet.
- `0` means unlimited. Size both to your expected daily sessions.

When PostgreSQL stops, freezes or refuses connections, routers answer creates and `/readyz` with a retryable `503` within about 3 seconds. Existing leases keep working, because route handles need no database. Routers reconnect without a restart, and retrying a create with the same `Idempotency-Key` returns the original lease.

Each lease has one `lease.created` and at most one terminal event (`lease.ended` or `lease.lost`) in the audit log, whichever replica reports it. The daemon decides when a lease is over and why. Routers ask it every 2 seconds (`POST /v1/lease-ends`) about the leases it has not said are over, so a lease that expires, crashes or ends while a router is down is reported too. A lease on a daemon that never comes back gets its terminal event only once another daemon answers at that address, or once someone asks for the lease after its daemon was removed from `--nodes`. An event names the lease by its lease ID, the same one that receipts carry; `/v1/leases/<leaseId>` works as well as the handle, but needs the database. Webhooks are at least once: replicas can send the same event again with the same `deliveryId`, so receivers must deduplicate on it.

`scripts/self-host/storm.ts` checks this and more, on Linux with Docker: agents send forms through two routers on one PostgreSQL 16 and three daemons with Chrome, while routers, daemons, browsers and clients are killed, the database is stopped, a daemon freezes and connections are cut. No form may arrive twice, nobody may be told something untrue, every lease must end in the audit log once, and nothing may be left behind. `--seed` repeats the order of the faults.

On Postgres, every create takes one fleet-wide advisory lock and counts rows under it. That is fine at the default caps; measure before raising them by orders of magnitude.

## Health and admin endpoints

Both `belljar-daemon` and `belljar-router` expose:

| Endpoint               | Auth                         | Behaviour                                                                                                                                                                                                                                                                             |
| ---------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /livez`           | Unauthenticated              | `200` while the process event loop is alive (remains `200` while draining)                                                                                                                                                                                                            |
| `GET /readyz`          | Unauthenticated              | Daemon: `200` only when `healthy` and accepting new leases; `503` when `not_ready`, `draining`, or `shutting_down`. Router: see below                                                                                                                                                 |
| `GET /metrics`         | Unauthenticated              | Prometheus exposition format (`text/plain; version=0.0.4`): lifecycle state, active/reaping/reap_failed leases, creates/replays/refusals, and on a daemon why it would refuse, memory, processor pressure and evictions, egress bytes, active/total WS connections and closes by code |
| `GET /v1/health`       | Unauthenticated              | Health JSON (`{ state }`: `accepting` = `200`, otherwise `503`)                                                                                                                                                                                                                       |
| `GET /v1/capacity`     | Capacity bearer token        | Daemon-only: sessions running and the most there is room for now, why the next one would be refused (`refusing`) and the numbers behind it, `lifecycleState` and `outstandingWork`. The same token asks `POST /v1/lease-ends` which of up to 1,000 `leaseIds` are over                |
| `POST /v1/admin/drain` | Dedicated admin bearer token | Moves the service to `draining` (idempotent): `/readyz` returns `503`, new creates get `429 host_draining`, and the daemon drains within `?graceMs=<ms>`. Returns `403 admin_drain_disabled` when no admin token is configured. Capacity tokens are never accepted                    |

`/livez`, `/readyz`, `/metrics` and `/v1/health` need no auth. Keep them on a private network or behind your load balancer's health-check path. On a Postgres-backed router, `/metrics` and the health endpoints query the intent store on every request.

A router says three things apart:

- `/readyz`: it can reach its database and at least one daemon. Without an answer from any daemon for 6 seconds it is `503 no_node_reached`. It stays ready while daemons are full or draining, because their sessions still need it.
- `/v1/health`: `accepting` only while a daemon takes new sessions.
- `/metrics`: `belljar_router_nodes{state="reachable"|"accepting"}` and `belljar_router_free_slots`, the room daemons last reported.

A daemon keeps the last 4,096 creates of each tenant until 24 hours after the session ended, so that a retry gets the same lease. Past that the oldest ended leases make room. Refusals do not count and are kept for a minute.

`/readyz` does not launch Chrome. Run `bun run doctor` on each host (or in each image) before sending traffic.

## How many sessions a daemon takes

A daemon asks the machine, not a fixed count, and so does `createBrowser()` in your own program: there `maxConcurrent` is the most there can be, `admission: false` leaves the machine out of it (then 8, or `maxConcurrent`), and `open({ waitMs })` waits for room. Under Node on a Mac the machine cannot be asked, and it is always so. There, too, the first eight count as light ones (256 MiB each) until they show otherwise. A session gets in when all of this holds:

- **Memory:** what is free, less a reserve (a tenth of the memory, at least 512 MiB) and less what the sessions here are still expected to grow by, is enough for one more. A session that has run for 5 seconds is expected to need what it needed at most so far. A new one is expected to need what nine out of ten sessions here stay below; as long as more are new than have shown their size, it counts with 1,200 MiB. The first session only has to fit: 256 MiB besides half of the reserve.
- **Processors:** work waited for a processor in less than half of the last two seconds. The first eight, or one for each core where that is more, are always let in. Beyond that, only half as many as there are cores (at least two) may come every two seconds, so that how busy they are shows before more follow.

Browsers start a few at a time (half as many as there are cores, at least two). A session whose browser has to wait for its turn says so in its status (`startsInMs`), and in its readiness receipt afterwards (`phases.queueMs`).

While sessions keep coming (two came within a minute), the daemon keeps one browser started for the next one, and two when three came within 10 seconds, but never more than two in all. Outside of such a rush it starts that one when the session that has just come is over or a second old, so as not to slow it down. It is used once, by one session, like any other. Such a browser takes about 130 MiB, and there is none while a session waits for its turn, while the processors are more than a fifth under pressure, or without memory to spare. It ends a minute after the last session came, and at once when a session needs its memory. `--warm-pool` sets a fixed number instead, which is kept whatever the machine is doing.

Everybody else gets `429 capacity_refused` with `Retry-After`. The reason is also what `/v1/capacity` (`refusing`) and `/metrics` (`belljar_daemon_refusing`) show:

| Reason                     | Means                                                     | What helps                     |
| -------------------------- | --------------------------------------------------------- | ------------------------------ |
| `host_memory_ceiling`      | Not enough memory for one more (see `memory`)             | More memory, or another daemon |
| `host_cpu_ceiling`         | Sessions already wait for a processor (see `cpuPressure`) | More cores, or another daemon  |
| `too_many_starting`        | Many have just come                                       | Waiting: up to two seconds     |
| `max_active_slots_reached` | `--max-concurrent` sessions are running                   | A higher limit                 |

A page can still grow to any size after its session was let in. When less than half of the reserve is left, or one that has grown beyond 1,200 MiB would leave nothing within a second, the daemon ends the largest session of the customer (API key principal or router tenant) whose sessions use the most in total, and the next one if that was not enough. So nobody loses a session while another customer uses more, in however many small ones. In the second case it is one that is that large and goes on growing. Its caller gets `410 lease_expired` with `host_memory_exhausted` (in your own program a `SessionClosedError` with that `reason`), webhooks get `lease.lost`, and `belljar_daemon_evictions_total` counts it. Pages that take gigabytes within a second or two can be faster than that. Then the kernel ends one of their processes.

Free memory is `MemAvailable` on Linux, or what is left of the tightest cgroup v2 limit around the daemon: `docker run --memory` and systemd's `MemoryMax=` and `MemoryHigh=` count, cgroup v1 limits do not. Processor pressure comes from the kernel's pressure figures (PSI), and where there are none, from how busy the processors are. On macOS memory is what the kernel's own low-memory handling goes by, and processors count by how busy they are. Firecracker machines count with all of `--fc-mem-mib`, as they never give memory back.

With `--owner-dir` the daemon in front decides for all its sessions. One that it ends for want of memory hears `grant_revoked` there instead.

## Release tarballs

`bun run pack:release` builds `dist-release/` (gitignored) with two tarballs and `SHA256SUMS.txt`. Each staged `package.json` carries `belljarCommit` (the git commit SHA, suffixed `-dirty` for an uncommitted tree) and `SHA256SUMS.txt` starts with a `# belljar <version> commit <sha>` comment, so every build names its source. Packing the same commit twice gives identical bytes.

- `belljar-sdk-<version>.tgz`: `@belljar/sdk`, bundled ESM and self-contained `.d.ts`. Runs on Node 24+ and Bun 1.4.4+.
- `belljar-cli-<version>.tgz`: the `belljar` bin with a bundled CLI, daemon and `skills/belljar/SKILL.md`. Runs on Bun 1.4.4+.

Neither is on npm yet. On the machine with the clone, `bun run add-to <your project>` packs the SDK and adds it in one go. Elsewhere, copy them to any machine and install them into your own project, also offline, as they need nothing from npm:

```bash
sha256sum -c SHA256SUMS.txt
bun add ./belljar-sdk-0.1.0.tgz ./belljar-cli-0.1.0.tgz   # or: npm install ./belljar-*.tgz
bunx belljar doctor
```

The `belljar` program needs Bun on `PATH`, also under `npx`. Remove them with `bun remove belljar @belljar/sdk` after `belljar daemon stop`.

## Build pairing and rollback

- Run the CLI, SDK, daemon and router from one build. Match them by a clean `belljarCommit` (no `-dirty` suffix) from each staged `package.json` or the `SHA256SUMS.txt` header; a matching version number alone is not enough.
- Drain before replacing a daemon or router: `POST /v1/admin/drain?graceMs=<ms>`, wait until active leases reach zero, then stop the process. Replacing a host with live leases cuts those sessions off. A session can last 24 hours (less with a key's `maxTtlMs`), and a daemon ends whatever is still open once half of `graceMs` has passed, so `graceMs=172800000` lets even the longest one finish. With `--owner-dir` it ends them at once.
- Roll back as a unit. Revert callers (CLI, SDK, MCP clients) together with the daemon and router, and restore the SQLite intent file or Postgres intent table from the same point, so no store holds rows written by a newer build.
- `capabilities()` reports what one session can do on this build. It does not negotiate versions, so never use it to decide whether a mixed-version client and server will interoperate on the wire.

## Packaging (`deploy/`)

The deploy pack runs Bun 1.4.4 on the TypeScript sources. No compiled binaries are published.

- `deploy/Dockerfile`: multi-stage `oven/bun:1.4.4-slim` build and `debian:bookworm-slim` runtime, non-root `belljar` user, `/readyz` healthcheck on `BELLJAR_DAEMON_PORT`. It installs Google Chrome Stable from Google's APT repository **when you build the image**, on amd64 and arm64. Don't publish images that contain Google Chrome ([THIRD_PARTY.md](../THIRD_PARTY.md)). Set `BELLJAR_API_KEY` (or `BELLJAR_API_KEY_FILE`) and run with `--init --shm-size=1g --cap-add=SYS_ADMIN` (or a Chrome seccomp profile) so Chromium's namespace sandbox runs without `--no-sandbox`.
- **Crash-surviving session owners (opt-in, single-host only):** Pass `--owner-dir <dir>` (or `BELLJAR_SESSION_OWNERS=1` for `belljar browse`) to isolate each lease in its own owner process so active tabs and cookies survive a daemon front restart. Like Docker's `live-restore`, Browserbase's `keepAlive`, and Browserless's `processKeepAlive`, this is opt-in by default and is refused in fleet mode (`fleet_owners_unsupported`). Clients whose connection goes with the front, such as an open CDP socket or live view, have to connect again.
- `deploy/systemd/belljar-daemon.service`: hardened systemd unit for `belljar-daemon` reading `0600` credential files from `/etc/belljar/`.
- `deploy/systemd/belljar-router.service`: hardened systemd unit for `belljar-router` reading `0600` credential files and its SQLite intent file.
- `deploy/install.sh`: single-command Ubuntu 24.04 systemd bootstrap creating `/etc/belljar` (`0700`), `/var/lib/belljar` (`0700`), generating `0600` secret files, and enabling the units.

```bash
sudo bash deploy/install.sh
# Or install a single role:
sudo BELLJAR_INSTALL_ROLE=daemon bash deploy/install.sh
sudo BELLJAR_INSTALL_ROLE=router bash deploy/install.sh
```

`install.sh` finds Bun (`BELLJAR_BUN_BIN`, then `PATH`, `~/.bun/bin`, `/usr/local/bin`, `/usr/bin`) and writes that absolute path into both units. The units set `ProtectHome=yes`, so a Bun under `/root` or `/home` is unreachable at runtime: install it to `/usr/local/bin/bun`.

**Files under `/etc/belljar`** (all `0600`, owned by `belljar`). Use these names everywhere, including in your own `--*-file` flags:

| File                 | Used by           | Flag or env                                                                  | Created by                          |
| -------------------- | ----------------- | ---------------------------------------------------------------------------- | ----------------------------------- |
| `daemon-api.key`     | daemon            | `--api-key-file`                                                             | `install.sh`                        |
| `capacity.key`       | daemon, router    | `--capacity-key-file`                                                        | `install.sh`                        |
| `node-service.key`   | daemon, router    | `--router-service-token-file` (daemon), `--node-service-token-file` (router) | `install.sh`                        |
| `admin.key`          | daemon, router    | `--admin-token-file`                                                         | `install.sh`                        |
| `route-signing.key`  | router            | `--route-secret-file`                                                        | `install.sh`                        |
| `fleet-api-keys.txt` | router            | `--api-keys-file` (`tenantId:keyId:rawKey` per line)                         | `install.sh` (one `default` tenant) |
| `daemon.env`         | daemon unit       | `EnvironmentFile=` (`BELLJAR_DAEMON_*`)                                      | `install.sh`                        |
| `router.env`         | router unit       | `EnvironmentFile=` (`BELLJAR_FLEET_NODES`, `BELLJAR_FLEET_*`)                | `install.sh`                        |
| `database.url`       | router (Postgres) | `--database-url-file` / `BELLJAR_FLEET_DATABASE_URL_FILE`                    | you                                 |

**Isolation.** The default units run the daemon and the router as the same `belljar` user, sharing `/etc/belljar`, and the daemon uses the local Chrome backend. A Chrome escape on that host would reach the route-signing key, the node service token and every tenant key. For untrusted multi-tenant traffic, run routers and daemons on separate hosts or users, and use the Firecracker backend.

**Chrome is bring-your-own** on bare hosts ([THIRD_PARTY.md](../THIRD_PARTY.md)). Install Google Chrome Stable at a standard path or point `BELLJAR_CHROME_PATH` at it.

## Saved logins

`open({ profile: "acct" })` starts a session with the login saved under that name, and `saveProfile()` saves it, in every client, in the shell (`--profile acct`, `belljar browse save-profile`) and over MCP. A name that nothing was saved under yet opens an empty session that says so (`isNew`). Each login is encrypted with AES-256-GCM and tied to the API key's principal and the origins it is for.

- **One machine** needs no setup. The SDK, the shell, MCP and the daemon share them in `~/.belljar/profiles`, with the key beside them in `master.key`. Both are created by the first save and readable only by your user; opening a login never creates either. Anyone who can read both can use the logins, so keep the key on another disk, in a mounted secret or in `BELLJAR_PROFILE_KEY` (hex or base64) if that matters. With that variable no key file is written. `belljar profile import` and `belljar fetch --profile` use the same folder.
- **A folder or key you choose** (`--profile-dir`, `--profile-key-file`) must be there already; Belljar doesn't create it. If it is missing, its disk is probably not mounted, and a login saved in its place would vanish once it is. Point `--profile-dir` at a folder on the disk, not at the mount point itself, which is still there when the disk isn't. For logins on such a disk use this flag and not `BELLJAR_HOME`, whose folders are created when missing. Make a key with `(umask 077; openssl rand -hex 32 > /path/to/key)`.
- **Several nodes behind a router** must share one `--profile-dir` and one key. Otherwise each node keeps its own: a session on another node starts empty, or with an older login saved there.
- **Tenants of a router** each have their own logins. The router won't start with a tenant named `local-user`, because that is the name a node saves its operator's own logins under. If you set `BELLJAR_DAEMON_PRINCIPAL` on a node, a tenant with that name shares them.
- **In a container** put the folder and the key on a volume, or the logins go with the container.

**What "saved" means.** Each save and each open uses the key and the folder as they are on disk at that moment, also in a server that has been running for weeks. A login is only reported as saved once it has been read back from the disk and opened with that key. So a server restarted with the same settings opens it. With `--owner-dir` a session can outlive its server; if the next one has another folder, key file or `BELLJAR_DAEMON_PRINCIPAL`, that session's saves are refused.

**What is refused.** Belljar can't tell whether a site has signed you in, only whether there is anything to keep. A save with no cookies and no storage is refused, and so is one without cookies over a login that has some; to give a login up, remove its file or use another name. `allowed_origins` takes full addresses, such as `https://example.com` or `http://127.0.0.1:8080`, because cookies are looked up by them.

**Keep a copy of the key.** Without it nobody can open the logins. A new key is made only for a folder that holds none, and a login that doesn't open is never replaced. When something is wrong with the folder, the key or a login, saving and opening give the same reason. A full or read-only disk only stops saving. The daemon prints the file it is about (with `--owner-dir`, only the request gets the reason):

| Reason                     | What it means                                                                                     | What to do                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `profile_folder_missing`   | The folder you chose isn't there                                                                  | Mount its disk, or create it if it is new                            |
| `profile_key_missing`      | The folder holds logins but the key file isn't there, or a key file you chose isn't               | Mount its disk or restore the key                                    |
| `profile_key_damaged`      | The key file isn't a key                                                                          | Restore it from a copy                                               |
| `profile_key_wrong`        | None of the logins in the folder opens with this key: it isn't their key, or they are all damaged | Restore the right key or the logins, or start over in another folder |
| `profile_login_damaged`    | This login's file can't be read, or doesn't open though others do                                 | Restore the file, or remove it and save the login again              |
| `profile_storage_failed`   | The disk is full, read-only or not accessible                                                     | Read the daemon's message                                            |
| `profile_version_conflict` | The login changed since the version in `expected_version`, or while this save was under way       | Open it again, or save without `expected_version`                    |
| `profile_other_server`     | The session was opened by a server with another folder, key file or principal                     | Open a new session                                                   |
| `profile_empty`            | There are no cookies and no storage to keep, or no cookies while the login saved before has some  | Sign in first, and check `allowed_origins`                           |
| `profile_no_page`          | The session isn't on a website yet                                                                | Open the site and sign in first                                      |
| `profile_invalid_origin`   | An allowed origin isn't a full `http` or `https` address                                          | Write it as `https://example.com`                                    |

## CLI flags and environment variables

**Secret precedence.** For both daemon and router, `--*-file` flags win, then `BELLJAR_*_FILE` variables, then inline `BELLJAR_*` variables. The shipped systemd units rely on this order.

### Daemon (`cli.ts daemon` / `packages/daemon/src/main.ts`)

| CLI Flag                                 | Env Var                                                                            | Default          | Description                                                                                                                                                                                                                                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--host`                                 | `BELLJAR_DAEMON_HOST`                                                              | `127.0.0.1`      | Bind host                                                                                                                                                                                                                                                                                   |
| `--port`                                 | `BELLJAR_DAEMON_PORT`                                                              | `8790`           | Bind port (`0` for ephemeral)                                                                                                                                                                                                                                                               |
| `--backend`                              | `BELLJAR_DAEMON_BACKEND`                                                           | `local`          | `local` or `firecracker`                                                                                                                                                                                                                                                                    |
| `--node-id`                              | `BELLJAR_DAEMON_NODE_ID`                                                           | generated        | Stable node identifier                                                                                                                                                                                                                                                                      |
| `--journal-db`                           | `BELLJAR_DAEMON_JOURNAL_DB`                                                        | `:memory:`       | SQLite lease journal path (`0600`)                                                                                                                                                                                                                                                          |
| `--locator-file`                         | n/a                                                                                | n/a              | Atomic `0600` JSON locator file written on listen                                                                                                                                                                                                                                           |
| `--api-key-file`                         | `BELLJAR_API_KEY_FILE` / `BELLJAR_API_KEY`                                         | required         | Direct single-daemon client API key. Without one, a daemon on a TTY (or with `--ephemeral-dev-key`) prints a per-boot dev key to stderr, a non-TTY daemon exits `1`, and a router-fronted daemon (router service token set) keeps a hidden random key so direct access stays off            |
| `--ephemeral-dev-key`                    | `BELLJAR_DAEMON_EPHEMERAL_DEV_KEY=1`                                               | on a TTY only    | Generate a per-boot dev API key and print it to stderr when no API key is configured. Dev only; the key changes every boot                                                                                                                                                                  |
| `--capacity-key-file`                    | `BELLJAR_DAEMON_CAPACITY_KEY_FILE` / `BELLJAR_DAEMON_CAPACITY_KEY`                 | generated        | Read-only bearer key for `/v1/capacity` and `/v1/lease-ends` (never authorizes `/v1/admin/drain`)                                                                                                                                                                                           |
| `--router-service-token-file`            | `BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN_FILE` / `BELLJAR_DAEMON_ROUTER_SERVICE_TOKEN` | n/a              | Router-to-daemon service token verifying `X-Belljar-Principal`                                                                                                                                                                                                                              |
| `--admin-token-file`                     | `BELLJAR_DAEMON_ADMIN_TOKEN_FILE` / `BELLJAR_DAEMON_ADMIN_TOKEN`                   | n/a              | Dedicated bearer token required for `POST /v1/admin/drain` (`403 admin_drain_disabled` if unset)                                                                                                                                                                                            |
| n/a                                      | `BELLJAR_DAEMON_PRINCIPAL`                                                         | `local-user`     | Principal ID bound to default direct API key                                                                                                                                                                                                                                                |
| `--max-concurrent`                       | `BELLJAR_DAEMON_MAX_CONCURRENT`                                                    | n/a              | Most sessions at once. Without it, [as many as the machine has room for](#how-many-sessions-a-daemon-takes)                                                                                                                                                                                 |
| `--max-memory-mib`                       | `BELLJAR_DAEMON_MAX_MEMORY_MIB`                                                    | n/a              | Most memory all sessions together may use, where that is less than the machine or container has. `0` looks at neither memory nor processors and leaves it to `--max-concurrent` (then `8`)                                                                                                  |
| `--warm-pool`                            | `BELLJAR_DAEMON_WARM_POOL`                                                         | on demand        | Chrome browsers kept started for the next session: a fixed number, or by default one or two while sessions keep coming                                                                                                                                                                      |
| `--profile-dir`                          | `BELLJAR_PROFILE_DIR`                                                              | see description  | Encrypted [saved logins](#saved-logins). Default `~/.belljar/profiles`, created when needed; another folder must exist. Nodes behind one router must share it                                                                                                                               |
| `--profile-key-file`                     | `BELLJAR_PROFILE_KEY_FILE`                                                         | see description  | 32-byte key for saved logins; must exist. Default: the key in `BELLJAR_PROFILE_KEY`, or `<profile-dir>/master.key`, created `0600` by the first save in a folder without logins                                                                                                             |
| `--allow-loopback-egress`                | `BELLJAR_DAEMON_ALLOW_LOOPBACK_EGRESS=1`                                           | `false`          | Let leases on the direct API key request `allowLoopbackOrigins` (services on the daemon host). Off even when bound to `127.0.0.1`, because a router or reverse proxy in front makes the bind address meaningless. Router-forwarded tenants never get it. Never enable on multi-tenant hosts |
| `--async-reap`                           | `BELLJAR_DAEMON_ASYNC_REAP`                                                        | `false`          | Return `200 { ok: true, reaping: true }` after synchronous revocation while reaping in background                                                                                                                                                                                           |
| `--idle-shutdown-ms`                     | n/a                                                                                | n/a              | Exit cleanly after idle timeout with 0 active leases                                                                                                                                                                                                                                        |
| `--fc-kernel`                            | `BELLJAR_FC_KERNEL`                                                                | n/a              | Firecracker kernel image path (must match signed manifest)                                                                                                                                                                                                                                  |
| `--fc-rootfs`                            | `BELLJAR_FC_ROOTFS`                                                                | n/a              | Firecracker ext4 rootfs path (must match signed manifest)                                                                                                                                                                                                                                   |
| `--fc-manifest`                          | `BELLJAR_FC_MANIFEST`                                                              | n/a              | Ed25519-signed `CohortManifest` JSON path                                                                                                                                                                                                                                                   |
| `--fc-manifest-key`                      | `BELLJAR_FC_MANIFEST_KEY`                                                          | n/a              | Ed25519 public key PEM path or inline PEM                                                                                                                                                                                                                                                   |
| `--fc-binary`                            | `BELLJAR_FC_BINARY`                                                                | `firecracker`    | Path to Firecracker VMM binary                                                                                                                                                                                                                                                              |
| `--fc-warm-pool`                         | `BELLJAR_FC_WARM_POOL`                                                             | `--warm-pool`    | Firecracker warm microVM pool size                                                                                                                                                                                                                                                          |
| `--fc-vcpu`                              | `BELLJAR_FC_VCPU`                                                                  | `2`              | MicroVM vCPU count (`1..32`)                                                                                                                                                                                                                                                                |
| `--fc-mem-mib`                           | `BELLJAR_FC_MEM_MIB`                                                               | `2048`           | MicroVM memory MiB (`>= 768`)                                                                                                                                                                                                                                                               |
| `--fc-xvfb`                              | `BELLJAR_FC_XVFB`                                                                  | `false`          | Run Chrome under guest Xvfb                                                                                                                                                                                                                                                                 |
| `--fc-lavapipe`                          | `BELLJAR_FC_LAVAPIPE`                                                              | `false`          | Enable Mesa Lavapipe software Vulkan/WebGL                                                                                                                                                                                                                                                  |
| `--fc-prewarm-cache`                     | `BELLJAR_FC_PREWARM_CACHE`                                                         | `false`          | Prewarm host page cache for kernel and rootfs                                                                                                                                                                                                                                               |
| `--fc-warm-chrome`                       | `BELLJAR_FC_WARM_CHROME`                                                           | `fcWarmPool > 0` | Pre-launch sealed Chrome inside warm microVMs                                                                                                                                                                                                                                               |
| `--fc-egress-transport`                  | `BELLJAR_FC_EGRESS_TRANSPORT`                                                      | `vsock_connect`  | Firecracker guest egress transport: `vsock_connect` (0 NICs, host broker) or `netns_tap` (1 TAP per VM, native HTTP/3)                                                                                                                                                                      |
| `--fc-netns-allow-ip-only-domain-policy` | `BELLJAR_FC_NETNS_ALLOW_IP_ONLY_DOMAIN_POLICY`                                     | `false`          | Opt in to IP-only domain matching on `netns_tap` (required when binding `allowedHosts` or `allowedOrigins`)                                                                                                                                                                                 |

**Capabilities.** Every API key and session carries a capability ceiling: `read`, `interact` or `full`. Issuing a `cdp_owner` control grant requires `full`, the same level that permits `eval` ops, because raw CDP can run arbitrary script.

**Egress policy and metering.** An empty egress policy (`{}`) denies everything on every transport: local Chrome, Firecracker `vsock_connect`, and Firecracker `netns_tap`. Each session retains up to `1,000` network receipts in a bounded ring buffer; evicted receipts are counted in the metering stats as `droppedReceipts`.

### Router (`cli.ts router` / `packages/fleet/src/main.ts`)

Raw secret flags (`--route-secret`, `--api-keys`, `--capacity-key`, `--node-service-token`, `--admin-token`, `--database-url`) are rejected so secrets never show up in `ps`. Load secrets from `--*-file` (`0600`) or `BELLJAR_FLEET_*` variables.

| CLI Flag                    | Env Var                                                                      | Default                                                       | Description                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `--host`                    | `BELLJAR_FLEET_HOST`                                                         | `127.0.0.1`                                                   | Bind host                                                                                                 |
| `--port`                    | `BELLJAR_FLEET_PORT`                                                         | `8780`                                                        | Bind port                                                                                                 |
| `--nodes`                   | `BELLJAR_FLEET_NODES`                                                        | required                                                      | Comma-separated `nodeId=https://host:port` (or loopback `http://`) list                                   |
| `--intent-store`            | `BELLJAR_FLEET_INTENT_STORE`                                                 | `sqlite` (or `postgres` if DB URL set without `--intents-db`) | Intent ledger backend: `sqlite` (single-router) or `postgres` (multi-router HA via native `Bun.sql`)      |
| `--intents-db`              | `BELLJAR_FLEET_INTENTS_DB`                                                   | required for `sqlite`                                         | Path to single-writer SQLite file (e.g. `/var/lib/belljar/intents.sqlite`)                                |
| `--database-url-file`       | `BELLJAR_FLEET_DATABASE_URL_FILE` / `BELLJAR_FLEET_DATABASE_URL`             | required for `postgres`                                       | PostgreSQL connection URI (`postgres://...` / `postgresql://...`) loaded from `0600` file or env          |
| `--router-id`               | `BELLJAR_FLEET_ROUTER_ID`                                                    | `<hostname>:<pid>:<hex>`                                      | Name of this replica in the audit log                                                                     |
| `--reconcile-interval-ms`   | `BELLJAR_FLEET_RECONCILE_INTERVAL_MS`                                        | `15000` (postgres) / `0` (sqlite)                             | Periodic stale-pending reconciler interval in ms (`0` disables periodic reconciliation)                   |
| `--route-secret-file`       | `BELLJAR_FLEET_ROUTE_SECRET_FILE` / `BELLJAR_FLEET_ROUTE_SECRET`             | required                                                      | HMAC route signing secret (>= 32 bytes)                                                                   |
| `--api-keys-file`           | `BELLJAR_FLEET_API_KEYS_FILE` / `BELLJAR_FLEET_API_KEYS`                     | required                                                      | Client ingress API keys (`tenantId:keyId:rawKey`, comma/newline separated)                                |
| `--capacity-key-file`       | `BELLJAR_FLEET_CAPACITY_KEY_FILE` / `BELLJAR_FLEET_CAPACITY_KEY`             | n/a                                                           | Bearer key used to poll daemon `/v1/capacity` and `/v1/lease-ends`                                        |
| `--node-service-token-file` | `BELLJAR_FLEET_NODE_SERVICE_TOKEN_FILE` / `BELLJAR_FLEET_NODE_SERVICE_TOKEN` | n/a                                                           | Service token used for router-to-daemon `X-Belljar-Principal` auth                                        |
| `--admin-token-file`        | `BELLJAR_FLEET_ADMIN_TOKEN_FILE` / `BELLJAR_FLEET_ADMIN_TOKEN`               | n/a                                                           | Dedicated bearer token required for router `POST /v1/admin/drain` (`403 admin_drain_disabled` if unset)   |
| `--max-intents`             | `BELLJAR_FLEET_MAX_INTENTS`                                                  | `100000`                                                      | Max retained create intents fleet-wide (`0` = unlimited, [Intent quotas](#intent-quotas))                 |
| `--max-intents-per-tenant`  | `BELLJAR_FLEET_MAX_INTENTS_PER_TENANT`                                       | `10000`                                                       | Max retained create intents per tenant; each is kept >= 24h, so this caps daily creates (`0` = unlimited) |
| `--allow-ephemeral-intents` | `BELLJAR_FLEET_ALLOW_EPHEMERAL_INTENTS`                                      | `false`                                                       | Dev/test only: allow `:memory:` SQLite intent store                                                       |
| `--allow-ephemeral-secret`  | `BELLJAR_FLEET_ALLOW_EPHEMERAL_SECRET`                                       | `false`                                                       | Dev/test only: generate random route secret                                                               |
| `--insecure-node-transport` | `BELLJAR_FLEET_INSECURE_NODE_TRANSPORT`                                      | `false`                                                       | Explicit opt-in to permit plaintext non-loopback `http://` nodes                                          |

### Engine, CLI and sandbox

| Env Var                                                                                                                                                                                                                                                  | Surface                    | Description                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------- |
| `BELLJAR_CHROME_PATH`                                                                                                                                                                                                                                    | `engine`, `cli`, `sandbox` | Override Google Chrome binary path                                          |
| `BELLJAR_ENDPOINT`                                                                                                                                                                                                                                       | `cli` (`browse`)           | Remote daemon or router base URL                                            |
| `BELLJAR_API_KEY`                                                                                                                                                                                                                                        | `cli` (`browse`)           | Bearer API key for `browse`                                                 |
| `BELLJAR_RUNTIME_DIR`                                                                                                                                                                                                                                    | `cli` (`browse`)           | Directory for `browse` state & private daemon locator (`0700`)              |
| `BELLJAR_DAEMON_IDLE_MS`                                                                                                                                                                                                                                 | `cli` (`browse`)           | Auto-spawned private daemon idle shutdown timeout                           |
| `BELLJAR_MCP_AUTH_TOKEN`                                                                                                                                                                                                                                 | `cli` (`mcp --http`)       | Required bearer token for HTTP MCP transport                                |
| `BELLJAR_MCP_ALLOWED_HOSTS`                                                                                                                                                                                                                              | `cli` (`mcp --http`)       | Comma-separated extra `Host` header allow-list for DNS-rebinding protection |
| `BELLJAR_CLEANUP_TIMEOUT_MS`                                                                                                                                                                                                                             | `cli` (`browse`)           | Cleanup wait ceiling on `browse close`                                      |
| `BELLJAR_XVFB`, `BELLJAR_GPU_LAVAPIPE`, `BELLJAR_WARM_CHROME`, `BELLJAR_CHROME_VERSION`, `BELLJAR_CHROME_DIGEST`, `BELLJAR_CHROME_DIGEST_PATH`, `BELLJAR_CHROME_PAGE_CACHE_WARM`, `BELLJAR_UID`, `BELLJAR_GID`, `BELLJAR_PROTOCOL`, `BELLJAR_USER_AGENT` | `sandbox/guest/init.c`     | Guest PID 1 kernel/init configuration variables passed via VM boot args     |
