<div align="center">

# Belljar

**A glass-box browser runtime for AI agents** · by [Peel](https://peel.sh)

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-3b82f6)](LICENSE)
[![Runtime deps: 0](https://img.shields.io/badge/runtime_deps-0-22c55e)](package.json)
[![Real-Chrome oracle: 55/55](https://img.shields.io/badge/real--Chrome_oracle-55%2F55-16a34a)](docs/BENCHMARKS.md#in-repo-commands)
[![MicroVM fork: 43.1 MiB](https://img.shields.io/badge/microVM_fork-43.1_MiB%2Fclone-7c3aed)](docs/BENCHMARKS.md#fork-checkout-and-hibernation)
[![TypeScript](https://img.shields.io/badge/TypeScript-Bun_1.4.4%2B_%C2%B7_Node_24%2B-3178c6?logo=typescript&logoColor=white)](docs/DEPLOYMENT.md)

[Numbers](#measured-numbers) · [Quickstart](#quickstart) · [How it works](#how-it-works) · [Capabilities](#capabilities) · [Limits](#scope-and-limits) · [Docs](#documentation)

</div>

---

Belljar runs real headless Google Chrome for your agent, with no CDP fingerprint drift and every byte of egress held by a host-side policy. Sessions can live on your laptop, behind a fleet router, or inside NIC-less Firecracker microVMs that fork copy-on-write in 43.1 MiB, hibernate to 0 MiB of RAM, and turn recorded runs into deterministic, LLM-free replays.

> **Status:** v0.1, pre-release. Not on npm yet; run it from a clone. APIs may change.

## Measured numbers

| What                          | Result                                                                                                                      | Where                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **Real-Chrome diff oracle**   | **55/55** signals matched, **0** diffs (JA4, ALPN, WebDriver, CDP leaks), before and after `snapshot()` + `run()`           | Same Chrome binary launched without automation · `bun run oracle -- --strict` |
| **Live microVM fork density** | **41** live Chrome microVMs (40 clones + source) at **43.1 MiB/clone** PSS, **8.6 GiB** RAM still free                      | 15 GiB / 8 vCPU `/dev/kvm`, Firecracker v1.18, Chrome 159                     |
| **Fork latency**              | **522–540 ms** settled fork (**1.6–2.6 s** first fork after boot); RAM, JS heap and DOM carried over without a reload       | Same host                                                                     |
| **Warm tenant-safe checkout** | **47.0 ms** p50 from the `base_snapshot` pool (**110×** faster than cold boot + Chrome; n = 5); fresh CRNG and fresh Chrome | Same host                                                                     |
| **Hibernation**               | **0 MiB** RAM while asleep · **427 ms** to hibernate · **202 ms** live wake, no page reload                                 | Same host                                                                     |
| **Action cost**               | **7** CDP commands (`~95 ms` with inline Myers diff, `~98 ms` plain click; was 13 / 158 ms) · **93.9%** fewer diff tokens   | Local Chrome · [docs/BENCHMARKS.md](docs/BENCHMARKS.md#action-cost)           |
| **Runtime npm dependencies**  | **0**                                                                                                                       | `bun run check:boundaries`                                                    |

Method, sample sizes and rerun commands for every row: [docs/BENCHMARKS.md](docs/BENCHMARKS.md).

## Quickstart

You need **Bun 1.4.4+** and **Google Chrome** (or set `BELLJAR_CHROME_PATH`).

```bash
git clone https://github.com/kaanarici/belljar.git && cd belljar
bun install
bun run doctor   # finds Chrome, cold-launches it, checks that egress is denied by default
```

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });

await session.goto("https://news.ycombinator.com");
const more = (await session.snapshot()).find({ role: "link", name: "More" });
if (!more) throw new Error("More link not found");

const receipt = await session.act({ op: "click", target: more }, { returnSnapshot: "diff" });
console.log(receipt.effect);
```

- `allow` is the egress allow-list. Leave it out and `goto()` fails closed. `allow: ["*"]` opens the public web but still blocks private, loopback, link-local and cloud-metadata addresses.
- Point the same code at a daemon or fleet: `createBrowser({ endpoint, apiKey })`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
- Node 24+: `bun run build`, then import `packages/sdk/dist/index.js` (self-contained ESM + `.d.ts`).

## How it works

```mermaid
flowchart LR
  subgraph agent["Your agent"]
    sdk["TypeScript SDK"]
    llm["BYO LLM loop"]
    mcp["MCP client"]
    cdp["Raw CDP · Playwright"]
  end

  subgraph control["Belljar"]
    api["SDK runtime<br/>hooks · baton · traces"]
    daemon["belljar-daemon<br/>leases · fencing"]
    fleet["belljar-router<br/>signed handles · placement"]
  end

  subgraph custody["Host egress custody"]
    broker["Allow-list · DNS pinning<br/>SSRF blocks"]
    trip["Secret tripwire<br/>origin-scoped handles"]
  end

  subgraph browser["Browser"]
    chrome["Quiet Chrome<br/>CDP over pipes"]
    vm["Firecracker microVM<br/>0 NICs · CoW fork · hibernate"]
  end

  web(("Allowed web"))

  llm --> sdk
  sdk --> api
  mcp --> api
  cdp --> fleet
  api --> fleet
  fleet --> daemon
  api -. "local" .-> chrome
  daemon --> chrome
  daemon --> vm
  chrome --> broker
  vm -- "vsock" --> broker
  broker --- trip
  broker --> web

  classDef a fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef c fill:#ede9fe,stroke:#7c3aed,color:#0f172a
  classDef g fill:#fee2e2,stroke:#dc2626,color:#0f172a
  classDef b fill:#dcfce7,stroke:#16a34a,color:#0f172a
  classDef n fill:#f1f5f9,stroke:#64748b,color:#0f172a
  class sdk,llm,mcp,cdp a
  class api,daemon,fleet c
  class broker,trip g
  class chrome,vm b
  class web n
```

- **One browser per session.** Each lease gets a fresh Chrome process or microVM. Every state change is fenced by a generation number.
- **Quiet control.** Belljar drives Chrome over the DevTools pipe and never calls `Runtime.enable` in the page's main world.
- **Egress on the host.** Browsers start sealed. Traffic leaves through a host-side allow-list with DNS pinning, re-checked after resolution.
- **Stateless routing.** Session handles are HMAC-signed, so any router replica can serve an existing session.

## Capabilities

### Egress custody and secret handles

```ts
await using browser = createBrowser({ onExfilAttempt: (e) => alert(e.secretName, e.url) });
browser.registerSecret("db_pw", process.env.DB_PW ?? "", { allowedOrigins: ["https://app.example.com"] });

await using session = await browser.open({ allow: ["https://app.example.com"] });
await session.act({ op: "fill", target: "@e7", secret: "db_pw" });
// The value never appears in receipts, snapshots or traces. Sending it to any other origin is blocked.
```

### Live forks, speculative branches, parked sessions

```ts
const clones = await session.fork(3); // Firecracker: CoW RAM/JS/DOM clone; local Chrome: cookies, storage & tabs

const { winnerIndex, value } = await raceSession(session, [
  (s) => s.goto(planA).then(() => s.snapshot()),
  (s) => s.goto(planB).then(() => s.snapshot()),
]); // branches are read-only by default; the parent is untouched

const parked = createParkedSession(browser, session, { idleHibernateMs: 60_000 }); // 0 RAM when idle
```

### Record once, replay without an LLM

```ts
const rec = session.startTraceRecording({ traceId: "checkout" });
// ...goto, snapshot, act as usual...
const signed = await rec.stop(privateKeyPem); // signed .belljartrace

const workflow = compileTrace(parseAndVerifyTrace(signed.ndjson, publicKeyPem));
await workflow.run({ session, egressPolicy }); // targets match by role + name; drift fails closed
```

Read-only JSON GETs in the trace graduate to direct HTTP replay. `workflow.toTypeScript()` emits the same steps as code.

### Hooks, controller baton, live view, MCP

```ts
session.use({
  beforeAction: async (ctx) => {
    await audit(ctx);
    return ctx.allow();
  },
  onRefusal: async (ctx) => ctx.retryAt(await pickRef(await ctx.snapshot())), // your LLM picks a new @eN
  onGate: async (ctx) => {
    const view = await ctx.openLiveView({ mode: "watch" }); // embeddable <iframe src>
    show(view.url);
    return ctx.continue();
  },
});
const controller = await session.attach({ mode: "exclusive" }); // hand raw CDP to another controller
```

`belljar mcp` serves the same sessions to Claude Code, Cursor, Codex or any MCP client, over stdio or loopback HTTP. APIs the session discovers can be added as tools at runtime.

```json
{
  "mcpServers": {
    "belljar": { "command": "bun", "args": ["/path/to/belljar/packages/cli/src/cli.ts", "mcp"] }
  }
}
```

Runnable OpenAI, Anthropic and local-model loops live in [examples/llm/](examples/llm/).

## Scope and limits

- **The exfiltration tripwire is defense in depth.** It catches known secret values leaving for the wrong origin. It does not replace the egress allow-list or least-privilege credentials.
- **Live forks are same-principal only.** A fork copies memory, cookies and storage, so clones stay with the tenant that owns the source. Read-only branches block writes, but side-effecting GETs still go out.
- **Firecracker needs Linux x86_64 with `/dev/kvm`.** macOS and plain Linux run the local Chrome backend, which is not a multi-tenant boundary. Live KVM runs are not part of default CI.
- **Bring your own agent and your own Chrome.** Belljar ships no LLM loop and does not bundle or redistribute Chrome ([THIRD_PARTY.md](THIRD_PARTY.md)). The oracle compares against the same Chrome without automation; it is a self-check, not a third-party detector.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): topology, package DAG, lease lifecycle, data custody, threat model
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): local, single router and Postgres HA; daemon, router, MCP and `BELLJAR_*` reference; systemd and Docker
- [docs/SANDBOX.md](docs/SANDBOX.md): Firecracker setup, `vsock_connect` vs `netns_tap`, KSM, rootfs builder
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): every number above, with method, sample size and how to rerun it
- [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [THIRD_PARTY.md](THIRD_PARTY.md)

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
