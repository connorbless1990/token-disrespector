# Why Cleanups Can Backfire: Prefix-Cache Thrashing on Local vs. Cloud Models

A plain-English Q&A explaining two real bugs we hit during live production runs of `tds`, why local MLX and cloud frontier models pay for the same mistake in different currencies, and why the fixes took two different shapes.

---

### Q: What was the core problem we ran into?

**Prefix-cache thrashing.** Every modern LLM caches the computed key/value (KV) state of your conversation prefix so that when a new message is appended to the end, the model only processes the new tokens instead of reprocessing the whole conversation from token 0.

Whenever `tds` trims or stubs an *earlier* message in the conversation (a Phase B rebase), everything after that edit changes. The cached prefix from that point onward becomes invalid, and the model has to recompute it from scratch (a **cold prefill** on local hardware, or a **cache write** on a cloud API).

In `v2.1`, `tds` was too trigger-happy about doing mid-session cleanups in two places:

1. **Local MLX (`Inkling-2-Mini-Uncensored-MLX-oQ8`):** Once active context crossed the `28,000`-token ceiling, `tds` fired **four ceiling cleanups in a row** (turns 9–12), reclaiming small chunks each turn (`12.1k → 3.8k → 6.4k → 11.8k`) and forcing four consecutive full cold prefills (~10 minutes of stalling).
2. **Cloud Anthropic (`Claude Fable 5.2`):** On a 53-step nonstop sprint with no idle pauses, `tds` fired **7 mid-sprint warm cleanups**, spending `~350k` extra cache-write tokens (`$3.50` at `$10/M`) to save `7.24M` cache-read tokens (`$1.45` at `$0.20/M`) — paying **more** on the flat tier by trimming tokens!

---

### Q: What is the difference between local AI and cloud AI here?

The underlying hardware work is identical — invalidating a cached prefix forces the GPU to recompute attention across the surviving context — **but you pay for that work in two different currencies**:

| Dimension | Local AI (Apple Silicon / MLX) | Cloud AI (Anthropic, OpenAI, Gemini) |
|---|---|---|
| **Who owns the GPU?** | You do | The API provider |
| **Currency you pay** | **Wall-clock latency & RAM pressure** | **Dollars on your API bill** |
| **Cost of invalidating cache** | Full cold prefill (seconds–minutes of stall) | Cache-write fee (e.g., `$10/M` on Fable 5.2) |
| **Benefit of keeping cache warm** | Near-instant turn start; sustained decode `tok/s` | Huge cache-read discount (e.g., `$0.20/M` on Fable 5.2) |
| **Hard limit** | Physical unified RAM (`28k` active ceiling) | Provider context window (up to `1M`) and **long-context pricing cliffs** on some models (`100k`–`272k`) |

Locally, thrashing is a **compute sieve** — you bleed time on repeated cold prefills. In the cloud, thrashing is a **money sieve** — the provider charges you the cache-write surcharge whenever you force their cluster to redo work it already cached, and rewards you with cheap cache reads when you leave the prefix alone.

---

### Q: Why did local MLX thrash four turns in a row?

Two coupled behaviors caused it:

1. **Single hard threshold, no target floor:** The old trigger only checked `activeTokens >= 28,000` and `reclaimable >= 3,000`. It never checked whether the cleanup actually pushed context comfortably back under `28,000`. On Turn 9 (`42.7k` tokens), it reclaimed `12.1k` and landed at `30.6k` — still *above* the ceiling.
2. **Fixed age gates caused "nibbling":** Normal Phase B eviction waits until tool outputs are `≥ 5` turns old (tool args `≥ 3`, images `≥ 2`). When a session grows quickly, most heavy blocks are still only 1–3 turns old. So each turn, one small batch aged into eligibility, triggered a ceiling rebase, busted the MLX KV cache, and barely moved the needle — repeating 4 turns straight.

