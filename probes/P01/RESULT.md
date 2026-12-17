# P01 result: agent restart with live client sockets and Chrome

Question: can the node agent restart or upgrade while every live client socket and its Chrome stay intact?
Code: `~/peel-browser/probes/P01/` (`owner.go`, `socket.ts`), raw JSON in `probes/P01/results/`. Host: Mac, 18 cores, 48 GiB, Chrome 159.0.8154.59 headless over `--remote-debugging-pipe`, Playwright `connectOverCDP` (playwright-core 1.66), temp HOME, `--use-mock-keychain`.

## Setup

* **Session process** (one per Chrome, `setsid`, outside the agent's group): owns Chrome over the pipe, terminates the client WebSocket itself, serves one controller, and answers `HELLO` on a local control socket with its PID, Chrome PID and start time.
* **Arm fd, per-session socket handoff.** The agent owns `127.0.0.1:port`. It peeks the request line with `MSG_PEEK` (no bytes consumed), then passes the accepted, unread TCP fd to the session with `SCM_RIGHTS` and closes its own copy. The session does the WS handshake. The agent holds no client socket after the handoff.
* **Arm term, stable shared terminator.** A separate long-lived process owns the port and every client socket and relays bytes to the session over a unix socket. The agent is control-only.
* **Restart.** `SIGKILL` the agent, then probe all 50 original sockets with `page.evaluate` while **no agent process exists**. Then start the other binary version (v1↔v2 alternate, so this also covers an upgrade) and re-adopt the sessions over IPC. Adoption time is measured from the kill until the new agent has HELLO'd every session and (in the fd arm) is listening again. After each restart a brand-new WS on a spare session checks that new routing works.
* **Oracles (independent of the agent).** Playwright `disconnected` event. A page-global counter incremented every 100 ms, so any reset means a new page or browser. Session and Chrome PIDs compared with the originals on every adoption.

## Results (n = 100 restarts × 50 real Playwright sockets per run, 2 runs per arm)

| Metric | Threshold | fd run 1 | fd run 2 | term run 1 | term run 2 |
|---|---|---|---|---|---|
| Client drops over 100 restarts | 0 | 0/50 | 0/50 | 0/50 | 0/50 |
| Browser replacements (PID change or JS counter reset) | 0 | 0 | 0 | 0 | 0 |
| Original sockets answering while no agent runs (min over 100) | n/a | 50/50 | 50/50 | 50/50 | 50/50 |
| New connections after restart | n/a | 100/100 | 100/100 | 100/100 | 100/100 |
| Adoption p50 / p95 (ms) | n/a | 20.7 / 70.2 | 21.3 / 79.5 | 18.8 / 34.3 | 34.5 / 120.6 |
| Adoption max (ms) | ≤1000 | **1834** | **1565** | **1090** | 284 |
| Restarts over 1000 ms | 0 | 2 | 2 | 1 | 0 |
| Agent's own adopt time p50 / max (ms) | n/a | 4.6 / 342 | 5.0 / 448 | 4.2 / 218 | 7.1 / 111 |
| Runtime kill (1 session process) | ≤1 lost | 1 lost, 49/49 siblings answer | same | same | same |
| Terminator kill | n/a | no such process | no such process | **49/49 lost** | **49/49 lost** |
| Steady probe latency p50 / p99 (ms), n≈20 400 each | n/a | 4.8 / 362 | 4.5 / 223 | 4.9 / 214 | 5.8 / 78 |
| Leftover processes | 0 | 0 | 0 | 0 | 0 |

Ephemeral group (agent launched with `-ephemeral`, each session watches a stdin pipe from the parent): after a `SIGKILL` of the parent, 0/50 sessions and 0/50 Chrome groups were alive at 0.5 s and at 2 s. **PASS.**

Load average (1 min) was 7 to 67 on 18 cores during the runs. Other workers shared the host: fd run 1 went 7→35, term run 1 32→31, fd run 2 27→37, term run 2 38→67.

## Verdict

| Alternative | Drops | Browser replacements | Adoption ≤1000 ms | Runtime kill ≤1 | Verdict vs threshold |
|---|---|---|---|---|---|
| Per-session socket handoff (fd) | PASS (0/10 000 socket-restarts) | PASS | **FAIL** (max 1834 ms, 4/200 over) | PASS | **FAIL on adoption tail only** |
| Stable shared terminator | PASS (0/10 000) | PASS | **FAIL** (max 1090 ms, 1/200 over) | PASS | **FAIL on adoption tail only**, plus terminator death loses every session |
| Ephemeral EOF | n/a | n/a | n/a | n/a | PASS (0 survivors at 2 s) |

What the data says:

1. **Continuity is solved by either arm.** Neither the client socket nor Chrome depends on the agent process once ownership is outside it. In both arms the original sockets answered while no agent existed at all.
2. **The adoption tail is process launch under host load, not the adoption protocol.** In the over-1000 ms restarts the agent's own adopt time was 10 to 342 ms (fd run 1) and at most 448 ms in any run. The rest was `fork/exec` and Go runtime start of the new binary while load was 35 to 67. The outliers came in bursts (fd restarts 8 to 10, term restarts 1 to 2). Both arms launch the same agent the same way, so the tail does not separate them.
3. **What separates the arms is the failure domain.** fd: a client socket's only owner is its session process, so the worst single-process loss is one session. term: the terminator is a second, non-upgradeable owner of every socket. Killing it lost 49/49 live clients, and upgrading it means the same thing. The terminator also adds a relay hop and a copy per direction. Steady probe p99 varied more between runs (78 to 362 ms) than between arms, so latency does not separate them at this load.

**Recommendation:** use the per-session handoff (fd). Fix the adoption tail by starting the new agent before stopping the old one: the old agent hands the listener fd over with `SCM_RIGHTS`, then exits. That removes `exec` time from the listener gap, so the new-connection gap becomes about zero, and adoption no longer includes process start. This is untested here.

## What would change the verdict

* **fd PASS on adoption:** a run on a quiet host (load < cores) with 0/100 over 1000 ms, or the pre-started successor agent above showing a max listener gap under 1000 ms at the same load.
* **fd loses:** a TLS client whose handshake fails after a pre-read handoff, or any drop at higher N or over a longer run.
* **term wins:** a requirement for one public port with routing that needs the decrypted path (no SNI/port routing). Even then, terminator upgrade continuity would need its own handoff.

## Not checked

* TLS: clients used plain `ws://`. Peek-then-pass of an encrypted stream and SNI routing are not exercised.
* The shard alternative (B). The terminator kill stands in for a shard crash losing k sessions.
* Linux, cgroups, KVM, systemd restart semantics.
* Restarting under real page workload. Pages were `about:blank` with a counter.
* Agent restart with an in-flight submit (that is P02).
