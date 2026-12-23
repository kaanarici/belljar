---
name: belljar
description: Drive a real headless Chrome safely with Belljar (egress allow-lists, @eN snapshot refs and diffs, origin-scoped secrets and TOTP, native dialogs, uploads, traces that replay without an LLM). Use when a task needs a browser: reading or acting on a web page, logging in, filling forms, scraping, or recording a repeatable flow, from the CLI, MCP, or the TypeScript SDK.
---

# Belljar

Belljar gives you a real headless Chrome with network access the caller controls. Egress is denied unless allowed, secrets are filled by name and never shown to you, and every action returns a receipt.

## Install

Needs Bun 1.4.4+ and Google Chrome (auto-detected, or set `BELLJAR_CHROME_PATH`).

```bash
git clone https://github.com/kaanarici/belljar.git && cd belljar
bun install
bun run belljar browse --help
```

From the clone, use `bun run belljar` wherever this guide says `belljar`. `bun run doctor` launches Chrome; help does not.

## Pick a surface

- **Shell (`belljar browse`)**: one persistent session across commands. Best for quick, interactive work.
- **MCP (`belljar mcp`)**: server-owned sessions separate from `browse`, exposed as `browser_*` tools for Claude Code, Codex, Cursor or OpenCode.
- **SDK (`@belljar/sdk`)**: full control from a Bun script: hooks, forks, secrets, traces.

## Core loop: observe, act, read the diff

1. Open with an explicit allow-list. Nothing else is reachable.
2. Snapshot: the page as text, in reading order. Every control has a ref, `@e7` in the page, `@f1e3` inside cross-origin iframe 1. In a sentence it reads `[its words @e7 /address]`, on a line of its own `button @e7 "its words"`. An address without a site is on this one. Open popups come first. `\@e7` is text of the page, not a ref.
   A line `... (cut at 500 nodes. Not shown: ...)` or `[+900 characters]` means there is more: search for it, or raise `maxNodes` or `maxTextLength`.
3. Act on a ref, ask for `returnSnapshot: "diff"`, and read only what changed.
4. Re-snapshot after navigation or when an action is refused with `stale_snapshot` or `target_not_found`.

```bash
belljar browse open https://news.ycombinator.com --allow https://news.ycombinator.com
belljar browse open https://news.ycombinator.com --allow https://news.ycombinator.com --read-only
belljar browse snapshot                 # the whole page with @eN refs
belljar browse snapshot --search refund # only lines with this text, from the whole page
belljar browse snapshot --interactive   # controls with context on long pages
belljar browse click @e12               # prints the effect
belljar browse snapshot --diff          # only lines that changed
belljar browse fill @e4 --stdin < value.txt   # value never echoed
belljar browse hover @e9
belljar browse back
belljar browse scroll 600
belljar browse dialog accept            # accept the NEXT dialog only, then dismiss (--persist keeps accepting, --text fills a prompt)
belljar browse dialogs                  # list auto-handled dialogs
belljar browse status                   # lease, readOnly, handoff state, tabs, unsupported features
belljar browse capabilities             # transport, role, readOnly, and which features browse can invoke
belljar browse close
```

Use `interactive: true` on MCP `browser_open` or `browser_snapshot`, or on SDK `session.snapshot()`, to find controls. Omit it to verify page text after acting. Each view tracks its own changes.

Rules that keep you out of trouble:

- **`allow` is required.** `--allow https://site` (repeatable). `*` opens the public web but private, loopback and cloud-metadata addresses stay blocked. Without it, every `goto` is refused (`EgressRefusedError`).
- **Use refs, not CSS selectors,** and use the newest snapshot's refs. Refs from an old snapshot are refused rather than clicking the wrong thing.
- **Read receipts.** `effect` tells you what happened (`confirmed`, `partial`, `unverifiable`, `suspected_noop`, `refused`). A refusal names its reason (`evidence.reason` in the SDK, `refusalReason` in MCP `browser_act`, for example `stale_snapshot`, `ambiguous_ref` or `controller_busy`); fix the cause instead of retrying blindly.
- **Keep snapshots small.** Prefer diffs. In code, `applySnapshotTokenBudget(snap, 3000)` trims static text but keeps every interactive ref.

