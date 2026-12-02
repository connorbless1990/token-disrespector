# `token-disrespector` (`tds`) v2 — Clean-Sheet Engineering Specification

**Status:** Draft v2.0 Architecture Specification  
**Target Packages:** `@token-disrespector/core`, `@token-disrespector/proxy`, `@token-disrespector/mcp`, `@token-disrespector/cli`  
**Runtime Baseline:** Node.js `>= 20`, strict erasable ESM TypeScript, zero runtime dependencies  

---

## 1. Executive Overview & Clean-Sheet Philosophy

### 1.1 Why v2 Replaces v1's Architecture

`tds` v1 was built around two ideas: **11 birth-time content compressors** (`packages/core/src/compressors/*.ts`) and a **"freeze prefix forever" send-form registry** (`packages/core/src/livezone.ts`). That design proved that a local loopback proxy can compress tool outputs deterministically without busting provider KV caches on warm turns.

However, real multi-turn coding agent sessions expose two structural limits of v1:

1. **Birth-only compression hits an early ceiling.** Most tokens in a 30–100 turn coding session are not freshly arriving JSON or log dumps — they are accumulated conversation history: files read once and later edited or re-read, old screenshots/images still sitting in history, giant assistant `write`/`edit`/`bash` tool-call arguments from 15 turns ago, stale command observations, and repeated `<system-reminder>` or skill-catalog injections. Because v1 froze every message permanently after its first turn, dead weight accumulated monotonically until the client hit its hard context limit.
2. **Prefix caches are not one-size-fits-all.** Modern LLM endpoints fall into three distinct cache and compute regimes:
   - **Short-TTL Cloud Prompt Caches** (e.g., Anthropic, Gemini, OpenAI): Prefix caches expire after roughly 3–5 minutes of inactivity. Natural human think-time creates **free cold-window rebase opportunities** where cleaning dead weight out of the prefix costs zero extra cache-bust penalty.
   - **Persistent Cloud Prompt Caches** (e.g., DeepSeek, Kimi/Moonshot, GLM/Zhipu): Disk- or cluster-backed prefix caches survive long idle gaps (tens of minutes to hours). Triggering an idle-based rebase in this regime causes an *unnecessary* cache miss and wastes money. Rebase must only happen on explicit resets (model change, client compaction) or when accumulated dead weight clearly amortizes the bust cost.
   - **Local Compute** (vLLM, Ollama, llama.cpp, MLX on `localhost` or LAN): Marginal dollar cost is $0, so pricing formulas are irrelevant. The real constraints are quadratic prefill time-to-first-token (TTFT), decode tok/s decay as active context grows, and KV-cache VRAM/unified memory exhaustion.

`tds` v2 replaces v1's "freeze prefix forever + 11 birth compressors" architecture with a unified **Cache-Aware Context Lifecycle Engine**:

- **Phase A (Birth v2):** A lean, high-signal 5-compressor birth pipeline preceded by an upgraded tool-output unwrapper.
- **Phase B (Atomic Multi-Class Epoch Rebase):** Every piece of dead weight across 5 eviction classes is tracked continuously in lightweight session indices, then reclaimed **atomically in a single epoch transition** — never piecemeal on warm turns.
- **Closed-Loop Cache Model:** A zero-buffering SSE usage tee feeds real upstream cache-hit and latency telemetry back into a per-`(provider, model)` estimator that governs when an epoch rebase is net-positive across all three regimes.
- **Universal Protocol Layer:** Native adapters for OpenAI-compatible (`/chat/completions`, `/responses`), Anthropic (`/v1/messages`), and Gemini (`generateContent` / `streamGenerateContent`) over a single lossless Canonical IR.

```
Agent CLI / Harness (Copilot, DSH, Claude Code, Codex, OpenCode, Local)
        │
        ▼  127.0.0.1:<port> (loopback only)
┌─────────────────────────────────────────────────────────────────────────┐
│                       packages/proxy (Adapter Layer)                    │
│  decode(OpenAI | Anthropic | Gemini) ──▶ CanonicalRequest               │
│  encode(CanonicalRequest)            ◀── CanonicalRequest               │
│  Zero-buffering SSE Usage Tee ───────▶ CacheModel.observe() + Stats     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                   packages/core (Lifecycle Engine)                      │
│  1. Reconcile prefix & session indices (file reads, edits, reminders)   │
│  2. CacheModel.decideRebase() ──▶ [Warm: keep epoch] OR [Atomic Rebase] │
│  3. Phase A Birth v2 (unwrap -> 5 compressors -> CCR v2) on live tail   │
│  4. Freeze epoch send-forms for byte-identical replay on warm turns     │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │
                                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│             Local Disk (<home>/cache + <home>/stats)                    │
│  CCR v2 (text | image | tool_args)  ◀──▶  packages/mcp (tds_retrieve)   │
└─────────────────────────────────────────────────────────────────────────┘
```

### 1.2 Hard Constraints Preserved from v1

Every architectural guarantee that made v1 safe and deployable remains non-negotiable in v2:

| Constraint | Concrete Rule |
|---|---|
| **Runtime** | Node.js `>= 20` (`package.json` `engines.node`). |
| **TypeScript Dialect** | Strict ESM TypeScript using **erasable syntax only** (no `enum`, `namespace`, or constructor parameter properties) so both `tsc -b tsconfig.build.json` and Node `--experimental-strip-types` execute cleanly. |
| **Zero Runtime Dependencies** | Zero entries in `dependencies` across all four packages; only Node built-ins (`node:http`, `node:crypto`, `node:fs/promises`, `node:stream`, `node:os`, `node:path`, `node:net`, global `fetch`). |
| **Loopback-Only Privacy** | Proxy binds `127.0.0.1` only. Zero outbound telemetry. All CCR payloads and JSONL stats remain on local disk under `defaultHome()` (`$TDS_HOME`, legacy `$CTXROOM_HOME`, existing `~/.ctxroom`, or `~/.tds`). |
| **Fail-Open Passthrough (I5)** | Any JSON parse error, adapter mismatch, compressor throw, CCR I/O failure, or SSE tee parse error degrades immediately to forwarding the original bytes untouched. Inbound bodies `> 32 MiB` switch mid-stream to `PassThrough` without buffering. |
| **Lossless CCR Retrieval** | Every lossy birth compression and every Phase B epoch eviction stores the exact original in CCR first and exposes it via `@token-disrespector/mcp` (`tds_retrieve`, `tds_stats`) and `tds retrieve`. |

### 1.3 Explicit Scope Boundaries

- **IN v2.0 (Core Release):**
  - Universal Protocol Adapters (`openai-chat`, `openai-responses`, `anthropic-messages`, `gemini-generate`) with zero-buffering SSE usage tee.
  - Trimmed Birth v2 (upgraded `unwrap.ts` + 5 lean compressors: `json`, `logs`, `diff`, `search`, `code`).
  - Atomic Multi-Class Epoch Rebase across 5 eviction classes (stale images, superseded file reads, folded tool-call args, aged tool observations, duplicate system reminders).
  - Multimodal & Tool-Arg CCR v2 (`kind: "text" | "image" | "tool_args"` with metadata sidecars) and upgraded `tds_retrieve`.
  - Closed-Loop Per-Model Telemetry (`CacheModel`) and 3 Auto-Profiles (`short-ttl-cloud`, `persistent-cache`, `local-compute` with Context-Ceiling mode).
- **IN v2.1 (Clean Opt-In Module):**
  - Deferred Tool Registry (`packages/proxy/src/tool-registry.ts`, `--defer-tools` / `TDS_DEFER_TOOLS=on`, `tds_load_tools` meta-tool). Designed with a clean hook boundary so v2.0 never alters tool schemas by default.
- **EXPLICITLY SKIPPED in v2.0:**
  - **Automatic reasoning-effort downgrading.** `tds` never silently lowers `reasoning_effort`, `thinking.budget_tokens`, or `thinkingConfig` on behalf of the user. Keeping model intelligence untouched avoids subtle debugging regressions on frontier models, while delivering negligible dollar savings on persistent-cache APIs where cached input is already discounted 75–90%.

---

## 2. Demolition & Rebuild Map (`4,418 LOC -> ~2,600 LOC`)

Measured directly from the v1 source tree (`packages/core/src`: 3,805 LOC; `packages/proxy/src`: 613 LOC; combined **4,418 LOC**). Removing speculative compressors and OpenAI-only glue funds the entire multi-protocol adapter layer and lifecycle engine while shrinking the combined `core + proxy` codebase by ~41%.

### 2.1 Files to AXE (~1,610 LOC Removed)

Direct file deletions total **1,570 LOC**, plus ~40–180 LOC of deleted router branches, feature-ablation flags (`FeatureConfig`), v1 `budgetEligible` wiring, and `llmSummarizer` dead code inside `compress.ts`, `compressors/index.ts`, `types.ts`, and `config.ts`.

| File to Remove | v1 LOC | Reason for Removal |
|---|---:|---|
| `packages/core/src/compressors/fragment.ts` | 715 | Largest file in `core`; brittle bracket-stack/indent row heuristics for partial slices. Upgraded unwrapping + Phase B epoch aging reclaim far more tokens with zero mid-chunk structural corruption. |
| `packages/core/src/livezone.ts` | 244 | Implements v1's "freeze prefix forever" `SessionRegistry` and `budgetEligible`. Completely superseded by `packages/core/src/lifecycle.ts`. |
| `packages/core/src/compressors/template.ts` | 223 | Standalone Drain lossless template miner rarely beats raw byte length with readable output. `logs.ts` currently imports `mineTemplates` from it; `logs.ts` will inline a lean ~35-line volatile-run collapser to break the dependency. |
| `packages/proxy/src/normalize.ts` | 123 | OpenAI-only `/chat/completions` + `/responses` bridge. Replaced by the multi-protocol `packages/proxy/src/adapters/` directory. |
| `packages/core/src/compressors/text.ts` | 103 | Weak extractive paragraph dropper + off-by-default LLM summarizer. Assistant prose must never be mutated, and stale prose tool outputs are cleanly handled by Phase B aged-observation eviction. |
| `packages/core/src/compressors/tabular.ts` | 74 | CSV/TSV/markdown-to-JSON bridge rarely fires in coding-agent sessions and often inflates token count when converting compact rows into keyed JSON objects. |
| `packages/core/src/compressors/config.ts` | 49 | Stripping comments from YAML/TOML/INI files deletes inline documentation and directives that agents rely on when editing configuration files. |
| `packages/core/src/compressors/html.ts` | 39 | Crude regex HTML stripper rarely sees raw HTML (modern agent fetch tools convert pages to markdown) and risks misclassifying JSX/TSX/XML/SVG source blocks. |
| **Total Deleted Files** | **1,570** | *(+ ~40–180 LOC dead glue removed from `compress.ts`, `compressors/index.ts`, `types.ts`, `config.ts`)* |

