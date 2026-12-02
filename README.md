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

**Claude Fable 5.2 — nonstop 54-turn sprint** (zero pauses > 4 min, mostly
Markdown docs):

| Metric | Raw | With `tds` |
|---|---|---|
| API input tokens sent | 11.63M | **4.74M (-59.2%)** |
| Peak prompt size | ~345k tokens | **158k** (ended Turn 54 at **74.6k**) |
| Turns over Anthropic's 200k surcharge cliff | 31 of 54 | **0 of 54** |

A no-`tds` run on the same repo crossed 200k by step 16. **46/46 warm turns
hit 100.0% exact prompt cache**, 7 clean cleanups, 0 errors.

**Input-cost math on those 54 turns.** Cleanups trade `+348k` cache writes for
`7.24M` cache reads:

| Tier (in / cache read / cache write) | Flat | Counting the 2× >200k tier |
|---|---|---|
| Standard Sonnet ($3 / $0.30 / $3.75) | $5.09 → **$4.22 (-17.1%)** | $8.45 → **$4.22 (-50.1%)** |
| … incl. 100.4k output tokens | $6.59 → **$5.73 (-13.2%)** | $9.96 → **$5.73 (-42.5%)** |
| Opus ($15 / $1.50 / $18.75) | $25.44 → **$21.10 (-17.1%)** | $42.27 → **$21.10 (-50.1%)** |
| … incl. 100.4k output tokens | $32.97 → **$28.63 (-13.2%)** | $49.80 → **$28.63 (-42.5%)** |

Caveat: ultra-cheap cache-read tiers (50× write-to-read, like $10 write vs
$0.20 read) make nonstop warm cleanups cost **more** flat — `$6.86 → $8.89`
(+$2.03) — and only save by dodging the >200k surcharge (`$10.75 → $8.89`,
-17.3%). Real sessions with pauses save more: cache writes are free once the
cloud cache expires.

**Gemini 4 Neon — 31-request nonstop sprint (4 cleanups):**

| Metric | Raw | With `tds` |
|---|---|---|
| Message tokens | 2.40M | **710k (-70.4%)** |
| API input tokens (36.4k output untouched) | 3.20M | **1.51M (-52.7%)** |

| Tier (in / cache read / out) | Input $ | Total (incl. output) |
|---|---|---|
| Gemini Pro, 10% cache ($2.00 / $0.20 / $12) | $0.96 → **$0.83** (-$0.13 · -13.2%) | $1.39 → **$1.27** (-9.1%) |
| Gemini 2.5 Pro, 10% cache ($1.25 / $0.125 / $10) | $0.60 → **$0.52** (-$0.08 · -13.2%) | $0.96 → **$0.88** (-8.2%) |
| Gemini 2.5 Pro, 25% cache ($1.25 / $0.3125 / $10) | $1.17 → **$0.75** (-$0.42 · -35.8%) | $1.53 → **$1.11** (-27.3%) |

**Gemini 4 Neon — 16-request short burst (pre-cooldown build):**

| Metric | Raw | With `tds` |
|---|---|---|
| Message tokens | 794k | **466k (-41.3%)** |
| API input tokens (29.4k output untouched) | 1.20M | **876k (-27.2%)** |
| Final turn prompt | 102.5k | **44.6k** |

100% warm cache hits, ~11 ms proxy overhead. Input $ at 10% cache
($2.00/$0.20): `$0.44 → $0.53` (+$0.10 · **+22.4% more**); at $1.25/$0.125:
`$0.27 → $0.33` (+$0.06 · +22.4%); at 25% cache ($1.25/$0.3125):
`$0.48 → $0.46` (-$0.02 · -3.7%).

Ended 3 turns after two back-to-back cleanups — no turns left to earn back the
rewrite (that's why there's a 6-turn/12-turn cooldown now).

**55-turn human-paced Gemini trace** (natural pauses): **~53% net input-$
saved**, 9/9 cleanups free during pauses, 0 cache breaks.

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
