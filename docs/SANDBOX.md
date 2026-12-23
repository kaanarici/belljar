# Firecracker `/dev/kvm` sandbox

> **Experimental.** The Linux checks in [CONTRIBUTING.md](../CONTRIBUTING.md) compile `guest/init.c` and the host C helpers, syntax-check `rootfs/build-rootfs.sh`, and run `FirecrackerLeaseProvider` tests against an in-process fake VMM (`packages/sandbox/test/fake-vmm.ts`). The network of `netns_tap` runs on the real Linux kernel, with a stand-in for the guest. [A workflow of its own](../.github/workflows/sandbox-kvm.yml) builds an image and opens browsers in real microVMs whenever the sandbox, the engine, the daemon or their contracts change. It also kills a daemon and looks at what stays.

`@belljar/sandbox` runs single-use Firecracker microVMs on Linux x86_64 hosts with `/dev/kvm`. By default (`vsock_connect`) the VM has no NIC: guest browser traffic exits over vsock port `5002` into `HostEgressBroker` on the host, and control runs on vsock port `5001`. The opt-in `netns_tap` transport is described below.

## Guest requirements and RAM floor

A guest gets at least 768 MiB (`MIN_FIRECRACKER_MEM_SIZE_MIB`; the daemon's `--fc-mem-mib` defaults to 2048). With 512 MiB the kernel killed Chrome 159 for lack of memory. Every VM is an independent single-use guest; Belljar shares no guest memory pages across tenants.

A pool of started VMs (`bootStrategy: "warm_vm_pool"`, `warmChrome: true`) is what makes a session quick: the check on KVM requires one from the pool within a second. No speed or memory per VM is quoted here, because no command in this repository measures them.

## Prewarm the page cache at host boot (`MADV_POPULATE_READ`)

`packages/sandbox/host/prewarm-cache.c` synchronously populates cohort artifacts (`vmlinux`, `rootfs.ext4`, optional snapshot files) into the host page cache using Linux 5.14+ `madvise(addr, len, MADV_POPULATE_READ)` (`22`), falling back to `MADV_WILLNEED` + a volatile page-stride read when older kernels return `EINVAL`/`ENOSYS`.

```bash
# Compile host prewarm helper (zero warnings)
cc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o packages/sandbox/host/prewarm-cache

# Run directly on cohort artifacts (emits structured JSON stats)
./packages/sandbox/host/prewarm-cache /path/to/vmlinux /path/to/rootfs.ext4
```

From TypeScript, call `prewarmSandboxAssets(paths, options)` or enable `prewarmPageCache: true` (or invoke `provider.prewarm()`) on `FirecrackerLeaseProvider`. When the native `prewarm-cache` binary is not built, `prewarmSandboxAssets()` reads the files itself. `timeoutMs` bounds both.

## Opt-in per-VM `netns_tap` egress (native HTTP/3 and QUIC)

**Default transport (`egressTransport: "vsock_connect"`).** Every microVM boots with no NIC (`nicCount === 0`), and guest Chrome traffic goes `--proxy-server=http://127.0.0.1:18080` -> `AF_VSOCK CID 2:5002` -> host `HostEgressBroker`.

**Opt-in transport (`egressTransport: "netns_tap"`).** Gives stock Chrome 159 native HTTP/3 and QUIC (`X25519MLKEM768`) without `--proxy-server`. Policy is enforced in the kernel (private and metadata addresses blocked, outbound ports 80/443 only) and at DNS (domain allow-list). Select it directly on the daemon CLI via `--fc-egress-transport netns_tap` (and `--fc-netns-allow-ip-only-domain-policy` when binding `allowedHosts` or `allowedOrigins`), or via `BELLJAR_FC_EGRESS_TRANSPORT=netns_tap`:

> **Policy scope (`vsock_connect` vs `netns_tap`).** `netns_tap` works at L3/L4 and does not inspect HTTP or TLS. It enforces private and metadata address blocking, outbound ports `80`/`443` only (`tcp dport { 80, 443 }`, `udp dport 443`), and DNS-level domain allow-list rules. It does not check the HTTP `Host` header, TLS SNI, paths, `spkiPins`, redirects, or virtual hosts that share a CDN IP. Use default `vsock_connect` when you need per-origin enforcement: the host broker checks every request's destination host and port (for HTTPS, the `CONNECT` target) with DNS pinning. Binding `allowedOrigins` or `allowedHosts` to `netns_tap` fails with `NetnsPolicyIncompatibleError` unless the caller explicitly opts in via `netnsTap.allowIpOnlyDomainPolicy: true` (or `--fc-netns-allow-ip-only-domain-policy`; non-80/443 ports, non-HTTP(S) schemes, paths, `spkiPins`, loopback origins, `allowPrivateIps`, `stripResourceTypes`, `maxBytes`, and `followOffsiteRedirects: false` are always rejected).

1. **Per-VM network namespace, `/30` subnets and transit veth.** Each microVM receives a dedicated Linux network namespace (`belljar-vm-<slot>`), a single Firecracker virtio-net TAP (`ptap<slot>`, `PUT /network-interfaces/eth0`, `10.200.<hi>.<lo>/30`: gateway `.1`, guest `.2`, MTU `1280` so 1200-byte QUIC Initial packets never fragment), and a per-slot transit veth pair (`pvh<slot>` `10.201.<hi>.<lo+1>/30` in host root netns <-> `pvn<slot>` `10.201.<hi>.<lo+2>/30` inside `belljar-vm-<slot>`) in all three upstream modes (`direct_nat`, `wireguard`, `socks5_tunnel`).
2. **`nftables` rules and `seal_gate` (`inet belljar_vm_<slot>`).**
   - All `nft` batches are written to unique `0600` files in the VM's private folder, run via `nft -f <path>`, and removed at once (never `nft -f -`, which fails under Bun's Unix socketpair stdin on `nftables v1.0.9`).
   - `chain seal_gate` (`type filter hook forward priority -10`) runs before `chain forward` (`priority 0`) and before `ct state established,related accept`. It starts out as `drop`. Binding a lease empties it, once. When the lease ends, names are refused at once and the drop comes back in one atomic batch that also flushes `@allowed`, so active and new flows stop in kernel space. After that it cannot be opened again.
   - `input` and `forward` chains default to `policy drop`.
   - `prerouting` DNATs guest DNS (`<gatewayIp>:53` -> `<transitHostIp>:53`) with `postrouting` masquerade and an explicit `forward` allow strictly to `<transitHostIp>:53`; all other forwarded TCP/UDP traffic to ports `53` and `853` is dropped.
   - Unconditionally drops every private, loopback, CGNAT, link-local, cloud metadata (`169.254.0.0/16`), multicast, reserved, NAT64 (`64:ff9b::/96`), 6to4 (`2002::/16`), and Teredo (`2001::/32`) CIDR before any accept rule.
   - Outbound guest forwarding to `@allowed` (`flags timeout`) is limited to `tcp dport { 80, 443 }` and `udp dport 443`.
