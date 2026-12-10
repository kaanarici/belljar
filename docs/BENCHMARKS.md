# Benchmarks and Measurements

This page backs every number in the [README](../README.md). Belljar keeps three kinds of numbers apart, and you should never quote one as another:

| Kind                 | What it is                                                             | Varies with                                   |
| -------------------- | ---------------------------------------------------------------------- | --------------------------------------------- |
| **Local loopback**   | Synthetic fixtures on `127.0.0.1` (`bun run bench`)                    | Your CPU and Chrome build                     |
| **Linux `/dev/kvm`** | Real Firecracker microVMs on real hardware, targets served on loopback | Host CPU, kernel, page cache, guest image     |
| **Live public web**  | Third-party detector pages and protected sites over real exits         | Exit IP reputation, time of day, site changes |

**Ground rules.**

- The README numbers were measured on pre-release development builds between **2026-12-09 and 2026-12-10 (UTC)**. Raw run artifacts are not published yet.
- Where an in-repo command produces the number, it's listed. Where the harness was a one-off script against the public SDK or HTTP API, the page says so and describes the steps.
- Failed and timed-out attempts stay in every denominator.
- No CAPTCHA, Turnstile or anti-bot challenge was solved, clicked or waited out in any run.

## Environments

| Name               | Hardware and OS                                                                                                            | Software                                                                                                                                                                                                                                            |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Linux KVM host** | Cloud VM, 8 vCPU (AMD EPYC), 15 GiB RAM, Ubuntu 24.04.4, Linux `6.8.0-117-generic` x86_64, `/dev/kvm` + `/dev/vhost-vsock` | Bun 1.4.4, Node 24.22.1, gcc 13.3.0, Firecracker v1.18.0, nftables 1.0.9, PostgreSQL 16.16. Host Chrome `151.0.7922.108`. Guest Chrome `159.0.8154.58`, guest kernel 6.1 (Firecracker CI build), guest rootfs from `build-rootfs.sh` (Ubuntu 24.04) |
| **macOS host**     | Apple silicon laptop, macOS 27.0 arm64                                                                                     | Bun 1.4.4, Chrome `158.0.8127.108`, `--headless=new`, 1280×720 viewport, `en-US`                                                                                                                                                                    |

Live public-web runs on the macOS host used a commercial **US residential** HTTP proxy as the primary exit, with static ISP exits as fallback only when the proxy refused a `CONNECT` tunnel.

## In-repo commands

