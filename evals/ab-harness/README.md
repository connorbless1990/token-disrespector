# ab-harness

Zero-external-dependency A/B instrumentation & validation harness for
[token-disrespector](https://github.com/) (`tds`) + DeepSeek Harness (`DSH`).

Pure Node.js ESM. The only optional external binary is the `zstd` CLI, used to
decompress DSH session transcripts; the harness detects it automatically and
degrades gracefully when it is absent.

## Layout

```
ab-harness/
├── package.json          # type: module; scripts: test, inspect-live, list-tasks
├── cli.js                # executable CLI
├── lib/
│   ├── tds-parser.js     # parse ~/.tds/stats/*.jsonl (streaming + one-shot)
│   ├── dsh-parser.js     # parse ~/.dsh/sessions/*/session.v4.jsonl.zstd
│   ├── joiner.js         # correlate DSH turns ↔ tds rows, flag profitability cliffs
│   └── stats.js          # median + bootstrap CI, Wilcoxon, sign test, Go/No-Go
├── tasks/
│   └── suite-12.json     # 12-task benchmark (T01–T12) with A/B/C arm overlays
└── test/
    └── harness.test.js   # node --test unit tests
```

## Requirements

- Node.js ≥ 18 (ESM, `node:test`, `node:util` only).
- `zstd` CLI **for DSH session parsing only** (tds stats parsing needs nothing).
  The harness looks on `$PATH` and at `/opt/homebrew/bin/zstd`,
  `/usr/local/bin/zstd`, `/usr/bin/zstd`. Install with `brew install zstd`, or
  point `ZSTD=/path/to/zstd` at a binary. Without it, `inspect-live` still
  prints the full tds aggregate and simply skips session parsing.

## Commands

```bash
# 1. run the unit tests
npm test                # or: node --test

# 2. live diagnostic over the real ~/.tds/stats/ + recent ~/.dsh/sessions/
node cli.js inspect-live --days 7 --limit 10
npm run inspect-live    # equivalent (defaults)

# 3. paired Arm A/B/C statistical comparison + Go/No-Go verdict
node cli.js summarize <runs.jsonl>

# 4. print the 12-task suite table
node cli.js list-tasks
```

### `inspect-live`

Scans `~/.tds/stats/*.jsonl` and the most-recent `~/.dsh/sessions/*` transcripts
and prints:

- aggregate `tds` savings (tokens saved, est. net USD saved, billed vs raw USD),
- cache-bust penalties (rows + USD),
- rebase-reason distribution,
- detected idle-ping TTL misses (idle gap > 300s followed by `cacheReadTokens` → 0),
- top sessions by token volume and billed cost,
- profitability-cliff crossings (see below).

### `summarize <runs.jsonl>`

Reads one JSON object per line, one per completed task run per arm:

```json
{"task_id":"T01","arm":"A","cost_usd":0.050,"clarification":false,"comprehension":4.0,"passed":true}
{"task_id":"T01","arm":"B","cost_usd":0.034,"clarification":false,"comprehension":4.4,"passed":true}
{"task_id":"T01","arm":"C","cost_usd":0.028,"clarification":false,"comprehension":4.4,"passed":true}
```

`cost_usd` (alias `cost`/`costUsd`), `clarification` (bool/0/1), and
`comprehension` (0–5, used by the Tier-2 demystify gate) are the fields the
verdict consumes. Rows are paired by `task_id` and `arm`.

## Go/No-Go thresholds

| Gate | Threshold |
|------|-----------|
| Arm B vs A | median cost drop **≥ 20%** AND non-inferior clarification quality |
| Tier-2 demystify | cost overhead **≤ 5%** AND mean comprehension gain **≥ 0.5 / 5** |
| Arm C vs B | median cost drop **≥ 15%** |

- **Median cost delta** is reported with a 90% bootstrap CI (deterministic seed 42).
- **Paired Wilcoxon signed-rank** tests the per-task cost deltas (exact for n ≤ 20,
  normal approximation above).
- **Clarification count** uses a paired sign test (exact binomial). "Non-inferior"
  means Arm B does not ask significantly *more* clarifying questions than Arm A.

## Metrics / record schemas

### tds normalized request (from `lib/tds-parser.js`)

`ts`, `tsMs`, `project`, `provider`, `model`, `profile`, `protocol`, `tokensBefore`,
`tokensAfter`, `tokensSaved`, `activeContextTokens`,
`usage.{inputTokens, uncachedInputTokens, cacheReadTokens, cacheWriteTokens,
outputTokens, ttftMs, latencyMs}`, `rebaseTriggered`, `rebaseReason`,
`cacheBustPenaltyUsd`, `estimatedCostBilledUsd`, `estimatedCostRawUsd`,
`estNetUsdSaved`.

### DSH per-turn record (from `lib/dsh-parser.js`)

`turn_index`, `ts_start`/`ts_end` (epoch ms + ISO), `idle_gap_sec`,
`usage.{inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, requests}`,
`reasoning_tokens_est` (estimated from `content[type="reasoning"]` text at
**~4 chars/token**, clearly labeled), `tool_calls`, `clarification` (assistant's
final text ends with `?` AND no action tool `edit`/`write`/`subagent`/`search`/`bash`).

### Joined records (from `lib/joiner.js`)

- `abharness.turn.v1` — one per correlated turn, with `matched`, `matchMethod`,
  `cacheHitRatio` and `cliff.crossed`/`cliff.reason`.
- `abharness.session.v1` — one per session, with turn/token/cost/cliff totals.

**Profitability-cliff crossing** is flagged when either:

1. `cacheReadTokens / inputTokens < 0.5` **while** `activeContextTokens` is
   climbing, or
2. `idle_gap_sec > 300` **with** a cache collapse (`cacheReadTokens` → 0 after a
   preceding cached request).

## Correlation (gap G2)

The joiner correlates DSH turns to `tds` rows by exact `project`/run-tag when
present, otherwise by timestamp ±5 s with a normalized-model match, then a
provider match, then nearest-time fallback. Because `tds` and `DSH` use different
model-name namespaces (e.g. `Inkling-2-Mini-...-MLX` vs `incoai/Qwen...`), model
matching is deliberately fuzzy (prefix-stripped, containment-based). Unmatched
turns are kept with `matched: false` rather than dropped.