3. **Host DNS policy proxy (`DnsPolicyProxy`).**
   - Zero-dependency RFC 1035 UDP server (`Bun.udpSocket`) bound in the host root netns directly on `10.201.<slot>.1:53` (`pvh<slot>`, always local to the host netns, no relay processes).
   - Enforces Belljar's `EgressPolicy` (`allowedHosts`, `allowedOrigins`, and `allowPublicInternet`) with the same check as `HostEgressBroker`. An empty policy (`{}`) denies everything; raw IP literals, `localhost`, `.local`, `.internal`, `.localdomain`, `home.arpa`, and malformed names are always rejected.
   - Strips every resolved IP that `isPrivateOrReservedIp` knows; if all resolved IPs are private or reserved, responds with `REFUSED`.
   - Inserts approved public IPs into `nftables` `@allowed` before replying to guest Chrome; if `nft` fails, answers `SERVFAIL`.
   - Looks again whether the lease is still open after the lookup and after the insert, and answers `REFUSED` if it is not.
   - Asks the host's resolvers, or the one named by `netnsTap.upstreamDns`, through the runtime's own DNS client.
4. **Per-slot host table (`inet belljar_host_<slot>`) and upstream exit modes.**
   - Enables host-wide `net.ipv4.ip_forward=1` if it is off, and leaves it on after teardown. On a host whose own `FORWARD` policy is accept, that lets the host route other traffic too; set a drop policy if that matters.
   - Installs an atomic per-slot host table `table inet belljar_host_<slot>`, deleted when the VM ends.
   - **Hosts with a `policy drop` `table ip filter` (UFW, Docker).** At setup Belljar lists `table ip filter`. Only if `INPUT` or `FORWARD` has `policy drop` does it insert narrow accept rules for this slot's veth: DNS to the host proxy, forwarding for the slot, and the upstream peer when it is on the host. Each rule is tagged `comment "belljar-vm-<slot>"`. When the VM ends, Belljar lists the table again and deletes exactly the rules that carry this slot's tag.
   - The transit and guest ranges `10.201.0.0/16` and `10.200.0.0/16` are fixed. Avoid hosts whose own networks use them.
   - `"direct_nat"`: host `belljar_host_<slot>` forwards & masquerades `10.201.<slot>.2` (with defense-in-depth private-CIDR drops on host forward too).
   - `"wireguard"`: adds a constrained `/32` host route inside `belljar-vm-<slot>` for only the resolved WireGuard endpoint IP via `10.201.<slot>.1`, routes `0.0.0.0/0` through the tunnel, restricts host `belljar_host_<slot>` forward/masquerade strictly to `<wgPeerIp>:<wgPort>/udp`, and hands the config to `wg setconf` through a pipe, so private keys are neither on disk nor in argv.
   - `"socks5_tunnel"`: adds a constrained `/32` host route inside `belljar-vm-<slot>` for only the resolved SOCKS5 proxy IP via `10.201.<slot>.1`, routes `0.0.0.0/0` through the tunnel, restricts host `belljar_host_<slot>` forward/masquerade strictly to `<proxyIp>` (`tcp/udp dport <proxyPort>` plus `udp dport 1024-65535` for RFC 1928 same-host ephemeral UDP relays; distinct-IP UDP relays require a custom host underlay or WireGuard mode), and spawns `hev-socks5-tunnel` or `tun2proxy` with a `0600` config file that is zero-wiped and removed on teardown.