| Command                                                                               | Measures                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run doctor`                                                                      | Chrome binary and SHA-256 digest, cold launch, deny-all egress refusal, leaked PIDs                                                                                                                                                                                                                                                                                                                |
| `bun run bench`                                                                       | Loopback synthetic suite: warm acquire → ready, first navigation, `snapshot()`/`click()`/`fill()`/`type()` latency, lifecycle, batched `run()` under injected RTT, plus the post-runtime oracle and torture suite                                                                                                                                                                                  |
| `bun run bench:live -- --cohort direct\|isp\|residential --sites N [--flows]`         | Live public-web matrix (30 sites in-repo: docs, pricing pages, directories, news, commerce), full vs asset-stripped loads. `residential` and `isp` read the upstream proxy from `BELLJAR_LIVE_PROXY_URL`                                                                                                                                                                                           |
| `bun run oracle -- --strict`                                                          | 55-signal diff of a Belljar-driven session against the **same Chrome binary launched without automation** (TLS ClientHello, HTTP/2 settings, headers, `navigator`, UA-CH, WebGL, screen geometry, main-world invariance after `snapshot()` + `run()`). It's a self-check, not an external detector. On GPU-less Linux without Lavapipe, 5 WebGL signals report `unavailable`, leaving 50 compared. |
| `bun run eval`                                                                        | 16 torture scenarios (Shadow DOM, cross-frame hit-testing, `Runtime.enable` absence, egress custody, generation fencing, downloads, live view, handoff), 0 leaked PIDs                                                                                                                                                                                                                             |
| `cc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o prewarm-cache` | Builds the page-cache prewarm helper. It prints JSON timings per file.                                                                                                                                                                                                                                                                                                                             |

### Denominator-honesty contract

Enforced by [packages/evals/test/bench-honesty.test.ts](../packages/evals/test/bench-honesty.test.ts):

- Every attempted run is recorded in `attempts[]` with `ok`, `timedOut`, `durationMs` and `error`.
- Failed or timed-out runs are never dropped from `runsAttempted`, `successRatePct`, percentiles or throughput denominators.
- Every report stamps `fixtureScope`, Chrome version, the 64-hex `engineDigest`, OS/arch and `leakedPids`. Any leaked PID fails the run.

## Detectors and protocol fidelity

| Check                                                                                                                            | Result                                                                                                                                                      | Setup                                                                                                                                             | Date       |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| [bot.sannysoft.com](https://bot.sannysoft.com/)                                                                                  | **31/31** rows green, 0 red, 0 warn                                                                                                                         | (a) macOS host, local Chrome 158, US residential exit. (b) Linux KVM guest Chrome 159 with Xvfb + Lavapipe, 2 leases                              | 2026-12-09 |
| [CreepJS](https://abrahamjuliot.github.io/creepjs/)                                                                              | **0%** headless, **0%** stealth, **0** lies. "Like headless" was 25% (macOS) and 38% (KVM), from ordinary desktop-Chrome traits such as `noContactsManager` | Same two setups                                                                                                                                   | 2026-12-09 |
| WebRTC: in-page `RTCPeerConnection` to `stun:stun.l.google.com:19302` + [BrowserLeaks WebRTC](https://browserleaks.com/webrtc)   | **0** ICE candidates (host, srflx, relay, mDNS); no local or public IP shown                                                                                | macOS host over US residential; Linux KVM guest, 2 leases. Mechanism: `--webrtc-ip-handling-policy=disable_non_proxied_udp`                       | 2026-12-09 |
| [cloudflare.com/cdn-cgi/trace](https://www.cloudflare.com/cdn-cgi/trace) and [cloudflare-quic.com](https://cloudflare-quic.com/) | **`http=http/3`**, `tls=TLSv1.3`, `kex=X25519MLKEM768`, `nextHopProtocol="h3"`                                                                              | Linux KVM, `egressTransport: "netns_tap"` with `direct_nat` (datacenter exit, not residential), guest Chrome 159 with no `--proxy-server`. 2 runs | 2026-12-10 |
| [BrowserLeaks WebGL](https://browserleaks.com/webgl)                                                                             | WebGL 1 **true**, WebGL 2 **true**, max texture 16384, renderer `ANGLE (Mesa, Vulkan 1.4.318 (llvmpipe …))`                                                 | Linux KVM guest, GPU-less host, `--fc-xvfb --fc-lavapipe` (both default off)                                                                      | 2026-12-09 |

Notes:

- **HTTP/3 needs `netns_tap`.** In the same two runs, the first request to each origin used `h2` and later requests used `h3` once Chrome learned `alt-svc`, as stock Chrome does. In the same session, a blocked domain was refused at the DNS policy proxy, an in-page `fetch()` to `169.254.169.254` was dropped by a kernel `nftables` counter, `seal_gate` dropped packets after `revokeLease()`, and teardown left no netns, tables or processes.
- **On the default path you get HTTP/2.** Through the host broker (local Chrome, or Firecracker's `vsock_connect`), HTTPS rides a TCP `CONNECT` tunnel, so origins negotiate `h2`. Chrome's own TLS ClientHello and HTTP/2 settings pass through untouched. On the macOS residential run, the JA4 and Akamai HTTP/2 fingerprint hashes were identical to a direct connection.
- **WebGL on GPU-less Linux is off by default.** Without Lavapipe, Chrome 159 reports `gl === null`. SwiftShader also enables WebGL, but Sannysoft flags the SwiftShader renderer string.

**Reproduce.** Open a session with `allow: ["*"]` (or a daemon started with `--backend firecracker --fc-xvfb --fc-lavapipe` for the KVM rows), `goto()` each page, wait for network idle, and read the result table from `snapshot()`. The WebRTC probe is a page script that creates an `RTCPeerConnection` with a STUN server and counts `icecandidate` events until gathering completes. For the HTTP/3 row, configure `FirecrackerLeaseProvider` with `egressTransport: "netns_tap"` and `netnsTap: { upstreamExit: { mode: "direct_nat" }, allowIpOnlyDomainPolicy: true }` (or pass `--fc-egress-transport netns_tap --fc-netns-allow-ip-only-domain-policy` to the daemon), then load the trace page three times in one session.

## Protected public sites

**Method (both panels).** macOS host, local Chrome 158, host broker with the US residential exit described above. `allowPublicInternet: true`, `followOffsiteRedirects: true`, images, fonts and media stripped, 15 s `domcontentloaded` timeout, one cold pass per site. A site counts as **usable** when it returned HTTP 200 with real page content (visible text and snapshot nodes) and no challenge. Each `detectHandoff()` verdict was compared with the observed outcome: status code, page text and vendor headers such as `cf-mitigated`, `x-datadome` or `x-kpsdk-ct`.

### ComputeSDK protected content targets (2026-12-09)

Five URLs from the ComputeSDK protected-sites list:

| Site                                      | Outcome                                                 | `detectHandoff()`    |
| ----------------------------------------- | ------------------------------------------------------- | -------------------- |
| `glassdoor.com` job search                | **Usable** (HTTP 200, Cloudflare passive)               | not needed (correct) |
| `indeed.com` job search                   | **Usable** (HTTP 200, Cloudflare passive)               | not needed (correct) |
| `leboncoin.fr`                            | **Usable** (HTTP 200, DataDome `x-datadome: protected`) | not needed (correct) |
| `zillow.com` search                       | Timeout (counted as a failure)                          | n/a                  |
| `scrapingcourse.com/cloudflare-challenge` | Challenge (a demo page built to always challenge)       | challenge (correct)  |

**3/4 (75%)** of real content sites were usable; **3/5 (60%)** if you count the always-challenge demo. `detectHandoff()` was right on **4/4** completed navigations.

### 15 sites from the BrowserArena stealth panel (2026-12-09)

This uses the site list from the BrowserArena stealth panel with Belljar's own harness. It is **not** BrowserArena's scoring method, and it is a **different list** from the in-repo 30-site `bench:live` matrix.

| Outcome         | Sites                                                                                                |
| --------------- | ---------------------------------------------------------------------------------------------------- |
| Usable (8)      | bestbuy.com, target.com, walmart.com, gamestop.com, stockx.com, hotels.com, ups.com, fedex.com       |
| Challenge (4)   | realtor.com (Kasada), loopnet.com (Akamai sensor shell), yelp.com (DataDome), reddit.com (reCAPTCHA) |
| Blocked (2)     | adidas.com (Akamai 403), marriott.com (Akamai 403)                                                   |
| Proxy error (1) | kayak.com (the proxy refused the tunnel, so the site was never reached)                              |

- **8/15 (53.3%)** usable overall, **8/14 (57.1%)** of reachable sites.
- `detectHandoff()` was right on **14/14** reachable pages: 6 true positives, 8 true negatives, 0 false positives, 0 false negatives.
- **Two passes, merged.** The first pass covered all 15 sites. Thirty minutes later, a second pass on a newer build re-ran only the 7 sites that had proxy `CONNECT` errors (bestbuy, target, walmart, kayak) or were misclassified (realtor, loopnet, marriott). The other 8 results carry over from the first pass.
- walmart.com loaded through an ISP exit after the residential proxy returned `CONNECT 522`. That was the only failover.
- ups.com and fedex.com returned full content but had 0 interactive nodes at `domcontentloaded`. Requiring interactive nodes at that moment gives **6/15 (40%)**.

**Reproduce.** Open each URL once with the settings above and record HTTP status, visible text length, snapshot node count and `session.detectHandoff()`. For a reproducible public-web number you can rerun today, use `bun run bench:live` (30-site matrix, same classification).

## Linux KVM speed and density

All rows: Linux KVM host, Firecracker microVMs with 2 vCPU, `vsock_connect` (0 NICs), targets served on host loopback.

### Warm lease lifecycle: 160 ms p50

Firecracker daemon with a warm pool of 3 microVMs, Chrome pre-launched inside each, and async reap on. Six back-to-back leases (N=6), each waiting for the pool to refill to 3 plus 250 ms idle so background refill doesn't compete:

| Phase                                      | min       | **p50**       | p95       |
| ------------------------------------------ | --------- | ------------- | --------- |
| `create → ready` (pre-attached blank tab)  | 20.35 ms  | **26.58 ms**  | 80.16 ms  |
| `goto` (`domcontentloaded`, local fixture) | 121.65 ms | **129.14 ms** | 182.92 ms |
| `DELETE` with async reap                   | 2.66 ms   | **3.19 ms**   | 36.85 ms  |
| **Total**                                  | 149.69 ms | **160.01 ms** | 295.53 ms |

- **What 3.2 ms means.** It's the time until the daemon returns the provisional `200 { reaping: true }`, after revoking the lease's grants and egress. VM teardown continues in the background. A synchronous `DELETE?sync=1` took **98 ms** p50 (N=3) in the same session.
- **26.6 ms vs 40 ms.** [SANDBOX.md](SANDBOX.md#measured-multi-vm-packing--ksm-pr_set_memory_merge-tradeoff) reports `ready` p50 = **40.0 ms** at N=1. That earlier run opened a fresh tab with `Target.createTarget` during `ready`. The 26.6 ms run reuses a blank tab attached while the VM was warming (6/6 reused). Both are warm-pool hits on the same hardware.
- **Under load it's slower.** In the same session, a run without waiting for refill gave `create → ready` p50 = 69.4 ms (p95 163 ms) and a total of 290.5 ms p50 using `waitUntil: "load"`.
- A cold microVM (no warm pool) takes about **2.3 s** to `ready` with a warm host page cache, and **3.3 s** with a cold one (see SANDBOX.md).

### KSM memory density: 3.01×

`N=8` microVMs, 768 MiB each, idle Chrome 159 in the warm pool, all 8 started together:

| Config                                 | Per-VM idle PSS (median) | Total PSS       | `ready` p50 / p95    |
| -------------------------------------- | ------------------------ | --------------- | -------------------- |
| KSM off                                | 625.3 MiB                | 5,003.9 MiB     | 88.2 / 145.7 ms      |
| Host KSM on, plain Firecracker         | 627.8 MiB (0 B merged)   | 5,022.9 MiB     | —                    |
| **KSM on + `enableMemoryMerge: true`** | **208.0 MiB**            | **1,676.5 MiB** | **446.1 / 543.5 ms** |

- **3.01×** density = 625 → 208 MiB per VM.
- It costs wake-up latency: copy-on-write faults raise `ready` p50 from 88 to 446 ms when all 8 wake at once.
- Cross-VM page merging carries known Flush+Reload side-channel risk. `enableMemoryMerge` defaults to `false`. Reserve it for idle standby pools or single-tenant hosts.

### Host page-cache prewarm: 30.1× and 19.6×

`prewarm-cache` (`MADV_POPULATE_READ`) after `echo 3 > /proc/sys/vm/drop_caches`, then again with the files cached:

| File                   | Size    | Cold cache | Warm cache | Ratio     |
| ---------------------- | ------- | ---------- | ---------- | --------- |
| `vmlinux`              | 44.3 MB | 77.8 ms    | 2.59 ms    | **30.1×** |
| `rootfs.ext4` (sparse) | 2.68 GB | 1,785.1 ms | 90.9 ms    | **19.6×** |

These ratios measure the host page cache itself. Any full read warms it. The helper's job is to do that read at host boot, before the first lease. The user-visible effect is in [SANDBOX.md](SANDBOX.md#cold-host-page-cache-impact-768-mib-guest-drop_caches3): a cold page cache adds about **1.1 s** to a cold microVM start.

**Reproduce:** `sudo sh -c 'echo 3 > /proc/sys/vm/drop_caches'; ./prewarm-cache vmlinux rootfs.ext4; ./prewarm-cache vmlinux rootfs.ext4`.

### Fork, checkout and hibernation

Linux KVM host (15 GiB RAM, 8 vCPU), Firecracker v1.18, guest Chrome 159, `vsock_connect`, measured on `belljar-guest-v1` (2026-12-10) with stock `HostAdmissionController` defaults and zero env overrides. Rerun with `bun scripts/bench-kvm-density.ts --manifest <signed-manifest.json> --pub <manifest-public-key.pem> --max-clones 40`, which writes `report.md` and `report.json` and records a reason instead of a number for any phase it cannot run.

| Metric                                      | Result                                                                                                                                                                     |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Live copy-on-write fork density             | **41** live Chrome microVMs (40 clones + source) at **43.1 MiB/clone** PSS (`2,491.8 MiB` total PSS), **8.6 GiB** (`8,760 MiB`) host RAM still free, `0` leaks on teardown |
| Fork latency (`forkLease(id, 2)`)           | **522–540 ms** settled (repeat forks, n = 2); **1.6–2.6 s** first fork after boot (**2,565 ms** under overlapping pool refill); RAM, JS heap, cookies and DOM carried over |
| Warm tenant-safe checkout (`base_snapshot`) | **47.0 ms** p50 / **55.8 ms** p95 (5/5 pool hits, **110×** faster than **5.18 s** cold boot + Chrome launch); fresh kernel CRNG reseed and fresh Chrome                    |
| Hibernate / wake                            | **427 ms** to hibernate (`704.2 MiB` sparse / `768 MiB` logical with zero-page hole punching), **0 MiB** RAM while asleep, **202 ms** live wake with no page reload        |
| Clock sync after 15 s pause                 | **`-1 ms`** (`base_snapshot`), **`+2 ms` / `0 ms`** (`live_fork`), **`-1 ms`** (`hibernation_resume`) against host `CLOCK_REALTIME`                                        |

- Forks share the source's memory, cookies and storage, so they are same-principal only. Checkout from the `base_snapshot` pool is the tenant-safe path.
- Teardown verified `0` leaked Firecracker/Chrome PIDs, `0` leftover snapshot files, and `0` leftover `/dev/shm/belljar-fork-*` entries.

### Action cost

`act({ op: "click" })` on a local fixture page issues **7** CDP commands at **98.3 ms** median (macOS host, Chrome 158), down from 13 commands / 158 ms before the action-path rework. With `returnSnapshot: "diff"` it is 7 commands at 95.2 ms. The command budget is enforced by [packages/runtime/test/action-latency-budget.test.ts](../packages/runtime/test/action-latency-budget.test.ts), which prints the median and the exact CDP method list on each run.

### Snapshot diff token compression

- **99.09% (1,209 → 11 tokens).** Full `snapshot()` vs `snapshot({ diff: true })` after one click on a local fixture page. The result was identical on all 30 leases of the fleet run below. Diff snapshots use a Myers line diff.
- **93.9% (330 → 20 tokens).** `act` with `returnSnapshot: "diff"` returns the action result and the diff in **one** HTTP round trip (6/6 leases, warm-lifecycle session above).
- Real pages are bigger. Public pages measured 650–8,600 tokens for a full snapshot (median about 4,250), so absolute savings vary by page and change size.

## Fleet and interop

### FleetRouter overhead, spillover and restart (Linux KVM host, 2026-12-09)

Two Firecracker daemons on one host behind one `FleetRouter`, all on loopback:

- **30/30** end-to-end KVM leases through `createBrowser({ endpoint, apiKey })` succeeded (15 per daemon, concurrency 4).
- **Router overhead: +0.76 ms** p50 (+0.80 ms mean) from 20 paired identical ops on one live lease, router vs direct daemon. Router p50 was 10.77 ms, direct 10.88 ms; the paired per-op difference is the number to use.
- **Spillover:** with node 1 at its slot limit, it answered `429 capacity_refused` in **1.62 ms**, and the router placed the lease on node 2 (`201` in 130 ms).
- **Restart:** the router process was killed during a live lease. A new router process with an empty in-memory store accepted the same signed handle and kept serving snapshot, click and delete calls. Handles carry their own routing, so no session table is needed.

**Reproduce:** start two daemons and a router (`--allow-ephemeral-intents` is fine for this), open leases through the router with the SDK, and time the same `snapshot({ diff: true })` call through router and daemon alternately.

### PostgreSQL 16 HA (Linux KVM host, PostgreSQL 16.16)

Live database, shipped `Bun.sql` adapter, two router replicas, a real local-Chrome daemon:

- **Release-candidate build (2026-12-10):**
  - **10 concurrent creates** with the same `Idempotency-Key`, 5 per router → all 10 got `201`, one lease ID, daemon `acquireCount = 1`, and `COUNT(*) = 1` in the table.
  - A v3 table missing required columns raised `PostgresSchemaMismatchError` before any index was created.
- **Earlier build, same setup (2026-12-10):**
  - The same duplicate race converged to 1 lease.
  - A stale-claim takeover fenced out the original router's writes.
  - Delete-and-recreate with the same key couldn't overwrite across lifetimes (new `incarnation_id`).
  - Legacy tables with live rows made `ensureSchema()` fail closed.
  - A per-tenant quota of 2 under 8 concurrent creates admitted exactly 2.
  - `--database-url` on argv was refused, while `--database-url-file` came up healthy.
- **In-repo tests** for this logic run against a mock (`packages/fleet/test/mock-postgres.ts`). They don't replace a live database check.

**Reproduce:** run PostgreSQL 16, start two routers with `--intent-store postgres --database-url-file …`, and fire 10 parallel `POST /v1/leases` with one `Idempotency-Key` split across both.

### Upstream Playwright (Linux KVM host, 2026-12-10)

- Unmodified **`playwright-core@1.65.2`** on Node 24.22.1, installed outside the repo. `chromium.connectOverCDP()` connected through both a direct daemon and a `FleetRouter`. On each path the script ran `goto`, `fill`, `click`, `textContent` and `screenshot`, then closed cleanly (host Chrome 151).
- It needs a `cdp_owner` grant issued with **`compatibility: "playwright"`**. That mode allows `Runtime.enable`, which Playwright requires and which is a well-known automation signal. **The detector and oracle results above do not apply to Playwright-mode sessions.**
- In the default `compatibility: "quiet"`, raw `Runtime.enable` returned `-32003` on both paths.
- `playwright-core` is not a dependency of this repo. The in-repo test (`tests/integration/playwright-cdp-compat.test.ts`) replays the handshake at the protocol level.
