# Contributing to Belljar

Contributions are welcome under the Apache License, Version 2.0 ([LICENSE](LICENSE)). Per section 5 of that license, anything you submit in a pull request is licensed under Apache-2.0.

## Prerequisites

- Bun 1.4.4 or newer (`bun --version`). Belljar's server code uses Bun-native APIs (`Bun.serve`, `bun:sqlite`, `Bun.sql`, `Bun.udpSocket`), so Node can't run it. Use `bun install`, not `npm`.
- Google Chrome Stable (auto-detected, or set `BELLJAR_CHROME_PATH`). Many tests launch it.
- Node.js 24+ only if you want to check the bundled SDK in `packages/sdk/dist`.
- On Linux, `gcc` and `bash` if you touch the Firecracker C helpers or shell scripts.

## Package layout

Belljar is 11 workspace packages in a strict acyclic graph. The graph and its rules are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#11-package-dependency-dag). In short:

- No import cycles, and no imports between the L2 siblings (`bridge`, `oracle`, `runtime`, `sandbox`).
- No cross-package `/src/` deep imports. Import other packages through `@belljar/*`.
- Keep `packages/*/src/index.ts` as explicit named exports. Don't use `export *`.
- Never commit Google Chrome binaries, rootfs images built with `--chrome-deb`, or proprietary fonts ([THIRD_PARTY.md](THIRD_PARTY.md)).

## Code that runs in pages

What Belljar runs inside a page is ordinary TypeScript in `packages/engine/src/page` (reading a page, the snapshot) and `packages/runtime/src/page` (what steps ask of it). A clone bundles it when a process first uses a page, so there is nothing to build and an edit is always what gets sent. Releases carry the finished text (`scripts/page-code.ts`). `Worlds.call` checks names, arguments and answers against the module's exports.

These modules see only the page: no Node or Bun, and values from other packages only through `@belljar/engine/page`. Read nodes with the helpers in `pristine.ts`, which scripts of the page cannot replace.

## Checks

Before opening a pull request, run:

```bash
bun install
bun run check:static   # type-check, lint, package boundaries, docs (no Chrome needed)
bun run check          # check:static plus all tests (several tests launch your local Chrome)
```

`bun run check:ci` is the full local suite. It adds the SDK build, the customer jobs (`bun run jobs`: what the README and docs promise, done by scripts in [tests/jobs](tests/jobs) from the packed tarballs alone), `doctor` (Chrome cold launch and deny-all egress), the 55-signal self-check (`oracle --strict`; 50 signals on GPU-less Linux) and the 15-scenario torture eval. All of them need Chrome.

**Samples are tests.** `tests/readme-examples.test.ts` runs every sample of the README, of the guides in `docs/` that use the practice shop, and of the Python and Go pages. It compares what they print with the comment behind the line that prints, or with the `text` block below. `...` stands for anything. A sample that says nothing about what it prints fails.

If you change Linux sandbox or deploy scripts, also run on Linux:

```bash
bash -n packages/sandbox/rootfs/build-rootfs.sh
bash -n deploy/install.sh
gcc -O2 -Wall -Wextra -Werror packages/sandbox/guest/init.c -o /tmp/belljar-init
gcc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o /tmp/belljar-prewarm-cache
# Needs nftables and wireguard-tools. It runs in a network of its own, so your firewall stays as it is.
sudo env "PATH=$PATH" bun test packages/sandbox/test/network-linux.test.ts
```

## Rules every change keeps

1. **Deny-by-default egress.** Never weaken the private, loopback, link-local or metadata address checks, even under `allow: ["*"]` or `allowPublicInternet: true`.
2. **No main-world CDP.** Never call `Runtime.enable` on a page's main world. Run DOM reads and actions in `Page.createIsolatedWorld`.
3. **No leaked processes.** Every test, eval and benchmark must leave no Chrome or VMM processes behind.
4. **Keep failures in benchmarks.** Never drop failed or timed-out runs from denominators or percentiles.
5. **No secrets on argv or disk.** Router and daemon secrets come from `0600` files or environment variables. The one secret Belljar writes itself is the key of saved logins, `~/.belljar/profiles/master.key`, `0600`, when nobody gave one. Intent stores keep non-secret metadata only, never `owner.token`.

## Size

There is no line limit. Split a file when it does two jobs, not because it is long, and never move or reformat code to make a number look smaller. `check:boundaries` prints the total. If it is higher than on main, say why in the pull request.

## Release decisions

Use the [release review](docs/RELEASE.md) after a major change. The automated suite runs all stages and returns failure if any stage fails. Keep its full output alongside independent product, engineering and architecture evidence.