5. **Guest `init.c`.**
   - When `belljar.netns_tap=1 belljar.guest_ip=<ip> belljar.gw_ip=<gw> belljar.mtu=1280` is passed on kernel cmdline, guest PID 1 configures `eth0` in pure C via Linux `AF_INET` ioctls (`SIOCSIFADDR`, `SIOCSIFNETMASK`, `SIOCSIFMTU`, `SIOCSIFFLAGS`, `SIOCADDRT`), turns IPv6 off on it (nothing outside has a route for it), writes `/etc/resolv.conf` (bind-mounting from `/tmp` on read-only ext4), enforces `nicCount === 1` (`eth0` only; anything else fails closed), and launches Chrome without `--proxy-server` and with `--disable-features=DnsOverHttps` (preserving `--webrtc-ip-handling-policy=disable_non_proxied_udp`). When inspecting `/sys/class/net`, `guest/init.c` counts only device-backed Ethernet (`ARPHRD_ETHER`, type `1`) NICs, ignoring virtual kernel interfaces such as `sit0`, `tunl0`, `ip6tnl0`, `gre0`, `gretap0`, `erspan0`, and `bonding_masters`.
6. **Live coverage.** `direct_nat` has been exercised end to end on real `/dev/kvm` (native HTTP/3, DNS refusal, kernel SSRF drop, `seal_gate`, clean teardown on a `policy drop` host). `wireguard` runs on the real kernel in the tests, with a stand-in for the guest. `socks5_tunnel` is covered by unit tests only.
7. **Teardown that can be repeated.** When a VM ends, Belljar takes its network down piece by piece: DNS proxy, tunnel process, tunnel config, tagged host rules, host table, veth pair, network namespace. What is already gone is no failure. If anything else stays, it throws `NetnsTeardownError`, keeps the slot and the VM's place on the host reserved, and tries again until everything is gone.
8. **When a daemon is killed.** The kernel ends its VMs and tunnels at once (`setpriv --pdeathsig KILL`, of util-linux, in both transports). Networks stay until the next daemon with `netns_tap` starts: it holds the lock that only one daemon per host can have, so every `belljar-vm-<slot>` it finds is left over, and it removes them all before it starts a VM. At its start each Firecracker daemon also ends VMs whose own daemon is gone, which it tells by the process named in the VM's folder. VMs of a living daemon are left alone.

## Building the guest binary and rootfs

> **Bring your own Google Chrome.** Rootfs images built with `--chrome-deb` contain Google Chrome under Google's Chrome Terms of Service. Do not commit, publish, or redistribute built rootfs images ([THIRD_PARTY.md](../THIRD_PARTY.md)).

```bash
# Build Ubuntu 24.04 Chrome rootfs (compiles static guest PID 1 init.c) & Ed25519-signed CohortManifest
sudo packages/sandbox/rootfs/build-rootfs.sh \
  --out-dir ./artifacts/cohort-1 \
  --chrome-deb ./google-chrome-stable_current_amd64.deb \
  --generate-keys
```

The manifest's `renderProfileDigest` records the image's default render profile. Personas are chosen per lease, so the provider does not check that digest against each lease.

Guest `init.c` launches Chrome with `--proxy-server=http://127.0.0.1:18080` and `--proxy-bypass-list=<-loopback>` so loopback test targets route cleanly through guest proxy -> `AF_VSOCK CID 2:5002` -> host `HostEgressBroker`.
