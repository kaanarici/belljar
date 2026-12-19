# Public web checks

Run from the root on macOS with Bun, Google Chrome, ps and pgrep. This makes real public requests. It needs no model, user account, proxy service or installed daemon. Each task gets a new home. Belljar starts and stops its own private daemon for each Chrome task. The two sign-in forms use the site's public demonstration pair and disposable example inputs. Other browser sessions use read-only egress.

```sh
root=$(mktemp -d /tmp/exp-realworld-XXXXXXXX)
isolated() {
  env -i PATH="$PATH" HOME="$root" TMPDIR="$root/" CODEX_HOME="$root/codex" \
    CLAUDE_CONFIG_DIR="$root/claude" XDG_RUNTIME_DIR="$root" taskpolicy -c utility "$@"
}
isolated bun bench/realworld/suite.ts "$PWD/receipt.json"
```

The suite runs every task once on each path, then executes each mutation in a separate process. Exit 0 means all baseline tasks passed and all controls were detected. Exit 1 means at least one baseline task failed. Exit 2 means invalid instrumentation or a control without the expected paired pass and failure. Check the receipt even on failure. Individual reports are checkpointed under the temporary root. After inspecting it and checking for live processes with that root, remove only the directory created for this run.

For individual runs use the same isolated environment.

```sh
isolated bun bench/realworld/run.ts --only hn,scroll,selenium --out "$root/subset.json"
isolated bun bench/realworld/run.ts --plant-fault corrupt-extract --out "$root/corrupt.json"
isolated bun bench/realworld/run.ts --plant-fault break-scroll --out "$root/scroll.json"
isolated bun bench/realworld/run.ts --plant-fault drop-download --out "$root/download.json"
```

## What gets counted

- Fetch runs the public CLI dispatcher with text output or raw HTML mode for file checks. Chrome runs actual browse commands. A static fetch can miss a task that requires a transition, a child frame or a composed shadow tree. Those misses count. A PDF envelope and MIME check on fetch does not establish binary fidelity or PDF text extraction. Chrome must expose document text on PDF URLs. Printing a web page is a separate task.
- Match the expected page content after screening for challenges. Stop on challenge evidence. There is no retry, challenge interaction, persona override or gate solver. Other HTTP failures count as network errors. A missing fact, missing file or unchanged list is an assertion failure. CLI and protocol failures count separately. A click that reports unconfirmed activation is recorded and checked against the actual downloaded file without a second click.
- Latency starts before the first CLI spawn. It ends at the last assertion or failure, before teardown. Use nearest-rank percentiles over all attempts, including failures. One observation per path and URL is exploratory. Network conditions, site changes and concurrent host load matter.
- Traffic sums bytes read and written on sockets, including redirects. A Bun preload observes HTTP requests in fetch and external TCP connections in the private browser broker. It returns the original sockets unchanged. Fetch counts HTTP bytes above TLS, while the broker counts encrypted tunnel traffic. Loopback is excluded. The combined count sums these different boundaries and cannot establish bandwidth savings. Missing counters are null and excluded from measured totals. Fetch response body size is recorded separately. This is not a packet capture.
- Peak memory is the largest sampled sum of resident KiB in the CLI and daemon process trees divided by 1024. Nominal sampling is every 75 ms. Sampling can miss short peaks and shared pages can count twice. The driver is outside the tree. A final PID check includes previously seen children and detached processes matching the unique root. A surviving PID stops the run and preserves the task directory.
- The receipt records step names, content hashes, expected failure details, counts, versions, PIDs and file digests. It omits response bodies, form values and session state. The controls discard extracted output, omit a scroll and omit a download click. A network failure on the control is inconclusive.