### 2.2 Files to KEEP & TIGHTEN

| Existing File | v1 LOC | Target v2 LOC | Changes Required |
|---|---:|---:|---|
| `packages/core/src/ccr.ts` | 251 | ~230 | Support `kind: "text" \| "image" \| "tool_args"`, optional `.meta.json` sidecar, binary storage for images, and unify home resolution via `defaultHome()` (fixing v1's hardcoded `~/.ctxroom` fallback). |
| `packages/core/src/unwrap.ts` | 293 | ~210 | Consolidate wrapper parsing and add recognizers for: (1) DSH XML read wrappers (`<path>...</path>\n<type>file</type>\n<content>...</content>`), (2) `Found N matches` ripgrep headers, (3) Claude Code `cat -n` arrow prefixes (`^\s*\d+→`), and (4) Codex CLI `Chunk ID:` / `Output:` shell wrappers. Extract normalized `filePath` and `lineRange` metadata for `lifecycle.ts`. |
| `packages/core/src/compressors/json.ts` | 158 | ~115 | Keep core array crushing, boundary retention, 2σ outlier and error-field preservation; tighten helper types against Canonical IR. |
| `packages/core/src/compressors/logs.ts` | 222 | ~135 | Remove `import { mineTemplates } from "./template.ts"`; inline a lean volatile-normalized repetitive-run detector (~35 LOC) while keeping error/warn bucketed selection, ±3 context, 100-line cap, and 50% bloat gate. |
| `packages/core/src/compressors/diff.ts` | 168 | ~115 | Keep unified diff compression (file/hunk headers + changed lines preserved, context runs collapsed, multi-file cap). |
| `packages/core/src/compressors/search.ts` | 91 | ~95 | Add parser for **grouped-by-file ripgrep output** (`path/to/file.ts\n12: match\n45: match`) alongside flat `path:line:content` dumps. Keep `referencedPaths` exemption intact. |
| `packages/core/src/compressors/code.ts` | 97 | ~75 | Tighten guardrails: skip files explicitly referenced in the latest user turn, preserve doc comments and signatures, only fire on large reference dumps (`>= 80` lines). |
| `packages/core/src/compressors/index.ts` | 217 | ~70 | Simplify `ContentRouter` to the 5 retained compressors (`json`, `diff`, `logs`, `search`, `code`) + `unwrap.ts`. Remove `FeatureConfig` ablation plumbing and 6 deleted routes. |
| `packages/core/src/compress.ts` | 386 | ~100 | Slim down to `BirthPipeline` + top-level `Engine` facade delegating session tracking and epoch rebasing to `lifecycle.ts` and `cache-model.ts`. Remove v1 `llmSummarizer` and `budget` branches. |
| `packages/core/src/types.ts` | 223 | ~55 | Keep compressor/config contracts; move wire-neutral conversation types to `ir.ts`. |
| `packages/core/src/config.ts` | 107 | ~95 | Add v2 profile & rebase env knobs (`TDS_PROFILE`, `TDS_LOCAL_MAX_TOKENS`, `TDS_REBASE_*`, `TDS_DEFER_TOOLS`). Remove `TDS_BUDGET` / `TDS_TOKEN_BUDGET` (warn if set, mapped to `TDS_LOCAL_MAX_TOKENS` only on local profile). |
| `packages/core/src/estimate.ts` | 57 | ~55 | Keep fast CJK-aware `estimateTokens` + `countWords`; add cheap `estimateImageTokens(byteSize, dims?)` heuristic. |
| `packages/core/src/env.ts` | 39 | 39 | Keep `CTXROOM_* -> TDS_*` aliasing unchanged. |
| `packages/core/src/main.ts` | 33 | 33 | Keep symlink-safe `isDirectEntry()` unchanged. |
| `packages/core/src/index.ts` | 16 | ~18 | Export new `ir.ts`, `lifecycle.ts`, `cache-model.ts` modules. |
| `packages/proxy/src/server.ts` | 303 | ~190 | Dispatch via `adapters/`, invoke `Engine.process(canonicalReq)`, attach zero-buffering SSE usage tee, expose expanded `/health`. |
| `packages/proxy/src/stats.ts` | 132 | ~135 | Upgrade `RequestStats` and `StatsSummary` to track real upstream usage, cache hit rate, rebase counts, bust penalties, dollar savings, TTFT, and peak active context. Unify home via `defaultHome()`. |
| `packages/proxy/src/upstream.ts` | 40 | ~45 | Generalize upstream resolution (`TDS_UPSTREAM_URL`, `TDS_COPILOT_API_URL`, Anthropic/Gemini/OpenAI defaults, and local-host detection helper). |
| `packages/proxy/src/index.ts` | 15 | ~15 | Export adapter interfaces and updated proxy/stats types. |
| **Total Kept & Tightened** | **2,848** | **~1,825** | *(core: ~1,440 LOC; proxy: ~385 LOC)* |

### 2.3 NEW Modules to Build

| New File | Target LOC | Responsibility |
|---|---:|---|
| `packages/core/src/ir.ts` | ~105 | Wire-neutral Canonical IR (`CanonicalRequest`, `CanonicalMessage`, `CanonicalPart`, `ToolDefinition`, `UsageTelemetry`, `RebaseDecision`) with lossless opaque passthrough. |
| `packages/core/src/lifecycle.ts` | ~235 | Two-phase engine: Phase A birth delegation, prefix-match session continuity, lightweight indices (`lastReadByPath`, `mutatedPaths`, `lastReminderByKey`, `stepBorn`), and Atomic 5-Class Epoch Rebase. |
| `packages/core/src/cache-model.ts` | ~155 | Closed-loop per-`(provider, model)` TTL estimator, Eq. 2 warm rebase gate, and 3 auto-profiles (`short-ttl-cloud`, `persistent-cache`, `local-compute`). |
| `packages/proxy/src/adapters/types.ts` | ~50 | `ProtocolAdapter` contract and shared SSE line-framing + usage tee helper. |
| `packages/proxy/src/adapters/openai.ts` | ~100 | OpenAI `/chat/completions` + `/responses` adapter (also serves Copilot, DeepSeek, Kimi, GLM, vLLM, Ollama, llama.cpp, MLX). |
| `packages/proxy/src/adapters/anthropic.ts` | ~95 | Anthropic `/v1/messages` adapter + explicit `cache_control: { type: "ephemeral" }` breakpoint placement. |
| `packages/proxy/src/adapters/gemini.ts` | ~85 | Gemini `/:version/models/:model:generateContent` & `:streamGenerateContent` adapter with `thought`/`thoughtSignature` preservation. |
| **Total New v2.0 Modules** | **~825** | *(core: ~495 LOC; proxy adapters: ~330 LOC)* |
| *(v2.1 Opt-In)* `packages/proxy/src/tool-registry.ts` | *(~160)* | Deferred tool schema catalog + `tds_load_tools` activation loop (excluded from v2.0 LOC budget). |

**Net v2.0 `core + proxy` LOC Budget:**
- **v1 baseline:** `3,805` (`core`) + `613` (`proxy`) = **`4,418 LOC`**
- **Deleted in v2:** `1,570 LOC` across 8 removed files + `~1,023 LOC` trimmed via consolidation = **`~2,593 LOC` removed/tightened**
- **Added in v2.0:** `~825 LOC` across 7 new modules (`core`: 495; `proxy/adapters`: 330)
- **v2.0 target total:** `~1,825` (kept) + `~825` (new) = **`~2,650 LOC`** (~40% smaller than v1 while adding 3 wire protocols, atomic 5-class epoch rebasing, multimodal CCR v2, and closed-loop telemetry).

---

## 3. Canonical Internal Representation (`packages/core/src/ir.ts`)

The core engine never inspects OpenAI, Anthropic, or Gemini JSON shapes directly. Every adapter decodes its wire request into `CanonicalRequest`, hands it to `Engine.process()`, and encodes the resulting `CanonicalRequest` back onto the original wire object.

### 3.1 Exact TypeScript Interfaces

```ts
/** High-level provider family used for cache-regime priors and telemetry bucketing. */
export type ProviderKind =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "kimi"
  | "glm"
  | "copilot"
  | "local"
  | "unknown";

/** Wire dialect matched by a ProtocolAdapter. */
export type WireProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate";

export type CanonicalRole = "system" | "developer" | "user" | "assistant" | "tool";

export type CacheProfile = "short-ttl-cloud" | "persistent-cache" | "local-compute";

/** Text block — eligible for Birth v2 (non-protected roles) and Phase B aging/dedup. */
export interface TextPart {
  readonly kind: "text";
  text: string;
  /** Optional provider-specific annotations (e.g., Anthropic cache_control). */
  opaque?: Record<string, unknown>;
}

/** Inline or URL image — untouched at birth; eligible for Phase B stale-image eviction. */
export interface ImagePart {
  readonly kind: "image";
  /** Normalized media type, e.g. "image/png", "image/jpeg", "image/webp". */
  mimeType: string;
  /** Raw base64 payload (without data-URI prefix) when inline. */
  base64?: string;
  /** Remote or data URL when provided by reference (OpenAI image_url). */
  url?: string;
  /** Optional detail hint ("low" | "high" | "auto") or dimensions if known. */
  width?: number;
  height?: number;
  /** Exact wire object preserved for lossless passthrough when untouched. */
  rawWire: unknown;
}

/** Assistant tool invocation — eligible for Phase B schema-valid argument folding. */
export interface ToolCallPart {
  readonly kind: "tool_call";
  /** Call correlation ID (OpenAI tool_call.id, Anthropic tool_use.id, synthetic for Gemini). */
  id: string;
  /** Tool function name (e.g. "write", "edit", "bash", "read"). */
  name: string;
  /** Parsed JSON arguments object when valid JSON, else undefined. */
  argumentsObj?: Record<string, unknown>;
  /** Exact original JSON string as sent by the client (byte-exact round-trip). */
  argumentsRaw: string;
  /** True when argumentsObj was folded in Phase B; adapter re-serializes argumentsObj. */
  folded?: boolean;
  /** Opaque sibling fields (e.g., Gemini thoughtSignature on functionCall part). */
  opaque?: Record<string, unknown>;
}

/** Tool execution output — primary target of Birth v2 and Phase B superseding/aging. */
export interface ToolResultPart {
  readonly kind: "tool_result";
  /** Matches ToolCallPart.id (or tool name on Gemini functionResponse). */
  toolCallId: string;
  /** Tool name when known from wire format or paired assistant call. */
  toolName?: string;
  /** Output text payload (single string or concatenated text sub-parts). */
  content: string;
  /** Non-text sub-parts inside a tool result (e.g., screenshots returned by a browser tool). */
  attachments?: CanonicalPart[];
  isError?: boolean;
  opaque?: Record<string, unknown>;
}

/**
 * Reasoning / thinking trace — NEVER compressed or mutated by tds.
 * Preserved verbatim so multi-turn thinking signatures remain valid upstream.
 */
export interface ThinkingPart {
  readonly kind: "thinking";
  text?: string;
  signature?: string;
  redacted?: boolean;
  /** Exact wire representation for lossless encode. */
  rawWire: unknown;
}

/**
 * Catch-all for unknown or provider-proprietary parts (audio, fileData,
 * OpenAI Responses item_reference, web_search_result, etc.). NEVER modified.
 */
export interface RawPart {
  readonly kind: "raw";
  /** Stable wire discriminator for debugging/fingerprinting. */
  wireType: string;
  /** Exact wire object preserved verbatim. */
  rawWire: unknown;
}

export type CanonicalPart =
  | TextPart
  | ImagePart
  | ToolCallPart
  | ToolResultPart
  | ThinkingPart
  | RawPart;

export interface CanonicalMessage {
  /** Index in the adapter's decoded message sequence. */
  readonly index: number;
  readonly role: CanonicalRole;
  parts: CanonicalPart[];
  /** Optional message-level name or correlation id. */
  name?: string;
  /**
   * Provider-specific message fields not represented in `parts`
   * (e.g. DeepSeek `reasoning_content`, OpenAI Responses item IDs).
   * Always re-attached verbatim during encode().
   */
  opaque?: Record<string, unknown>;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description?: string;
  /** Standard JSON Schema object (parameters / input_schema / functionDeclarations.parameters). */
  readonly inputSchema?: Record<string, unknown>;
  /** True when upstream enforces strict JSON Schema validation on tool call args. */
  readonly strict?: boolean;
  /** Exact original wire definition so untouched tools re-emit byte-for-byte. */
  readonly rawWire: unknown;
}

export interface CanonicalRequest {
  readonly protocol: WireProtocol;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly upstreamHost: string;
  readonly stream: boolean;
  /** System / developer instructions (top-level on Anthropic/Gemini, or leading system messages). */
  readonly systemText: string;
  /** Declared tools available to the model (used for schema-valid arg folding + v2.1 defer). */
  tools: ToolDefinition[];
  /** Ordered conversation messages. */
  messages: CanonicalMessage[];
  /** Explicit breakpoint index computed for Anthropic cache_control placement. */
  cacheBreakpointMessageIndex?: number;
  /** Wall-clock timestamp (ms) when the proxy received this request. */
  readonly receivedAtMs: number;
}

/** Real upstream usage & timing captured by the zero-buffering SSE usage tee. */
export interface UsageTelemetry {
  readonly provider: ProviderKind;
  readonly model: string;
  readonly protocol: WireProtocol;
  /** Total prompt/input tokens billed (uncached + cacheRead + cacheWrite). */
  readonly inputTokens: number;
  /** Prompt tokens served from upstream KV/prompt cache. */
  readonly cacheReadTokens: number;
  /** Prompt tokens written into upstream cache (Anthropic cache_creation_input_tokens; 0 elsewhere). */
  readonly cacheWriteTokens: number;
  /** Uncached prompt tokens billed at full input price. */
  readonly uncachedInputTokens: number;
  /** Completion / candidate output tokens (including thinking tokens where reported). */
  readonly outputTokens: number;
  /** Time from upstream request dispatch to first content/token chunk (ms). */
  readonly ttftMs: number;
  /** Total end-to-end upstream response duration (ms). */
  readonly latencyMs: number;
  /** Engine's pre-forward estimated token count for calibration. */
  readonly estimatedInputTokens: number;
  readonly timestampMs: number;
}

export type RebaseReason =
  | "none"
  | "cold-window"
  | "model-change"
  | "client-compaction"
  | "eq2-warm"
  | "local-context-ceiling"
  | "local-idle";

export interface EvictionCounts {
  staleImages: number;
  supersededReads: number;
  foldedToolArgs: number;
  agedObservations: number;
  duplicateReminders: number;
}

export interface RebaseDecision {
  readonly shouldRebase: boolean;
  readonly reason: RebaseReason;
  readonly profile: CacheProfile;
  readonly reclaimableTokens: number;
  readonly activeTokensBefore: number;
  readonly activeTokensAfter: number;
  /** Positive uncached-equivalent token net benefit when evaluated under Eq. 2. */
  readonly expectedNetBenefit: number;
  readonly evictionCounts: EvictionCounts;
}
```

### 3.2 Lossless Round-Trip Rule (Crucial Invariant)

Adapters **must never rebuild a message from scratch** unless a specific part inside that message was actually mutated by `Engine.process()`.

1. **Untouched parts emit `rawWire` verbatim.** `ThinkingPart`, `RawPart`, untouched `ImagePart`, and untouched `ToolCallPart` carry their original parsed wire object (or original `argumentsRaw` string) and emit it with zero key reordering or normalization.
2. **Provider-proprietary metadata travels on `opaque`.**
   - **DeepSeek Reasoner:** `message.reasoning_content` is stored in `CanonicalMessage.opaque.reasoning_content` and re-attached verbatim on encode.
   - **Gemini 2.5+ / 3.x:** Part-level `thought: true` and `thoughtSignature` (which Gemini requires on both thinking parts and subsequent `functionCall` parts) are preserved verbatim on `ThinkingPart.rawWire` and `ToolCallPart.opaque.thoughtSignature`.
   - **Anthropic Extended Thinking:** `thinking` (with `signature`) and `redacted_thinking` (with `data`) blocks map to `ThinkingPart` and are never modified or reordered.
   - **OpenAI Responses:** Non-message items (`reasoning`, `item_reference`, `web_search_call`) map to `RawPart` or stay outside the message slice in the original `input[]` array, touched only by index when a message or `function_call`/`function_call_output` item changes.
3. **Zero-mutation fast path.** If `Engine.process()` reports `mutated === false` and no `cache_control` breakpoint changed, the proxy forwards the **exact original `Buffer`** received from the client without re-running `JSON.stringify()`.

---

## 4. Universal Protocol Adapters (`packages/proxy/src/adapters/`)

### 4.1 Adapter Interface (`packages/proxy/src/adapters/types.ts`)

```ts
export interface RouteMatch {
  readonly protocol: WireProtocol;
  /** Model extracted from URL path (Gemini) when absent from JSON body. */
  readonly pathModel?: string;
  readonly isStreamRoute?: boolean;
}

export interface DecodeContext {
  readonly path: string;
  readonly upstreamHost: string;
  readonly match: RouteMatch;
  readonly receivedAtMs: number;
}

export interface EncodedBody {
  /** True if the wire body was modified relative to the inbound JSON. */
  readonly changed: boolean;
  /** Mutated JSON object ready for JSON.stringify (only serialized when changed === true). */
  readonly body: Record<string, unknown>;
}

export interface UsageTeeCallbacks {
  readonly onUsage: (usage: UsageTelemetry) => void;
}

export interface ProtocolAdapter {
  readonly name: string;
  match(method: string, path: string): RouteMatch | null;
  decode(body: Record<string, unknown>, ctx: DecodeContext): CanonicalRequest | null;
  encode(req: CanonicalRequest, originalBody: Record<string, unknown>): EncodedBody;
  /**
   * Create a zero-buffering tap over the upstream HTTP response stream.
   * Calls `onUsage` once the final usage chunk (or JSON body) is observed.
   */
  createUsageTee(
    meta: { provider: ProviderKind; model: string; estimatedInputTokens: number; startedAtMs: number; contentType: string },
    callbacks: UsageTeeCallbacks
  ): import("node:stream").Transform;
}
```

### 4.2 Supported Wire Protocols

#### A. OpenAI-Compatible Adapter (`packages/proxy/src/adapters/openai.ts`)

Serves **OpenAI, GitHub Copilot, DeepSeek, Kimi (Moonshot), GLM (Zhipu), vLLM, Ollama, llama.cpp, and MLX**.

- **Matched Routes:**
  - `POST /chat/completions` and `POST /v1/chat/completions` → `protocol: "openai-chat"`
  - `POST /responses` and `POST /v1/responses` → `protocol: "openai-responses"`
- **Provider Classification (`detectProvider(upstreamHost, model)`):**
  - Loopback / RFC1918 / `.local` host → `"local"`
  - `api.githubcopilot.com` / `api.business.githubcopilot.com` → `"copilot"`
  - `api.deepseek.com` or model `deepseek-*` → `"deepseek"`
  - `api.moonshot.cn` / `api.moonshot.ai` or model `kimi-*` / `moonshot-*` → `"kimi"`
  - `open.bigmodel.cn` / `api.z.ai` or model `glm-*` → `"glm"`
  - `api.openai.com` or default → `"openai"`
- **Decode / Encode Mapping:**
  - `/chat/completions`:
    - `messages[].content` (`string` or array of `{ type: "text" | "image_url" | ... }`) maps to `TextPart` / `ImagePart` / `RawPart`.
    - `assistant.tool_calls[]` maps to `ToolCallPart` (`id`, `function.name`, `function.arguments`).
    - `role: "tool"` messages map to `ToolResultPart` (`tool_call_id`, `content`, linked `toolName` from prior assistant call).
    - `assistant.reasoning_content` preserved on `CanonicalMessage.opaque`.
    - `tools[].function` maps to `ToolDefinition` (`strict: Boolean(fn.strict)`).
  - `/responses`:
    - `instructions` populates `CanonicalRequest.systemText`.
    - `input[]` items map cleanly: `type: "message"` (or bare string) → `CanonicalMessage`; `type: "function_call"` → assistant `ToolCallPart`; `type: "function_call_output"` → tool `ToolResultPart`; `type: "reasoning"` or other item types → preserved untouched in their original `input[]` slot.
- **Usage Extraction:**
  - Chat Completions: `usage.prompt_tokens`, `usage.completion_tokens`, plus `usage.prompt_tokens_details?.cached_tokens` (OpenAI/Copilot/Kimi/GLM/vLLM) OR `usage.prompt_cache_hit_tokens` (DeepSeek native field).
  - Responses API: `response.usage.input_tokens`, `response.usage.input_tokens_details?.cached_tokens`, `response.usage.output_tokens`.
  - When `stream: true` and `stream_options` is absent, **do not force-inject `stream_options: { include_usage: true }`** onto unknown local or third-party endpoints that reject unknown fields; only rely on usage when returned, or enable injection strictly on known-safe cloud hosts (`api.openai.com`, `api.deepseek.com`, `api.moonshot.ai`, `api.githubcopilot.com`).

#### B. Anthropic Adapter (`packages/proxy/src/adapters/anthropic.ts`)

Serves **Anthropic Messages API** (Claude Code, DSH Anthropic provider, Anthropic-compatible gateways).

- **Matched Routes:** `POST /v1/messages`, `POST /messages` → `protocol: "anthropic-messages"`.
- **Decode / Encode Mapping:**
  - Top-level `system` (string or `[{ type: "text", text, cache_control? }]`) maps to `CanonicalRequest.systemText` (text content never altered per I1).
  - Top-level `tools[]` (`{ name, description, input_schema }`) maps to `ToolDefinition[]`.
  - `messages[]` content blocks map 1:1:
    - `text` → `TextPart`
    - `image` (`source.type === "base64"`) → `ImagePart`
    - `tool_use` (`id`, `name`, `input`) → `ToolCallPart` (`argumentsObj = block.input`, `argumentsRaw = JSON.stringify(block.input)`)
    - `tool_result` (`tool_use_id`, `content`, `is_error`) → `ToolResultPart` (extracting nested image sub-blocks into `attachments`)
    - `thinking` / `redacted_thinking` → `ThinkingPart` (untouched)
- **Explicit `cache_control` Breakpoint Management:**
  Anthropic requires explicit `cache_control: { type: "ephemeral" }` markers (maximum **4 breakpoints** per request) to activate prompt caching:
  1. **Breakpoint 1 (Static Prefix):** If neither `system` nor `tools` already carries a `cache_control` marker, place `{ type: "ephemeral" }` on the last block of `tools` (or the last block of `system` if `tools` is empty). Note: if `system` is a bare string and `tools` is empty, promote `system` to `[{ type: "text", text: system, cache_control: { type: "ephemeral" } }]` without changing a single character of system text.
  2. **Breakpoint 2 (Frozen Epoch Tail):** Place `{ type: "ephemeral" }` on the last content block of `messages[req.cacheBreakpointMessageIndex]` (the tail of the latest frozen prefix, advancing smoothly on epoch rebase or every `K = 4` warm turns so newly accumulated conversation turns join the cached prefix).
  3. **Respect Client Breakpoints:** Count existing client-supplied `cache_control` blocks first. Never strip a client-supplied breakpoint; only insert proxy-managed breakpoints while `totalBreakpoints < 4`, and never place `cache_control` on a `thinking` block (which Anthropic rejects).
- **Usage Extraction:**
  - Streaming SSE emits `event: message_start` (carrying `message.usage.input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) and `event: message_delta` (carrying final `usage.output_tokens`). The tee merges both events!
  - **Critical accounting rule:** Anthropic's `input_tokens` represents *uncached* input tokens only. Therefore:
    ```
    uncachedInputTokens = usage.input_tokens
    cacheReadTokens     = usage.cache_read_input_tokens ?? 0
    cacheWriteTokens    = usage.cache_creation_input_tokens ?? 0
    inputTokens         = uncachedInputTokens + cacheReadTokens + cacheWriteTokens
    ```

#### C. Gemini Adapter (`packages/proxy/src/adapters/gemini.ts`)

Serves **Google Gemini Developer API & Vertex-compatible Gemini endpoints**.

- **Matched Routes:**
  - Regex: `^\/(v1(?:beta|alpha)?)\/models\/([^/:]+):(generateContent|streamGenerateContent)$`
  - Extracts `pathModel` (e.g. `gemini-2.5-pro`) and `isStreamRoute = action === "streamGenerateContent"`.
- **Decode / Encode Mapping:**
  - `systemInstruction.parts` → `CanonicalRequest.systemText` (preserved untouched per I1).
  - `tools[].functionDeclarations[]` → `ToolDefinition[]`.
  - `contents[]` (`role: "user" | "model"`):
    - `part.thought === true` → `ThinkingPart` (verbatim `rawWire`, preserving `thoughtSignature`).
    - `part.text` → `TextPart`.
    - `part.inlineData` (`{ mimeType, data }`) → `ImagePart` (when `mimeType.startsWith("image/")`, else `RawPart`).
    - `part.functionCall` (`{ name, args }`) → `ToolCallPart` (preserves sibling `part.thoughtSignature` in `opaque.thoughtSignature`!).
    - `part.functionResponse` (`{ name, response }`) → `ToolResultPart` (serializes `response` string/JSON for compression; on encode, re-wraps cleanly into `{ name, response: { result: ... } }` or original response key structure so Gemini's `Struct` schema stays valid).
    - `part.fileData` / `executableCode` / `codeExecutionResult` → `RawPart` (untouched).
- **Usage Extraction:**
  - Both streaming SSE (`alt=sse`, `data: {...}`) and non-streaming JSON carry `usageMetadata`:
    ```
    inputTokens         = usageMetadata.promptTokenCount ?? 0
    cacheReadTokens     = usageMetadata.cachedContentTokenCount ?? 0
    cacheWriteTokens    = 0
    uncachedInputTokens = Math.max(0, inputTokens - cacheReadTokens)
    outputTokens        = (usageMetadata.candidatesTokenCount ?? 0) + (usageMetadata.thoughtsTokenCount ?? 0)
    ```

### 4.3 Zero-Buffering SSE Usage Tee

v1 piped `upstream.body` straight to `res` without reading a single response byte. v2 preserves **zero added latency** and **zero response modification** while passively tapping usage telemetry:

```
upstream.body (Web ReadableStream)
      │
      ▼ Readable.fromWeb()
┌──────────────────────────────────────────────────────────┐
│  UsageTeeTransform (node:stream Transform)               │
│                                                          │
│  _transform(chunk, _enc, cb):                            │
│    1. this.push(chunk)         // IMMEDIATE pass-through │
│    2. cb()                     // ZERO wait / backpress  │
│    3. tap(chunk)               // sync/bounded line scan │
│       - first non-empty content delta -> record ttftMs   │
│       - SSE "data: {...}" -> parse only if line contains │
│         "usage" | "usageMetadata" | "message_start" |    │
│         "message_delta" (fast substring pre-filter!)     │
│       - non-SSE JSON (<= 2 MiB) -> accumulate for final  │
│         usage parse on _flush()                          │
│  _flush(cb):                                             │
│    emit finalized UsageTelemetry -> CacheModel + Stats   │
│    cb()                                                  │
└──────────────────────────┬───────────────────────────────┘
                           ▼ .pipe(res)
                     Agent Client (byte-identical response)
```

Key engineering guards on the tee:
- **Fast substring pre-filter:** 99% of SSE chunks are token deltas that contain no usage object. Checking `chunkStr.includes("usage") || chunkStr.includes("message_start")` avoids running `JSON.parse()` on every token chunk, keeping proxy CPU overhead under `0.2 ms` per streamed response.
- **Bounded line buffer:** Never accumulate more than `64 KiB` for a single SSE line (or `2 MiB` for a non-streaming JSON body); if exceeded, stop tapping that response and continue pure passthrough.
- **Error isolation (I5):** Every line inside `tap()` and `_flush()` is wrapped in `try { ... } catch {}`. Telemetry failure can never abort or stall a client stream.

---

## 5. Two-Phase Lifecycle Engine (`packages/core/src/lifecycle.ts`)

### 5.1 State Machine Overview

```
                    ┌──────────────────────────────────────────┐
                    │      Incoming CanonicalRequest           │
                    └────────────────────┬─────────────────────┘
                                         │
                                         ▼
                    ┌──────────────────────────────────────────┐
                    │  1. Session & Prefix Reconciliation      │
                    │     - Derive sessionKey from prefix      │
                    │     - Longest fingerprint match -> k     │
                    │     - Update file/edit/reminder indices  │
                    └────────────────────┬─────────────────────┘
                                         │
                                         ▼
                    ┌──────────────────────────────────────────┐
                    │  2. Scan All 5 Dead-Weight Classes       │
                    │     over prefix [0..k-1] -> RebasePlan   │
                    │     (reclaimableTokens = B, S_after)     │
                    └────────────────────┬─────────────────────┘
                                         │
                                         ▼
                    ┌──────────────────────────────────────────┐
                    │  3. CacheModel.decideRebase(state, plan) │
                    └──────────┬────────────────────┬──────────┘
                               │ NO (Warm Turn)     │ YES (Epoch Transition)
                               ▼                    ▼
              ┌────────────────────────┐   ┌───────────────────────────────┐
              │ Replay exact frozen    │   │ Phase B: ATOMIC EPOCH REBASE  │
              │ epoch forms [0..k-1]   │   │ - Apply ALL 5 eviction classes│
              │ (byte-identical, I2)   │   │   in one pass + CCR v2 store  │
              └───────────┬────────────┘   │ - Increment epochId           │
                          │                │ - Reset epoch frozen forms    │
                          │                └──────────────┬────────────────┘
                          └──────────────┬────────────────┘
                                         ▼
                    ┌──────────────────────────────────────────┐
                    │  4. Phase A: Birth v2 on live tail [k..] │
                    │     - unwrap -> 5 compressors -> CCR v2  │
                    │     - Freeze newly born forms into epoch │
                    └────────────────────┬─────────────────────┘
                                         │
                                         ▼
                    ┌──────────────────────────────────────────┐
                    │  5. Return Forwarded Request + Metrics   │
                    └──────────────────────────────────────────┘
```

### 5.2 Phase A — Birth Compression (`S = 0`)

Phase A executes **only** on messages at index `i >= matchedPrefixLen` (freshly arriving content that has never been forwarded to the provider yet):

1. **Role & Safety Gates:**
   - Never touch `role === "system"` or `role === "developer"` (I1).
   - Never touch `role === "assistant"` prose (`TextPart`) or `ThinkingPart` (I10).
   - Never touch `ImagePart` or `ToolCallPart` at birth — the model needs fresh screenshots and fresh tool-call payloads intact immediately.
   - Skip `TextPart` / `ToolResultPart` blocks below `minInputWords` (120 word-equivalents with `Math.floor(len / 4)` floor, I4), above `maxBlockChars` (1 MiB), matching `protectedRegexes` (`approval required`, `plan mode`, `awaiting user`, I10), or already carrying `[tds:` markers.
2. **Unwrap & Route:**
   - Run `detectAnyWrapper(text)` (`packages/core/src/unwrap.ts`) supporting:
     - v1 path headers, truncation notices, and `path:line:` prefixes;
     - DSH XML read wrappers (`<path>...</path>` / `<type>file</type>` / `<content>...</content>`);
     - `Found N matches` ripgrep summary headers;
     - Claude Code `cat -n` arrow prefixes (`^\s*\d+→`);
     - Codex CLI `Chunk ID:` / `Output:` shell wrappers.
   - Route the inner document through the **5-compressor `ContentRouter`**:
     1. `JsonCrusher` (`json.ts`)
     2. `DiffCrusher` (`diff.ts`)
     3. `LogCrusher` (`logs.ts`, with inlined repetitive-run collapse)
     4. `SearchCrusher` (`search.ts`, supporting both flat `path:line:content` and grouped-by-file ripgrep output)
     5. `CodeCompressor` (`code.ts`, large non-referenced code dumps only)
3. **CCR Store & Strict Shrink Check:**
   - If `config.ccr.enabled === false` (I6), skip all lossy compression.
   - Store the full original (including wrapper) via `ccr.store(original, { kind: "text", filePath, toolName, turnBorn })` (I8).
   - Re-attach the wrapper around the compressed inner document and append `renderMarker(hash12, tokensBefore, tokensAfter)`.
   - Accept **only** if `marked.length < original.length` (I3).

### 5.3 Session Continuity & Lightweight Indices (No Custom Client Headers)

Agent CLIs resend the full conversation array on every turn without sending custom session headers. `lifecycle.ts` establishes continuity directly from request content:

- **Session Key:** `sha256(systemText + "\x00" + firstUserFingerprint).slice(0, 32)` (LRU capacity: 64 active sessions).
- **Stable Part Fingerprinting:** Each incoming message is fingerprinted from its client-origin payload:
  ```ts
  // Hash role + canonical client-sent text/toolCallId/image-sha256/rawWire
  incomingFingerprint(msg: CanonicalMessage): string
  ```
  Because we hash what the *client sent* (before any proxy mutation), prefix matching detects:
  - **Normal turn growth:** Prefix `[0..k-1]` matches the previous request's `incomingFingerprints[0..k-1]`.
  - **Client-side compaction / rewind:** `messages.length < prev.length` OR prefix diverges before `prev.length` → flags `clientCompacted = true`.
- **Per-Session Indices** (maintained incrementally in `O(new parts)` per turn):

```ts
export interface PartRef {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly fingerprint: string;
  readonly turnBorn: number;
}

export interface SessionEpochState {
  readonly sessionKey: string;
  epochId: number;
  turnCount: number;
  lastRequestAtMs: number;
  lastModel: string;
  /** Client incoming fingerprints from the previous request. */
  prevIncomingFingerprints: string[];
  /**
   * Frozen outbound representations for the CURRENT epoch, keyed by message index.
   * Re-emitted byte-identically on every warm turn (I2).
   */
  frozenMessages: CanonicalMessage[];
  /** First turn index where each message/part fingerprint appeared. */
  stepBorn: Map<string, number>;
  /** Normalized file path -> most recent read ToolResult PartRef. */
  lastReadByPath: Map<string, PartRef>;
  /** Normalized file path -> turn index of most recent write/edit/patch tool call. */
  mutatedPaths: Map<string, number>;
  /** Normalized reminder/catalog key -> most recent PartRef. */
  lastReminderByKey: Map<string, PartRef>;
  /** Message index holding the active Anthropic cache_control breakpoint. */
  anthropicBreakpointIndex?: number;
}
```

### 5.4 Phase B — Atomic Multi-Class Epoch Rebase

When `CacheModel.decideRebase()` authorizes an epoch transition, `lifecycle.ts` executes **all 5 eviction classes atomically in a single pass** over the frozen prefix `[0..matchedPrefixLen - 1]`. Eviction classes are **never** run individually on warm turns (I11).

All 5 classes respect I1 (`system`/`developer` untouched), I6/I8 (every lossy eviction requires a successful CCR v2 write first), I3 (replacement must strictly shrink the part), and user-referenced path protection (files named in the latest user turn are exempt from aged-observation eviction).

#### Class 1: Stale Images (`age >= imageMaxAgeTurns`, default `2`)
- **Eligibility:** Any `ImagePart` whose `turnCount - turnBorn >= imageMaxAgeTurns` (whether top-level in a `user` message or inside `ToolResultPart.attachments`).
- **Action:**
  1. Decode inline base64 to raw `Buffer` (or store URL reference bytes if URL-only) in CCR v2 with `{ kind: "image", mimeType, dimensions, byteSize, turnBorn }`.
  2. Replace the `ImagePart` with a `TextPart`:
     ```text
     [tds:img <hash12> <mimeType> <W×H|KiB> turn <k> · retrieve with tds_retrieve("<hash12>")]
     ```
- **Typical Reclaim:** `1,000–2,500` tokens per screenshot (100% of vision tile cost reclaimed).

#### Class 2: Superseded File Reads
- **Eligibility:** Any `ToolResultPart` (or unwrapped file-read `TextPart`) carrying a detected `filePath` (from the paired `read`/`view_file` tool call or `unwrap.ts` header) where either:
  1. A **later turn** read the same `filePath` (`lastReadByPath.get(filePath).turnBorn > part.turnBorn`), OR
  2. A **later turn** mutated the same `filePath` via `write`, `edit`, `multi_edit`, or `apply_patch` (`mutatedPaths.get(filePath) > part.turnBorn`).
- **Action:**
  1. Store the full original block in CCR v2 (`{ kind: "text", filePath, toolName, turnBorn }`).
  2. Replace with a 1-line pointer:
     ```text
     [tds:superseded <hash12> <filePath> (<reason: re-read|mutated> at turn <m>) · retrieve with tds_retrieve("<hash12>")]
     ```
- **Why safe:** The model already has the newer file state in a later turn (or wrote the edit itself); keeping stale pre-edit snapshots actively harms accuracy by confusing the model with outdated line numbers.

#### Class 3: Folded Assistant `tool_call` Arguments (`age >= toolArgMaxAgeTurns`, default `3`, `> 100` tokens)
- **Eligibility:** Any `ToolCallPart` with `turnCount - turnBorn >= 3` and `estimateTokens(argumentsRaw) > 100`, where `name` is in the foldable write/exec set (`bash`, `shell`, `write`, `create_file`, `edit`, `replace`, `apply_patch`, `todo_write`, `notebook_edit`) or has a single string argument `> 400` chars.
- **Schema-Validity Preservation (Critical Rule):**
  Strict tool-call validators — including DeepSeek `supportsStrictMode`, Anthropic `tool_use.input`, Gemini `functionCall.args`, and OpenAI strict JSON schemas — validate historical `tool_call` arguments against the active `ToolDefinition.inputSchema`. Emitting malformed JSON, deleting a `required` field, or adding an unknown `_tds` key when `additionalProperties: false` causes HTTP `400` upstream rejections!
  
  Therefore, `foldToolCallArgs(part, toolDef, ccr)` follows a strict contract:
  1. Store exact `argumentsRaw` in CCR v2 (`{ kind: "tool_args", toolName: part.name, filePath, turnBorn }`).
  2. Look up `schema = toolDef?.inputSchema`. Identify `required = new Set(schema?.required ?? [])`, `props = schema?.properties ?? {}`, and `allowsExtra = schema?.additionalProperties !== false`.
  3. Build `foldedObj` from `part.argumentsObj`:
     - Keep short scalar identifying fields verbatim (`file_path`, `path`, `description`, `command` prefix ≤ 80 chars, booleans, numbers).
     - Replace large string fields (`> 160` chars, e.g. `content`, `new_string`, `old_string`, `patch`, long `command`) with a schema-valid compact string that carries the CCR handle directly inside the string value:
       ```json
       {
         "file_path": "packages/core/src/lifecycle.ts",
         "content": "[tds:args a1b2c3d4e5f6 · 1840→24 tok · retrieve with tds_retrieve(\"a1b2c3d4e5f6\")]"
       }
       ```
     - For `todo_write` or large array fields: if the schema accepts an empty array or single summary item conforming to `items.required`, fold safely; otherwise leave that field untouched.
     - **Never inject `_tds`** when `allowsExtra === false` (or when `schema` is missing and `toolDef?.strict === true`). Only embed the handle inside the folded string field itself — it is always type `"string"` and passes strict schema validation on Anthropic, Gemini, OpenAI, and DeepSeek.
     - **Fail-safe:** If no field can be safely folded while satisfying every `required` property and `type` constraint, or if `JSON.stringify(foldedObj).length >= argumentsRaw.length`, **skip folding** and keep `argumentsRaw` verbatim.

#### Class 4: Aged Tool Observations (`age >= obsMaxAgeTurns`, default `5`, `> 80` tokens)
- **Eligibility:** Any `ToolResultPart` with `turnCount - turnBorn >= 5` and `estimateTokens(content) > 80`, not already evicted by Class 2, and whose `filePath` (if any) is **not** mentioned in the latest user message.
- **Action:**
  1. Store full original in CCR v2 (`{ kind: "text", toolName, filePath, turnBorn }`).
  2. Generate a deterministic **2-line structural head/status digest**:
     - Line 1: header/path/command summary + exit status or error/match count (e.g. `bash: npm test -> exit 0 (198 passed)` or `read: packages/core/src/ccr.ts (251 lines)`).
     - Line 2: first informative error/warning line (if any) or trailing summary line + CCR handle:
       ```text
       [tds:aged <hash12> · <before>→<after> tok · turn <k> · retrieve with tds_retrieve("<hash12>")]
       ```

#### Class 5: Superseded `<system-reminder>` & Skill-Catalog Duplicates
- **Eligibility:** Repeating `<system-reminder>...</system-reminder>` blocks or repeated `<available_skills>...</available_skills>` / workspace-status injections embedded inside `user` or `tool` messages (never inside `system` or `developer` roles per I1).
- **Action:**
  - Normalize each injected block to a `reminderKey` (tag name + first 80 normalized chars / header title, e.g. `system-reminder:current-working-directory` or `available_skills`).
  - Keep the **latest** occurrence of each `reminderKey` byte-for-byte verbatim.
  - Collapse every earlier occurrence of the same `reminderKey` to a 1-line stub referencing the latest turn (and CCR hash if its body differed from the latest copy):
    ```text
    [tds:reminder-superseded <reminderKey> (latest at turn <m>) · orig <hash12>]
    ```

#### Minimum Reclaim Gate (`minReclaimTokens`)
Before committing any rebase, `lifecycle.ts` computes the exact token delta `B = activeTokensBefore - activeTokensAfter` across all 5 classes. If `B < config.rebase.minReclaimTokens` (default `3_000` tokens), **no rebase occurs** — even if the cold window or ceiling triggered — avoiding churn and unnecessary cache-write overhead for trivial savings.

---

## 6. Closed-Loop Cache Model & Three Auto-Profiles (`packages/core/src/cache-model.ts`)

### 6.1 Per-`(provider, model)` Telemetry State

`CacheModel` maintains an in-memory map keyed by `${provider}:${model}` (optionally persisted to `<home>/cache-model.json` across restarts so learned TTLs survive proxy restarts):

```ts
export interface ModelCacheState {
  readonly key: string;              // `${provider}:${model}`
  profile: CacheProfile;             // effective profile (auto-detected or promoted)
  /** Largest idle gap (sec) observed with a confirmed cache hit (hitRate >= 0.25). */
  maxHitIdleSec: number;
  /** Smallest idle gap (sec) observed with a confirmed cache miss (hitRate < 0.05 on warm prefix). */
  minMissIdleSec: number;
  /** Current TTL estimate (sec); Infinity for persistent-cache models. */
  learnedTtlSec: number;
  /** Exponential moving average (alpha = 0.2) of cacheReadTokens / inputTokens. */
  emaCacheHitRate: number;
  /** Provider cached-read price / uncached-input price (c). */
  effectiveCacheRatio: number;
  /** Provider cache-write price / uncached-input price (w). 1.25 Anthropic, 1.0 implicit caches. */
  cacheWriteRatio: number;
  /** Count of confirmed hits after > 600s idle (used for auto-promotion to persistent-cache). */
  longIdleHitCount: number;
  /** Number of observations ingested. */
  observations: number;
  /** Rolling p50/last TTFT (ms) for local-compute observability. */
  emaTtftMs: number;
}
```

#### Closed-Loop Update Rules (`CacheModel.observe(usage, turnMeta)`)

When the SSE usage tee delivers `UsageTelemetry` for a completed turn where `turnMeta.rebased === false` and `turnMeta.prefixUnchanged === true` (meaning the proxy forwarded a byte-identical prefix):

1. Compute `hitRate = usage.inputTokens > 0 ? usage.cacheReadTokens / usage.inputTokens : 0`.
2. Update `emaCacheHitRate = observations === 0 ? hitRate : 0.2 * hitRate + 0.8 * emaCacheHitRate`.
3. Update `emaTtftMs = observations === 0 ? usage.ttftMs : 0.2 * usage.ttftMs + 0.8 * emaTtftMs`.
4. **TTL bracketing (cloud profiles only):**
   - If `hitRate >= 0.25` (confirmed cache hit after `idleSec`):
     - `maxHitIdleSec = Math.max(maxHitIdleSec, idleSec)`
     - If `idleSec > 600`: increment `longIdleHitCount`. When `longIdleHitCount >= 2` and `profile === "short-ttl-cloud"`, **auto-promote** this `(provider, model)` to `profile = "persistent-cache"` and set `learnedTtlSec = Infinity`.
   - Else if `hitRate < 0.05` and `usage.inputTokens >= 2_048` (confirmed cache miss above provider minimum cacheable prefix size):
     - `minMissIdleSec = Math.min(minMissIdleSec, idleSec)`
   - Recompute `learnedTtlSec` (when `profile === "short-ttl-cloud"`):
     - If both bounds are finite and `maxHitIdleSec < minMissIdleSec`: `learnedTtlSec = Math.round((maxHitIdleSec + minMissIdleSec) / 2)`.
     - Else if `minMissIdleSec < Infinity`: `learnedTtlSec = Math.max(60, minMissIdleSec)`.
     - Else if `maxHitIdleSec > learnedTtlSec`: push `learnedTtlSec = Math.min(600, Math.round(maxHitIdleSec * 1.2))`.

### 6.2 Equation 2 — Warm Cache Rebase Amortization Gate

Busting a warm prompt cache is only profitable when future cached-read savings strictly exceed the one-time re-prefill penalty:

- Let $B$ = reclaimable tokens removed by the atomic rebase (`reclaimableTokens`).
- Let $S_{\text{after}}$ = active prefix tokens remaining *after* the rebase (`activeTokensAfter`).
- Let $R$ = assumed remaining warm turns in the session after the rebase.
- Let $c$ = `effectiveCacheRatio` (cached-read price divided by uncached-input price; e.g., `0.05` for Gemini 4, `0.033` / `0.02` for DeepSeek V4 Pro / Flash, `0.10` for Anthropic/OpenAI).
- Let $w$ = `cacheWriteRatio` (`1.0` for implicit prefix caches; `1.25` for Anthropic 5-minute ephemeral writes).
- Let $\text{safety}$ = conservatism multiplier (`1.5`).

On each subsequent warm turn, removing $B$ cached tokens saves $c \cdot B$ uncached-equivalent tokens. Re-prefilling the surviving prefix $S_{\text{after}}$ pays a one-time extra penalty of $(w - c) \cdot S_{\text{after}}$ compared to reading it from cache.

The **Eq. 2 Warm Rebase Gate** fires if and only if:

$$c \cdot B \cdot R > \text{safety} \cdot (w - c) \cdot S_{\text{after}} \quad \text{and} \quad B \ge \text{minReclaimTokens}$$

For implicit prefix caches ($w = 1.0$, covering OpenAI, Gemini, DeepSeek, Kimi, GLM), this reduces directly to:

$$c \cdot B \cdot R > \text{safety} \cdot (1 - c) \cdot S_{\text{after}}$$

**Intuition with numbers** ($c = 0.10$, $w = 1.0$, $R = 25$, $\text{safety} = 1.5$):
- $c \cdot R = 2.5$ and $\text{safety} \cdot (1 - c) = 1.35$, so Eq. 2 triggers when $B / S_{\text{after}} > 0.54$ — i.e., when at least ~35% of the active context is dead weight ($B \ge 3{,}000$ tok).
- Under `persistent-cache` ($c = 0.10$, $R = 35$, $\text{safety} = 1.5$), it requires a substantial dead-weight buildup before voluntarily busting a persistent cache, guaranteeing zero premature churn.

### 6.3 Three Auto-Profiles (`TDS_PROFILE=auto|short-ttl-cloud|persistent-cache|local-compute`)

Profile resolution order:
1. Explicit `TDS_PROFILE` override (`short-ttl-cloud`, `persistent-cache`, or `local-compute`).
2. When `TDS_PROFILE=auto` (default):
   - **Host check first:** If `upstreamHost` is `localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `.local`, or RFC1918 LAN IP (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`) → **`local-compute`**.
   - **Provider check:** If `provider` is `"deepseek"`, `"kimi"`, or `"glm"` (or previously auto-promoted in `ModelCacheState`) → **`persistent-cache`**.
   - **Default cloud:** `"gemini"`, `"anthropic"`, `"openai"`, `"copilot"`, `"unknown"` → **`short-ttl-cloud`**.

| Parameter / Trigger | `short-ttl-cloud` | `persistent-cache` | `local-compute` |
|---|---|---|---|
| **Typical Endpoints** | Gemini, Anthropic, OpenAI, Copilot | DeepSeek, Kimi, GLM, auto-promoted cloud | vLLM, Ollama, llama.cpp, MLX (`localhost` / LAN) |
| **Default `learnedTtlSec` Prior** | `240 s` (4 min, refined online) | `Infinity` (idle rebase **disabled**) | `60 s` optional idle (`TDS_LOCAL_IDLE_REBASE_SEC`) |
| **Default `(c, w)` Priors** | Gemini `(0.05, 1.0)`; Anthropic `(0.10, 1.25)`; OpenAI/Copilot `(0.10, 1.0)` | DeepSeek `(0.033, 1.0)` (`0.02` Flash); Kimi/GLM `(0.10, 1.0)` | Ignored (optimizes TTFT, tok/s, VRAM) |
| **Cold-Window Rebase** | `idleSec >= learnedTtlSec` | **Disabled** (zero false-positive idle busts) | `localIdleRebaseSec > 0 && idleSec >= localIdleRebaseSec` |
| **Reset Rebases** | `modelChanged \|\| clientCompacted` | `modelChanged \|\| clientCompacted` | `modelChanged \|\| clientCompacted` |
| **Warm / Ceiling Rebase** | Eq. 2 (`R = 25`, `safety = 1.5`) | Eq. 2 (`R = 35`, `safety = 1.5`) | **Context-Ceiling:** `activeTokens >= maxActiveTokens` (default `28_000`) |
| **Min Reclaim Gate** | `3,000` tok | `3,000` tok | `3,000` tok |
| **Auto-Promotion** | Promotes to `persistent-cache` after 2 hits at `idleSec > 600s` | Sticky | Sticky |

#### Local-Compute Context-Ceiling Mode Explained
Local inference engines (llama.cpp slot cache, vLLM Automatic Prefix Caching, MLX prompt cache) reuse KV states across turns as long as the prefix stays byte-identical, but suffer severe TTFT and decode slowdown once active context climbs past ~30k tokens on consumer GPUs / unified memory.

Under `local-compute`:
1. While `activeTokens < maxActiveTokens` (default `28_000`, `TDS_LOCAL_MAX_TOKENS`), `tds` keeps the prefix **strictly frozen** so local KV-cache reuse stays near 100% and TTFT stays sub-second.
2. The turn `activeTokens >= maxActiveTokens` (and `reclaimableTokens >= minReclaimTokens`), `tds` runs **one atomic multi-class rebase**, dropping active context cleanly back into the ~10k–16k token live working set, then freezes the new epoch again.
3. Optional `idleSec >= 60s` rebase catches pauses where local server KV slots may already have been evicted or swapped by another request.

---

## 7. CCR v2 (`packages/core/src/ccr.ts`) & MCP Retrieve (`packages/mcp/src/index.ts`)

### 7.1 Upgraded On-Disk Schema

CCR v2 preserves v1's content-addressed sharded layout under `<home>/cache/<2-hex>/` (resolved through `defaultHome()`) and remains 100% backward compatible with existing v1 cache entries:

```text
<home>/cache/
  04/
    04e77bdc60ce...<64-hex>            # Raw payload bytes (UTF-8 for text/tool_args, binary for image)
    04e77bdc60ce...<64-hex>.meta.json  # Optional v2 metadata sidecar (omitted or inferred as "text" for v1)
```

### 7.2 Exact TypeScript Interfaces

```ts
export type CcrEntryKind = "text" | "image" | "tool_args";

export interface CcrEntryMeta {
  readonly kind: CcrEntryKind;
  readonly byteSize: number;
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly toolName?: string;
  readonly filePath?: string;
  readonly turnBorn?: number;
  readonly createdAt: string;
}

export interface StoreMetaInput {
  readonly kind?: CcrEntryKind;
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly toolName?: string;
  readonly filePath?: string;
  readonly turnBorn?: number;
}

export interface RetrieveOptions {
  /** Max characters returned for text/tool_args (default 20_000). */
  maxChars?: number;
  /** Character offset for windowed continuations (default 0). */
  offset?: number;
  /** For kind="image": include raw base64 payload when true (default false -> metadata + path). */
  includeData?: boolean;
}

export interface RetrieveResult {
  readonly fullHash: string;
  readonly kind: CcrEntryKind;
  readonly meta: CcrEntryMeta;
  /** UTF-8 text (original text, pretty-printed tool_args JSON, or image summary text). */
  readonly text: string;
  /** Raw local disk path (useful for image inspection tools). */
  readonly filePathOnDisk: string;
  /** Base64 image data populated only when kind === "image" and includeData === true. */
  readonly imageBase64?: string;
  readonly totalChars: number;
  readonly offset: number;
  readonly truncated: boolean;
}
```

### 7.3 Store, Retrieval, and Eviction Semantics

- **Store (`ccr.store(payload: string | Buffer, meta?: StoreMetaInput)`):**
  - Computes `sha256` over raw bytes (`Buffer` directly for images; UTF-8 bytes for `text` and `tool_args`).
  - Writes payload atomically (`writeFile(tmp)` → `rename(tmp, file)`).
  - Writes `<file>.meta.json` atomically whenever `meta` is supplied (or always in v2 for non-text entries).
  - Deduplicates on exact hash (if payload exists, returns `short12` without rewriting).
- **Retrieve (`ccr.retrieve(ref, options)`):**
  - Reads `<file>.meta.json` if present; if missing (v1 entry), defaults to `{ kind: "text", byteSize }`.
  - Enforces TTL (`7 days` default) on `retrieve()` just like v1; expired entries unlink both `<64-hex>` and `<64-hex>.meta.json`.
  - **Kind-specific formatting:**
    - `text`: returns byte-exact UTF-8 window `[offset, offset + maxChars]` (I7).
    - `tool_args`: parses and pretty-prints JSON (`JSON.stringify(parsed, null, 2)`) prefixed with metadata comment/header (or byte-exact raw string if non-JSON), windowed by `offset`/`maxChars`.
    - `image`: returns concise metadata text (`mimeType`, dimensions, byte size, local path) by default; when `includeData: true`, also reads raw binary bytes and encodes `imageBase64`.
- **Eviction & Cap Enforcement:**
  - `allEntries()` matches only `/^[0-9a-f]{64}$/` (ignoring `*.meta.json`), so `maxEntries` (default `10_000`) and the O(1) `knownCount` ledger stay exact.
  - Whenever an entry is unlinked (TTL expiry or oldest-first cap eviction), `<file>.meta.json` is unlinked alongside it.
- **MCP Tool Upgrade (`packages/mcp/src/index.ts`):**
  - `tds_retrieve` adds optional boolean argument `includeData` (default `false`).
  - When `result.kind === "image"` and `includeData === true` (and `byteSize <= 4 MiB`), `tds_retrieve` returns both a `text` metadata block and a standard MCP `{ type: "image", data: result.imageBase64, mimeType: result.meta.mimeType }` content block so vision-capable hosts can re-view evicted screenshots on demand.
  - Preserves v1's cross-process fresh-store retry (`new CcrStore().retrieve(...)`) when the proxy writes a new handle while the MCP process is already running.

---

## 8. Invariants (I1–I12)

v2 preserves all ten v1 invariants (grounded in `paper/phase1-spec.md` §5 and `packages/core/src/compress.ts`), evolves **I2** to reflect epoch-based stability, and adds **I11** and **I12** to govern atomic rebasing and closed-loop telemetry.

| ID | Name | Contract |
|---|---|---|
| **I1** | **System/Developer Immutability** | `system` and `developer` message text is never compressed, reworded, or evicted. (Anthropic's wire-level `cache_control` header may be attached without changing any text bytes.) |
| **I2** | **Epoch-Frozen Prefix Stability** *(evolved from v1)* | Within any epoch (between explicit rebase transitions), every previously forwarded message in the matched prefix is re-sent **byte-for-byte identically** on every warm turn so upstream KV caches remain 100% intact. |
| **I3** | **Strict Non-Growth** | No block, tool argument, or image replacement ever increases serialized byte length (wrapper and `[tds:...]` marker overhead included). |
| **I4** | **Minimum Size Floor** | At birth (Phase A), text blocks below `minInputWords` (default `120` word-equivalents with `Math.floor(chars / 4)` floor) pass through untouched. |
| **I5** | **Fail-Open Passthrough** | Any parse error, adapter mismatch, compressor exception, CCR disk error, or SSE tee error degrades cleanly to forwarding the original request bytes untouched. Inbound bodies `> 32 MiB` stream through unmodified. |
| **I6** | **CCR-Off Safety** | When `TDS_CCR=off`, all lossy birth compression and all lossy Phase B epoch eviction are completely disabled — zero unretrievable pointers can ever be emitted. |
| **I7** | **Byte-Exact Retrieval** | `tds_retrieve` returns the exact original UTF-8 text, original JSON tool arguments, or exact binary image bytes stored in CCR. |
| **I8** | **Store-Before-Evict** | No lossy compression or eviction may replace a block unless `ccr.store()` succeeds first and returns a valid 12-hex handle. |
| **I9** | **Unparseable Passthrough** | Malformed JSON or unrecognized request structures are forwarded upstream byte-for-byte unchanged. |
| **I10** | **Protected Content & Prose Preservation** | Blocks matching `protectedPatterns` (`approval required`, `plan mode`, `awaiting user`), assistant prose (`role === "assistant"` `TextPart`), and `ThinkingPart` blocks pass through untouched. |
| **I11** | **Atomic-Only Rebase** *(new in v2)* | Never perform rolling per-turn mid-prefix edits on warm caches. Every prefix cleanup executes all 5 eviction classes atomically in a single epoch transition, gated by `minReclaimTokens` and `CacheModel.decideRebase()`. |
| **I12** | **Closed-Loop Usage & Cost Attribution** *(new in v2)* | Every proxied LLM turn records real upstream usage (`uncachedInputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `outputTokens`, `ttftMs`, `latencyMs`) alongside estimated deltas and rebase bust penalties, feeding directly back into `CacheModel` and local JSONL stats. |

---

## 9. v2.1 Opt-In Extension: Deferred Tool Registry (`--defer-tools`)

Tool definitions from MCP servers routinely consume `8,000–25,000` input tokens on *every* turn even when only 5–6 core tools are used in a session. Because deferring tool schemas changes the tool-calling contract and requires host compatibility, it is **strictly opt-in** (`TDS_DEFER_TOOLS=on` or `tds proxy --defer-tools`) and isolated in a single module for **v2.1**: `packages/proxy/src/tool-registry.ts`.

### 9.1 Clean Isolation Boundary

`ToolRegistry` plugs into `packages/proxy/src/server.ts` at a single seam between `adapter.decode()` and `adapter.encode()` — it has **zero coupling** to `lifecycle.ts`, `cache-model.ts`, or `compressors/`:

```ts
export interface ToolRegistryHook {
  /** Filter `req.tools` down to hot + activated tools + `tds_load_tools` catalog. */
  filterTools(req: CanonicalRequest, sessionKey: string): {
    tools: ToolDefinition[];
    deferredCount: number;
    tokensSaved: number;
  };
  /** Mark tool names as activated for this session (sticky for the rest of the session). */
  activate(sessionKey: string, names: readonly string[]): string[];
}
```

### 9.2 Core Hot-Tool Allowlist & `tds_load_tools` Contract

- **Default Hot-Tool Allowlist** (overridable via `TDS_HOT_TOOLS=read,write,...`):
  `read`, `write`, `edit`, `bash`, `glob`, `grep`, `todo_write`, `tds_retrieve`, `tds_load_tools` (plus normalized aliases such as `view`, `str_replace_editor`, `run_terminal_command`).
- **Meta-Tool Schema (`tds_load_tools`):**
  All non-hot tools are omitted from outbound `req.tools` and summarized in the description of a single injected tool:
  ```json
  {
    "name": "tds_load_tools",
    "description": "Load full schemas for deferred tools before calling them. Available deferred tools:\n- github_create_pr: Create a pull request on GitHub\n- linear_search_issues: Search Linear issues by query\n...",
    "inputSchema": {
      "type": "object",
      "properties": {
        "names": {
          "type": "array",
          "items": { "type": "string" },
          "description": "Exact tool names from the catalog above to activate."
        }
      },
      "required": ["names"],
      "additionalProperties": false
    }
  }
  ```

### 9.3 Activation Loop: MCP-Side Handoff (Recommended) vs Proxy-Side Interception

1. **MCP-Side Handoff (Primary v2.1 Path — Zero SSE Synthesis):**
   - `@token-disrespector/mcp` registers `tds_load_tools`.
   - When the model calls `tds_load_tools({ names: ["github_create_pr"] })`, the MCP tool calls a loopback-only control endpoint `POST http://127.0.0.1:<port>/_tds/activate-tools` (or appends to `<home>/sessions/<sessionKey>.tools.json`).
   - `tds_load_tools` returns the full JSON schema of the requested tools directly in its tool result text, AND the proxy appends those `ToolDefinition` objects to the **end** of `req.tools` on subsequent turns (preserving prefix order of earlier hot tools for KV-cache stability).
2. **Proxy-Side Interception (Fallback when MCP is unavailable):**
   - Not enabled by default because synthesizing provider-specific SSE tool-call interception breaks client state machines in harnesses that verify tool names locally. Kept strictly out of v2.0.

---

## 10. Configuration, CLI & Observability (`packages/cli`, `packages/proxy/src/stats.ts`)

### 10.1 Environment Variables

Legacy `CTXROOM_*` aliases continue to map onto `TDS_*` via `packages/core/src/env.ts` (`TDS_*` always wins).

| Variable | Default | Scope | Description |
|---|---|---|---|
| `TDS_PROFILE` | `auto` | v2.0 | Cache regime: `auto \| short-ttl-cloud \| persistent-cache \| local-compute`. |
| `TDS_LOCAL_MAX_TOKENS` | `28000` | v2.0 | Active context ceiling for `local-compute` Context-Ceiling Epoch Rebase. |
| `TDS_LOCAL_IDLE_REBASE_SEC` | `60` | v2.0 | Idle rebase threshold (sec) for `local-compute`; `0` disables idle rebase. |
| `TDS_REBASE_OBS_AGE` | `5` | v2.0 | Minimum turn age before a tool observation (`> 80` tok) becomes eligible for Class 4 aging. |
| `TDS_REBASE_IMG_AGE` | `2` | v2.0 | Minimum turn age before an image becomes eligible for Class 1 CCR eviction. |
| `TDS_REBASE_ARGS_AGE` | `3` | v2.0 | Minimum turn age before large assistant `tool_call` args (`> 100` tok) fold (Class 3). |
| `TDS_REBASE_MIN_RECLAIM` | `3000` | v2.0 | Minimum total reclaimable tokens required before any atomic rebase fires. |
| `TDS_DEFER_TOOLS` | `off` | v2.1 | Enable opt-in Deferred Tool Registry (`on \| off`). |
| `TDS_HOT_TOOLS` | *(built-in)* | v2.1 | Comma-separated hot-tool allowlist when `TDS_DEFER_TOOLS=on`. |
| `TDS_UPSTREAM_URL` | *(auto)* | v2.0 | Generic upstream base URL override (`TDS_COPILOT_API_URL` preserved as backward-compatible alias). |
| `TDS_HOME` | `~/.tds` *(or existing `~/.ctxroom`)* | v1/v2 | Root directory for `cache/`, `stats/`, and `cache-model.json`. |
| `TDS_CCR` | `on` | v1/v2 | Master switch for CCR storage; `off` disables all lossy compression & eviction (I6). |
| `TDS_CCR_TTL_MS` | `604800000` (7d) | v1/v2 | CCR entry expiration TTL in milliseconds. |
| `TDS_CCR_MAX_ENTRY` | `20971520` (20 MiB) | v1/v2 | Maximum single CCR entry size in bytes. |
| `TDS_CCR_MAX_ENTRIES` | `10000` | v1/v2 | Maximum CCR entry count (`0` disables cap). |
| `TDS_MIN_INPUT_WORDS` | `120` | v1/v2 | Birth minimum word-equivalent floor (I4). |
| `TDS_MAX_BLOCK_CHARS` | `1000000` | v1/v2 | Max single text block characters routed at birth. |

### 10.2 `GET /health` JSON Schema

```ts
export interface HealthResponse {
  name: "tds-proxy";
  version: string; // e.g. "2.0.0"
  ok: true;
  upstreamBase: string;
  profileConfig: "auto" | CacheProfile;
  ccr: {
    enabled: boolean;
    dir: string;
  };
  deferTools: boolean;
  sessions: number;
  rebasesTotal: number;
  models: Record<
    string,
    {
      profile: CacheProfile;
      learnedTtlSec: number | null; // null serialized for Infinity
      emaCacheHitRate: number;
      emaTtftMs: number;
      observations: number;
    }
  >;
}
```

Example payload:
```json
{
  "name": "tds-proxy",
  "version": "2.0.0",
  "ok": true,
  "upstreamBase": "https://api.anthropic.com",
  "profileConfig": "auto",
  "ccr": { "enabled": true, "dir": "/Users/dev/.tds/cache" },
  "deferTools": false,
  "sessions": 2,
  "rebasesTotal": 4,
  "models": {
    "anthropic:claude-sonnet-4-6": {
      "profile": "short-ttl-cloud",
      "learnedTtlSec": 285,
      "emaCacheHitRate": 0.87,
      "emaTtftMs": 640,
      "observations": 42
    },
    "deepseek:deepseek-reasoner": {
      "profile": "persistent-cache",
      "learnedTtlSec": null,
      "emaCacheHitRate": 0.91,
      "emaTtftMs": 920,
      "observations": 68
    }
  }
}
```

### 10.3 Upgraded `RequestStats` JSONL & `tds stats` Output

Each proxied LLM request appends one JSONL line to `<home>/stats/YYYY-MM-DD.jsonl` **after** the response stream finishes (so real upstream usage and TTFT are recorded on the same row; if the stream aborts early, the request-side metrics still flush in the `close` handler):

```ts
export interface RequestStatsV2 {
  ts: string;
  project: string;
  provider: ProviderKind;
  protocol: WireProtocol;
  profile: CacheProfile;
  model: string;
  path: string;
  /** Estimated tokens of client-sent payload vs proxy-forwarded payload. */
  estTokensRaw: number;
  estTokensForwarded: number;
  estTokensSaved: number;
  /** Phase B atomic rebase telemetry for this turn. */
  rebaseReason: RebaseReason;
  rebaseReclaimed: number;
  evictionCounts?: EvictionCounts;
  /** Real upstream usage from the SSE usage tee (I12). */
  usage?: {
    inputTokens: number;
    uncachedInputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    ttftMs: number;
    latencyMs: number;
  };
  /** Estimated dollar delta (USD) vs unoptimized baseline, net of any warm rebase bust cost. */
  estNetUsdSaved?: number;
  /** Proxy-side request processing overhead (ms). */
  proxyMs: number;
  ccrStored: number;
  transforms: string[];
}
```

`tds stats [--days 7] [--model M] [--profile P]` renders a regime-aware report that separates **token reduction**, **net dollar savings (after rebase bust penalties)** for cloud profiles, and **TTFT / peak active context savings** for `local-compute`:

```text
tds stats — last 7 day(s), 214 request(s), 41.8% raw context reduced (14 atomic rebases)

cloud profiles (real upstream usage + net cost attribution):
  model                         profile           reqs   cache hit   raw → sent tok        rebases   est net saved
  anthropic:claude-sonnet-4-6   short-ttl-cloud     82      86.4%    5.42M → 3.18M (-41%)  6 (4c/2w)   $1.84 net
  deepseek:deepseek-reasoner    persistent-cache    74      91.2%    4.91M → 3.05M (-38%)  3 (0c/3w)   $0.41 net

local-compute profiles (latency & peak-context protection):
  model                         profile           reqs   peak raw → peak active   p50 TTFT   p95 TTFT   rebases
  local:qwen3-coder-30b         local-compute       58     64.2k → 27.8k (-57%)     410 ms     980 ms   5 (4ceil/1idle)

eviction breakdown (14 atomic rebases, 612k tokens reclaimed):
  superseded reads: 241k   aged observations: 184k   folded tool args: 112k   stale images: 58k   dup reminders: 17k
  CCR store: 189 entries (14.2 MiB) — 100% retrievable via tds_retrieve
```

CLI flag additions to `tds proxy`:
- `tds proxy [--port N] [--upstream URL] [--profile auto|short-ttl-cloud|persistent-cache|local-compute] [--local-max-tokens N] [--ccr on|off] [--defer-tools]`

---

## 11. Implementation & Verification Sequence

To execute the demolition and rebuild cleanly without breaking `npm test` between milestones:

1. **Phase 1 — Foundation (`core`):** Create `ir.ts`, upgrade `ccr.ts` (v2 kinds + `.meta.json` + `defaultHome()`), upgrade `unwrap.ts` (DSH/Claude Code/Codex/ripgrep), inline repetitive-run collapse into `logs.ts`, add grouped ripgrep support to `search.ts`, and delete the 7 axed `core` files (`fragment.ts`, `template.ts`, `livezone.ts`, `text.ts`, `tabular.ts`, `config.ts`, `html.ts`).
2. **Phase 2 — Lifecycle & Cache Model (`core`):** Implement `lifecycle.ts` (Phase A + Phase B 5-class atomic rebase + strict schema-valid tool-arg folding) and `cache-model.ts` (TTL bracketing + Eq. 2 + 3 auto-profiles). Wire `compress.ts` and `config.ts`.
3. **Phase 3 — Universal Proxy & Telemetry (`proxy` + `mcp` + `cli`):** Replace `normalize.ts` with `adapters/{types,openai,anthropic,gemini}.ts` and zero-buffering SSE usage tee; update `server.ts`, `stats.ts`, `upstream.ts`, `packages/mcp/src/index.ts` (multimodal `tds_retrieve`), and `packages/cli/src/{commands,index}.ts`.
4. **Phase 4 — Verification Gates:**
   - Unit + property tests pinning all 12 invariants (**I1–I12**), including strict JSON Schema validation fuzzing for Class 3 tool-arg folding, byte-exact round-tripping of DeepSeek `reasoning_content` / Gemini `thoughtSignature` / Anthropic `thinking`, and zero-false-positive idle-bust tests on `persistent-cache`.
   - End-to-end replay benchmarks across all three regimes (`short-ttl-cloud`, `persistent-cache`, `local-compute`) verifying zero streaming latency regression, net positive cloud cost, and bounded local peak context.
5. **Phase 5 — v2.1 Opt-In:** Implement `packages/proxy/src/tool-registry.ts` + `tds_load_tools` behind `--defer-tools` / `TDS_DEFER_TOOLS=on`.
