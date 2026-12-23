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
bun run belljar open https://news.ycombinator.com
```

From the clone, use `bun run belljar` wherever this guide says `belljar`. Each command has its own `--help`.

## Pick a surface

- **Shell (`belljar browse`)**: one persistent session across commands. Best for quick, interactive work.
- **MCP (`belljar mcp`)**: server-owned sessions separate from `browse`, exposed as `browser_*` tools for Claude Code, Codex, Cursor or OpenCode.
- **SDK (`@belljar/sdk`)**: full control from a Bun script: hooks, forks, secrets, traces.

## Core loop: observe, act, read the diff

1. Open with an explicit allow-list. Nothing else is reachable, by redirect either: list `https://www.example.com` too if `https://example.com` sends you there.
2. Snapshot: the page as text, in reading order. Every control has a ref, `@e7` in the page, `@f1e3` inside cross-origin iframe 1. In a sentence it reads `[its words @e7 /address]`, on a line of its own `button @e7 "its words"`. An address without a site is on this one. Open popups come first. `\@e7` is text of the page, not a ref.
   A line `... (cut at 500 nodes. Not shown: ...)` or `[+900 characters]` means there is more: search for it, or raise `maxNodes` or `maxTextLength`.
3. Act on a ref, or on a name you know: `{ role: "button", name: "Send" }`, in the shell `--name Send --role button`. A name is looked up on the page as it is now, so it needs no snapshot. Ask for `returnSnapshot: "diff"`, and read only what changed.
4. Re-snapshot after navigation, or when an action is refused with `stale_snapshot`, `ambiguous_ref` or `target_not_found`.

```bash
belljar open https://news.ycombinator.com             # one page, in one go
belljar browse open https://news.ycombinator.com      # keep it open; --read-only lets no write out
belljar browse snapshot                 # the whole page with @eN refs
belljar browse snapshot --search refund # only lines with this text, from the whole page
belljar browse snapshot --interactive   # controls with context on long pages
belljar browse click @e12               # prints the effect, and the tab if it opened one
belljar browse click --name Send --role button   # by what the page calls it; no snapshot needed
belljar browse fill --name Email ada@example.com
belljar browse text h1                  # the text of the page, or of what a selector matches
belljar browse eval document.title      # the value of any JavaScript
belljar browse fill --name Password --secret pw   # see "Secrets and TOTP"
belljar browse snapshot --diff          # only lines that changed
belljar browse fill @e4 --stdin < value.txt   # value never echoed
belljar browse hover @e9
belljar browse click @e9 --button right   # or --count 2, --modifiers Shift,ControlOrMeta
belljar browse drag @e3 @e8               # or --name Write --to-name Done; both ends can be a point: 120,80
belljar browse select @e5 Ham Cheese      # several, where the list takes them
belljar browse press ControlOrMeta+a
belljar browse reload
belljar browse back
belljar browse scroll 600
belljar browse dialog accept            # accept the NEXT dialog only, then dismiss (--persist keeps accepting, --text fills a prompt)
belljar browse dialogs                  # list auto-handled dialogs
belljar browse status                   # address, time left, tabs, secrets, and whether it is paused
belljar browse close
```

Use `interactive: true` on MCP `browser_snapshot` or SDK `session.snapshot()` to find controls. Omit it to verify page text after acting. Each view tracks its own changes.

Rules that keep you out of trouble:

