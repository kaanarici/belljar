<div align="center">

# Belljar

**Real Chrome for AI agents, with network access you control.**

[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-3b82f6)](LICENSE)
[![Runtime npm deps: 0](https://img.shields.io/badge/runtime_npm_deps-0-22c55e)](package.json)

[Numbers](#measured-numbers) · [Quickstart](#quickstart) · [How it works](#how-it-works) · [Capabilities](#capabilities) · [Limits](#scope-and-limits) · [Docs](#documentation)

</div>

---

Belljar gives your agent a real headless Google Chrome and keeps four promises about it:

- **Secrets stay on their origin.** You register a secret once and the agent fills it by name. Requests that carry it to any other origin are blocked.
- **Egress is denied by default.** The browser reaches only the hosts you allow. Private, loopback and cloud-metadata addresses stay blocked even with `allow: ["*"]`.
- **Every action leaves a receipt.** Clicks, fills and network calls produce structured receipts you can sign with your own Ed25519 key.
- **Recorded runs replay without an LLM.** A signed trace compiles to deterministic steps that fail closed when the page drifts.

It runs on your laptop, behind a router on your own servers, or, on Linux with `/dev/kvm`, inside Firecracker microVMs that can be forked and hibernated (experimental).

> **Status:** v0.1, pre-release. Not on npm yet; run it from a clone. APIs may change.
>
> **Runtimes:** the server, CLI and full SDK need **Bun 1.4.4+**. A bundled SDK client also runs on **Node 24+** (everything except `openCdpEndpoint()`, which needs Bun).

## Paste this into your agent

```text
Set up Belljar for browser work: clone https://github.com/kaanarici/belljar, run `bun install` and
`bun run doctor`, then read skills/belljar/SKILL.md and follow it. Always open sessions with an explicit
allow-list, act on @eN refs from the latest snapshot, and fill passwords and codes only through
registered secrets.
```

To install the skill globally instead: `npx skills add kaanarici/belljar --skill belljar -g`, or `mkdir -p .agents/skills/belljar && belljar skill > .agents/skills/belljar/SKILL.md` from a clone.

## Measured numbers

All numbers come from pre-release builds on the hardware named in [docs/BENCHMARKS.md](docs/BENCHMARKS.md), which also gives sample sizes, method and rerun commands. Sample sizes are small; treat them as indicative, not as SLOs.

| What                                       | Result                                                                                                                                                                                                                                                                                           |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Real-Chrome self-check (`oracle --strict`) | 55/55 signals match on macOS Chrome 158; GPU-less Linux compares 50 of 55 (no WebGL). It compares Belljar against the same headless Chrome binary launched without automation, so it checks that Belljar adds no CDP drift. It does not show that a site's anti-bot system will let you through. |
| Live microVM fork density                  | 41 idle Chrome microVMs (40 clones + source on a 3-element page) at 43.1 MiB/clone PSS, excluding the shared `/dev/shm` fork snapshot; 768 MiB guest floor. 15 GiB / 8 vCPU `/dev/kvm` host. Clones share one tenant's state, so this is same-principal fan-out, not multi-tenant packing.       |
| Fork latency                               | 522-540 ms settled fork (n = 2); 1.6-2.6 s for the first fork after boot. RAM, JS heap and DOM carry over without a reload.                                                                                                                                                                      |
| Warm checkout                              | 47 ms median (n = 5, 768 MiB guest) from a full `base_snapshot` pool. Refilling the pool takes ~5.5 s in the background; a cold microVM boot with Chrome takes ~2.3 s with a warm page cache.                                                                                                    |
| Hibernation                                | 0 MiB RAM while asleep (704 MiB sparse snapshot on disk), 427 ms to hibernate, 202 ms to wake from a warm page cache, no page reload.                                                                                                                                                            |
| Action cost                                | 7 CDP commands per click (~95-98 ms median on a local fixture, down from 13 / 158 ms). Diff snapshots cut 93.9% of tokens on a local fixture, where tokens are counted as characters / 4.                                                                                                        |
| Runtime npm dependencies                   | 0, enforced by `bun run check:boundaries`.                                                                                                                                                                                                                                                       |

The microVM rows need Linux x86_64 with `/dev/kvm` and are not run by any automated CI.

## Quickstart

You need Bun 1.4.4+ and Google Chrome (auto-detected, or set `BELLJAR_CHROME_PATH`).

```bash
git clone https://github.com/kaanarici/belljar.git && cd belljar
bun install
bun run doctor   # finds Chrome, cold-launches it, checks that egress is denied by default
```

Save this as `hn.ts` inside the clone and run `bun hn.ts`:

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
- `snapshot()` returns the page's accessibility tree. Each interactive node gets a ref such as `@e7`, which you can pass as an action `target`.
- To use a daemon or router instead of local Chrome, pass `createBrowser({ endpoint, apiKey })`. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
- On Node 24+, run `bun run build`, then import `packages/sdk/dist/index.js` (self-contained ESM with `.d.ts`).

## How it works

```mermaid
flowchart LR
  agent["Your agent<br/>(SDK or MCP)"]
  local["Local Chrome<br/>(laptop)"]
  router["Router + daemon<br/>(your servers)"]
  remote["Chrome or<br/>Firecracker microVM"]
  policy["Egress allow-list<br/>+ secret tripwire"]
  web(("Allowed sites"))

  agent -- "local" --> local
  agent -- "remote" --> router
  router --> remote
  local --> policy
  remote --> policy
  policy --> web
```

- **One browser per session.** Each session gets a fresh Chrome process or microVM. Every state change carries a generation number, so stale callers are rejected.
- **No main-world CDP.** Belljar drives Chrome over the DevTools pipe and never calls `Runtime.enable` in the page's main world. DOM reads and actions run in an isolated world.
- **Egress through a policy.** Browser traffic leaves through a host-side proxy that checks the allow-list and pins DNS. For HTTPS, the proxy sees only the `CONNECT` host and port; secret scanning and off-site redirect checks for HTTPS run inside the browser through CDP `Fetch`. The opt-in microVM `netns_tap` mode enforces policy in the kernel and at DNS instead. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#threat-model-summary).
- **Stateless routing.** Session handles are HMAC-signed, so any router replica can serve an existing session.

## Capabilities

### Origin-scoped secret handles

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser({
  onExfilAttempt: (e) => console.warn("blocked secret", e.secretName, "->", e.targetOrigin),
});
browser.registerSecret("db_pw", process.env.DB_PW ?? "", { allowedOrigins: ["https://app.example.com"] });

await using session = await browser.open({ allow: ["https://app.example.com"] });
await session.goto("https://app.example.com/login");
await session.act({ op: "fill", target: "@e7", secret: "db_pw" }); // @e7: the password field from snapshot()
```

The value is redacted from receipts, snapshots and traces. Requests that carry it to another origin are blocked and reported, including URL-encoded and base64 copies. Other transformations (encryption, splitting, compression) are not detected, so keep the allow-list tight.

### Forks, speculative branches, parked sessions

What `fork()` copies depends on the backend. On Firecracker it clones the whole microVM: RAM, JS heap and DOM, copy-on-write. On local Chrome it opens fresh browsers and replays cookies, storage and open tabs; page memory is not carried over. Firecracker forks and hibernation are experimental and need Linux with `/dev/kvm`.

```ts
import { createBrowser, createParkedSession, raceSession } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://example.com"] });
await session.goto("https://example.com");

const clones = await session.fork(3);

const { winnerIndex, value } = await raceSession(session, [
  (s) => s.goto("https://example.com/plan-a").then(() => s.snapshot()),
  (s) => s.goto("https://example.com/plan-b").then(() => s.snapshot()),
]); // branches are read-only by default; the parent is untouched

// Hibernates after 60 s idle and wakes on the next call.
const parked = createParkedSession(browser, session, { idleHibernateMs: 60_000 });
```

### Record once, replay without an LLM

```ts
import { generateKeyPairSync } from "node:crypto";
import { compileTrace, createBrowser, parseAndVerifyTrace } from "@belljar/sdk";

const { privateKey, publicKey } = generateKeyPairSync("ed25519");
const privateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://example.com"] });

const rec = session.startTraceRecording({ traceId: "checkout" });
await session.goto("https://example.com");
// ...snapshot and act as usual...
const signed = await rec.stop(privateKeyPem); // signed .belljartrace

const workflow = compileTrace(parseAndVerifyTrace(signed.ndjson, publicKeyPem));
await workflow.run({ session, egressPolicy: { allowedOrigins: ["https://example.com"] } });
```

Replay matches targets by role and name and fails closed when the page drifts. Read-only JSON GETs in the trace graduate to direct HTTP replay. `workflow.toTypeScript()` emits the same steps as code.

### Hooks, exclusive control, live view

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://example.com"] });

session.use({
  beforeAction: async (ctx) => {
    console.log("about to run", ctx);
    return ctx.allow();
  },
  onGate: async (ctx) => {
    const view = await ctx.openLiveView({ mode: "watch" }); // embeddable <iframe src>
    console.log("watch at", view.url);
    return ctx.continue();
  },
});

// Hand raw CDP to another controller. goto/act/run refuse with controller_busy until release().
const controller = await session.attach({ mode: "exclusive" });
await controller.release();
```

Existing Playwright code can drive a session, local or remote:

```ts
const { wsEndpoint, headers, release } = await session.attach({ compatibility: "playwright" });
const pw = await chromium.connectOverCDP(wsEndpoint, { headers }); // from playwright-core
await release();
```

`compatibility: "playwright"` turns on raw `Runtime.enable`, which pages can detect, so the self-check result above no longer holds while it is attached. The default `quiet` mode keeps it.

### Dialogs, uploads, one-time codes

Native `alert`/`confirm`/`prompt` dialogs are auto-handled by policy instead of hanging: they are dismissed by default, `session.setDialogPolicy("accept")` or a handler changes that, and `session.dialogs()` lists what happened. `browser.open({ uploadRoots: ["/abs/dir"] })` lets `upload` steps read files from those directories only. `browser.registerSecret(name, base32Seed, { allowedOrigins, type: "totp" })` fills the current 6-digit code by name, under the same origin rules as other secrets.

### MCP

`belljar mcp` serves the same sessions to Claude Code, Cursor, Codex or any MCP client, over stdio or loopback HTTP. APIs the session discovers can be added as tools at runtime. Replace the path with the absolute path to your clone:

```json
{
  "mcpServers": {
    "belljar": { "command": "bun", "args": ["/absolute/path/to/belljar/packages/cli/src/cli.ts", "mcp"] }
  }
}
```

Runnable OpenAI, Anthropic and local-model examples live in [examples/llm/](examples/llm/), including a multi-step observe-act loop (`agent-loop.ts`) that sends the model only snapshot diffs. The agent skill in [skills/belljar/SKILL.md](skills/belljar/SKILL.md) teaches coding agents the same workflow.

## Scope and limits

- **The secret tripwire is defense in depth.** It catches known secret values, and common encodings of them, leaving for the wrong origin. It does not replace the egress allow-list or least-privilege credentials.
- **Live forks are same-principal only.** A Firecracker fork copies memory, cookies and storage, so clones stay with the tenant that owns the source. Read-only branches block writes, but side-effecting GETs still go out.
- **Firecracker needs Linux x86_64 with `/dev/kvm`.** macOS and plain Linux run the local Chrome backend, which is not a multi-tenant boundary. The microVM paths are experimental and have no automated CI on real KVM.
- **Not an anti-bot tool.** Belljar does not solve or bypass CAPTCHAs or challenges. The self-check shows Belljar looks like the same Chrome without automation; whether a site lets that Chrome in depends on the site and your network exit.
- **Bring your own agent and your own Chrome.** Belljar ships no LLM loop and does not bundle or redistribute Chrome ([THIRD_PARTY.md](THIRD_PARTY.md)).

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): glossary, topology, package graph, session lifecycle, data lifetime, threat model
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): local, single router and HA (Postgres) setups; daemon, router, MCP and `BELLJAR_*` reference; systemd and Docker
- [docs/SANDBOX.md](docs/SANDBOX.md): Firecracker setup, `vsock_connect` vs `netns_tap`, KSM, rootfs builder
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): every number above, with method, sample size and how to rerun it
- [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [THIRD_PARTY.md](THIRD_PARTY.md)

## About Peel

Belljar is built by the team behind [Peel](https://peel.sh), which turns public URLs into deterministic APIs and needed a browser it could audit, isolate and replay while discovering how sites work. Belljar runs on its own with no dependency on Peel's cloud or services.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
