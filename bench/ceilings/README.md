# Browser Architecture Physical Ceilings Suite

Architecture-independent measurements of the physical ceilings any browser runtime or orchestration layer lives under on this host. Zero `@belljar/*` imports; every Chrome launch uses `--headless=new`, `--use-mock-keychain`, a temporary `HOME` and profile directory, local loopback fixtures only, and full process-tree cleanup.

## Modules

1. `memory` ([src/bench-memory.ts](src/bench-memory.ts)): Chrome physical memory floor per browser process (default vs `--disable-gpu`), per `BrowserContext`, and per tab (same-origin vs distinct-origin), measured via macOS `footprint` (`Summary Footprint`, deduplicating shared physical pages) and cross-checked with `vmmap -summary`.
2. `density` ([src/bench-density.ts](src/bench-density.ts)): Single-process `BrowserContext` scaling ladder (1..105 contexts) measuring batch create latency, distributed probe latency, renderer process count, and deduplicated physical footprint until degradation.
3. `startup` ([src/bench-startup.ts](src/bench-startup.ts)): Cold Chrome process launch (WS and pipe) vs warm `Target.createBrowserContext` vs warm same-context `Target.createTarget`, plus teardown latency.
4. `transport` ([src/bench-cdp-transport.ts](src/bench-cdp-transport.ts)): Trivial CDP round-trip (`Browser.getVersion` and `Runtime.evaluate("1+1")`, n=1000) across stdio pipe (JSON and CBOR), direct loopback WebSocket, and in-browser MV3 extension page & service worker (`chrome.debugger.sendCommand`).
5. `json_cbor` ([src/bench-json-cbor.ts](src/bench-json-cbor.ts)): JSON vs CBOR CDP cost over `--remote-debugging-pipe` at 1, 100, and 1000 msg/s, unpaced saturation, binary `Page.captureScreenshot` framing, and JS codec micro-benchmarks.
6. `media` ([src/bench-media.ts](src/bench-media.ts)): 1280x720 screenshot (PNG, JPEG q80/q60, WebP q80 over WS-JSON and JPEG q80 over CBOR pipe) and 4s continuous `Page.startScreencast` frame rates, wire bytes, and end-to-end buffer copy counts.
7. `extraction` ([src/bench-extraction.ts](src/bench-extraction.ts)): `DOMSnapshot.captureSnapshot` (full and minimal) vs `Accessibility.getFullAXTree` vs `Runtime.evaluate` vs `DOM.getOuterHTML` on medium (`/flow`) and heavy 2,500-row (`/extract`) local fixtures.
8. `relay` ([src/bench-relay.ts](src/bench-relay.ts)): Competing RFC 6455 WebSocket CDP relay prototypes in Bun ([relays/bun-relay.ts](relays/bun-relay.ts)), Go ([relays/go-relay/main.go](relays/go-relay/main.go)), and Rust ([relays/rust-relay/src/main.rs](relays/rust-relay/src/main.rs)): 1-session real Chrome hop latency and 0/1/10/50/100 concurrent session physical footprint and throughput.

## Running

```bash
bun bench/ceilings/run.ts --out-json /tmp/c3-ceilings.json
```

Run a subset with `--only memory,relay`.