- **Say which sites the session may reach.** `--allow https://site` (repeatable), or `allow` in MCP and the SDK. `*` opens the public web but private, loopback and cloud-metadata addresses stay blocked. `browse open <url>` without it allows that one site; in the SDK every `goto` is then refused (`EgressRefusedError`), and MCP needs it. The list cannot be widened later.
- **Use refs or names, not CSS selectors,** and use the newest snapshot's refs. Refs from an old snapshot are refused rather than clicking the wrong thing, and a name that fits several controls is refused with all of them listed, each with its ref. Whole words of a name are enough ("Delete" finds "Delete account"); a control with exactly that name wins.
- **Nothing hangs.** A page held by an endless script is refused with `page_not_responding`; go to a page again to get away from it.
- **A refused or failed step is an error.** The SDK throws, `browse` exits with 1 and MCP answers `isError`. The message says what to do next.
- **Read receipts.** `effect` tells you what happened (`confirmed`, `partial`, `unverifiable`, `suspected_noop`, `refused`). `unverifiable` and `suspected_noop` are no errors, and `browse` exits with 0: the step was sent, and nothing shows that it worked, so look at the page before you repeat it. Look first, too, when `browse` exits with 4: nobody can say whether it was done, as when no answer came. A click that opens a tab names it in `openedTab`; go there with `switchTab`. A refusal names its reason (`evidence.reason` in the SDK, `refusalReason` in MCP `browser_act`, for example `stale_snapshot`, `ambiguous_ref` or `controller_busy`); fix the cause instead of retrying blindly.
- **A long page is cut at 500 nodes.** The snapshot then has `truncated: true` and a line that names what is missing. Before you conclude something is not there, search: `browse snapshot --search "text"`, MCP `browser_snapshot` with `search`, or `session.searchSnapshot("text")`. A search reads up to 10,000 nodes, answers with at most 25,000 tokens (`--budget-tokens` for less), and its last line says when either cut something.
- **A page gets 30 s to load.** After that, one that can be used comes back with `isLoading: true`. When nothing came it is an error, "navigation timed out after 30 s". `belljar browse open` then closes its session, so open again. Every other command, MCP and the SDK keep the session: look at the page or try again.
- **A session lasts 5 minutes** unless you ask for more (`--ttl-ms`, `ttlMs`; at most 24 hours). However long you ask for, it ends after 30 minutes in which nobody used it (`idle_expired`): open a new one.
- **Keep snapshots small.** Prefer diffs. In code, `applySnapshotTokenBudget(snap, 3000)` trims static text but keeps every interactive ref.

## SDK

```ts
import { createBrowser } from "@belljar/sdk";

await using browser = createBrowser();
await using session = await browser.open({ allow: ["https://news.ycombinator.com"] });
await session.goto("https://news.ycombinator.com");

const more = { role: "link", name: "More" };
const receipt = await session.act({ op: "click", target: more }, { returnSnapshot: "diff" });
console.log(receipt.effect, receipt.snapshot?.tree);
```

Steps for `act()`, with their fields: `goto` (`url`), `click` (`target`, `button?`: `"right"` or `"middle"`, `count?`: 2 for a double click, `modifiers?`: a list of `Alt`, `Control`, `ControlOrMeta`, `Meta`, `Shift`), `drag` (`target`, `to`), `hover` (`target`), `fill` (`target`, and `value` or `secret`), `type` (`text`, or `secret` with a `target`; without a `target` it goes to what has the focus), `select` (`target`, `value`: one, or a list for several), `press` (`key`, also several together such as `Control+a`, `target?`), `scroll` (`deltaY`, `deltaX` or `y`, `target?`), `back`, `forward`, `reload`, `upload` (`target`, `files`), `waitFor` (`selector`, `text` or `networkIdle`), `extract` (`selector?`, `all?`, `schema?`) and `eval` (`fn`). A wrong field is refused by name before anything runs. For `click`, `drag`, `hover` and `scroll` a target can also be a point `{ x, y }` in the screenshot; `evidence.hit` says what was there. To write at a point, click it and then `type` without a target. `session.run([...steps])` runs a batch with one receipt and stops at the first step that fails.

`act()`, `run()` and `goto()` throw for a refused or failed step, with `reason` and `receipt` on the error. In a loop that hands results to a model, pass `{ throwOnRefusal: false }` and read `receipt.ok` and `receipt.error`.

`session.capabilities()` reports transport (`local` or `remote`), role, capability and `readOnly`, plus whether each feature (`watch`, recordings, downloads, uploads, dialogs, cookies, raw CDP, Playwright mode, live view, handoff, profiles, tabs, fork, humanize, request hooks, secrets) works on this session and the reason when it does not. Check it before reaching for a local-only feature on a remote session. `belljar browse capabilities` and MCP `browser_sessions` with a `sessionId` list only features that surface can invoke; others read `not_exposed_on_surface`. Local sessions on Node 24 report raw CDP and Playwright mode as `bun_runtime_required`.

