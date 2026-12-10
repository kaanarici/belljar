# Firecracker `/dev/kvm` Sandbox Guide

> **Experimental:** Ubuntu 24.04 x86_64 CI on Boat.dev (`bun run ci:boat`) compiles `guest/init.c` and the host C helpers, syntax-checks `rootfs/build-rootfs.sh`, and runs `FirecrackerLeaseProvider` tests against an in-process mock VMM (`packages/sandbox/src/mock-vmm.ts`). Live `/dev/kvm` runs are not yet in default CI. Measured numbers and how to rerun them are in [BENCHMARKS.md](BENCHMARKS.md#linux-kvm-speed-and-density).

`@belljar/sandbox` runs single-use Firecracker microVMs on Linux x86_64 hosts with `/dev/kvm`. By default (`vsock_connect`) the VM has no NIC: guest browser traffic exits over vsock port `5002` into `HostEgressBroker` on the host, and control runs on vsock port `5001`. The opt-in `netns_tap` transport is described below.

## Guest Requirements & Measured RAM Floor

Measured empirically on Linux `6.8.0-117-generic` (x86_64, 8 vCPU, 15.6 GiB RAM) with:

- **Google Chrome:** `159.0.8154.58` (`sha256:092687bd554ab5982cee5f63fb2c3b447463591401fa182a7e31b4a130013c99`)
- **Firecracker:** `v1.18.0`
- **Guest Kernel:** `vmlinux-6.1.188` (`sha256:ac04d058115f86026dc74018f3c9593eb05a0344f5c25c88e445b2e72b937832`)
- **Guest Rootfs:** Ubuntu 24.04 (`noble`), `326` font files / `227` families, `2,560 MiB` virtual / `1.1 GiB` sparse ext4

| Guest `memSizeMib` | vCPU | Outcome          | Idle RSS (`smaps_rollup`) | Idle PSS (`smaps_rollup`) | Notes                                                                       |
| -----------------: | ---: | ---------------- | ------------------------: | ------------------------: | --------------------------------------------------------------------------- |
|          `512 MiB` |    2 | **FAIL (OOM)**   |                         — |                         — | Chrome 159 OOM-killed under tmpfs `/dev/shm` + `/tmp` + fontconfig          |
|      **`768 MiB`** |    2 | **PASS (floor)** |               `627.4 MiB` |           **`627.4 MiB`** | `MIN_FIRECRACKER_MEM_SIZE_MIB = 768` enforced by `FirecrackerLeaseProvider` |
|         `1024 MiB` |    2 | **PASS**         |               `630.5 MiB` |               `630.5 MiB` | Idle working set stays ~625–630 MiB                                         |

## Measured Multi-VM Packing & KSM (`PR_SET_MEMORY_MERGE`) Tradeoff

Measured on the same 8-vCPU host (`bootStrategy: "warm_vm_pool"`, `warmChrome: true`, `memSizeMib: 768`, `vcpuCount: 2`, simultaneous `Promise.all` across all `N` microVMs, verified HTTP 200 over split vsock port `5002`, `0` orphan Firecracker PIDs):

| Concurrency (`N`) | Memory Merge / KSM                     |  Pass |           Per-VM PSS (med) |         Total PSS |      `ready` p50 / p95 | `nav` (HTTP 200) p50 / p95 |       Orphan PIDs |
| ----------------: | -------------------------------------- | ----: | -------------------------: | ----------------: | ---------------------: | -------------------------: | ----------------: |
|           `N = 1` | Off                                    | `1/1` |                `626.4 MiB` |       `626.4 MiB` |       `40.0 / 40.0 ms` |           `69.8 / 69.8 ms` |               `0` |
|           `N = 2` | Off                                    | `2/2` |                `625.5 MiB` |     `1,251.7 MiB` |       `42.5 / 55.9 ms` |           `66.8 / 71.4 ms` |               `0` |
|           `N = 4` | Off                                    | `4/4` |                `625.3 MiB` |     `2,502.1 MiB` |       `62.3 / 73.0 ms` |          `90.1 / 154.7 ms` |               `0` |
|           `N = 8` | Off                                    | `8/8` |                `625.3 MiB` |     `5,003.9 MiB` |  **`88.2 / 145.7 ms`** |         `215.5 / 246.0 ms` |               `0` |
|           `N = 8` | Plain Firecracker + KSM on             | `8/8` |                `627.8 MiB` |     `5,022.9 MiB` |                      — |                          — | `0` (`0 B` saved) |
|           `N = 8` | **`enableMemoryMerge: true` + KSM on** | `8/8` | **`208.0 MiB`** (`-66.9%`) | **`1,676.5 MiB`** | **`446.1 / 543.5 ms`** |         `269.5 / 355.6 ms` |               `0` |

**Why `enableMemoryMerge` defaults to `false`:**

- Plain Firecracker does not call `madvise(MADV_MERGEABLE)`, so enabling host KSM alone saves `0 B`.
- Opting in via `enableMemoryMerge: true` uses Linux 6.4+ `prctl(PR_SET_MEMORY_MERGE, 1)` before `exec`, cutting standby per-VM PSS from `625 MiB -> 208 MiB` (`3.01x` density). It requires the compiled `packages/sandbox/host/prctl-merge` helper (`cc -O2 -o packages/sandbox/host/prctl-merge packages/sandbox/host/prctl-merge.c`, or `BELLJAR_PRCTL_MERGE_BIN` / `prctlMergeBinaryPath`); there is no Python fallback, and spawns fail closed with compile instructions if the helper is missing.
- Copy-on-write page faults on simultaneous wake-up increase `N=8` `ready` p50 from `88 ms -> 446 ms`. Cross-VM KSM also carries known Flush+Reload side-channel considerations across active multi-tenant VMs; reserve it for unbound standby warm pools or single-tenant fleets.

**`ready` here vs the 26.6 ms in the README.** In this run, `ready` included opening a fresh tab (`Target.createTarget`), giving 40.0 ms p50 at `N = 1`. A later build attaches a blank tab while the VM warms and reuses it at `ready`. That measured 26.6 ms p50 (N=6) on the same hardware. See [BENCHMARKS.md](BENCHMARKS.md#warm-lease-lifecycle-160-ms-p50).

## Cold Host Page-Cache Impact (`768 MiB` Guest, `drop_caches=3`)

| Metric                                        | Cold Host Page-Cache | Warm Host Page-Cache |       Cold-Cache Delta |
| --------------------------------------------- | -------------------: | -------------------: | ---------------------: |
| `cold_vm` `vsockReadyMs` (kernel + init)      |             `748 ms` |             `735 ms` |               `+13 ms` |
| `cold_vm` `rebindMs` (Chrome 159 cold launch) |           `2,356 ms` |           `1,382 ms` |              `+974 ms` |
| `cold_vm` total `readyWallMs`                 |           `3,320 ms` |           `2,274 ms` | **`+1,046 ms` (+46%)** |
| `warm_vm_pool` (`warmChrome: true`) replenish |           `3,278 ms` |           `2,097 ms` | **`+1,182 ms` (+56%)** |

Pre-warming `vmlinux` and `rootfs.ext4` into host page cache on host boot eliminates ~1.1 s of cold-host tail latency.

### Host-Boot `MADV_POPULATE_READ` Page-Cache Prewarm

`packages/sandbox/host/prewarm-cache.c` synchronously populates cohort artifacts (`vmlinux`, `rootfs.ext4`, optional snapshot files) into the host page cache using Linux 5.14+ `madvise(addr, len, MADV_POPULATE_READ)` (`22`), falling back to `MADV_WILLNEED` + a volatile page-stride read when older kernels return `EINVAL`/`ENOSYS`.

```bash
# Compile host prewarm helper (zero warnings)
cc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o packages/sandbox/host/prewarm-cache

# Run directly on cohort artifacts (emits structured JSON stats)
./packages/sandbox/host/prewarm-cache /path/to/vmlinux /path/to/rootfs.ext4
```

From TypeScript, call `prewarmSandboxAssets(paths, options)` or enable `prewarmPageCache: true` (or invoke `provider.prewarm()`) on `FirecrackerLeaseProvider`. When the native `prewarm-cache` binary is not built, `prewarmSandboxAssets()` falls back automatically to bounded-concurrency chunked JS reads with a hard timeout.

## Opt-In Per-VM `netns_tap` Egress (Native HTTP/3 + QUIC)

**Default transport (`egressTransport: "vsock_connect"`):** Every Firecracker microVM boots strictly NIC-less (`nicCount === 0`) and routes guest Chrome traffic through `--proxy-server=http://127.0.0.1:18080` -> `AF_VSOCK CID 2:5002` -> host `HostEgressBroker`. That mode remains the strict default with zero behavioral change.

**Opt-in transport (`egressTransport: "netns_tap"`):** Unlocks authentic native HTTP/3 + QUIC (`X25519MLKEM768`) on stock Chrome 159 without `--proxy-server`, enforcing **kernel-level private/metadata SSRF protection + outbound port 80/443 locking + DNS-level domain gating**. Select it directly on the daemon CLI via `--fc-egress-transport netns_tap` (and `--fc-netns-allow-ip-only-domain-policy` when binding `allowedHosts` or `allowedOrigins`), or via `BELLJAR_FC_EGRESS_TRANSPORT=netns_tap`:

> **Honest Policy Contract (`vsock_connect` vs `netns_tap`):** Because `netns_tap` operates at L3/L4 without HTTP/TLS MITM inspection, it enforces **kernel-level private/metadata SSRF blocking, outbound port `80`/`443` locking (`tcp dport { 80, 443 }`, `udp dport 443`), and DNS-level domain allow-list rules** — NOT HTTP `Host`, TLS SNI, path, `spkiPins`, redirect, or shared-CDN virtual-host isolation. Use default `vsock_connect` when you need per-origin enforcement: the host broker checks every request's destination host and port (for HTTPS, the `CONNECT` target) with DNS pinning. Binding `allowedOrigins` or `allowedHosts` to `netns_tap` **fails closed** with `NetnsPolicyIncompatibleError` unless the caller explicitly opts in via `netnsTap.allowIpOnlyDomainPolicy: true` (or `--fc-netns-allow-ip-only-domain-policy`; non-80/443 ports, non-HTTP(S) schemes, paths, `spkiPins`, loopback origins, `allowPrivateIps`, `stripResourceTypes`, `maxBytes`, and `followOffsiteRedirects: false` are always rejected).

1. **Per-VM Isolation, Deterministic `/30` Subnets & Per-Slot Transit Veth:** Each microVM receives a dedicated Linux network namespace (`belljar-vm-<slot>`), a single Firecracker virtio-net TAP (`ptap<slot>`, `PUT /network-interfaces/eth0`, `10.200.<hi>.<lo>/30`: gateway `.1`, guest `.2`, MTU `1280` so 1200-byte QUIC Initial packets never fragment), and a per-slot transit veth pair (`pvh<slot>` `10.201.<hi>.<lo+1>/30` in host root netns <-> `pvn<slot>` `10.201.<hi>.<lo+2>/30` inside `belljar-vm-<slot>`) in **all three** upstream modes (`direct_nat`, `wireguard`, `socks5_tunnel`).
2. **Fail-Closed `nftables` SSRF, Port 80/443, DNAT DNS & Kernel `seal_gate` (`inet belljar_vm_<slot>`):**
   - All `nft` batches are written to unique `0600` temp files, executed via `nft -f <path>`, and unlinked in `finally` (never `nft -f -`, which fails under Bun's Unix socketpair stdin on `nftables v1.0.9`).
   - `chain seal_gate` (`type filter hook forward priority -10`) runs **before** `chain forward` (`priority 0`) and **before** `ct state established,related accept`. `seal()` synchronously bumps `sealGeneration`, seals DNS, and atomically installs `seal_gate drop` while flushing `@allowed_v4` / `@allowed_v6` so active and new flows terminate immediately in kernel space. `unseal()` atomically flushes both IP sets and `seal_gate` before reopening DNS.
   - `input` and `forward` chains default to `policy drop`.
   - `prerouting` DNATs guest DNS (`<gatewayIp>:53` -> `<transitHostIp>:53`) with `postrouting` masquerade on `pvn<slot>` and an explicit `forward` allow strictly to `<transitHostIp>:53`; ALL other forwarded TCP/UDP ports `53` and `853` are DROPPED.
   - Unconditionally drops every private, loopback, CGNAT, link-local, cloud metadata (`169.254.0.0/16`), multicast, reserved, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), and Teredo (`2001::/32`) CIDR before any accept rule.
   - Outbound guest forwarding to `@allowed_v4` / `@allowed_v6` (`flags timeout`) is locked strictly to **`tcp dport { 80, 443 }`** and **`udp dport 443`** (never arbitrary ports).
3. **Host Per-VM DNS Policy Proxy (`DnsPolicyProxy`):**
   - Zero-dependency RFC 1035 UDP server (`Bun.udpSocket`) bound in the host root netns directly on `10.201.<slot>.1:53` (`pvh<slot>` — always local in host netns, zero extra relay processes).
   - Enforces Belljar's `EgressPolicy` (`allowedHosts`, `allowedOrigins`, and `allowPublicInternet`) using the same `hostMatchesPattern` matcher as `HostEgressBroker`. An empty policy (`{}`) fails closed (**deny all**); raw IP literals, `localhost`, `.local`, `.internal`, `.localdomain`, `home.arpa`, and malformed names are always rejected.
   - Strips every resolved IP matching `isPrivateOrReservedIp` or `isLoopbackIp` (from `@belljar/engine`); if all resolved IPs are private/reserved, responds with `REFUSED`.
   - Atomically inserts approved public IPs into `nftables` `@allowed_v4` / `@allowed_v6` (`onAllowIps`) **before** replying to guest Chrome; if `nft` insertion fails, fails closed with `SERVFAIL`.
   - Captures `sealGeneration` before upstream resolution and fences both pre-insert and post-insert (triggering an immediate set re-flush and returning `REFUSED` if sealed mid-flight).
   - Optional upstream UDP resolver uses cryptographic 16-bit TxIDs (`crypto.randomBytes`), connected UDP sockets with sender IP/port verification, and strict `QR=1` / `QNAME` / `QTYPE` / `QCLASS=IN` / `CLASS=IN` / CNAME-chain ownership validation (ignoring forged or unrelated packets).
4. **Scoped Per-Slot Host Underlay (`inet belljar_host_<slot>`) & Upstream Exit Modes:**
   - Enables host-wide `net.ipv4.ip_forward=1` if it is off, and **leaves it on** after teardown. On a host whose own `FORWARD` policy is accept, that lets the host route other traffic too; set a drop policy if that matters.
   - Installs an atomic per-slot host table `table inet belljar_host_<slot>`, deleted on `destroy()`.
   - **Hosts with a `policy drop` `table ip filter` (UFW, Docker).** At setup Belljar lists `table ip filter`. Only if `INPUT` or `FORWARD` has `policy drop` does it insert narrow accept rules for this slot's veth: DNS to the host proxy, forwarding for the slot, and the upstream peer when it is on the host. Each rule is tagged `comment "belljar-vm-<slot>"`, and Belljar records the handle `nft --echo --handle` returns. On `destroy()` it runs `nft -a list chain ip filter <chain>` and deletes only tracked handles that still carry this slot's tag, so a ruleset flush plus handle reuse can't delete an unrelated host rule. If `nft` doesn't echo a handle, that rule isn't tracked; remove leftovers by searching for the tag.
   - The transit and guest ranges `10.201.0.0/16` and `10.200.0.0/16` are fixed. Avoid hosts whose own networks use them.
   - `"direct_nat"`: host `belljar_host_<slot>` forwards & masquerades `10.201.<slot>.2` (with defense-in-depth private-CIDR drops on host forward too).
   - `"wireguard"`: adds a constrained `/32` host route inside `belljar-vm-<slot>` for ONLY the resolved WireGuard endpoint IP via `10.201.<slot>.1`, routes `0.0.0.0/0` through `pwg<slot>`, restricts host `belljar_host_<slot>` forward/masquerade strictly to `<wgPeerIp>:<wgPort>/udp`, and pipes config via stdin (`wg setconf <iface> /dev/stdin`) so private keys never appear in argv.
   - `"socks5_tunnel"`: adds a constrained `/32` host route inside `belljar-vm-<slot>` for ONLY the resolved SOCKS5 proxy IP via `10.201.<slot>.1`, routes `0.0.0.0/0` through `ptun<slot>`, restricts host `belljar_host_<slot>` forward/masquerade strictly to `<proxyIp>` (`tcp/udp dport <proxyPort>` plus `udp dport 1024-65535` for RFC 1928 same-host ephemeral UDP relays; distinct-IP UDP relays require a custom host underlay or WireGuard mode), and spawns `hev-socks5-tunnel` or `tun2proxy` with a `0600` temp config recorded before write and zero-wiped + unlinked on teardown.
5. **Guest `init.c` Contract:**
   - When `belljar.netns_tap=1 belljar.guest_ip=<ip> belljar.gw_ip=<gw> belljar.mtu=1280` is passed on kernel cmdline, guest PID 1 configures `eth0` in pure C via Linux `AF_INET` ioctls (`SIOCSIFADDR`, `SIOCSIFNETMASK`, `SIOCSIFMTU`, `SIOCSIFFLAGS`, `SIOCADDRT`), writes `/etc/resolv.conf` (bind-mounting from `/tmp` on read-only ext4), enforces `nicCount === 1` (`eth0` only — fails closed otherwise), and launches Chrome without `--proxy-server` and with `--disable-features=DnsOverHttps` (preserving `--webrtc-ip-handling-policy=disable_non_proxied_udp`). When inspecting `/sys/class/net`, `guest/init.c` counts only device-backed Ethernet (`ARPHRD_ETHER`, type `1`) NICs, ignoring virtual kernel interfaces such as `sit0`, `tunl0`, `ip6tnl0`, `gre0`, `gretap0`, `erspan0`, and `bonding_masters`.
6. **Live coverage:** `direct_nat` has been exercised end to end on real `/dev/kvm` (native HTTP/3, DNS refusal, kernel SSRF drop, `seal_gate`, clean teardown on a `policy drop` host). `wireguard` and `socks5_tunnel` are covered by unit tests with a mocked system adapter only.
7. **Retryable Teardown Custody:** `NetnsTapSession.destroy()` tracks per-resource cleanup completion (DNS proxy close, confirmed tunnel exit, zero-wiped `0600` temp config, host `belljar_host_<slot>` table delete, veth/TAP delete, and `ip netns del`), never swallows errors, throws `NetnsTeardownError` while retaining slot custody if any step fails, and retries only remaining uncleaned steps on subsequent `destroy()` calls until every step succeeds. `FirecrackerLeaseProvider` awaits `netnsSession.seal()` and `netnsSession.destroy()` during teardown and retains slot/admission custody on failure.

## Building Guest Binary & Rootfs

> **Bring-Your-Own Google Chrome:** Rootfs images built with `--chrome-deb` contain Google Chrome under Google's Chrome Terms of Service. Do not commit, publish, or redistribute built rootfs images ([THIRD_PARTY.md](../THIRD_PARTY.md)).

```bash
# Build Ubuntu 24.04 Chrome rootfs (compiles static guest PID 1 init.c) & Ed25519-signed CohortManifest
sudo packages/sandbox/rootfs/build-rootfs.sh \
  --out-dir ./artifacts/cohort-1 \
  --chrome-deb ./google-chrome-stable_current_amd64.deb \
  --generate-keys
```

Guest `init.c` launches Chrome with `--proxy-server=http://127.0.0.1:18080` and `--proxy-bypass-list=<-loopback>` so loopback test targets route cleanly through guest proxy -> `AF_VSOCK CID 2:5002` -> host `HostEgressBroker`.
