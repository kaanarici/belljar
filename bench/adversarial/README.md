# Local adversarial benchmark

From the repository root, use Bun with the workspace dependencies installed, Google Chrome, ffmpeg with libx264 and ffprobe on PATH. Keep at least 20 GiB free. The runner uses temporary homes, a local daemon, headless Chrome, loopback fixtures and a scripted model. On macOS it starts each worker under utility scheduling. Belljar supplies Chrome's mock keychain flag.

```sh
bun bench/adversarial/run.ts --out /tmp/adv-bench-receipt.json
bun bench/adversarial/run.ts --scenarios spa,auth_fetch
```

Omit `--out` for JSON on stdout. Progress goes to stderr. The default is `--scenarios all`. The runner exits nonzero for a failed scenario, a timeout, missing process evidence or a leak. It runs selected scenarios serially and preserves failures.

| Selector     | Evidence                                                                                                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `spa`        | Hydration, Shadow DOM save and server readback, both frame controls, popup, blocked redirect and zero forbidden hits. A separate allowed partner serves the cross-origin frame.                                  |
| `video`      | Three MP4s, H.264, yuv420p, distinct color transitions and duration within one second of each tab's first frame through stop. Startup is reported separately.                                                    |
| `auth_fetch` | Encrypted profile saved locally and restored by the daemon. Authenticated Markdown, anonymous refusal, two network refusals and process samples during browser-free fetch.                                       |
| `webhooks`   | Signed identical retries through 500, 500, 200 and a lease DELETE under 500 ms while the receiver withholds its reply.                                                                                           |
| `directory`  | Exact label matches, a prefix decoy, two tenants, and a fresh client resuming the same tab and cookie.                                                                                                           |
| `agent`      | Schema and judge, identical cache replay, false completion, malformed output and spending cap. Identical replay must make zero model requests. The separate action-only control cannot satisfy this requirement. |

`durationMs` includes worker startup and shutdown. `peakRssMiB` sums sampled resident memory across the worker and descendants, including shared pages. The parent samples the process table about every 60 ms plus scan time. Short-lived children can escape sampling. `leakedPids` counts tracked survivors after a two-second grace period, before forced cleanup. Discard performance interpretations when host load is high. Fixture results establish local behavior only.

The fixture also serves distinct same-name invoices at `/download?id=1` and `/download?id=2`, and a three-page print layout at `/print`. These are available for manual checks outside the six scored scenarios.
