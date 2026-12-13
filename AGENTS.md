# Belljar

- Use Bun, never npm.
- Run `bun run check` while iterating and `bun run check:ci` before finishing (it needs a local Google Chrome).
- Package graph and boundary rules: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Rules every change keeps: [CONTRIBUTING.md](CONTRIBUTING.md).
- No em dashes (U+2014) in tracked Markdown or HTML; `bun run check:docs` fails on them.

## After each major change

Before switching tasks after a feature, refactor or significant fix, apply the [release review](docs/RELEASE.md) to the same workflow. Record HOLD for missing proof or any unresolved failure.

1. Exercise it as a caller on both revisions. Check the actual outcome, a failure case and the behavior existing callers rely on.
2. Re-read the diff for competing owners, duplicated logic and unnecessary API surface. Fix and rerun any concrete issue in this workflow before moving on.
3. Check the relevant headline capability in Browser Use and one comparable open-source project using primary sources. Name the user benefit and what to leave out. Skip unrelated parity work.
4. Report the result, remaining limits and sources. Stop when the workflow is proven and further changes lack a concrete user benefit.