Once Turn 12 finally got context down to `16.2k`, MLX immediately enjoyed 4 fast KV-cache-hit turns in a row.

---

### Q: Why did `v2.1` lose money on Claude Fable 5.2?

Because `v2.1` hardcoded one blanket cache-read ratio for all Anthropic models: **`c = 0.10`, `w = 1.25`** (a **12.5×** write-to-read gap).

`tds` gates warm cleanups with a break-even equation (Eq. 2): only rewrite a warm cache if future cache-read savings clearly outweigh the one-time cache-write cost (with a `1.5×` safety margin over an expected `25`-turn horizon):

| Model | Input | Cache read (`c`) | Cache write (`w`) | `w / c` gap | Dead weight needed to break even |
|---|---:|---:|---:|---:|---:|
| **Claude Opus 4.6** | `$5/M` | `$0.50/M` (`0.10`) | `$6.25/M` (`1.25`) | **12.5×** | **40.9%** |
| **Gemini 3.1 Pro** | `$2/M` | `$0.20/M` (`0.10`) | `$2.00/M` (`1.00`) | **10×** | **35.1%** |
| **Claude Fable 5.2** | `$8/M` | `$0.20/M` (`0.025`) | `$10.00/M` (`1.25`) | **50×** | **74.6%** |

Because `v2.1` assumed Fable had `c = 0.10`, it used the `40.9%` break-even threshold instead of `74.6%` and fired 7 warm rewrites that cost more in cache writes than they saved in cache reads.

---

### Q: What was the fix?

We fixed both sides in `packages/core` and `packages/proxy`:

#### 1. Local MLX: Hysteresis floor + deep sweep + ceiling cooldown
- **Hysteresis band (`TDS_LOCAL_CEILING_HYSTERESIS`, default `0.70`):** Keep the trigger at `28,000`, but once a ceiling sweep triggers, target a lower floor of **`19,600` tokens** (`0.70 × ceiling`).
- **Two-pass eviction (`packages/core/src/lifecycle.ts`):** Normal turns are unchanged (Pass 1 only). Only when active context crosses the ceiling and Pass 1 isn't enough to reach the floor, Pass 2 relaxes age gates to `age >= 1` (oldest-first, still skipping system prompts, protected text, and files referenced in the latest user turn, with every original stored in CCR for lossless `tds_retrieve`) until context reaches the floor.
- **Independent 3-turn ceiling cooldown (`TDS_LOCAL_CEILING_COOLDOWN`, default `3`):** Even if protected content keeps active context above the ceiling, `tds` will not fire another ceiling cleanup for 3 turns, preventing back-to-back KV-cache invalidations.

**Live verification on Inkling (`v2.1` vs. `v2.2`):**
- Max consecutive ceiling rebases dropped from **4 in a row → 1** (zero thrashing).
- Peak active sent context stayed at **`26,765` ≤ `28,000`** every turn (down from `42,468` in `v2.1`), cutting peak upstream KV footprint by **29%** (`62.4k → 44.3k`).
- Median end-to-end throughput jumped **`2.4×`** (`2.8 → 6.7 tok/s`), with warm KV-hit turns decoding at **`17.4–19.9 tok/s`**.

