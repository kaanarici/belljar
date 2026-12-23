# Benchmarks

Belljar, plain Playwright and a self-hosted [Steel](https://github.com/steel-dev/steel-browser) do the same work on the same machine, in turns. Every number on this page has a command that measures it again.

**Rerun it.** On GitHub: Actions, Benchmarks, Run workflow. It also runs every Monday. The tables are in the run's summary and the raw attempts in its artifacts. On your own Linux machine with Chrome, Node 24, Bun, Docker and `sudo`:

```bash
sudo ip addr add 1.2.3.4/32 dev lo   # the shop's address, on this machine only
bun install && bun run bench         # or one part: bun run bench speed | memory | sessions | reading
```

**What takes part.** All of them come as they are, with no options that make them faster. Belljar and Playwright 1.66.1 drive the same Google Chrome 158, headless. Steel is the image its README starts (`ghcr.io/steel-dev/steel-browser`, digest `sha256:024ff01a…`) and brings Chrome 156. Belljar's server is `belljar daemon` with a key and a port. Everything here is self-hosted; it says nothing about anybody's hosted service.

**How to read it.** A cell is `median (lowest to highest)`, or one number when all were the same. A job that fails or never ends stays in the count and in the time. One run is one moment on shared machines: expect other milliseconds, and the same order. The tables below are from [this run](https://github.com/kaanarici/belljar/actions/runs/51235685388), measured on 23 December 2026 on GitHub's free `ubuntu-24.04` runners with 4 cores and 16 GB. Each part had a machine of its own, so compare within a table, not between them.

## The same job

Open a session, load a shop page with 400 rows, read it, fill in three fields, send the order, read the answer, close. A job counts when the shop has received that order exactly once. 20 rounds; everybody goes first equally often. `bun run bench speed`, AMD EPYC 7763.

| Milliseconds, n = 20 each                |              Whole job | Time to a session | Load | Read | Fill 3 | Click, read | Close | Failed |
| ---------------------------------------- | ---------------------: | ----------------: | ---: | ---: | -----: | ----------: | ----: | -----: |
| **A browser started for each job**       |                        |                   |      |      |        |             |       |        |
| Belljar                                  |     945 (879 to 1,016) |  247 (231 to 262) |  156 |  137 |     84 |         171 |   135 |      0 |
| Playwright                               |   **795** (776 to 832) |  249 (232 to 276) |   75 |  226 |     61 |         115 |    71 |      0 |
| **Kept running**                         |                        |                   |      |      |        |             |       |        |
| Belljar, a new browser for each session  |   **415** (382 to 447) |        3 (2 to 5) |   73 |  101 |     48 |         119 |    67 |      0 |
| Playwright, one browser for all sessions |       531 (495 to 553) |     84 (73 to 91) |   65 |  229 |     46 |          98 |     5 |      0 |
| **Through a server**                     |                        |                   |      |      |        |             |       |        |
| Belljar, with its SDK                    |   **435** (417 to 721) |    14 (10 to 255) |   74 |  108 |     51 |         130 |    60 |      0 |
| Belljar, driven by Playwright            |     711 (674 to 1,026) |    21 (16 to 316) |   79 |  358 |     68 |         137 |    48 |      0 |
| Steel, driven by Playwright              | 3,070 (3,022 to 3,148) |  887 (847 to 924) |  874 |  249 |     83 |         189 |   788 |      0 |

A Belljar that is kept running starts the next browser before anybody asks, so its 3 and 14 ms are the time to be handed one. When none is ready, a session takes about 250 ms, which is where the server's slowest one comes from. The steps show medians only. Their spread, and everybody's very first job on the cold machine, which is not in the table, are in the raw results.

[A second run](https://github.com/kaanarici/belljar/actions/runs/51239527388) on a faster machine (Intel Xeon 6975P-C) half an hour later, whole job in the order of the rows: 621, 535, 273, 357, 304, 476 and 1,997 ms, none failed. A third less time for everybody, and the same order.

## Memory

What the browsers and the server use together, 5 seconds after an order, with pages that several processes share counted once (PSS). The memory of the program that drives them is left out. `bun run bench memory`, AMD EPYC 9V45.

| Megabytes, n = 3 each                    | No session |          One session |             5 sessions |  Each further one |
| ---------------------------------------- | ---------: | -------------------: | ---------------------: | ----------------: |
| Belljar, kept running                    |          0 |     704 (704 to 705) | 1,331 (1,328 to 1,331) |  157 (156 to 157) |
| Belljar server                           |         45 |     491 (491 to 492) | 1,402 (1,401 to 1,403) |  228 (227 to 228) |
| Playwright, a browser for each session   |          0 | **446** (445 to 446) | 1,129 (1,128 to 1,129) |  171 (170 to 171) |
| Playwright, one browser for all sessions |        285 |     447 (445 to 447) |   **753** (751 to 753) | **77** (76 to 77) |
| Steel server                             |        697 |     777 (777 to 783) |       one session only |                   |

Belljar's figures include the browsers it keeps ready: two when it runs in your program, and on a server one while sessions keep coming.

## Sessions on one machine

Sessions are opened one after the other, each with an order of its own, until the server says no or the machine has 1 GB of memory left. Then all of them order at the same moment. `bun run bench sessions`, AMD EPYC 7763.

| n = 3 each                               | Sessions open at once | What ended it                                      |   Memory each, MB |              Orders that arrived |   Seconds until all had |
| ---------------------------------------- | --------------------: | -------------------------------------------------- | ----------------: | -------------------------------: | ----------------------: |
| Belljar server                           |         77 (76 to 77) | It refused the next one, to keep memory in reserve |  161 (158 to 162) |                       230 of 230 | **14.9** (14.0 to 15.3) |
| Playwright, a browser for each session   |         83 (82 to 85) | 1 GB left                                          |  166 (163 to 167) |                       250 of 250 |     34.8 (33.7 to 35.9) |
| Playwright, one browser for all sessions |               **200** | The benchmark's own limit                          | **56** (55 to 57) | 584 of 600, the others timed out |     65.4 (63.4 to 66.5) |
| Belljar, in your program                 |                     8 | Its default limit                                  |  181 (172 to 223) |                         24 of 24 |                     0.8 |
| Steel server                             |                     1 | A new session ends the one before                  |  403 (317 to 419) |                           3 of 3 |                     1.2 |

"Memory each" is by how much the machine's free memory fell, divided by the sessions. Seconds are for a different number of orders in each row.

## What an agent has to read

Characters of the text an agent gets for a public page, two seconds after it loaded: Belljar's `snapshot()` against Playwright's own `ariaSnapshot({ mode: "ai" })`, the text its agent tools use. "Words" is the share of the different words a person sees on the page that are in that text. 3 rounds, no failed visits. `bun run bench reading`, Intel Xeon 6975P-C.

| Characters, n = 3 each           |                   Playwright | Words |                       Belljar |     Words |
| -------------------------------- | ---------------------------: | ----: | ----------------------------: | --------: |
| news.ycombinator.com             |                       42,157 | 99.7% |                    **11,112** |     99.7% |
| en.wikipedia.org, "Web browser"  | 130,577 (130,577 to 133,877) | 99.8% |                    **32,361** | **86.8%** |
| the same, `maxNodes: 10000`      |                              |       |                    **54,271** |     99.8% |
| developer.mozilla.org, "HTTP"    |    43,783 (43,781 to 43,871) |  100% | **21,396** (21,364 to 21,438) |      100% |
| github.com, microsoft/playwright |    73,634 (73,630 to 73,634) | 99.5% |                    **28,870** |     99.7% |
| books.toscrape.com               |                       31,616 |  100% |                     **9,718** |      100% |

## Where Belljar loses

- **Starting a browser for every job.** 945 ms against Playwright's 795. Belljar's session is up as fast, but loading takes 81 ms longer, the click 56 and closing 64. Keep `createBrowser()` or a server running.
- **Memory.** Each session has a browser of its own. A Playwright that shares one browser needs 77 MB for each further session, Belljar 157 to 228.
- **A click, and closing.** Kept running, a click and reading the answer take 119 ms against 98, closing 67 against 5.
- **Playwright on a Belljar server.** Reading the page the first time takes 358 ms, against 229 without the server.
- **Long pages.** A snapshot stops at 500 nodes and says so. On the Wikipedia article 13% of the words were missing until `maxNodes` was raised.
- **Many sessions.** Plain Playwright fits a few more on the machine (83 against 77), because Belljar stops earlier, and more than twice as many when they share one browser.
- **In your own program** Belljar stops at 8 sessions unless you say otherwise: `createBrowser({ admission: {} })` goes by the machine instead, as the server does.

## Other numbers with a command

| Command                                                        | What it shows                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun run oracle -- --strict`                                   | 55 signals a page could notice (TLS, HTTP/2, headers, `navigator`, WebGL, screen) are the same as in that Chrome started without automation; 50 without a GPU. Runs in every CI run. It does not cover sessions driven by Playwright, and says nothing about whether a site lets you in. |
| `bun run eval`                                                 | 15 awkward jobs pass and leave no process behind. Runs in every CI run.                                                                                                                                                                                                                  |
| `bun test packages/runtime/test/action-latency-budget.test.ts` | A click costs at most 7 commands to Chrome.                                                                                                                                                                                                                                              |
| [Self-host check](../.github/workflows/self-host.yml)          | Load, recovery and killed parts on fresh servers installed from [DEPLOYMENT.md](DEPLOYMENT.md).                                                                                                                                                                                          |
| [Sandbox on KVM](../.github/workflows/sandbox-kvm.yml)         | Browsers in real microVMs. It measures no speed.                                                                                                                                                                                                                                         |
