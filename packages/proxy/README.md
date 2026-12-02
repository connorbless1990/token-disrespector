# @token-disrespector/proxy

Loopback compression proxy: transparent reverse proxy to the model API with live-zone context compression.

Speaks all three wire protocols — OpenAI (`/chat/completions`, `/responses`),
Anthropic (`/v1/messages`) and Gemini (`:generateContent`) — decoded into one
canonical request, run through the two-phase lifecycle engine, and encoded
back. A zero-buffering SSE usage tee feeds upstream token telemetry back into
the engine's closed loop without adding latency; `/health` reports live cache
state; oversized or unparseable bodies stream through byte-identical.

Part of **token-disrespector** — local-first context compression for AI coding
agents. Requires **Node.js >= 20**, zero runtime dependencies.

```bash
npm i @token-disrespector/proxy
```

Full documentation: [github.com/connorbless1990/token-disrespector](https://github.com/connorbless1990/token-disrespector#readme)

## Licence

MIT © Akshay Singh
