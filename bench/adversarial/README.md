# Local adversarial benchmark

From the repository root, use Bun with the workspace dependencies installed, Google Chrome, ffmpeg with libx264 and ffprobe on PATH. Keep at least 20 GiB free. The runner uses temporary homes, a local daemon, headless Chrome, loopback fixtures and a scripted model. On macOS it starts each worker under utility scheduling. Belljar supplies Chrome's mock keychain flag.

```sh
bun bench/adversarial/run.ts --out /tmp/adv-bench-receipt.json
bun bench/adversarial/run.ts --scenarios spa,auth_fetch
```

Omit `--out` for JSON on stdout. Progress goes to stderr. The default is `--scenarios all`. The runner exits nonzero for a failed scenario, a timeout, missing process evidence or a leak. It runs selected scenarios serially and preserves failures.

| Selector     | Evidence                                                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spa`        | Hydration, Shadow DOM save and server readback, both frame controls, popup, blocked redirect and zero forbidden hits. A separate allowed partner serves the cross-origin frame. |
| `video`      | Three MP4s, H.264, yuv420p, distinct color transitions and duration within one second of each tab's first frame through stop. Startup is reported separately.                   |
| `auth_fetch` | Encrypted profile saved locally and restored by the daemon. Authenticated Markdown, anonymous refusal, two network refusals and process samples during browser-free fetch.      |
| `webhooks`   | Signed identical retries through 500, 500, 200 and a lease DELETE under 500 ms while the receiver withholds its reply.                                                          |
| `directory`  | Exact label matches, a prefix decoy, two tenants, and a fresh client resuming the same tab and cookie.                                                                          |
| `agent`      | Agent rubric v2. Both replay checks below must pass, along with the cross-mode control, false completion, malformed output and spending cap checks.                             |

### Agent replay rubric v2

Receipts carry `rubricVersion: "v2"`. The earlier unsplit rubric required zero total calls even with schema and judge enabled. Do not compare its pass rate with v2. Each pair starts with an empty action cache and repeats the same goal, URL and options on a freshly loaded order page. The fixture counts HTTP requests and actual dispatches.

| Required score           | Evidence on the second run                                                                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `actionOnlyReplayPassed` | No schema or judge. One cached click dispatches the order. `actionOnlyReplayModelCalls` must be **0** across all models.                                                                                                                                      |
| `structuredReplayPassed` | Same schema and independent judge on both runs. One cached click, **0** action-planning calls (`structuredReplayPlannerActionCalls`), **1** fresh extraction (`structuredReplayExtractionCalls`) and **1** fresh verification (`structuredReplayJudgeCalls`). |

`ActionCache` stores actions. Page data and verdicts must be fresh. The planner endpoint also handles extraction, so the structured replay's HTTP log reads `["planner", "judge"]`. Both requests must see the confirmed post-click page. The extraction must use the schema and cached step, and the judge must receive the proposed output. The separate `actionOnlyCalls` control removes schema and judge after a structured run and still requires zero calls. It cannot substitute for either identical replay.

`durationMs` includes worker startup and shutdown. `peakRssMiB` sums sampled resident memory across the worker and descendants, including shared pages. The parent samples the process table about every 60 ms plus scan time. Short-lived children can escape sampling. `leakedPids` counts tracked survivors after a two-second grace period, before forced cleanup. Discard performance interpretations when host load is high. Fixture results establish local behavior only.

The fixture also serves distinct same-name invoices at `/download?id=1` and `/download?id=2`, and a three-page print layout at `/print`. These are available for manual checks outside the six scored scenarios.
