/**
 * Shared vocabulary for the tds compression engine.
 *
 * The engine speaks OpenAI-compatible chat-completions messages (string or
 * part-array content). Wire-neutral conversation types live in `ir.ts`; the
 * protocol adapters decode/encode between wire shapes and `CanonicalRequest`.
 */
import type { CacheProfile } from "./ir.ts";
import type { PricingOverrides } from "./pricing.ts";
import type { WrapperSpec } from "./unwrap.ts";

/** One part of a message content array. */
export interface ContentPart {
  type: string;
  /** Present for `type: "text"`. */
  text?: string;
  /** Present for image parts; never touched by the engine. */
  image_url?: unknown;
  [key: string]: unknown;
}

/** One chat-completions-style message. */
export interface EngineMessage {
  role: string;
  content: string | ContentPart[] | null;
  name?: string;
  tool_call_id?: string;
  [key: string]: unknown;
}

/** A detected content type routed by the ContentRouter. */
export type ContentType =
  | "json"
  | "code"
  | "log"
  | "search"
  | "diff"
  | "text";

/** Context available to a compressor for one text block. */
export interface CompressContext {
  /**
   * Paths/identifiers mentioned in the most recent user message. Compressors
   * that can lose signal (e.g. search match drops) keep these verbatim.
   */
  readonly referencedPaths: readonly string[];
  /**
   * Best-effort filename hint when the block is a file read (from the
   * surrounding tool call, when the proxy can see it).
   */
  readonly fileHint?: string;
}

/** A text compressor. `null` means "cannot shrink; pass through". */
export interface BlockCompressor {
  readonly name: string;
  /**
   * Compress one text block.
   *
   * Invariants the engine relies on:
   * - must return `null` when it cannot produce output strictly smaller than
   *   the input (no growth);
   * - must be deterministic for identical input;
   * - must never throw for arbitrary input (return `null` instead).
   */
  compress(text: string, ctx: CompressContext): string | null;
  /**
   * True when the output is a REFORMAT: every information-bearing unit of
   * the input survives in the result (whitespace may normalize). Such a
   * result is safe even with the CCR disabled (I8 governs information loss,
   * of which there is none) and needs no marker: the output IS the data.
   */
  readonly lossless?: boolean;
}

/** Result of routing one block through the ContentRouter. */
export interface RoutedBlock {
  type: ContentType;
  compressor: BlockCompressor;
  /**
   * A detected tool-output wrapper (leading path header, trailing truncation
   * notice, per-line prefixes). When present, compressors run on
   * `spec.inner` and the engine re-attaches the wrapper around the result.
   */
  unwrap?: WrapperSpec;
}

/** One recorded transformation, for stats and diagnostics. */
export interface TransformRecord {
  /** Compressor that produced the replacement. */
  transform: string;
  /** Detected content type. */
  type: ContentType | "passthrough";
  /** Estimated tokens before. */
  tokensBefore: number;
  /** Estimated tokens after. */
  tokensAfter: number;
  /** Message index + part index the transform applied to. */
  messageIndex: number;
  partIndex: number;
  /** CCR hash (12-hex) when the original was stored, else undefined. */
  ccrHash?: string;
}

/** Aggregate result of compressing a message list. */
export interface CompressResult {
  /** Messages with compressed replacements applied (new array; untouched input objects). */
  messages: EngineMessage[];
  /** Estimated input tokens across all text blocks. */
  tokensBefore: number;
  /** Estimated output tokens across all text blocks. */
  tokensAfter: number;
  /** Every transform considered (including passthroughs) — for stats. */
  transforms: TransformRecord[];
  /** Number of blocks actually replaced. */
  replaced: number;
  /** Number of originals stored in CCR. */
  ccrStored: number;
  /** Estimated savings. */
  tokensSaved: number;
}

/** CCR (compress–cache–retrieve) settings. */
export interface CcrConfig {
  /** Master switch. Lossy compression is disabled entirely when off (invariant I8-safe). */
  enabled: boolean;
  /** Store root; defaults to `<home>/cache` (home = $TDS_HOME or ~/.ctxroom). */
  dir?: string;
  /** Time-to-live for unreferenced originals. Default 7 days. */
  ttlMs?: number;
  /** Refuse to store originals larger than this. Default 20 MiB. */
  maxEntryBytes?: number;
  /**
   * Maximum number of stored originals. Default 10_000. When the store holds
   * more, the oldest entries (by file mtime) are evicted. `0` disables the
   * cap (TTL still applies).
   */
  maxEntries?: number;
}