Errors are typed: `ActionRefusalError` (with `reason` and `receipt`), its subclass `EgressRefusedError` (with `url`), `LeaseRefusedError` (`outcome`, `reason`, `retryAfterMs`), `SessionClosedError` (`reason`, for example `gate_ended`), `ActionUnknownAfterDispatchError` (it may have happened: look at the page, do not repeat it), `SessionsLeftOpenError` (`leaseIds`; call `browser.close()` again).

## Secrets and TOTP

Never type a password or one-time code yourself. Register it once; fill it by name.

In the shell and over MCP the person lists them in a file only they can read (`chmod 600`). Ask for one if you need a login and have no secret for it:

```json
{ "secrets": [{ "name": "app_pw", "env": "APP_PW", "allowedOrigins": ["https://app.example.com"] }] }
```

- Shell: `belljar browse open <url> --secrets-file secrets.json`, then `belljar browse fill --name Password --secret app_pw`.
- MCP: `belljar mcp --secrets-file secrets.json`. `browser_open` answers with the names, and `browser_fill_secret` fills one: `{"sessionId":"...","target":{"name":"Password"},"secret":"app_pw","submit":true}`.

`"type": "totp"` makes a base32 seed fill the code of the moment. In the SDK:

```ts
await session.registerSecret("app_pw", process.env.APP_PW, { allowedOrigins: ["https://app.example.com"] });
await session.registerSecret("app_totp", process.env.APP_TOTP_SEED, {
  allowedOrigins: ["https://app.example.com"],
  type: "totp", // base32 seed; each fill resolves the current 6-digit code
});
await session.act({ op: "fill", target: { name: "Password" }, secret: "app_pw" });
await session.act({ op: "fill", target: { name: "Code" }, secret: "app_totp" });
```

The value is resolved only on its allowed origins, redacted from receipts, snapshots and traces, and requests carrying it (or common encodings of it) to any other origin are blocked.

In a screenshot a striped box covers every line and field where a registered secret can be read. The box means the value is there, not that the field is empty or broken. While the page holds a secret, its canvases are striped too, because a canvas can't be searched. If covering fails there is no picture and the error gives the reason: `secret_search_failed`, `secret_cover_failed` and `picture_timed_out` (try again, or use `snapshot`), or `secret_needs_png` (ask raw CDP for a PNG). Recordings leave out the moments when a secret can be read, or when the page does not say in time whether one can; `gaps` in the manifest lists them. A PDF, a live view, and a secret inside an image or video are not covered: don't open those to look for one.

## Native dialogs, uploads, cookies

- `alert`/`confirm`/`prompt` dialogs are auto-handled by policy instead of hanging and reported on action receipts when they fire. A click whose only effect is an `alert` is `confirmed` with `evidence.alertRaised`, so do not click again. A `confirm` or `prompt` is a question, and the default answer is no: the click is then `unverifiable` and what it asked about has not happened. If you want it to happen, accept the next dialog (`belljar browse dialog accept`, MCP `browser_dialog` with `action: "accept"`, or `session.setDialogPolicy({ accept: true, once: true })`) and click again. Default is dismiss (and accept `beforeunload`). A policy applies only to **future** dialogs: arm it before the step that opens one. Use `await session.setDialogPolicy("accept")`, `await session.setDialogPolicy({ accept: true, promptText: "Ada", once: true })` (next dialog only, then dismiss), or a local handler `(d) => ({ accept: true, promptText: "Ada" })`. `belljar browse dialog accept [--text "Ada"]` and MCP `browser_dialog` `action: "accept"` are one-shot by default; add `--persist` or `persist: true` to keep accepting. A one-shot accept (`once: true`) disarms back to dismiss when the next action or batch ends, even if no dialog fired. It also disarms when that action is denied before it runs: a refusal (for example `stale_snapshot` or `controller_busy`), a `beforeAction` hook deny or fault, or an MCP `browser_act` rejected on its arguments. Only that unspent one-shot accept disarms; a persistent accept or a newer policy stays. Arm it right before the step that opens the dialog. Read what happened with `await session.dialogs()` or `belljar browse dialogs`.
- An `upload` step takes only files the session was given, by the path that returns: SDK `session.uploadFile(path)`, `belljar browse upload <path>` or MCP `browser_upload`. `await session.waitForDownload()` returns the next download, with the site's own name in `filename`, and `session.downloadFile(file.filename, dest)` fetches it.
- To stay signed in between runs, open with a name and save once signed in. Shell: `belljar browse open <url> --profile acct`, then `belljar browse save-profile`. MCP: `browser_open` with `profile`, then `browser_save_profile`. SDK: `browser.open({ allow, profile: "acct" })`, then `session.saveProfile()`. The first time it is empty, and the answer says so (`isNew`). The name works in all three.
- `session.cookieHeader(url)` returns the `Cookie` header the browser would send (for credentialed replay).

