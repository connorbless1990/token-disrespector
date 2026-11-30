# Contributing

Thanks for looking. This project is a small, zero-dependency Node tool, and the
bar for a useful contribution is low.

## Setup

```bash
git clone https://github.com/connorbless1990/token-disrespector.git
cd token-disrespector
npm install
npm run check     # typecheck, must pass
npm test          # unit tests, must pass
npm run e2e       # end-to-end, must pass
```

**Requires Node.js >= 23.6** — the source is consumed directly via native
TypeScript type stripping, so there is no build step.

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

Use the issue templates. For security issues, follow [SECURITY.md](SECURITY.md)
instead — never open a public issue for a vulnerability.

## Licence

By contributing you agree your work is licensed under the MIT licence in
[LICENSE](LICENSE).