## SDK

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });
await session.goto("https://news.ycombinator.com");

const snap = await session.snapshot();
const more = snap.find({ role: "link", name: "More" });
if (!more) throw new Error("More link not found");
const receipt = await session.act({ op: "click", target: more }, { returnSnapshot: "diff" });
console.log(receipt.effect, receipt.snapshot?.tree);
```

Steps for `act()`: `goto`, `click`, `hover`, `fill`, `type`, `select`, `press`, `scroll`, `back`, `forward`, `upload`, `waitFor`, `extract`, `eval`. `session.run([...steps])` runs a batch with one receipt.

`session.capabilities()` reports transport (`local` or `remote`), role, capability and `readOnly`, plus whether each feature (`watch`, recordings, downloads, uploads, dialogs, cookies, raw CDP, Playwright mode, live view, handoff, profiles, tabs, fork, humanize, request hooks, secrets) works on this session and the reason when it does not. Check it before reaching for a local-only feature on a remote session. `belljar browse capabilities` and MCP `browser_capabilities` list only features that surface can invoke (dialogs, tabs, handoff, humanize); others read `not_exposed_on_surface`. Local sessions on Node 24 report raw CDP and Playwright mode as `bun_runtime_required`.

Errors are typed: `EgressRefusedError`, `ActionRefusalError` (with `reason`), `LeaseRefusedError` (`outcome`, `reason`, `retryAfterMs`), `SessionClosedError` (`reason`, for example `gate_ended`), `ActionUnknownAfterDispatchError` (it may have happened: look at the page, do not repeat it), `SessionsLeftOpenError` (`leaseIds`; call `browser.close()` again).

## Secrets and TOTP

Never type a password or one-time code yourself. Register it once; fill it by name.

```ts
browser.registerSecret("app_pw", process.env.APP_PW ?? "", { allowedOrigins: ["https://app.example.com"] });
browser.registerSecret("app_totp", process.env.APP_TOTP_SEED ?? "", {
  allowedOrigins: ["https://app.example.com"],
  type: "totp", // base32 seed; each fill resolves the current 6-digit code
});
await session.act({ op: "fill", target: "@e7", secret: "app_pw" });
await session.act({ op: "fill", target: "@e9", secret: "app_totp" });
```

The value is resolved only on its allowed origins, redacted from receipts, snapshots and traces, and requests carrying it (or common encodings of it) to any other origin are blocked. On a remote session, register them on the session instead: `await session.registerSecret(name, value, { allowedOrigins })`.

In a screenshot a striped box covers every line and field where a registered secret can be read. The box means the value is there, not that the field is empty or broken. While the page holds a secret, its canvases are striped too, because a canvas can't be searched. If covering fails there is no picture and the error gives the reason: `secret_search_failed` and `secret_cover_failed` (try again, or use `snapshot`), or `secret_needs_png` (ask raw CDP for a PNG). Recordings leave out the moments when a secret can be read. A PDF, a live view, and a secret inside an image or video are not covered: don't open those to look for one.

## Native dialogs, uploads, cookies

- `alert`/`confirm`/`prompt` dialogs are auto-handled by policy instead of hanging and reported on action receipts when they fire. Default is dismiss (and accept `beforeunload`). A policy applies only to **future** dialogs: arm it before the step that opens one. Use `await session.setDialogPolicy("accept")`, `await session.setDialogPolicy({ accept: true, promptText: "Ada", once: true })` (next dialog only, then dismiss), or a local handler `(d) => ({ accept: true, promptText: "Ada" })`. `belljar browse dialog accept [--text "Ada"]` and MCP `browser_dialog` `action: "accept"` are one-shot by default; add `--persist` or `persist: true` to keep accepting. A one-shot accept (`once: true`) disarms back to dismiss when the next action or batch ends, even if no dialog fired. It also disarms when that action is denied before it runs: a refusal (for example `stale_snapshot` or `controller_busy`), a `beforeAction` hook deny or fault, or an MCP `browser_act` rejected on its arguments. Only that unspent one-shot accept disarms; a persistent accept or a newer policy stays. Arm it right before the step that opens the dialog. Read what happened with `await session.dialogs()` or `belljar browse dialogs`.
- Migration: `dialogs()` and `setDialogPolicy()` are async. Before: `session.setDialogPolicy("accept"); session.dialogs()`. After: `await session.setDialogPolicy("accept"); await session.dialogs()`.
- Uploads read only from allowed roots: `browser.open({ allow, uploadRoots: ["/abs/dir"] })`. Paths outside them, or with `..`, are refused. `upload` steps need SDK `uploadRoots`; `belljar browse` and MCP sessions configure no upload roots, so they refuse every upload.
- `session.cookieHeader(url)` returns the `Cookie` header the browser would send (for credentialed replay).

## Login walls and humans

For a human review, have your app show the temporary URL privately and wait for a decision. Do not log the URL. `askReviewer` is your app's callback, not a Belljar API.

```ts
const decision = await session.withHumanControl(async ({ url, expiresAtMs }) =>
  (await askReviewer(url, expiresAtMs)) ? "resume" : "cancel",
);
if (decision === "resume") await session.snapshot();
```

Only continue on `"resume"`. After cancellation, expiry or an error the session stays paused and every action is refused with `controller_busy`: call `withHumanControl()` again, or close the session. Never resume it yourself. `belljar browse handoff` only pauses; it does not open a viewer. `belljar browse resume` takes control back and prints a fresh snapshot: refs from before the handoff are stale. If a driver or person wrote and left without returning control, add `--reviewed` after you checked the page. `belljar browse stop` stops every writer at once, even while handed off. A watch view does not pause automation.

One writer at a time: SDK actions, a raw CDP owner socket and interactive live input share one writer turn. A driver or person who writes holds control until they return it or the session takes it back; the others get `controller_busy`, and an action carrying an older turn gets `stale_turn`.

## Record once, replay without an LLM

```ts
const rec = session.startTraceRecording({ traceId: "checkout" });
// ...goto, snapshot, act as usual...
const signed = await rec.stop(privateKeyPem); // signed .belljartrace
const workflow = compileTrace(parseAndVerifyTrace(signed.ndjson, publicKeyPem));
await workflow.run({ session, egressPolicy: { allowedOrigins: ["https://example.com"] } });
```

Replay matches by role and name and fails closed when the page drifts. Inspect any trace or receipts export with `belljar view run.belljartrace` (self-contained HTML timeline).

## MCP

```json
{ "mcpServers": { "belljar": { "command": "bun", "args": ["/abs/path/to/belljar/packages/cli/src/cli.ts", "mcp"] } } }
```

Tools: `browser_open` (pass `allow`, optional `readOnly`), `browser_snapshot`, `browser_act`, `browser_dialog` (one-shot accept by default, `persist: true` to keep accepting, dismiss, or list handled dialogs), `browser_screenshot`, `browser_tabs`, `browser_network_requests`, `browser_network_request`, `browser_detect_handoff`, `browser_yield` (human review: give the person `viewerUrl`; `resume` answers `waiting_for_person` until they press Return control there), `browser_call` (discovered tools), `browser_sessions`, `browser_capabilities`, `browser_close`.

## Playwright escape hatch

When you must run existing Playwright code against a Belljar session:

```ts
const { wsEndpoint, headers, release } = await session.attach({ compatibility: "playwright" });
const pw = await chromium.connectOverCDP(wsEndpoint, { headers });
// ...Playwright work...; goto/act/run on the session refuse with controller_busy until release()
await release();
```

`compatibility: "playwright"` enables raw `Runtime.enable`, which pages can detect. Use it only when you need it; the default `quiet` mode keeps Belljar matching plain Chrome on the 55-signal self-check.

## Do not

- Do not use `allow: ["*"]` when you know the sites; list them.
- Do not paste secrets into `fill` values, prompts, or logs; register them.
- Do not try to solve or bypass CAPTCHAs. Hand off to a human.
- Do not keep acting after a refusal without reading its reason.