## Login walls and humans

For a human review, have your app show the temporary URL privately and wait for a decision. Do not log the URL. `askReviewer` is your app's callback, not a Belljar API.

```ts
const decision = await session.withHumanControl(async ({ url, expiresAtMs }) =>
  (await askReviewer(url, expiresAtMs)) ? "resume" : "cancel",
);
if (decision === "resume") await session.snapshot();
```

The person has 5 minutes unless you pass `{ ttlMs }`, and the session stays alive for all of it (up to 24 hours in total). Only continue on `"resume"`. After cancellation, expiry or an error the session stays paused and every action is refused with `controller_busy`: call `withHumanControl()` again, or close the session. Never resume it yourself. `belljar browse handoff` only pauses; it does not open a viewer. `belljar browse resume` takes control back and prints a fresh snapshot: refs from before the handoff are stale. If a driver or person wrote and left without returning control, add `--reviewed` after you checked the page. `belljar browse stop` stops every writer at once, even while handed off. A watch view does not pause automation.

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

```bash
claude mcp add belljar -- bun "$PWD/packages/cli/src/cli.ts" mcp   # in the clone
belljar mcp --print-config                                         # JSON for any other client
```

Answers are short unless you ask for more. `browser_open` gives the address, title and status, `browser_act` and `browser_fill_secret` what changed; `snapshot: true` on any of them adds the whole page.

- `browser_open` (`url`, `allow`, `profile`): a new session. `readOnly: true` lets no write out.
- `browser_snapshot`: the page as text with refs. On a long page use `search`, or `interactive` for controls only.
- `browser_act`: `steps`, with the fields listed above, after `gotoUrl` if given. `eval` needs a server started with `--allow-eval`.
- `browser_fill_secret`: a password or one-time code by name.
- `browser_save_profile`: after signing in, keeps the login for the next `browser_open` with the same `profile`.
- `browser_screenshot`, `browser_pdf`, `browser_tabs`, `browser_watch` (wait for the page to change).
- `browser_dialog`: answer the next alert, confirm or prompt; arm it before the step that opens one.
- `browser_download`: list downloads, or save one with `filename`. `browser_upload`: send a file, whose path an `upload` step takes.
- `browser_network_requests`: what the page loaded; with `requestId` and `part`, headers or body.
- `browser_yield`: give the person `viewerUrl` for a CAPTCHA, login or payment. `resume` answers `waiting_for_person` until they press Return control there. `detect` tells whether the page needs a person.
- `browser_fetch`: a page as markdown without a browser, 20,000 characters at a time.
- `browser_call`: a tool the site brought along, named in `dynamicTools`.
- `browser_trace`: record a run, and `replay` it without a model.
- `browser_sessions`: open sessions, or one with its features and secrets. `browser_close` ends one.
- With a model of the operator's (`--model-url`): `browser_nl_act`, `browser_nl_observe`, `browser_nl_extract`, `browser_nl_replay` and `browser_agent_run`.

## Playwright escape hatch

When you must run existing Playwright code against a Belljar session:

```ts
const { wsEndpoint, headers, release } = await session.attach({ compatibility: "playwright" });
const pw = await chromium.connectOverCDP(wsEndpoint, { headers });
// ...Playwright work...; goto/act/run on the session refuse with controller_busy until release()
await release(); // control is back; returns the page as Playwright left it
```

`compatibility: "playwright"` enables raw `Runtime.enable`, which pages can detect. Use it only when you need it; the default `quiet` mode keeps Belljar matching plain Chrome on the 55-signal self-check.

## Do not

- Do not use `allow: ["*"]` when you know the sites; list them.
- Do not paste secrets into `fill` values, prompts, or logs; register them.
- Do not try to solve or bypass CAPTCHAs. Hand off to a human.
- Do not keep acting after a refusal without reading its reason.
