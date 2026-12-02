# Contributing

Thanks for looking. This project is a small, zero-dependency Node tool, and the
bar for a useful contribution is low.

## Setup

```bash
git clone https://github.com/connorbless1990/token-disrespector.git
cd token-disrespector
npm install       # also builds dist/ via the prepare script
npm run check     # typecheck, must pass
npm test          # unit tests, must pass
npm run e2e       # end-to-end, must pass
```

**Development requires Node.js >= 23.6** — the tests and scripts consume the
TypeScript source directly via native type stripping. **The published packages
require only Node.js >= 20**, because they ship compiled JavaScript.

## Build

```bash
npm run build      # tsc -b tsconfig.build.json → packages/*/dist
npm run smoke:dist # prove the built artifact works on THIS node version
```

`npm run smoke:dist` is the one check the unit tests cannot do for you: it runs
the compiled `dist/` — the CLI, the MCP handshake and a real compression
round-trip through the proxy — so it is meaningful on any Node >= 20, while
`npm test` requires the TypeScript-capable Node 23.6+.

`npm install`, `npm test` and `npm run check` all build first, so you rarely
need to run this by hand. The output is ESM with type declarations and is
git-ignored; each package declares `"files": ["dist"]`, and a `prepublishOnly`
hook rebuilds before any `npm publish` so a stale `dist` cannot ship.

## Layout

| Path | What lives there |
|---|---|
| `packages/core` | compression engine and reversible retrieval (CCR) |
| `packages/proxy` | the loopback HTTP proxy |
| `packages/cli` | the `tds` command |
| `packages/mcp` | MCP stdio server exposing retrieve and stats |
| `packages/evals` | internal evaluation harness (not published) |
| `benchmarks/` | throughput and savings benchmarks |
| `e2e/` | end-to-end tests |
| `docs/` | design notes |

## Before you open a PR

- [ ] `npm run check` passes
- [ ] `npm test` passes
- [ ] `npm run e2e` passes
- [ ] New behaviour has a test
- [ ] Commit messages describe *why*, not just *what*

## Design constraints

Three things are load-bearing and PRs that break them will be rejected:

1. **Nothing leaves the machine.** The proxy binds `127.0.0.1` only.
2. **The model's answers are never rewritten.** Only the agent's requests.
3. **Fail-open.** If compression errors, the request passes through unchanged.

## Reporting bugs

Use the issue templates. For security issues, report privately through GitHub
Security Advisories — never open a public issue for a vulnerability.

## Licence

By contributing you agree your work is licensed under the MIT licence in
[LICENSE](LICENSE).
