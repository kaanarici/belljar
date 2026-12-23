<div align="center">

# Belljar

**Real Chrome for agents. Run it yourself and hand control to a person when needed.**

[![CI](https://github.com/kaanarici/belljar/actions/workflows/ci.yml/badge.svg)](https://github.com/kaanarici/belljar/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-3b82f6)](LICENSE)
[![Runtime npm deps: 0](https://img.shields.io/badge/runtime_npm_deps-0-22c55e)](package.json)

[Quickstart](#quickstart) · [Human review](#human-review) · [How it works](#how-it-works) · [Limits](#scope-and-limits) · [Numbers](#measured-numbers) · [Docs](#documentation)

</div>

---

Belljar aims to keep automated Chrome as close to ordinary Chrome as possible. Run the same agent locally or on your own infrastructure. A page loading is not proof that the agent completed its task.

- **Secrets stay out of the agent's hands.** Register a secret once, locally or on a remote session, and fill it by name on the origins you allow.
- **Bring any model.** Give a browser a task with a local or hosted model, or drive it yourself. Belljar never picks or calls a model you did not configure.
- **Egress is denied by default.** The browser reaches only the hosts you allow. Private, loopback and cloud-metadata addresses stay blocked even with `allow: ["*"]`.
- **Every action leaves a receipt.** Clicks, fills and network calls produce structured receipts you can sign with your own Ed25519 key.
- **Recorded runs replay without an LLM.** A signed trace compiles to deterministic steps that fail closed when the page drifts.

It runs in-process, or behind a router on your own servers. Linux x86_64 with official Google Chrome is the primary platform, verified on every push and pull request in [GitHub Actions CI](.github/workflows/ci.yml) (static checks, SDK parity, release tarball smoke, `doctor`, strict Chrome `oracle`, Tier-1 `eval`, and the full test suite). macOS with local Chrome works for developer-local use. On Linux x86_64 with `/dev/kvm`, sessions can also run inside single-use Firecracker microVMs (experimental, no automated CI on real KVM).

> **Status:** v0.1, pre-release. Not on npm yet; install the [release tarballs](#install-from-release-tarballs) or run it from a clone. APIs may change.
>
> **Runtimes:** the server, CLI and full SDK need **Bun 1.4.4+**. A bundled SDK client also runs on **Node 24+** (everything except `openCdpEndpoint()`, which needs Bun).

## Quickstart

You need Bun 1.4.4+ and Google Chrome. On Linux, install [Google Chrome](https://www.google.com/chrome/) for your distribution. Run `bun run doctor` after installation: it launches Chrome, opens a page, and checks isolation, blocked sites and cleanup. Set `BELLJAR_CHROME_PATH` if you installed the binary outside the usual locations.

```bash
git clone https://github.com/kaanarici/belljar.git && cd belljar
bun install
bun run belljar open https://news.ycombinator.com
```

That prints the page. To click and fill in, keep a browser open between commands:

```bash
bun run belljar browse open https://news.ycombinator.com
bun run belljar browse eval 'document.querySelector(".titleline > a").href'
bun run belljar browse click --name More
bun run belljar browse snapshot
bun run belljar browse close
```

A session reaches the site it was opened on. To let it reach others, list all of them: `--allow https://a.example --allow https://b.example`. `belljar browse --help` lists the commands, and each has its own `--help`. To type just `belljar`, from any folder, run `(cd packages/cli && bun link)` once.

**A password the agent never sees.** Describe your secrets in a file that only you can read (`chmod 600 secrets.json`). The value itself stays in an environment variable:

```json
{ "secrets": [{ "name": "pw", "env": "APP_PASSWORD", "allowedOrigins": ["https://app.example.com"] }] }
```

```bash
bun run belljar browse open https://app.example.com/login --secrets-file secrets.json
bun run belljar browse fill --name Password --secret pw
```

It is filled on its own sites only, and hidden wherever the page shows it. MCP takes [the same file](#mcp).

### Install from release tarballs

`bun run pack:release` in a clone writes `dist-release/` with two self-contained tarballs and `SHA256SUMS.txt`. Neither has npm dependencies. Copy them to any machine and install them into your own project:

```bash
sha256sum -c SHA256SUMS.txt
bun add ./belljar-sdk-0.1.0.tgz ./belljar-cli-0.1.0.tgz   # or: npm install ./belljar-*.tgz
bunx belljar doctor
bunx belljar open https://news.ycombinator.com
mkdir -p .agents/skills/belljar && bunx belljar skill > .agents/skills/belljar/SKILL.md
```

`@belljar/sdk` imports on Node 24+ and Bun 1.4.4+. The `belljar` CLI (`doctor`, `browse`, `mcp`, `skill`, `view`) needs Bun on `PATH`, including under `npx`.

For MCP over stdio, run `bun run mcp` from the clone or [connect your agent](#mcp) with one line. The MCP server opens its own sessions. A named `browse` session belongs to the CLI daemon.

For an agent, see the [skill](skills/belljar/SKILL.md). For the SDK, save this as `hn.ts` inside the clone and run `bun hn.ts`:

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });

await session.goto("https://news.ycombinator.com");
await session.act({ op: "click", target: { role: "link", name: "More" } });
console.log((await session.snapshot()).tree);
```

A step names its target as the page does: `{ role: "button", name: "Send" }`, or just `{ name: "Email" }`. A part of the name is enough, in any case. The page is looked at when the step runs, for up to 3 seconds if the control is not there yet, so no snapshot is needed first. When several fit, the step is refused and lists them; `exact: true` asks for the whole name. `snapshot().find({ role, name })` follows the same rule.

Steps do what a person does with mouse and keyboard:

```ts
await session.act({ op: "drag", target: { name: "Write tests" }, to: "#done" });
await session.act({ op: "click", target: "@e7", button: "right" }); // or count: 2 for a double click
await session.act({ op: "click", target: { name: "Row 9" }, modifiers: ["Shift"] });
await session.act({ op: "click", target: { x: 420, y: 130 } }); // a point in session.screenshot()
await session.act({ op: "select", target: { name: "Toppings" }, value: ["Ham", "Cheese"] });
await session.act({ op: "press", key: "ControlOrMeta+a" });
await session.act({ op: "reload" });
```

`drag` works for what the browser drags (HTML5 drag and drop) and for libraries that follow the mouse, such as dnd-kit. Either end can be a point. A place that is covered or gone is refused before anything is touched, and a card that glides back is not `confirmed`. For a point, `receipt.evidence.hit` says what was there, such as `button "Send"`. `reload` is refused on a page that answered a form, since Chrome would send the form again. Python, Go, `browse act` and MCP take the same steps as JSON.

- `allow` is the egress allow-list. Leave it out and `goto()` fails closed. `allow: ["*"]` opens the public web but still blocks private, loopback, link-local and cloud-metadata addresses. `http://shop.com` and `https://shop.com` are two addresses: list both when the site sends http visitors to https. A redirect is followed to any address the list allows, so list `https://www.shop.com` too if `https://shop.com` sends visitors there. `egressPolicy: { followOffsiteRedirects: false }` (`egress` in Python, `Egress` in Go) refuses redirects to another origin, except from a site's http address to its own https one.
- `snapshot()` returns the page as text, in the order a person reads it. Links, buttons and fields stay in their sentences, each with a ref, which is what a model passes as `target`. CSS selectors work too.

  ```text
  text "The first web browser, called [WorldWideWeb @e99 /wiki/WorldWideWeb], was created in 1990."
  button @e7 "Sign in"
  ```

  Addresses on the page's own site leave the site out. Text of the page can't pass for a ref: there, `@e7` is written `\@e7`.
- An open dialog, menu, list, calendar or alert comes first. A long page is read from the screen on, up to 500 lines and controls. Whatever is cut, there or in a long text, says so and how to get it, and a page that goes on has `truncated: true`. `snapshot({ search: "refund" })`, `searchSnapshot(/refund/)`, `browse snapshot --search` and MCP `search` look through up to 10,000, and `maxNodes` and `maxTextLength` raise the limits.
- A second `snapshot()` tells only what changed since the one before, if the page is still the same document. `diff: false` always returns all of it.
- To find controls on a long page, use `session.snapshot({ interactive: true, diff: false })`, `browse snapshot --interactive` or `interactive: true` on MCP `browser_snapshot`. The view keeps the page header and each control's ancestors. Use a full snapshot to read status messages. Each view tracks its own diffs.
- `goto()` waits up to 30 s for a page on every client; `timeoutMs` changes that. A page that takes longer returns the outcome `action_unknown_after_dispatch` with "navigation timed out after 30 s", so check `receipt.outcome`. A site the session may not reach throws.
- The same script runs on a server when `BELLJAR_ENDPOINT` and `BELLJAR_API_KEY` are set, in every client. `createBrowser({ endpoint, apiKey })` says the same in code. See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). When every browser is busy, `open()` throws `LeaseRefusedError`; `open({ waitMs: 60_000 })` waits for one instead.
- A session ends by itself after 5 minutes. Ask for up to 24 hours with `ttlMs`, `--ttl-ms`, `ttl_ms` in Python or `TTLMs` in Go. It ends sooner when nobody has used it for 30 minutes, so a client that dies does not hold a browser all day. Calls, an attached driver, someone watching a live view and an open review link count as use. Asking for its status and a running recording do not. The next call then says that nobody used it, with the reason `idle_expired`.
- A session on a server is yours until the server says it is gone. If a connection breaks while one is made or ended, the client asks again under the same key. If nobody answers, `browser.close()` throws `SessionsLeftOpenError` with the ids that may still be open, and calling it again tries again. If an action was sent and not answered, or cancelled with its `signal`, the client asks the server whether it had begun. If not, it never will: a cancelled one throws an error with `code: "aborted"`. If it had begun, or nobody can say, it throws `ActionUnknownAfterDispatchError`: look at the page before you repeat it.
- On Node 24+, install the SDK tarball, or run `bun run build` and import `packages/sdk/dist/index.js` (self-contained ESM with `.d.ts`).

### When a step does not work

`goto()`, `act()` and `run()` throw when a step was refused or failed: no such control, a site the session may not reach, a paused session, an `expect` that was not met. The message says what happened and what to do next:

```text
ActionRefusalError: There is no button "Sent" on the page; there is button "Send". session.snapshot() shows what is on the page
EgressRefusedError: https://example.org is not in this session's allow list (origin_not_allowed). To allow it, open the session with allow: ["https://example.org", ...]
```

- `error.reason` is a code such as `target_not_found`, `ambiguous_ref`, `invalid_step` or `controller_busy`. `error.receipt` is the receipt. An `EgressRefusedError` is an `ActionRefusalError` too, so one `catch` gets both.
- **What may have worked does not throw.** If a click was sent and nothing shows what it did, the receipt says so: `effect` is `unverifiable` or `suspected_noop`, not `confirmed`. Look at the page before you repeat it. To be told when an outcome is missing, name it: `act(step, { expect: { textContains: "Thank you" } })`.
- **A loop that hands results to a model** passes `{ throwOnRefusal: false }` and gets every receipt back.
- `goto()` returns for a page that answers 404 or 403. It is a page; `status` tells.
- A click that opens a tab is `confirmed`, and `receipt.openedTab` names the tab. The session stays where it is until `session.switchTab(receipt.openedTab.targetId)`.

Python raises the same errors by the same names, and Go returns an `*ActionRefusalError`. `belljar browse` exits with 1, and MCP tools answer `isError`.

### Give it a task

Point it at any OpenAI-compatible server. This uses [Ollama](https://ollama.com) on your own machine, with no account or API key:

```bash
ollama pull qwen2.5:7b
bun run belljar browse open https://news.ycombinator.com --allow https://news.ycombinator.com
bun run belljar browse task "Open the comments of the top story" --model-url http://localhost:11434/v1 --model qwen2.5:7b
bun run belljar browse close
```

From the SDK, the same bounded loop takes any model. Each step is validated and run by Belljar, and the result says how it ended:

```ts
import { createBrowser, createOpenAICompatibleModel, runAgentTask } from "@belljar/sdk";

const model = createOpenAICompatibleModel({ baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" });
await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });
await session.goto("https://news.ycombinator.com");

const result = await runAgentTask(session, model, "Open the comments of the top story", { maxSteps: 5 });
console.log(result.status);
```

`qwen2.5:7b` finished every trial of a click and a three-step form on a 4-core server without a GPU, in 15 to 42 s each. A 3B model managed single clicks only. A finished run is the model's claim, not proof. Check the destination yourself when the outcome matters.

### One step in plain language

For a single step instead of a whole task, `observe` suggests steps without running them, `do` runs one, and `extract` returns data that matches your JSON schema. They use the same model:

```bash
export BELLJAR_MODEL_URL=http://localhost:11434/v1 BELLJAR_MODEL=qwen2.5:7b
bun run belljar browse open https://news.ycombinator.com --allow https://news.ycombinator.com
bun run belljar browse observe "the link to the next page"
bun run belljar browse do "open the next page"
echo '{"type":"object","properties":{"titles":{"type":"array","items":{"type":"string"}}},"required":["titles"]}' > titles.json
bun run belljar browse extract "the titles of the first three stories" --schema titles.json
bun run belljar browse close
```

From the SDK, save this as `plain.ts` inside the clone and run `bun plain.ts`:

```ts
import { createBrowser, createOpenAICompatibleModel, semantic } from "@belljar/sdk";

const model = createOpenAICompatibleModel({ baseUrl: "http://localhost:11434/v1", model: "qwen2.5:7b" });
await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });
await session.goto("https://news.ycombinator.com");

const page = semantic(session, model);
const { receipt } = await page.act("open the next page");
console.log(receipt.effect);
const { titles } = await page.extract<{ titles: string[] }>("the titles of the first three stories", {
  type: "object",
  properties: { titles: { type: "array", items: { type: "string" } } },
  required: ["titles"],
});
console.log(titles);
```

The model only proposes a step or data. Belljar checks it against the page and the schema, and refuses what does not fit. It cannot tell whether a title is the right one.

### Stay signed in

A profile keeps a site's cookies and storage, encrypted with your key, so the next session starts signed in. Save this as `signed-in.ts` inside the clone and run `bun signed-in.ts` twice. The first run prints a link where you sign in; the second needs nothing:

```ts
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  createBrowser,
  EncryptedProfileStore,
  FileProfileStorage,
  generateProfileMasterKey,
} from "@belljar/sdk";

const site = "https://news.ycombinator.com";
const keyFile = "belljar-profile.key"; // whoever has this file can open the saved login
if (!existsSync(keyFile)) writeFileSync(keyFile, generateProfileMasterKey(), { mode: 0o600 });
const store = new EncryptedProfileStore({
  masterKey: readFileSync(keyFile),
  storage: new FileProfileStorage("belljar-profiles"),
});
const profile = { store, profileId: "me", allowedOrigins: [site] };

await using browser = createBrowser();
await using session = await browser.open({ allow: [site], principalId: "me", profile });
if (session.profileVersion === undefined) {
  await session.goto(`${site}/login`);
  await session.withHumanControl(async ({ url }) => {
    console.log(`Sign in at ${url} then press Enter here`);
    for await (const _ of console) break;
    return "resume";
  });
  await session.saveProfile(store, profile);
}
await session.goto(site);
console.log((await session.snapshot()).tree);
```

Cookies and storage are saved only for `allowedOrigins`, and a profile opens only for the `principalId` that saved it. When the site signs you out, delete `belljar-profiles` and run it again.

### What each client can do

| Workflow                           | TypeScript SDK | CLI        | MCP | Python and Go |
| ---------------------------------- | -------------- | ---------- | --- | ------------- |
| Open, read, act, tabs, screenshots | yes            | yes        | yes | yes           |
| Upload and download files          | yes            | yes        | yes | yes           |
| Pause for a person, live view      | yes            | pause only | yes | yes           |
| Fill registered secrets            | yes            | yes        | yes | yes           |
| Stay signed in between runs        | yes            | yes        | yes | yes           |
| Record a run and download it       | yes            | yes        | yes | no            |
| Tasks with your model              | yes            | yes        | yes | no            |
| Persistent workspaces              | yes            | yes        | no  | no            |

`session.capabilities()` reports what the current session supports.

## Human review

Use `session.withHumanControl()` for local or remote review. Your app supplies `askReviewer`, which privately shows the temporary link and waits for a decision. Never log the link.

```ts
const decision = await session.withHumanControl(async ({ url, expiresAtMs }) =>
  (await askReviewer(url, expiresAtMs)) ? "resume" : "cancel",
);
if (decision === "resume") await session.snapshot();
```

The person has 5 minutes unless you pass `{ ttlMs }`. The session stays alive for all of it, even when it was opened for less, up to 24 hours from when it opened, or a lower limit the server's operator set. A review that does not fit is refused before the link is made. The same holds for `openLiveView({ mode: "interactive" })`, MCP `browser_yield`, and interactive links from Python and Go.

Belljar pauses agent input before sharing the view and revokes it before resuming. Only continue on an explicit `"resume"`. On cancellation, expiry or a review error the session stays paused on the server: every action is refused with `controller_busy`. Call `withHumanControl()` again to continue, with whatever the person had typed still on the page, or close the session.

Give each reviewer their own link: people who share one share its control. This holds a model to the person's answer. It does not hold your own code: your callback speaks for the person, `handoff().resume(undefined, { reviewed: true })` overrides them, and code with the session's credentials can copy its login into a new session. Give a model actions or MCP tools, not the session itself.

Over MCP there is no app in between, so the person decides on the page: `browser_yield` returns a link, and `resume` works only after they press **Return control** (**Resume** on a local session). The model sees that link: if it also has a shell or can send HTTP requests, it can press the button itself, so use `withHumanControl()` in your own app instead. A raw `openLiveView()` does not pause the agent.

For a manual pause only, use `bun run belljar browse handoff`, then `bun run belljar browse resume`. Neither command creates a viewer. `resume` prints a fresh snapshot, needs `--reviewed` when a driver or person wrote without returning control, and `browse stop` halts every writer at once. SDK actions, raw CDP owners and interactive live input share one writer turn, so only one of them can act at a time.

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
- **Egress through a policy.** Browser traffic leaves through a host-side proxy that checks the allow-list and pins DNS. For HTTPS, the proxy sees only the `CONNECT` host and port; secret scanning, and refusing off-site redirects when a session asks for that, run for HTTPS inside the browser through CDP `Fetch`. The opt-in microVM `netns_tap` mode enforces policy in the kernel and at DNS instead. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#threat-model-summary).
- **Stateless routing.** Session handles are HMAC-signed, so any router replica can serve an existing session.

## Capabilities

### Origin-scoped secret handles

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser({
  onExfilAttempt: (e) => console.warn("blocked secret", e.secretName, "->", e.targetOrigin),
});
await using session = await browser.open({ allow: ["https://app.example.com"] });
await session.registerSecret("db_pw", process.env.DB_PW, { allowedOrigins: ["https://app.example.com"] });
await session.goto("https://app.example.com/login");
await session.act({ op: "fill", target: { name: "Password" }, secret: "db_pw" });
```

A secret belongs to its session and is gone with it. A server holds the value in memory until then. A variable that is not set is refused by name: `db_pw is empty`. Python has `session.register_secret(name, value, allowed_origins=[...])` and Go `session.RegisterSecret(ctx, name, value, opts)`. `onExfilAttempt` works with local Chrome.

The value is redacted from receipts, snapshots and traces, and covered in screenshots ([limits](SECURITY.md#secrets-in-pictures)). Requests that carry it to another origin are blocked and reported, including URL-encoded and base64 copies. Other transformations (encryption, splitting, compression) are not detected, so keep the allow-list tight.

### Forks and speculative branches

`fork()` opens fresh isolated browsers (local Chrome or new microVMs) and replays the parent's cookies, storage and open tabs into each one. Page memory is not carried over, so every clone loads its pages again.

```ts
import { createBrowser, raceSession } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://example.com"] });
await session.goto("https://example.com");

const clones = await session.fork(3);

const { winnerIndex, value } = await raceSession(session, [
  (s) => s.goto("https://example.com/plan-a").then(() => s.snapshot()),
  (s) => s.goto("https://example.com/plan-b").then(() => s.snapshot()),
]); // branches are read-only by default; the parent is untouched
```

### Record once, replay without an LLM

```ts
import { compileTrace, createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://example.com"] });

const rec = session.startTraceRecording({ traceId: "checkout" });
await session.goto("https://example.com");
// ...snapshot and act as usual...
const trace = await rec.stop(); // signed .belljartrace (pass a privateKeyPem to pin your own key)

const workflow = compileTrace(trace);
await workflow.run({ session, egressPolicy: { allowedOrigins: ["https://example.com"] } });
```

Replay matches targets by role and name and fails closed when the page drifts. Read-only JSON GETs in the trace graduate to direct HTTP replay. `workflow.toTypeScript()` emits the same steps as code. When loading a `.belljartrace` file from disk, pass your pinned Ed25519 public key to `parseAndVerifyTrace(ndjson, publicKeyPem)` before compiling.

Recording works the same on local, daemon, and routed sessions:

- A session keeps up to 16 finished recordings, 64 MiB in total, and never drops one to make room. When it is full, the next recording is refused before it starts with `TraceRefusedError` (`reason: "trace_limit_exceeded"`). Reusing a `traceId` is refused too.
- A recording stops growing at 16 MiB. `stop()` still returns it, signed, with `droppedEntries` set, and `compileTrace` refuses it as `incomplete_trace`.
- `listTraces()` and `downloadTrace()` work until the session closes. After that, only a daemon with an artifact store still has the recordings, and the lease owner's API key reads them. Save local recordings before closing.

### Stay signed in

```ts
import { createBrowser } from "@belljar/sdk";

const site = "https://app.example.com";
await using browser = createBrowser();
await using session = await browser.open({ allow: [site], profile: "acct" });
await session.goto(`${site}/account`);

if (session.profile?.isNew) {
  // Nothing was saved under this name yet, so the session began empty. Sign in here, then:
  await session.saveProfile();
}
```

The next session with `profile: "acct"` starts with the same cookies and storage. `saveProfile()` keeps those of every site in `allow` or, with `"*"`, of the site the session is on; `allowedOrigins` names others. What the login already had of other sites stays. It refuses when there is nothing to save, such as on a blank page. A site can sign you out at any time, so check the page rather than `isNew` when it matters.

The name works the same everywhere. A login saved from the shell is there for an agent and for your code:

```bash
belljar browse open https://app.example.com/login --profile acct   # sign in, then:
belljar browse save-profile
belljar open https://app.example.com/account --profile acct        # read one page with it
```

Over MCP, `browser_open` takes `"profile": "acct"` and `browser_save_profile` saves it.

Logins are encrypted. Without a server they are in `~/.belljar/profiles`, with their key beside them in `master.key`, both readable only by your user. **That protects a login someone copies, not a stolen laptop:** whoever has both has the login. Set `BELLJAR_PROFILE_KEY` (32 bytes, hex or base64) to keep the key elsewhere. A server keeps its logins itself ([how](docs/DEPLOYMENT.md#saved-logins)).

### Files, and what outlives a session

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://jobs.example.com"] });
await session.goto("https://jobs.example.com/apply");

const resume = await session.uploadFile("./resume.pdf");
await session.act({ op: "upload", target: "input[type=file]", files: [resume.path] });

await session.act({ op: "click", target: { name: "Get CSV" } });
const file = await session.waitForDownload(); // each call returns the next one
await session.downloadFile(file.filename, "./report.csv");
```

An `upload` step sends only files the session was given with `uploadFile`, and its own downloads. So a model that writes the steps can't send another file of yours.

On a server, keep the session's id to read its recordings and downloads after the browser is gone:

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser(); // with BELLJAR_ENDPOINT and BELLJAR_API_KEY set
const session = await browser.open({ allow: ["https://jobs.example.com"], waitMs: 60_000 });
const { leaseId } = session.lease;

const recording = session.startTraceRecording({ traceId: "application" });
await session.goto("https://jobs.example.com/apply");
const { publicKeyPem } = await recording.stop();
await session.close();

await browser.downloadLeaseTrace(leaseId, "application", "./application.belljartrace", { publicKeyPem });
await Bun.write("./application.pub.pem", publicKeyPem); // `belljar trace compile` and `replay` need it
```

`browser.listLeaseDownloads(leaseId)` and `downloadLeaseArtifact()` do the same for files the page downloaded; a closed session that downloaded nothing answers `lease_not_found`.

Reading after close needs storage. Start every daemon and router with the same `--artifact-store-dir <dir>`, or `--artifact-store-s3-bucket <name>` for S3, R2 or MinIO. Without it, recordings and downloads end with the session.

A recording holds what the agent did, not what a person did in a live view. For that, `session.startRecording()` captures the screen as video.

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

The [self-check](#measured-numbers) covers default settings, not Playwright compatibility mode.

### Dialogs, PDFs, one-time codes

Native `alert`/`confirm`/`prompt` dialogs are auto-handled by policy instead of hanging and reported on action receipts when they fire. They are dismissed by default (`beforeunload` is accepted so navigation proceeds). A click whose only effect is an `alert` is `confirmed`; one that opens a `confirm` or `prompt` is not, because the default answer is no. To say yes, accept the next dialog and click again. A policy only applies to **future** dialogs, so arm it before the click that opens one: `await session.setDialogPolicy("accept")`, `await session.setDialogPolicy({ accept: true, promptText: "Ada", once: true })` (answer only the next dialog, then dismiss), or a local handler. `belljar browse dialog accept` and MCP `browser_dialog` with `action: "accept"` are one-shot by default: they accept the next dialog and dismiss any later surprise, unless you pass `--persist` or `persist: true`. A one-shot accept disarms back to dismiss when the next action or batch ends, even if no dialog fired, and also when that action is denied before it runs: a refusal (`stale_snapshot`, `controller_busy`), a `beforeAction` hook deny or fault, or an MCP `browser_act` rejected on its arguments. Only that unspent one-shot accept is disarmed; a persistent accept or a newer policy stays. A policy change waits for in-flight actions, and `await session.dialogs()` lists what happened.

Pass `enablePdfViewer: false` (or `belljar browse open --no-pdf-viewer`, or MCP `browser_open` with `enablePdfViewer: false`) to download direct `application/pdf` navigations instead of opening Chrome's built-in PDF viewer (Chrome aborts the page navigation with `net::ERR_ABORTED` as the download begins; retrieve the file via `waitForDownload()`, `listDownloads()`, or `downloadFile()`). `session.registerSecret(name, base32Seed, { allowedOrigins, type: "totp" })` fills the current 6-digit code by name, under the same origin rules as other secrets.

### MCP

`belljar mcp` gives any MCP client browsers of its own. For Claude Code, run this in the clone:

```bash
claude mcp add belljar -- bun "$PWD/packages/cli/src/cli.ts" mcp
```

Codex takes the same after `codex mcp add belljar --`. For Cursor, Claude Desktop and others, `bun run belljar mcp --print-config` prints the JSON to paste. Options go after `mcp` in both:

- `--secrets-file secrets.json`: passwords, keys and one-time codes. It is [the same file](#quickstart) as in the shell. The agent calls `browser_fill_secret` with `"secret": "pw"`, and never sees the value. For a one-time code, add `"type": "totp"` to the secret and give it the base32 seed.
- `--allow https://app.example.com`: the most that any session may reach. Without it, `browser_open` has to say. An agent that knows the name of one of your [saved logins](#stay-signed-in) can use it, so name the sites here if it should not reach all of them.
- `--allow-eval`: lets the agent run JavaScript on the page. It is off by default.

The 19 tools take up about 10,000 characters of an agent's context. `browser_open` answers with the address, title and status; the agent then reads what it needs with `browser_snapshot`, or asks for the page at once with `snapshot: true`. JSON APIs that a site was seen to use, and with `--allow-dynamic-mutations` its forms, become tools at runtime.

Runnable OpenAI, Anthropic and local-model examples live in [examples/llm/](examples/llm/), including a multi-step observe-act loop (`agent-loop.ts`) that sends the model only snapshot diffs. The agent skill in [skills/belljar/SKILL.md](skills/belljar/SKILL.md) teaches coding agents the same workflow.

## Scope and limits

- **The secret tripwire is defense in depth.** It catches known secret values, and [common encodings of them](SECURITY.md#which-copies-of-a-secret-are-blocked), leaving for the wrong origin. It does not replace the egress allow-list or least-privilege credentials.
- **Forks are same-principal only.** A fork copies cookies and storage, so clones stay with the tenant that owns the source. Read-only branches block writes, but side-effecting GETs still go out.
- **Platform verification.** Linux x86_64 with official Google Chrome is the primary platform, verified on every push and pull request by [GitHub Actions CI](.github/workflows/ci.yml) and locally via `bun run check:ci`. macOS with local Chrome works for developer-local use. Firecracker/KVM stays experimental with no automated KVM CI.
- **Firecracker needs Linux x86_64 with `/dev/kvm`.** macOS and plain Linux run the local Chrome backend, which is not a multi-tenant boundary. The microVM paths are experimental and have no automated CI on real KVM.
- **Capabilities are per surface.** `session.capabilities()` reports what the SDK can do. `belljar browse capabilities` and MCP `browser_sessions` with a `sessionId` report only features their commands or tools can invoke; the rest read `not_exposed_on_surface`. On Node 24, local sessions report raw CDP and Playwright mode as `bun_runtime_required`.
- **Not an anti-bot tool.** Belljar does not solve or bypass CAPTCHAs or challenges. The self-check shows Belljar looks like the same Chrome without automation; whether a site lets that Chrome in depends on the site and your network exit.
- **Bring your own model and your own Chrome.** Belljar includes a bounded task loop but no model, and does not bundle or redistribute Chrome ([THIRD_PARTY.md](THIRD_PARTY.md)).

## Measured numbers

All numbers come from pre-release builds on the hardware named in [docs/BENCHMARKS.md](docs/BENCHMARKS.md), which also gives sample sizes, method and rerun commands. Sample sizes are small; treat them as indicative, not as SLOs.

| What                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Real-Chrome self-check (`oracle --strict`) | Runs on every push and pull request on Linux x86_64 with official Google Chrome in [GitHub Actions CI](.github/workflows/ci.yml) (GPU-less runners compare 50 of 55 signals without WebGL; macOS Chrome compares all 55/55) and requires zero diffs. It compares Belljar against the same headless Chrome binary launched without automation, so it checks that Belljar adds no CDP drift. It does not show that a site's anti-bot system will let you through. |
| Warm checkout                              | 47 ms median (n = 5, 768 MiB guest) from a full `base_snapshot` pool. Refilling the pool takes ~5.5 s in the background; a cold microVM boot with Chrome takes ~2.3 s with a warm page cache.                                                                                                                                                                                                                                                                   |
| Action cost                                | 7 CDP commands per click (~95-98 ms median on a local fixture, down from 13 / 158 ms). Diff snapshots cut 93.9% of tokens on a local fixture, where tokens are counted as characters / 4.                                                                                                                                                                                                                                                                       |
| Runtime npm dependencies                   | 0, enforced by `bun run check:boundaries`.                                                                                                                                                                                                                                                                                                                                                                                                                      |

The microVM rows need Linux x86_64 with `/dev/kvm` and are not run by any automated CI.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): glossary, topology, package graph, session lifecycle, data lifetime, threat model
- [docs/STEALTH.md](docs/STEALTH.md): coherent geo-matched personas, human input physics, quiet-CDP invariants, engine-level gap map, `BELLJAR_CHROME_PATH`
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md): local, single router and HA (Postgres) setups; daemon, router, MCP and `BELLJAR_*` reference; systemd and Docker
- [docs/SANDBOX.md](docs/SANDBOX.md): Firecracker setup, `vsock_connect` vs `netns_tap`, warm pool, rootfs builder
- [docs/BENCHMARKS.md](docs/BENCHMARKS.md): every number above, with method, sample size and how to rerun it
- [SECURITY.md](SECURITY.md) · [CONTRIBUTING.md](CONTRIBUTING.md) · [THIRD_PARTY.md](THIRD_PARTY.md)

## About Peel

Belljar is built by the team behind [Peel](https://peel.sh), which turns public URLs into deterministic APIs and needed a browser it could audit, isolate and replay while discovering how sites work. Belljar runs on its own with no dependency on Peel's cloud or services.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
