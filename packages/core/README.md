# @token-disrespector/core

Content-routed context compression engine with reversible retrieval (CCR). Zero runtime dependencies.

The v2 engine is a two-phase lifecycle: **Phase A** compresses each newly
arrived block once at birth (live zone), then freezes it; **Phase B** evicts
stale images, superseded re-reads, bulky tool-call args, aged observations
and duplicate reminders only when a cache-aware rebase (Eq. 1 cold-window,
Eq. 2 warm) is actually worth the bust penalty it would cost.

Part of **token-disrespector** — local-first context compression for AI coding
agents. Requires **Node.js >= 20**, zero runtime dependencies.

```bash
npm i @token-disrespector/core
```

Measured on the deterministic zero-oracle replay (`npm run eval:v2` in the
monorepo; a seeded 41-turn synthetic session, every number reproduces):

| regime | input ↓ | net $ reduction | cache-bust of gross | drifts |
|---|---|---|---|---|
| short-ttl-cloud · anthropic | 88.0% | 80.5% | 0.7% | 0 |
| short-ttl-cloud · gemini | 88.0% | 79.4% | 0.8% | 0 |
| short-ttl-cloud · openai | 88.0% | 81.2% | 0.6% | 0 |
| persistent-cache · deepseek | 88.5% | 66.6% | — | 0 |
| local-compute · qwen | 94.1% | 90.4% | — | 0 |

Full documentation: [github.com/connorbless1990/token-disrespector](https://github.com/connorbless1990/token-disrespector#readme)

## Licence

MIT © Akshay Singh
