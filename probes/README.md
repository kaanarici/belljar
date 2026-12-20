# Design Probes

This directory holds standalone engineering prototypes and design probes (`P01` through `P21`, `Q04`, `S1`, and `L1`) used to validate architectural choices such as `SCM_RIGHTS` fd handoff, restart survival, egress containment, CDP driver compatibility, and Linux container density before implementing them in `packages/`.

- Probes are **not** part of the supported `@belljar/*` runtime or the default `bun run check` / `bun run check:ci` suites.
- Some subdirectories (`probes/P01`, `probes/P10`, `probes/S1`) carry their own `package.json` or lockfiles for isolated experiments or optional driver benchmarks (`bench/drivers/`, `bench/restart/`).
- Raw probe output JSON files are intentionally omitted from git; running a probe writes fresh output locally.