#### 2. Cloud models: Unified live-verified per-model pricing + long-context cliff backstop
- **Single pricing source of truth (`packages/core/src/pricing.ts`):** Replaced the blanket provider priors in `cache-model.ts` and `server.ts` with one per-model rate table (verified Dec 2026 across Anthropic, OpenAI, Gemini, DeepSeek, Kimi, and GLM) plus zero-rebuild overrides via `~/.tds/pricing.json` or `TDS_MODEL_PRICING`. `CacheModel.load()` always refreshes `(c, w)` and cliff metadata over stale `cache-model.json` files.
- **Accurate Eq. 2 gating:** With Fable's true `c = 0.025`, Eq. 2 naturally skips unprofitable mid-sprint warm rewrites on Fable (saving the `+$2.88` flat-tier loss), while keeping Opus 4.6 and Gemini 3.1 Pro cleaning aggressively where their `10×–12.5×` ratios make it profitable. Free **`cold-window`** cleanups during natural >5-minute user pauses remain untouched.
- **Per-model `context-cliff` backstop (`TDS_CLIFF_HEADROOM_TOKENS`, default `20,000`):** Live pricing verification showed that Claude 4.6+/5.x (including Fable 5.2) and Gemini 4 models are flat-priced up to 1M tokens — **no 200k cliff** — whereas other models *do* carry steep cliffs:
  - **Claude Haiku 5.5:** `100k` cliff (`5×` surcharge)
  - **Gemini 3.1 Pro / 2.5 Pro:** `200k` cliff (`2×` surcharge)
  - **OpenAI GPT-5.4 – GPT-6.2:** `272k` cliff (`2×` surcharge)
  
  For cliff-bearing models, `CacheModel` tracks closed-loop overhead (`usage.inputTokens - estimatedInputTokens` + tool schemas) and fires one clean deep sweep `20k` tokens before the cliff (`reason: "context-cliff"`), preventing the `2×–5×` step-change bill.

**Live verification on Claude Fable 5.2 (`v2.1` 53-step vs. `v2.2` 51-step nonstop sprints, ~100.3k output each):**
- Warm rebases dropped from **7 → 3** (only firing at `75%–84%` dead weight, 14–18 turns apart).
- Upstream cache hit rate rose from **`82.9%` → `90.4%`** (`46/46` warm turns = `100%` hits), cutting `$10/M` cache writes by `28%` (`810k → 581k`).
- Actual Fable 5.2 input spend dropped from **`$8.89` → `$6.90`** (`−$1.99` / `−22.4%`), flipping flat-tier Fable from a `+$2.03` loss in `v2.1` to a **`−6.7%` input (`−4.3%` total) net savings** (`$7.39 → $6.90`).

---

### Q: Why did the two fixes take different shapes?

Because the **constraint** is different in each environment:

- **Local MLX has a hard physical wall (`28k` RAM/KV budget).** You *cannot* skip cleanup when you cross `28k` without risking slowdowns or OOM. Since you must pay the cold-prefill cost when crossing the line, the optimal move is to **make one sweep count** — clear real breathing room down to `19.6k` (plus a 3-turn cooldown) so you pay one cold prefill and ride 4–7 fast warm KV-hit turns.
- **Flat-priced ultra-cheap-cache cloud models (like Fable 5.2) have no local RAM wall and a 50× write-to-read penalty.** Mid-sprint warm rewrites almost never pay back their `$10/M` write surcharge when reads are `$0.20/M`. Here, the optimal move is **do not disturb the warm cache during a nonstop sprint** — let Phase A birth compression trim new bloated tool outputs on arrival, ride free `cold-window` cleanups whenever you pause past the 5-minute TTL, and only pay for a mid-sprint warm rewrite when either (a) a model's `w / c` ratio actually makes Eq. 2 profitable (like Opus 4.6) or (b) a real long-context price cliff is approaching (like Haiku 5.5 at `100k` or GPT-6.2 at `272k`).

---

### Q: What tradeoff does this design accept?

It is the same optimistic tradeoff behind speculative execution: **optimize for the 95% common case and pay a small recovery cost on the 5% miss**, rather than paying a guaranteed cache-bust penalty every turn.

- **Local deep sweep:** Evicting a 1-turn-old tool printout buys 4–7 fast KV-hit turns; on the rare turn the model needs an exact evicted line, it spends one `tds_retrieve` call to pull the byte-exact original back from disk.
- **Cloud pricing table:** Keeping `(c, w)` and cliffs model-aware avoids paying unnecessary cache-write surcharges; if a provider silently changes pricing or adds a new cliff before a `tds` release, you can override it immediately in `~/.tds/pricing.json` without rebuilding.
