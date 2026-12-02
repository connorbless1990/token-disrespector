/**
 * Unified live-verified model pricing (rate card verified 2026-12-02).
 *
 * One source of truth for every dollar estimate and the closed-loop Eq. 2
 * cache gate. Rates are pulled from the official provider pricing docs:
 *   - Anthropic:  https://platform.claude.com/docs/en/about-claude/pricing
 *   - OpenAI:     https://developers.openai.com/api/docs/pricing
 *   - Google:     https://ai.google.dev/gemini-api/docs/pricing
 *   - DeepSeek:   https://api-docs.deepseek.com/quick_start/pricing
 *   - Moonshot:   https://platform.kimi.ai/docs/pricing/chat
 *   - Z.ai/GLM:   https://docs.z.ai/guides/overview/pricing
 *
 * `pricePerToken` is USD per input token. `cacheReadRatio` (c) and
 * `cacheWriteRatio` (w) are multipliers on the uncached price. `longContext*`
 * describe a long-context price cliff: above `longContextTokens`, billed
 * tokens scale by `longContextMult`.
 *
 * Override precedence (highest wins):
 *   programmatic config.pricingOverrides > TDS_MODEL_PRICING env JSON >
 *   <home>/pricing.json > built-in table > provider-family fallback.
 *
 * An override key may be `provider:model`, a bare `model`, or a substring of
 * the model; matching is case-insensitive and most-specific wins.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { EnvLike } from "./config.ts";
import type { ProviderKind } from "./ir.ts";

export const PRICING_VERIFIED_AT = "2026-12-02";

/** Per-model live pricing (USD/token + cache/cache-write ratios + cliff). */
export interface ModelPricing {
  readonly pricePerToken: number;
  readonly cacheReadRatio: number;
  readonly cacheWriteRatio: number;
  readonly longContextTokens?: number;
  readonly longContextMult?: number;
}

/** Keyed override map: `provider:model`, bare `model`, or a model substring. */
export type PricingOverrides = Record<string, Partial<ModelPricing>>;

/** Mutable mirror of `ModelPricing` for building override-merged results. */
interface MutablePricing {
  pricePerToken: number;
  cacheReadRatio: number;
  cacheWriteRatio: number;
  longContextTokens?: number;
  longContextMult?: number;
}

const perM = (dollars: number): number => dollars / 1_000_000;

interface CompiledRate {
  readonly provider: ProviderKind;
  readonly re: RegExp;
  readonly pricing: ModelPricing;
}

/** Declarative helper — compiles one rate row (most-specific rows come first). */
function rate(provider: ProviderKind, source: string, pricing: ModelPricing): CompiledRate {
  return { provider, re: new RegExp(source, "i"), pricing };
}

/**
 * Verified Dec 2026 rate card. Ordered most-specific-first; the first row
 * whose case-insensitive regex matches the model wins within its provider.
 */
