# Belljar

- Use Bun, never npm.
- Run `bun run check` while iterating and `bun run check:ci` before finishing (it needs a local Google Chrome).
- Package graph and boundary rules: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Rules every change keeps: [CONTRIBUTING.md](CONTRIBUTING.md).
- No em dashes (U+2014) in tracked Markdown or HTML; `bun run check:docs` fails on them.