/**
 * Token-budget (aggressive history) settings.
 *
 * Kept for backward compatibility with the v1 CLI/e2e surface during
 * Milestone 1. The v2 lifecycle engine (Milestone 2) replaces budget-driven
 * history compression with atomic epoch rebasing; until then the field
 * resolves but does not alter the birth-only pass.
 */
export interface BudgetConfig {
  enabled: boolean;
  /** Target input-token ceiling for a request. */
  tokenBudget?: number;
}

/** Phase B atomic-rebase tuning knobs (env: TDS_REBASE_*). */
export interface RebaseConfig {
  /** Minimum turn age before an image is eligible for Class 1 eviction. */
  imageMaxAgeTurns: number;
  /** Minimum turn age before large assistant tool_call args fold (Class 3). */
  toolArgMaxAgeTurns: number;
  /** Minimum turn age before a tool observation is eligible for Class 4 aging. */
  obsMaxAgeTurns: number;
  /** Minimum reclaimable tokens before any atomic rebase fires. */
  minReclaimTokens: number;
  /** Headroom (tokens) kept below a model's long-context cliff before a backstop rebase. */
  cliffHeadroomTokens?: number;
  /** Deep-sweep floor ratio for cliff backstops (env: TDS_CLIFF_HYSTERESIS). */
  cliffHysteresisRatio?: number;
  /** Cooldown (turns) between cliff backstop rebases (env: TDS_CLIFF_COOLDOWN). */
  cliffCooldownTurns?: number;
}

/** local-compute Context-Ceiling settings (env: TDS_LOCAL_*). */
export interface LocalConfig {
  /** Active context ceiling for local-compute (default 28_000). */
  maxActiveTokens: number;
  /** Optional idle rebase threshold (sec); 0 disables. */
  idleRebaseSec: number;
  /** Ceiling hysteresis ratio for the deep-sweep floor (env: TDS_LOCAL_CEILING_HYSTERESIS). */
  hysteresisRatio?: number;
  /** Cooldown (turns) between ceiling rebases (env: TDS_LOCAL_CEILING_COOLDOWN). */
  ceilingCooldownTurns?: number;
}

/** Engine configuration (resolved from defaults + env + explicit overrides). */
export interface EngineConfig {
  /** Blocks below this many words are never compressed (invariant I4). Default 120. */
  minInputWords: number;
  /** Roles whose content is never modified (invariant I1). */
  protectedRoles: readonly string[];
  /**
   * Content patterns (regex source) that mark a block protected: matched
   * blocks pass through regardless of type. Default: approval/plan markers.
   */
  protectedPatterns: readonly string[];
  /** Max characters of one text block routed through a compressor. Larger passes through. Default 1_000_000. */
  maxBlockChars: number;
  ccr: CcrConfig;
  budget: BudgetConfig;
  /** Cache regime override: `auto` | `short-ttl-cloud` | `persistent-cache` | `local-compute`. */
  profile: CacheProfile | "auto";
  /** Local-compute ceiling settings; only pass the fields you want to override. */
  local: Partial<LocalConfig>;
  rebase: RebaseConfig;
  /** Programmatic per-model pricing overrides (highest precedence). */
  pricingOverrides?: PricingOverrides;
}

/** Resolved runtime configuration (all fields concrete). */
export interface ResolvedEngineConfig {
  minInputWords: number;
  protectedRoles: readonly string[];
  protectedRegexes: readonly RegExp[];
  maxBlockChars: number;
  ccr: {
    enabled: boolean;
    dir: string;
    ttlMs: number;
    maxEntryBytes: number;
    maxEntries: number;
  };
  budget: {
    enabled: boolean;
    tokenBudget: number;
  };
  profile: CacheProfile | "auto";
  local: {
    maxActiveTokens: number;
    idleRebaseSec: number;
    hysteresisRatio: number;
    ceilingCooldownTurns: number;
  };
  rebase: {
    imageMaxAgeTurns: number;
    toolArgMaxAgeTurns: number;
    obsMaxAgeTurns: number;
    minReclaimTokens: number;
    cliffHeadroomTokens: number;
    cliffHysteresisRatio: number;
    cliffCooldownTurns: number;
  };
  pricingOverrides: PricingOverrides;
}
