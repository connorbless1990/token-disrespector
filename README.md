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

## Numbers

### A. Real live runs (raw API telemetry — no estimates)

Every number below comes straight from the provider API response logs on the
same real coding repo (same task; step counts vary naturally because each run
chooses its own tool calls). **Zero estimates or modeled numbers here.**

**1. Claude Fable 5.2 — With `tds` vs. Without `tds`** (nonstop sprints, zero
pauses > 4 min):

| Metric (raw API) | Without `tds` (24 steps) | With `tds` (51 steps) |
|---|---:|---:|
| Total API input tokens | 3,827,703 | 6,025,720 |
| Avg input / step | 159,488 | **118,151 (-25.9%)** |
| Peak prompt size | 249,055 | **227,523 (-8.6%)** |
| Final-step prompt size | 249,055 | **60,564 (-75.7%)** |
| Steps > 200k tokens | 9 / 24 (hit at step 16) | **4 / 51** *(Fable 5.2 is flat 1M)* |
| Cache reads | 3,592,752 (93.9%) | **5,444,473 (90.4% · 46/46 warm turns = 100%)** |
| Cache writes | 234,899 | **580,740 (incl. 3 warm cleanups, 0 errors)** |
| Output tokens | 67,028 | 100,291 |
| Decode speed (first → last chunk) | 103.0 tok/s | **103.8 tok/s** |

**2. Gemini 4 Neon — With `tds` vs. Without `tds`** (nonstop sprints, zero
pauses > 4 min):

| Metric (raw API) | Without `tds` (10 steps) | With `tds` (30 steps) |
|---|---:|---:|
| Total API input tokens | 629,488 | 1,513,384 |
| Avg input / step | 62,949 | **50,446 (-19.9%)** |
| Peak prompt size | 96,146 | 94,365 |
| Final-step prompt size | 96,146 | **57,088 (-40.6%)** |
| Uncached input | 100,245 | 293,595 (4 cleanups) |
| Cache reads | 529,243 (84.1%) | 1,219,789 (80.6%) |
| Output tokens | 10,227 | 36,235 |
| Decode speed (first → last chunk) | 208.0 tok/s | 389.7 tok/s |

Proxy overhead measured ~11 ms/req on Neon and ~20 ms/req on Fable; 0
warm-turn cache breaks on either model (Gemini counts thinking tokens in
output, so decode speed looks faster than visible text).

### B. Estimated dollar impact (counterfactual pricing math)

What the `tds` runs above would have cost without `tds` on the exact same
turns, priced at frontier-tier public pricing.

**1. Claude — Opus & Fable** (51-step nonstop sprint; proxy removed 7.98M
API input tokens, traded +113k extra cache writes for 8.09M fewer cache reads;
100.3k output untouched):

| Frontier model (in / cache read / cache write / out) | Input $ (flat 1M) | Total bill incl. output |
|---|---|---|
| Claude Opus 4.6 ($5 / $0.50 / $6.25 / $25) | $9.70 → **$6.35 (-34.5%)** | $12.20 → **$8.86 (-27.4%)** |
| Claude Opus 4.1 ($15 / $1.50 / $18.75 / $75) | $29.09 → **$19.06 (-34.5%)** | $36.61 → **$26.59 (-27.4%)** |
| Claude Opus 5.5 ($4 / $0.20 / $5.00 / $20) | $5.05 → **$3.99 (-20.9%)** | $7.06 → **$6.00 (-15.0%)** |
| Claude Fable 5.2 ($8 / $0.20 / $10.00 / $40) | $7.39 → **$6.90 (-6.7%)** | $11.40 → **$10.91 (-4.3%)** |

Fable's 50× write-to-read gap ($10 write vs $0.20 read) previously caused
nonstop warm rewrites to lose money flat (`v2.1` fired 7 warm cleanups);
model-aware pricing in `v2.2` cuts that to 3 high-yield sweeps (`75%–84%` dead
weight), turning even a nonstop flat-tier sprint net-positive (and any >5 min
pause cleans up for free). See
[Prefix-Cache Thrashing on Local vs. Cloud Models](docs/cache-thrashing-and-pricing.md)
for a Q&A on why this happened, how local MLX and cloud models differ, and how
`v2.2` fixed both.

**2. Gemini — 3.1 Pro & 4 Neon** (30-step nonstop sprint; proxy removed 1.69M
input tokens; 36.2k output untouched):

| Frontier model (in / cache read / out) | Input $ | Total (incl. output) |
|---|---|---|
| Gemini 3.1 Pro, 10% cache ($2.00 / $0.20 / $12) | $0.96 → **$0.83 (-13.2%)** | $1.39 → **$1.27 (-9.1%)** |
| Gemini 4 Neon, 25% cache ($2.00 / $0.50 / $12) | $1.87 → **$1.20 (-35.8%)** | $2.30 → **$1.63 (-29.0%)** |

**3. Real 55-turn human-paced Gemini trace** (with natural pauses): **~53% net
input-$ saved**, 9/9 cleanups free during pauses, 0 cache breaks.

### C. Repeatable synthetic benchmarks (run locally)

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

Net input-*dollar* saved: **79%–81%** on cloud (Anthropic/Gemini/OpenAI),
**66.6%** on persistent-cache providers (DeepSeek), **90.4%** on local models
(Qwen), with **0 warm cache breaks**. Synthetic scores higher than a nonstop
prose sprint because pauses let cleanups ride free cache expiries, heavy
JSON/logs shrink far more than prose, and output tokens are never touched.

Replay a real DeepSeek Harness session:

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
