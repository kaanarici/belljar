# Contributing to Belljar

Contributions are welcome under the **Apache License, Version 2.0** (`LICENSE`). By submitting a pull request, you agree that your contributions are licensed under Apache-2.0.

## Prerequisites

- **Bun >= 1.4.4** (`bun --version`)
- **Node.js v24+** for verifying the built ESM SDK bundle (`packages/sdk/dist`)
- **Google Chrome Stable** installed locally (auto-detected, or set `BELLJAR_CHROME_PATH`)
- On Linux for Firecracker C/script checks: `gcc` and `bash`
- Do **not** use `npm`; this workspace uses Bun exclusively.

## Architecture & 11-Package DAG Rule

Belljar is organized as a strict 11-package acyclic dependency graph:

```text
L0  contracts  (zero workspace deps, zero runtime deps)
L1  engine     -> contracts
L1  fleet      -> contracts
L2  bridge     -> contracts, engine
L2  oracle     -> contracts, engine
L2  runtime    -> contracts, engine
L2  sandbox    -> contracts, engine
L3  daemon     -> bridge, contracts, engine, runtime, sandbox
L3  sdk        -> bridge, contracts, engine, runtime
L4  evals      -> contracts, engine, oracle, sandbox, sdk
L5  cli        -> contracts, daemon, engine, evals, fleet, oracle, sdk
```

Rules enforced on every change:

- **Zero circular imports** and **zero cross-sibling imports within L2** (`bridge` / `oracle` / `runtime` / `sandbox`).
- **Zero cross-package `/src/` deep imports** (`bun run check:boundaries`).
- Keep `packages/*/src/index.ts` curated with explicit named exports — do not use `export *`.
- Never commit Google Chrome binaries, `--chrome-deb` rootfs images, or proprietary font packages (`THIRD_PARTY.md`).

## Verification Tiers

Run `bun run check:ci` to execute all local CI gates at once, or run them individually before opening a pull request. To run the full Ubuntu 24.04 x86_64 CI suite in an ephemeral Boat.dev sandbox (including `check:ci`, Node.js ESM verification, shell syntax checks, strict Linux C helper builds, and zero-orphan PID checks), run `bun run ci:boat`:

```bash
bun install
bun run type-check          # 0 TypeScript errors
bun run lint                # 0 Biome lint/format issues
bun run check:boundaries    # DAG, deps, barrels, quiet CDP, suppression bans & hygiene
bun run check:docs          # Docs match 11-package DAG & all markdown links/anchors resolve
bun run build               # Clean ESM + .d.ts build for packages/sdk
bun run test                # All unit & integration suites
bun run doctor              # Real Chrome cold launch + deny-all egress check
bun run oracle -- --strict  # 55-signal zero-delta oracle (0 diffs; 50 on GPU-less Linux without Lavapipe)
bun run eval                # Tier-1 torture suite (0 leaked Chrome PIDs)
bun run ci:boat             # Full Ubuntu 24.04 x86_64 CI in an ephemeral Boat.dev sandbox
```

For Linux sandbox and deploy script edits, `bun run ci:boat` runs these automatically on Ubuntu 24.04 x86_64 (or run them directly on Linux):

```bash
bash -n packages/sandbox/rootfs/build-rootfs.sh
bash -n deploy/install.sh
gcc -O2 -Wall -Wextra -Werror packages/sandbox/guest/init.c -o /tmp/belljar-init
gcc -O2 -Wall -Wextra -Werror packages/sandbox/host/prctl-merge.c -o /tmp/prctl-merge
gcc -O2 -Wall -Wextra -Werror packages/sandbox/host/prewarm-cache.c -o /tmp/belljar-prewarm-cache
```

## Non-Negotiable Invariants

1. **Deny-by-default egress**: never weaken SSRF private/loopback/link-local/metadata IP checks, even under `allow: ["*"]` / `allowPublicInternet: true`.
2. **Quiet CDP**: never call `Runtime.enable` on a page main world; run DOM reads/actions inside `Page.createIsolatedWorld`.
3. **Zero leaked processes**: every test, eval, and benchmark must leave zero orphan Chrome or VMM PIDs.
4. **Honest measurements**: never drop failed or timed-out runs from benchmark denominators or tail percentiles.
5. **No secrets on argv or disk**: router/daemon secrets come from `0600` files or env vars, and intent stores persist non-secret metadata only (never `owner.token`).
