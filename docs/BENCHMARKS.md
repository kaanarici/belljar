# Benchmarks

Belljar, plain Playwright and a self-hosted [Steel](https://github.com/steel-dev/steel-browser) do the same work on the same machine, in turns. Every number on this page has a command that measures it again.

**Rerun it.** On GitHub: Actions, Benchmarks, Run workflow. It also runs every Monday. The tables are in the run's summary and the raw attempts in its artifacts. On your own Linux machine with Chrome, Node 24, Bun, Docker and `sudo`:

```bash
sudo ip addr add 1.2.3.4/32 dev lo   # the shop's address, on this machine only
bun install && bun run bench         # or one part: bun run bench speed | memory | sessions | reading
```

**What takes part.** All of them come as they are, with no options that make them faster. Belljar and Playwright 1.66.1 drive the same Google Chrome 158, headless. Steel is the image its README starts (`ghcr.io/steel-dev/steel-browser`, digest `sha256:024ff01a…`) and brings Chrome 156. Belljar's server is `belljar daemon` with a key and a port. Everything here is self-hosted; it says nothing about anybody's hosted service.

**How to read it.** A cell is `median (lowest to highest)`, or one number when all were the same. A job that fails or never ends stays in the count and in the time. One run is one moment on shared machines: expect other milliseconds, and the same order. The tables below are from [this run](https://github.com/kaanarici/belljar/actions/runs/51253075037), measured on 23 December 2026 on GitHub's free `ubuntu-24.04` runners with 4 cores and 16 GB. Each part had a machine of its own, so compare within a table, not between them.

## The same job

Open a session, load a shop page with 400 rows, read it, fill in three fields, send the order, read the answer, close. A job counts when the shop has received that order exactly once. 20 rounds; everybody goes first equally often. `bun run bench speed`, AMD EPYC 7763.

| Milliseconds, n = 20 each                |              Whole job |  Time to a session | Load | Read | Fill 3 | Click, read | Close | Failed |
| ---------------------------------------- | ---------------------: | -----------------: | ---: | ---: | -----: | ----------: | ----: | -----: |
| **A browser started for each job**       |                        |                    |      |      |        |             |       |        |
| Belljar                                  |   **556** (533 to 609) |   259 (231 to 283) |   91 |   65 |     32 |          67 |    39 |      0 |
| Playwright                               |       811 (778 to 949) |   253 (238 to 321) |   73 |  227 |     62 |         121 |    70 |      0 |
| **Kept running**                         |                        |                    |      |      |        |             |       |        |
| Belljar, a new browser for each session  |   **228** (201 to 555) |       5 (3 to 242) |   46 |   51 |     23 |          62 |    35 |      0 |
| Playwright, one browser for all sessions |       537 (504 to 623) |     86 (75 to 106) |   68 |  228 |     46 |          99 |     5 |      0 |
| **Through a server**                     |                        |                    |      |      |        |             |       |        |
| Belljar, with its SDK                    |   **238** (220 to 593) |       7 (6 to 254) |   49 |   50 |     30 |          61 |    39 |      0 |
| Belljar, driven by Playwright            |       451 (427 to 857) |     14 (12 to 279) |   46 |  183 |     48 |         110 |    43 |      0 |
| Steel, driven by Playwright              | 3,123 (3,040 to 3,502) | 926 (859 to 1,064) |  883 |  251 |     84 |         191 |   795 |      0 |

A Belljar that is kept running has the next browser started before anybody asks, so its shortest times are those to be handed one. That begins with the third session: the first two, and any that comes when none is ready, wait for a browser to start. The steps show medians only. Their spread, and everybody's very first job on the cold machine, which is not in the table, are in the raw results.

[Another run](https://github.com/kaanarici/belljar/actions/runs/51247900039) on the same kind of processor, whole job in the order of the rows: 556, 815, 223, 548, 244, 458 and 3,135 ms.

## Memory

What the browsers and the server use together, 5 seconds after an order, with pages that several processes share counted once (PSS). The memory of the program that drives them is left out. `bun run bench memory`, AMD EPYC 7763.

| Megabytes, n = 3 each                    |       No session |      One session |             5 sessions | Each further one |
| ---------------------------------------- | ---------------: | ---------------: | ---------------------: | ---------------: |
| Belljar, kept running                    |                0 | 434 (432 to 434) | 1,349 (1,346 to 1,350) | 229 (228 to 229) |
| Belljar server                           |    44 (44 to 45) | 514 (508 to 514) | 1,427 (1,425 to 1,427) | 228 (228 to 230) |
| Playwright, a browser for each session   |                0 | 453 (452 to 461) | 1,152 (1,151 to 1,153) | 175 (173 to 175) |
| Playwright, one browser for all sessions | 307 (306 to 310) | 462 (449 to 462) |       768 (756 to 769) |               77 |
| Steel server                             | 699 (694 to 700) | 782 (780 to 783) |       one session only |                  |

With 5 sessions Belljar's figures include up to two browsers that it keeps ready while sessions keep coming.

## Sessions on one machine

Sessions are opened one after the other, each with an order of its own, until the server says no or the machine has 1 GB of memory left. Then all of them order at the same moment. `bun run bench sessions`, Intel Xeon 6975P-C.

| n = 3 each                               | Sessions open at once |                                      What ended it |  Memory each, MB | Orders that arrived | Seconds until all had |
| ---------------------------------------- | --------------------: | -------------------------------------------------: | ---------------: | ------------------: | --------------------: |
| Belljar server                           |         74 (74 to 75) | It refused the next one, to keep memory in reserve | 163 (155 to 163) |          223 of 223 |    10.2 (9.9 to 10.2) |
| Belljar, in your program                 |         74 (74 to 76) | It refused the next one, to keep memory in reserve | 156 (156 to 163) |          224 of 224 |   14.9 (10.8 to 20.2) |
| Playwright, a browser for each session   |         78 (76 to 79) |                                          1 GB left | 173 (171 to 176) |          233 of 233 |   18.1 (17.2 to 23.9) |
| Playwright, one browser for all sessions |                   200 |                          The benchmark's own limit |    62 (61 to 62) |          600 of 600 |   49.3 (45.6 to 49.6) |
| Steel server                             |                     1 |                  A new session ends the one before | 316 (220 to 366) |              3 of 3 |      0.7 (0.7 to 0.8) |

"Memory each" is by how much the machine's free memory fell, divided by the sessions. Seconds are for a different number of orders in each row.

## What an agent has to read

Characters of the text an agent gets for a public page, two seconds after it loaded: Belljar's `snapshot()` against Playwright's own `ariaSnapshot({ mode: "ai" })`, the text its agent tools use. "Words" is the share of the different words a person sees on the page that are in that text. 3 rounds, no failed visits. `bun run bench reading`, Intel Xeon 6975P-C.

| Characters, n = 3 each           |                   Playwright | Words |                       Belljar | Words |
| -------------------------------- | ---------------------------: | ----: | ----------------------------: | ----: |
| news.ycombinator.com             |    42,259 (42,257 to 42,259) | 99.7% |                    **11,210** | 99.7% |
| en.wikipedia.org, "Web browser"  | 130,577 (130,577 to 133,877) | 99.8% | **32,361** (32,361 to 32,729) | 86.8% |
| the same, `maxNodes: 10000`      |                              |       | **54,271** (52,272 to 54,271) | 99.8% |
| developer.mozilla.org, "HTTP"    |    43,865 (43,777 to 43,881) |  100% | **21,380** (21,364 to 21,438) |  100% |
| github.com, microsoft/playwright |                       73,632 | 99.5% |                    **28,870** | 99.7% |
| books.toscrape.com               |                       31,616 |  100% |                     **9,718** |  100% |

## Where Belljar loses

- **Memory.** Each session has a browser of its own, so that nothing of one can reach another. A Playwright that shares one browser needs 77 MB for each further session, Belljar about 230, which includes up to two browsers that wait for the next sessions.
- **Many sessions.** Plain Playwright fits a few more on the machine (78 against 74), because Belljar keeps a tenth of the memory free, and more than twice as many when they share one browser.
- **A full machine in one Node program.** When all 74 sessions order at the same moment, that takes 15 seconds, on a server 10. Why is not known yet.
- **Closing a session** ends a browser: 35 ms, against 5 for a page in a shared one.
- **The second session of a program** waits for its browser to start, about 250 ms. From the third on one is ready. `warmup()` has them ready from the start.
- **Long pages.** A snapshot stops at 500 lines and controls and says what is left out. On the Wikipedia article that is 13% of the words: footnotes and lists of links, not the text of the article. `maxNodes` reads on.

## Other numbers with a command

| Command                                                        | What it shows                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run oracle -- --strict`                                   | 55 signals a page could notice (TLS, HTTP/2, headers, `navigator`, WebGL, screen) are the same as in that Chrome started without automation; 50 without a GPU. Runs in every CI run. It does not cover sessions driven by Playwright, and says nothing about whether a site lets you in. |
| `bun run eval`                                                 | 15 awkward jobs pass and leave no process behind. Runs in every CI run.                                                                                                                                                                                                                  |
| `bun test packages/runtime/test/action-latency-budget.test.ts` | A click costs at most 7 commands to Chrome.                                                                                                                                                                                                                                              |
| [Self-host check](../.github/workflows/self-host.yml)          | Load, recovery and killed parts on fresh servers installed from [DEPLOYMENT.md](DEPLOYMENT.md).                                                                                                                                                                                          |
| [Sandbox on KVM](../.github/workflows/sandbox-kvm.yml)         | Browsers in real microVMs. It measures no speed.                                                                                                                                                                                                                                         |
