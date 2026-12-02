# token-disrespector

![token-disrespector — cut your AI coding agent's token spend, locally](docs/social-preview.png)

[![CI](https://github.com/connorbless1990/token-disrespector/actions/workflows/ci.yml/badge.svg)](https://github.com/connorbless1990/token-disrespector/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![token-disrespector MCP server](https://glama.ai/mcp/servers/connorbless1990/token-disrespector/badges/score.svg)](https://glama.ai/mcp/servers/connorbless1990/token-disrespector)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![runtime dependencies: 0](https://img.shields.io/badge/runtime%20dependencies-0-success)](package.json)
[![tests: 325+ passing](https://img.shields.io/badge/tests-325%20passing-brightgreen)](packages)

```bash
npm i -g token-disrespector   # install (Node >= 20, zero runtime deps)
tds proxy            # start the compressor on 127.0.0.1:8788
tds copilot -p "hi"  # run the Copilot CLI through it
tds stats            # see what you saved
```

## What it does

`tds` is a tiny local proxy that sits on `127.0.0.1` between your coding
agent (GitHub Copilot CLI, DeepSeek Harness, or any OpenAI / Anthropic /
Gemini client) and the model API.

Every turn, agents resend the entire chat history — giant logs, JSON dumps,
diffs, screenshots, and files you already re-read. `tds` shrinks noisy tool
outputs **once, when they arrive**, and leaves the rest byte-for-byte
identical so your provider's prompt cache stays hot. It saves every original
locally, so the model can fetch the exact bytes back through a tool
(`tds_retrieve`) whenever it needs them.

On long sessions it also cleans up stale screenshots, superseded file reads,
huge `write_file` arguments, and old tool outputs — but only when the savings
beat the cost of rewriting the cache, or during idle pauses when the cloud
cache already expired anyway.

Three promises:

1. **Nothing leaves your machine.** It listens on `127.0.0.1` only, sends
   zero telemetry, and forwards data nowhere but the model server you point
   it at.
2. **Model replies are never touched.** Only the agent's outgoing requests
   are changed.
3. **Fail-open.** If anything breaks or looks weird, the original request
   passes through unchanged. You never get wrong data because of `tds`.

## What it looks like

A coding agent resends its context every turn. The model receives a fraction
of it — and the same compressed form each time, so the prompt cache stays warm:

![tds proxy run: 112,814 chars sent, 1,526 received, 96.7% saved](docs/demo.gif)

Compression is lossless from the model's point of view. Whatever it needs,
the original is one tool call away, byte for byte:

![the model sees a marker carrying a retrievable handle](docs/screenshots/03-what-the-model-sees.png)

> Rendered from a real captured run against a local mock model endpoint, with
> a synthetic 90 KB log. Structured tool output (JSON, logs, diffs, search)
> shrinks a lot; plain prose does not. Your saving depends on what your agent
> actually sends.

## Honest numbers: real live runs vs. synthetic benchmarks

Everything below is real API billing telemetry, not vibes. We show the bad
cases alongside the good ones so the numbers never look "too good."

### A. Real live sessions (actual bills, zero mock data)

**Nonstop 54-turn Claude Fable 5.2 coding sprint** (zero pauses > 4 min,
mostly Markdown docs — the hardest case for any prose-leaning workload):

| Metric | Raw | With `tds` |
|---|---|---|
| API input tokens sent | 11.63M | **4.74M (-59.2%)** |
| Peak prompt size | ~345k tokens | **158k** (ended Turn 54 at **74.6k**) |
| Turns over Anthropic's 200k surcharge cliff | 31 of 54 | **0 of 54** |

A direct no-`tds` run on the same repo crossed 200k tokens by step 16. Cache
stability stayed clean throughout: **46/46 warm turns hit 100.0% exact prompt
cache**, with 7 clean history cleanups and 0 errors.

**Exact input-cost math on those 54 turns.** Cleaning up history costs extra
cache writes up front (here `+348k` tokens) to save far more cache reads
(here `7.24M` tokens). Whether that's a win depends on the provider's pricing:

| Tier (in / cache read / cache write) | Flat | Counting the 2× >200k tier |
|---|---|---|
| Standard Sonnet ($3 / $0.30 / $3.75) | $5.09 → **$4.22 (-17.1%)** | $8.45 → **$4.22 (-50.1%)** |
| … incl. 100.4k output tokens | $6.59 → **$5.73 (-13.2%)** | $9.96 → **$5.73 (-42.5%)** |
| Opus ($15 / $1.50 / $18.75) | $25.44 → **$21.10 (-17.1%)** | $42.27 → **$21.10 (-50.1%)** |
| … incl. 100.4k output tokens | $32.97 → **$28.63 (-13.2%)** | $49.80 → **$28.63 (-42.5%)** |

The honest caveat: on **ultra-cheap cache-read tiers** (50× write-to-read
ratio, like $10 write vs $0.20 read), nonstop warm cleanups can actually cost
**more** on the flat tier — `$6.86 → $8.89` (+$2.03). They only save money
(`$10.75 → $8.89`, -17.3%) by dodging the >200k surcharge. That's exactly why
real sessions with natural pauses save far more: cache writes are free once
the cloud cache has expired anyway.

**Real 55-turn human-paced Gemini session** (with natural pauses): **~53% net
input-dollar reduction**, 9/9 cleanups rode free expired-cache windows, 0
cache drift.

**Real 16-turn Gemini 4 Neon sprint:** **41.3% fewer message tokens**
(`794k → 466k`), peak prompt cut from `102.5k` to `44.6k` at Turn 16, 100%
exact warm cache hits, ~11 ms average proxy overhead.

### B. Repeatable synthetic benchmarks (run them locally to verify)

```bash
npm run gen && npm run bench   # single-block compression on 9 seeded fixtures
```

| fixture | kind | saved |
|---|---|---|
| json-api-results.json | JSON | **95.2%** |
| build-log.txt | build log | **97.6%** |
| metrics.csv | CSV | **77.4%** |
| page.html | HTML | **72.7%** |
| prose.md | prose | **64.7%** |
| config.yaml | YAML | **49.4%** |
| multi.diff | diff | **44.5%** |
| ripgrep.txt | search output | **32.1%** |
| code.ts | TypeScript | **30.2%** |
| **overall** | | **74.5%** |

```bash
npm run eval:v2   # 41-turn seeded session, natural >5-min pauses, heavy tool output
```

This replay measures net input-*dollar* saved: **79%–81%** on cloud
(Anthropic/Gemini/OpenAI), **66.6%** on persistent-cache providers (DeepSeek),
**90.4%** on local models (Qwen), with **0 warm cache breaks**.

Why synthetic scores higher than a nonstop prose sprint: (1) human pauses let
cleanups happen for free while cloud caches expire, (2) heavy logs and JSON
shrink far more than plain prose, and (3) output tokens are never touched by
an input proxy — so savings are capped by how compressible the input is.

Anyone can replay a real DeepSeek Harness session:

```bash
npm run eval:v2 -- --trace <session.v4.jsonl.zstd>
```

## Setup

### Install

Node 20 or newer, zero runtime dependencies:

```bash
npm i -g token-disrespector       # global install
# or from source:
npm install --omit=dev            # links the four local packages, no downloads
```

### MCP server (give the model the retrieve tool)

`tds` shrinks what goes *to* the model; this server is how the model gets the
originals *back*. Add it to any MCP client:

```json
{
  "mcpServers": {
    "tds": { "command": "npx", "args": ["-y", "@token-disrespector/mcp"] }
  }
}
```

| Tool | What it does |
|---|---|
| `tds_retrieve` | returns the byte-exact original for a compressed-block handle |
| `tds_stats` | cache size and per-day token savings |

Opt-in: `TDS_DEFER_TOOLS=on` (or `--defer-tools`) exposes `tds_load_tools`,
which lazy-loads big tool lists on demand instead of shipping every schema in
every request.

### Works with any agent / provider

**GitHub Copilot CLI** — native lane, or bring your own key:

```bash
tds copilot                                          # native lane (GitHub's models)
TDS_COPILOT_API_URL=http://localhost:8000 \
  tds copilot --lane byok --model your/model-id      # your own OpenAI-compatible server
```

**DeepSeek Harness (DSH)** — one command on, one command off:

```bash
tds dsh --upstream http://127.0.0.1:8000   # wire DSH through tds
tds dsh --undo                             # restore configs + stop the proxy
```

It also exposes multi-provider proxy ports for OpenAI, Anthropic
(`/v1/messages`), and Gemini (`/v1beta`) traffic. Full seam map:
[docs/dsh-seams.md](docs/dsh-seams.md) · A/B design: [docs/dsh-ab.md](docs/dsh-ab.md).

**Standalone proxy** — works with OpenAI Chat, OpenAI Responses, Anthropic
Messages, and Gemini GenerateContent, auto-detected:

```bash
TDS_UPSTREAM_URL=https://api.anthropic.com tds proxy --port 8788
```

## Commands & key knobs

### Command cheat sheet

| Command | What it does |
|---|---|
| `tds proxy` | run just the proxy in the foreground |
| `tds copilot` | start the Copilot CLI through it (extra args pass through) |
| `tds dsh` | wire the DeepSeek Harness through tds, or `--undo` it |
| `tds stats` | token savings per day / model / project |
| `tds doctor` | run the health checklist |
| `tds simulate --file f.json` | compress one request offline (no network) |
| `tds retrieve HANDLE` | fetch a saved original by handle |
| `tds unwrap` | remove MCP registration + stop the proxy |

### The knobs you'll actually reach for

| Flag / env var | What it does |
|---|---|
| `--port N` | port the proxy listens on (default 8788) |
| `--profile auto\|short-ttl-cloud\|persistent-cache\|local-compute` | pick the pricing model for cleanup decisions |
| `--defer-tools` / `TDS_DEFER_TOOLS=on` | lazy-load big tool lists via `tds_load_tools` |
| `--hot-tools a,b,c` | tools kept always-present when `--defer-tools` is on |
| `TDS_UPSTREAM_URL` | where the proxy forwards (any OpenAI/Anthropic/Gemini base) |
| `TDS_HOME` | data folder (default `~/.ctxroom`) |
| `TDS_CCR=off` | disable all shrinking |
| `TDS_MIN_INPUT_WORDS` | skip blocks smaller than this (default 120) |
| `NODE_EXTRA_CA_CERTS` | extra trust certificates for corporate firewalls |

## Safety guarantees & uninstall

- System and developer prompts are never edited.
- Warm turns stay byte-identical, so the provider's prompt cache stays hot.
- Blocks never grow — a compressor that can't shrink just passes through.
- Small blocks (<120 words) are never touched.
- Any error anywhere passes the original request through untouched.
- Loopback only (`127.0.0.1`); other machines can't reach it.
- Every original is kept locally in `~/.ctxroom` (or `$TDS_HOME`).

Remove it completely:

```bash
tds unwrap        # copilot config back to exactly how it was + proxy stopped
tds dsh --undo    # DSH config restored (proxy stopped too)
rm -rf ~/.ctxroom # the local data folder
```

## Repo layout & tests

Four zero-dependency packages:

| Package | What it is |
|---|---|
| `packages/core` | the engine: compressors, router, local store |
| `packages/proxy` | the loopback proxy + stats writer |
| `packages/mcp` | the retrieve/stats tools as a small MCP server |
| `packages/cli` | the `tds` command |

```bash
npm test              # 325+ tests
npm run check         # type check
npm run e2e           # fake client proving the prompt-cache promise
npm run eval:v2       # the deterministic lifecycle replay
npm run smoke:dist    # the published dist/ artifacts on Node >= 20
```

Want the deep math and architecture? The full spec lives in
[docs/v2/ENGINEERING_SPEC.md](docs/v2/ENGINEERING_SPEC.md).