const RATE_TABLE: readonly CompiledRate[] = [
  // --- Anthropic (w = 1.25 for 5m writes) -----------------------------------
  rate("anthropic", "fable[-_.]?5[-_.]?2|mythos[-_.]?5[-_.]?2", { pricePerToken: perM(8), cacheReadRatio: 0.025, cacheWriteRatio: 1.25 }),
  rate("anthropic", "fable[-_.]?5[-_.]?1|mythos[-_.]?5[-_.]?1", { pricePerToken: perM(10), cacheReadRatio: 0.025, cacheWriteRatio: 1.25 }),
  rate("anthropic", "fable[-_.]?5|mythos[-_.]?5", { pricePerToken: perM(10), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 }),
  rate("anthropic", "opus[-_.]?5[-_.]?5", { pricePerToken: perM(4), cacheReadRatio: 0.05, cacheWriteRatio: 1.25 }),
  rate("anthropic", "sonnet[-_.]?5[-_.]?5", { pricePerToken: perM(2), cacheReadRatio: 0.05, cacheWriteRatio: 1.25 }),
  rate("anthropic", "haiku[-_.]?5[-_.]?5", { pricePerToken: perM(0.10), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 100_000, longContextMult: 5 }),
  rate("anthropic", "opus[-_.]?(5|4[-_.]?(8|7|6))", { pricePerToken: perM(5), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 }),
  rate("anthropic", "opus[-_.]?4[-_.]?5", { pricePerToken: perM(5), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 200_000, longContextMult: 2 }),
  rate("anthropic", "opus[-_.]?4([-_.]?(1|0))?", { pricePerToken: perM(15), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 }),
  rate("anthropic", "sonnet[-_.]?5", { pricePerToken: perM(2), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 }),
  rate("anthropic", "sonnet[-_.]?4[-_.]?6", { pricePerToken: perM(3), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 }),
  rate("anthropic", "sonnet[-_.]?4([-_.]?(5|0))?", { pricePerToken: perM(3), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 200_000, longContextMult: 2 }),
  rate("anthropic", "haiku[-_.]?4[-_.]?5|haiku", { pricePerToken: perM(1), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 }),

  // --- OpenAI ----------------------------------------------------------------
  rate("openai", "gpt-6\\.2-astra", { pricePerToken: perM(8), cacheReadRatio: 0.05, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-6\\.2-sol", { pricePerToken: perM(2), cacheReadRatio: 0.05, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-6\\.1-sol", { pricePerToken: perM(2), cacheReadRatio: 0.05, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-6\\.1-terra", { pricePerToken: perM(1), cacheReadRatio: 0.05, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-6-astra", { pricePerToken: perM(10), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-6-sol", { pricePerToken: perM(2), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-6-luna", { pricePerToken: perM(0.10), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-5\\.6-sol", { pricePerToken: perM(5), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-5\\.6-terra", { pricePerToken: perM(2), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-5\\.6-luna", { pricePerToken: perM(0.20), cacheReadRatio: 0.10, cacheWriteRatio: 1.25, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-5\\.5", { pricePerToken: perM(5), cacheReadRatio: 0.10, cacheWriteRatio: 1.0, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-5\\.4-mini", { pricePerToken: perM(0.75), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-5\\.4-nano", { pricePerToken: perM(0.20), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-5\\.4", { pricePerToken: perM(2.50), cacheReadRatio: 0.10, cacheWriteRatio: 1.0, longContextTokens: 272_000, longContextMult: 2 }),
  rate("openai", "gpt-5\\.3-codex|gpt-5\\.2", { pricePerToken: perM(1.75), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-5-mini", { pricePerToken: perM(0.25), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-5-nano", { pricePerToken: perM(0.05), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-5\\.1|gpt-5", { pricePerToken: perM(1.25), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-4\\.1-mini", { pricePerToken: perM(0.40), cacheReadRatio: 0.25, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-4\\.1|\\bo3\\b", { pricePerToken: perM(2), cacheReadRatio: 0.25, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-4o-mini", { pricePerToken: perM(0.15), cacheReadRatio: 0.50, cacheWriteRatio: 1.0 }),
  rate("openai", "gpt-4o", { pricePerToken: perM(2.50), cacheReadRatio: 0.50, cacheWriteRatio: 1.0 }),

  // --- Google Gemini (w = 1.0) ----------------------------------------------
  rate("gemini", "gemini-4-neon|\\bneon\\b", { pricePerToken: perM(3), cacheReadRatio: 0.05, cacheWriteRatio: 1.0 }),
  rate("gemini", "gemini-4-(carbon|argon)", { pricePerToken: perM(4), cacheReadRatio: 0.05, cacheWriteRatio: 1.0 }),
  rate("gemini", "gemini-4-hydrogen", { pricePerToken: perM(1.50), cacheReadRatio: 0.05, cacheWriteRatio: 1.0 }),
  rate("gemini", "gemini-3\\.8-flash", { pricePerToken: perM(0.75), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("gemini", "gemini-3\\.5-flash-lite|gemini-2\\.5-flash", { pricePerToken: perM(0.30), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("gemini", "gemini-3\\.1-flash-lite", { pricePerToken: perM(0.25), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("gemini", "gemini-3\\.1-pro", { pricePerToken: perM(2), cacheReadRatio: 0.10, cacheWriteRatio: 1.0, longContextTokens: 200_000, longContextMult: 2 }),
  rate("gemini", "gemini-2\\.5-pro", { pricePerToken: perM(1.25), cacheReadRatio: 0.05, cacheWriteRatio: 1.0, longContextTokens: 200_000, longContextMult: 2 }),

  // --- DeepSeek (w = 1.0, flat 1M) ------------------------------------------
  rate("deepseek", "flash", { pricePerToken: perM(0.15), cacheReadRatio: 0.02, cacheWriteRatio: 1.0 }),
  rate("deepseek", "v4-pro", { pricePerToken: perM(0.66), cacheReadRatio: 1 / 30, cacheWriteRatio: 1.0 }),

  // --- Moonshot Kimi (w = 1.0) ----------------------------------------------
  rate("kimi", "k3\\.1-pro-highspeed", { pricePerToken: perM(4), cacheReadRatio: 0.05, cacheWriteRatio: 1.0 }),
  rate("kimi", "k3\\.1-pro", { pricePerToken: perM(2), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("kimi", "k3", { pricePerToken: perM(3), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 }),
  rate("kimi", "k2", { pricePerToken: perM(0.95), cacheReadRatio: 0.20, cacheWriteRatio: 1.0 }),

  // --- Z.ai / Zhipu GLM (w = 1.0) -------------------------------------------
  rate("glm", "glm-5\\.3-flash", { pricePerToken: perM(0.15), cacheReadRatio: 0.20, cacheWriteRatio: 1.0 }),
  rate("glm", "glm-5\\.[1234]", { pricePerToken: perM(1.40), cacheReadRatio: 0.26 / 1.40, cacheWriteRatio: 1.0 }),
  rate("glm", "glm-5", { pricePerToken: perM(1), cacheReadRatio: 0.20, cacheWriteRatio: 1.0 }),
  rate("glm", "glm-4\\.[567]", { pricePerToken: perM(0.60), cacheReadRatio: 0.11 / 0.60, cacheWriteRatio: 1.0 }),
];

const UNKNOWN_FALLBACK: ModelPricing = { pricePerToken: perM(2.50), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 };

/** Provider-family fallbacks when no model row matches. */
const FAMILY_FALLBACK: Record<ProviderKind, ModelPricing> = {
  anthropic: { pricePerToken: perM(3), cacheReadRatio: 0.10, cacheWriteRatio: 1.25 },
  openai: { pricePerToken: perM(2.50), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 },
  gemini: { pricePerToken: perM(2), cacheReadRatio: 0.05, cacheWriteRatio: 1.0 },
  deepseek: { pricePerToken: perM(0.28), cacheReadRatio: 0.033, cacheWriteRatio: 1.0 },
  kimi: { pricePerToken: perM(2), cacheReadRatio: 0.10, cacheWriteRatio: 1.0 },
  glm: { pricePerToken: perM(1), cacheReadRatio: 0.20, cacheWriteRatio: 1.0 },
  copilot: UNKNOWN_FALLBACK,
  local: { pricePerToken: 0, cacheReadRatio: 0.10, cacheWriteRatio: 1.0 },
  unknown: UNKNOWN_FALLBACK,
};

function builtInPricing(provider: ProviderKind | string, model: string): ModelPricing {
  const p = provider as ProviderKind;
  for (const row of RATE_TABLE) {
    if (row.provider === p && row.re.test(model)) return row.pricing;
  }
  return FAMILY_FALLBACK[p] ?? UNKNOWN_FALLBACK;
}

/** Validate one override's numeric fields; invalid/non-finite values are dropped. */
function sanitizeOverride(v: Partial<ModelPricing>): Partial<MutablePricing> {
  const out: Partial<MutablePricing> = {};
  if (typeof v.pricePerToken === "number" && Number.isFinite(v.pricePerToken) && v.pricePerToken >= 0) {
    out.pricePerToken = v.pricePerToken;
  }
  if (typeof v.cacheReadRatio === "number" && Number.isFinite(v.cacheReadRatio) && v.cacheReadRatio >= 0 && v.cacheReadRatio <= 1) {
    out.cacheReadRatio = v.cacheReadRatio;
  }
  if (typeof v.cacheWriteRatio === "number" && Number.isFinite(v.cacheWriteRatio) && v.cacheWriteRatio > 0) {
    out.cacheWriteRatio = v.cacheWriteRatio;
  }
  if (typeof v.longContextMult === "number" && Number.isFinite(v.longContextMult) && v.longContextMult >= 1) {
    out.longContextMult = v.longContextMult;
  }
  return out;
}

/**
 * Resolve the single best override entry for a model.
 * Precedence: exact `provider:model` > exact `model` > longest substring of `model`.
 */
function resolveOverride(
  provider: ProviderKind | string,
  model: string,
  overrides: PricingOverrides
): Partial<ModelPricing> | undefined {
  const keys = Object.keys(overrides);
  if (keys.length === 0) return undefined;
  const m = model.toLowerCase();
  const providerModel = `${provider}:${model}`.toLowerCase();
  for (const k of keys) if (k.toLowerCase() === providerModel) return overrides[k];
  for (const k of keys) if (k.toLowerCase() === m) return overrides[k];
  let best: { key: string; value: Partial<ModelPricing> } | undefined;
  for (const k of keys) {
    const lk = k.toLowerCase();
    if (lk.length > 0 && m.includes(lk)) {
      if (!best || lk.length > best.key.length) best = { key: lk, value: overrides[k] };
    }
  }
  return best?.value;
}

/**
 * Resolve final per-model pricing: built-in rate card (with family fallback)
 * overlaid by the most-specific matching override entry.
 */
export function resolveModelPricing(
  provider: ProviderKind | string,
  model: string,
  overrides: PricingOverrides = {}
): ModelPricing {
  const base = builtInPricing(provider, model);
  const ov = resolveOverride(provider, model, overrides);
  if (!ov || typeof ov !== "object" || Array.isArray(ov)) return base;

  const merged: MutablePricing = { ...base, ...sanitizeOverride(ov) };
  // `longContextTokens` is special: `0`/negative/null explicitly disables a
  // built-in cliff; a valid positive value overrides it; anything else is
  // ignored (the built-in value survives).
  if ("longContextTokens" in ov) {
    const raw = ov.longContextTokens;
    if (raw === null || (typeof raw === "number" && Number.isFinite(raw) && raw <= 0)) {
      merged.longContextTokens = undefined;
      merged.longContextMult = undefined;
    } else if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
      merged.longContextTokens = raw;
    }
  }
  return merged;
}

/**
 * Load pricing overrides from the file and environment (env beats file).
 * Malformed JSON in either source is ignored (fail-open), never thrown.
 */
/** Merge only plain-object override entries (ignore malformed primitives/arrays). */
function mergeOverrideMap(target: PricingOverrides, source: unknown): void {
  if (!source || typeof source !== "object" || Array.isArray(source)) return;
  for (const [k, v] of Object.entries(source as Record<string, unknown>)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      target[k] = { ...(target[k] ?? {}), ...(v as Partial<ModelPricing>) };
    }
  }
}

export function loadPricingOverrides(env: EnvLike = process.env, home?: string): PricingOverrides {
  const out: PricingOverrides = {};
  if (home) {
    const filePath = path.join(home, "pricing.json");
    if (existsSync(filePath)) {
      try {
        mergeOverrideMap(out, JSON.parse(readFileSync(filePath, "utf8")));
      } catch {
        /* malformed pricing.json — ignore */
      }
    }
  }
  const rawEnv = env.TDS_MODEL_PRICING;
  if (rawEnv) {
    try {
      mergeOverrideMap(out, JSON.parse(rawEnv));
    } catch {
      /* malformed TDS_MODEL_PRICING — ignore */
    }
  }
  return out;
}
