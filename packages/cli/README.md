# ctxroom

**Local-first context compression for AI coding agents.**

`ctxroom` sits between an AI coding agent and the model. Every turn the agent
resends the whole conversation, and large blocks — files, command output, search
results — dominate the bill. `ctxroom` shrinks those blocks on the way out, saves
the originals locally, and lets the model fetch any original back by handle.

Command name: **`tds`**.

## Install

```bash
npm i -g ctxroom
tds --help
```

Requires **Node.js >= 23.6**. Zero runtime dependencies.

## What it promises

1. **Nothing leaves your machine.** The proxy binds `127.0.0.1` only and talks to
   nothing but the model server you point it at.
2. **The model's answers are never changed.** Only the agent's requests are.
3. **Fail-open.** If anything goes wrong the request passes through unchanged.

## Quick start

```bash
tds proxy              # start the compressor on 127.0.0.1:8788
tds copilot -p "..."   # run the Copilot CLI through it
tds stats              # see what you saved
tds doctor             # environment checklist
```

Other commands:

```bash
tds simulate --file prompt.json      # offline engine run, no network
tds retrieve <hash> [maxChars]       # fetch a compressed original from CCR
tds dsh                              # wire DSH through tds (opt-in)
tds unwrap                           # remove the MCP block, restore backups
```

## Design

- Content-routed compression: one compressor per block type (JSON, logs, diffs),
  passthrough when nothing fits
- Reversible: every shrunk block's original is written to `~/.ctxroom` and
  retrievable by a 12-character handle
- KV-cache aware: output is stable across turns so the model server's cache holds
- Data expires on a TTL (default 7 days)

## Full documentation

See the [main repository](https://github.com/connorbless1990/token-disrespector#readme).

**Naming note:** the command is `tds`, and internal identifiers still use the
earlier working name `ctxroom` (data folder `~/.ctxroom`, `CTXROOM_*` env vars,
`[ctxroom: ...]` markers) so existing installs keep working.

## Licence

MIT © Akshay Singh
