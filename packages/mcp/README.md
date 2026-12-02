# @token-disrespector/mcp

MCP stdio server exposing CCR retrieval (`tds_retrieve`) and stats (`tds_stats`) to agent hosts.

`tds_retrieve` returns the byte-exact original for any compressed-block handle
and understands all three v2 entry kinds — `text`, `image` (with an optional
base64 payload) and `tool_args` (pretty-printed original arguments).
`tds_stats` reports cache size (with a per-kind breakdown), proxied request
count, token savings, estimated dollars and rebase counts.

Part of **token-disrespector** — local-first context compression for AI coding
agents. Requires **Node.js >= 20**, zero runtime dependencies.

```bash
npm i @token-disrespector/mcp
```

Full documentation: [github.com/connorbless1990/token-disrespector](https://github.com/connorbless1990/token-disrespector#readme)

## Licence

MIT © Akshay Singh
