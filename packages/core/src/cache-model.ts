/**
 * Closed-loop cache model & three auto-profiles (short-ttl-cloud,
 * persistent-cache, local-compute).
 *
 * `CacheModel` maintains per-`(provider, model)` telemetry state, ingests real
 * `UsageTelemetry` from the zero-buffering SSE tee, brackets the provider's
 * cache TTL from observed hits vs. misses, auto-promotes proven-persistent
 * models, and gates every atomic rebase through Equation 2 (warm) or a
 * profile-specific cold/ceiling trigger.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultHome } from "./config.ts";
import { isLocalHost } from "./host.ts";
import type {
  CacheProfile,
  EvictionCounts,
  ProviderKind,
  RebaseDecision,
  RebaseReason,
  UsageTelemetry,
} from "./ir.ts";

export interface ModelCacheState {
  readonly key: string; // `${provider}:${model}`
  profile: CacheProfile;
  /** Largest idle gap (sec) observed with a confirmed cache hit (hitRate >= 0.25). */
  maxHitIdleSec: number;
  /** Smallest idle gap (sec) observed with a confirmed cache miss (hitRate < 0.05). */
  minMissIdleSec: number;
  /** Current TTL estimate (sec); Infinity for persistent-cache models. */
  learnedTtlSec: number;
  /** EMA (alpha = 0.2) of cacheReadTokens / inputTokens. */
  emaCacheHitRate: number;
  /** Provider cached-read price / uncached-input price (c). */
  effectiveCacheRatio: number;
  /** Provider cache-write price / uncached-input price (w). 1.25 Anthropic, 1.0 implicit caches. */
  cacheWriteRatio: number;
  /** Count of confirmed hits after > 600s idle (used for auto-promotion). */
  longIdleHitCount: number;
  /** Number of observations ingested. */
  observations: number;
  /** EMA (alpha = 0.2) TTFT (ms) for local-compute observability. */
  emaTtftMs: number;
}

/** Per-turn context the engine supplies alongside a usage observation. */
export interface TurnMeta {
  readonly rebased: boolean;
  readonly prefixUnchanged: boolean;
  readonly idleSec: number;
  readonly profile: CacheProfile;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly modelChanged: boolean;
  readonly clientCompacted: boolean;
}

/** Everything `decideRebase` needs to make a gated decision. */
export interface RebasePlan {
  readonly profile: CacheProfile;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly idleSec: number;
  readonly modelChanged: boolean;
  readonly clientCompacted: boolean;
  readonly reclaimableTokens: number;
  readonly activeTokensBefore: number;
  readonly activeTokensAfter: number;
  readonly maxActiveTokens: number;
  readonly localIdleRebaseSec: number;
  readonly minReclaimTokens: number;
  readonly evictionCounts: EvictionCounts;
  /** Turns since the last eq2-warm rebase (Infinity when never / unknown). */
  readonly turnsSinceLastWarmRebase?: number;
}

export type ConfiguredProfile = CacheProfile | "auto";

const SHORT_TTL_DEFAULT = 240; // 4-minute prior (refined online)
const EQ2_SAFETY = 1.5;
const SHORT_TTL_R = 25;
const PERSISTENT_R = 35;

/**
 * Minimum turns between two eq2-warm rebases. Guards against back-to-back
 * warm cache busts (live Gemini 4 Neon paid two warm-bust penalties 2 turns
 * apart). Cold-window / context-ceiling / model-change / client-compaction
 * rebases are NOT gated.
 */
export const WARM_REBASE_COOLDOWN_TURNS = 6;

/**
 * Cooldown (turns) for providers that bill an explicit cache-write surcharge
 * (w > 1.0, e.g. Anthropic's 1.25x). A longer cooldown halves repeated
 * write-fee hits over long uninterrupted runs while still capping peak
 * context well under 200k.
 */
export const WARM_REBASE_COOLDOWN_TURNS_WRITE_SURCHARGE = 12;

/** (c, w) priors by provider family (implicit prefix caches: w = 1.0). */
function priors(provider: ProviderKind, model: string): { c: number; w: number } {
  switch (provider) {
    case "gemini":
      return { c: 0.05, w: 1.0 };
    case "anthropic":
      return { c: 0.1, w: 1.25 };
    case "deepseek":
      return { c: model.toLowerCase().includes("flash") ? 0.02 : 0.033, w: 1.0 };
    case "kimi":
    case "glm":
      return { c: 0.1, w: 1.0 };
    default:
      return { c: 0.1, w: 1.0 };
  }
}

function detectProfile(provider: ProviderKind, upstreamHost: string): CacheProfile {
  if (isLocalHost(upstreamHost)) return "local-compute";
  if (provider === "deepseek" || provider === "kimi" || provider === "glm") return "persistent-cache";
  return "short-ttl-cloud";
}

/** Equation 2 warm-rebase gate: c·B·R > safety·(w−c)·S_after. */
export function eq2Gate(c: number, b: number, r: number, safety: number, w: number, sAfter: number): boolean {
  if (b <= 0) return false;
  return c * b * r > safety * (w - c) * sAfter;
}

const emptyCounts: EvictionCounts = {
  staleImages: 0,
  supersededReads: 0,
  foldedToolArgs: 0,
  agedObservations: 0,
  duplicateReminders: 0,
};

export class CacheModel {
  private readonly states = new Map<string, ModelCacheState>();
  private readonly configured: ConfiguredProfile;

  constructor(configured: ConfiguredProfile = "auto") {
    this.configured = configured;
  }

  get configuredProfile(): ConfiguredProfile {
    return this.configured;
  }

  /** All observed model states, keyed by `${provider}:${model}`. */
  modelStates(): Map<string, ModelCacheState> {
    return this.states;
  }

  private getState(key: string, provider: ProviderKind, model: string): ModelCacheState {
    let state = this.states.get(key);
    if (!state) {
      const p = priors(provider, model);
      state = {
        key,
        profile: detectProfile(provider, ""),
        maxHitIdleSec: 0,
        minMissIdleSec: Infinity,
        learnedTtlSec: SHORT_TTL_DEFAULT,
        emaCacheHitRate: 0,
        effectiveCacheRatio: p.c,
        cacheWriteRatio: p.w,
        longIdleHitCount: 0,
        observations: 0,
        emaTtftMs: 0,
      };
      this.states.set(key, state);
    }
    return state;
  }

  /** Resolve the effective profile: explicit override > auto-detect/promotion. */
  resolveProfile(provider: ProviderKind, model: string, upstreamHost: string, configured?: ConfiguredProfile): CacheProfile {
    const cfg = configured ?? this.configured;
    const key = `${provider}:${model}`;
    const state = this.getState(key, provider, model);
    if (cfg && cfg !== "auto") {
      const prev = state.profile;
      state.profile = cfg;
      // Only (re)initialize the TTL when the profile actually changes — never
      // wipe out a learned TTL on every turn just because an explicit profile
      // is configured.
      if (prev !== cfg) {
        state.learnedTtlSec = cfg === "persistent-cache" ? Infinity : SHORT_TTL_DEFAULT;
      }
      return cfg;
    }
    if (state.profile === "persistent-cache" && detectProfile(provider, upstreamHost) === "short-ttl-cloud") {
      // Auto-promoted earlier: keep the promotion sticky.
      return state.profile;
    }
    if (state.profile !== "short-ttl-cloud") return state.profile;
    const base = detectProfile(provider, upstreamHost);
    state.profile = base;
    if (base === "persistent-cache") state.learnedTtlSec = Infinity;
    return base;
  }

  /** Ingest one closed-loop usage observation (I12). */
  observe(usage: UsageTelemetry, turnMeta: TurnMeta): void {
    const key = `${usage.provider}:${usage.model}`;
    const state = this.getState(key, usage.provider, usage.model);
    state.emaTtftMs = state.observations === 0 ? usage.ttftMs : 0.2 * usage.ttftMs + 0.8 * state.emaTtftMs;
    // Only clean warm turns (byte-identical prefix, no rebase) inform the TTL.
    if (turnMeta.rebased || !turnMeta.prefixUnchanged) return;
    state.observations++;
    const hitRate = usage.inputTokens > 0 ? usage.cacheReadTokens / usage.inputTokens : 0;
    state.emaCacheHitRate = state.observations === 1 ? hitRate : 0.2 * hitRate + 0.8 * state.emaCacheHitRate;
    const idleSec = turnMeta.idleSec;
    if (state.profile === "local-compute") return;
    if (hitRate >= 0.25) {
      state.maxHitIdleSec = Math.max(state.maxHitIdleSec, idleSec);
      if (idleSec > 600) {
        state.longIdleHitCount++;
        if (state.longIdleHitCount >= 2 && state.profile === "short-ttl-cloud") {
          state.profile = "persistent-cache";
          state.learnedTtlSec = Infinity;
        }
      }
    } else if (hitRate < 0.05 && usage.inputTokens >= 2048) {
      state.minMissIdleSec = Math.min(state.minMissIdleSec, idleSec);
    }
    if (state.profile === "short-ttl-cloud") {
      state.learnedTtlSec = recomputeTtl(state);
    }
  }

  /** Gate a rebase decision under the current profile (I11 + Eq. 2). */
  decideRebase(plan: RebasePlan): RebaseDecision {
    const state = this.getState(`${plan.provider}:${plan.model}`, plan.provider, plan.model);
    const profile = plan.profile;
    const b = plan.reclaimableTokens;
    const min = plan.minReclaimTokens;
    const sAfter = Math.max(1, plan.activeTokensAfter);
    let shouldRebase = false;
    let reason: RebaseReason = "none";

    const c = state.effectiveCacheRatio;
    const w = state.cacheWriteRatio;
    const r = profile === "persistent-cache" ? PERSISTENT_R : SHORT_TTL_R;
    const warmCooldown = w > 1.0 ? WARM_REBASE_COOLDOWN_TURNS_WRITE_SURCHARGE : WARM_REBASE_COOLDOWN_TURNS;

    if (plan.modelChanged) {
      reason = "model-change";
      shouldRebase = b >= min;
    } else if (plan.clientCompacted) {
      reason = "client-compaction";
      shouldRebase = b >= min;
    } else if (profile === "local-compute") {
      if (plan.activeTokensBefore >= plan.maxActiveTokens) {
        reason = "local-context-ceiling";
        shouldRebase = b >= min;
      } else if (plan.localIdleRebaseSec > 0 && plan.idleSec >= plan.localIdleRebaseSec) {
        reason = "local-idle";
        shouldRebase = b >= min;
      }
    } else {
      // Cloud profiles. persistent-cache disables idle cold-window rebase
      // (learnedTtlSec === Infinity ⇒ `idleSec >= Infinity` is never true).
      const coldWindow = profile === "short-ttl-cloud" && plan.idleSec >= state.learnedTtlSec;
      if (coldWindow) {
        reason = "cold-window";
        shouldRebase = b >= min;
      } else if (eq2Gate(c, b, r, EQ2_SAFETY, w, sAfter) && (plan.turnsSinceLastWarmRebase ?? Infinity) >= warmCooldown) {
        reason = "eq2-warm";
        shouldRebase = b >= min;
      }
    }

    const expectedNetBenefit = c * b * r - EQ2_SAFETY * (w - c) * sAfter;
    if (!shouldRebase) reason = "none";
    return {
      shouldRebase,
      reason,
      profile,
      reclaimableTokens: b,
      activeTokensBefore: plan.activeTokensBefore,
      activeTokensAfter: sAfter,
      expectedNetBenefit,
      evictionCounts: plan.evictionCounts ?? emptyCounts,
    };
  }

  /** Optional persistence to `<home>/cache-model.json`. */
  async persist(home?: string): Promise<void> {
    try {
      const dir = home ?? defaultHome();
      await mkdir(dir, { recursive: true });
      const payload = Object.fromEntries(
        [...this.states.entries()].map(([k, v]) => [k, { ...v, minMissIdleSec: v.minMissIdleSec === Infinity ? null : v.minMissIdleSec, learnedTtlSec: v.learnedTtlSec === Infinity ? null : v.learnedTtlSec }])
      );
      await writeFile(path.join(dir, "cache-model.json"), JSON.stringify(payload), "utf8");
    } catch {
      /* persistence is best-effort */
    }
  }

  /** Optional restore from `<home>/cache-model.json`. */
  async load(home?: string): Promise<void> {
    try {
      const dir = home ?? defaultHome();
      const raw = await readFile(path.join(dir, "cache-model.json"), "utf8");
      const parsed = JSON.parse(raw) as Record<string, Partial<ModelCacheState>>;
      for (const [key, v] of Object.entries(parsed)) {
        const parts = key.split(":");
        const provider = (parts[0] ?? "unknown") as ProviderKind;
        const model = parts.slice(1).join(":");
        const state = this.getState(key, provider, model);
        if (typeof v.profile === "string") state.profile = v.profile;
        if (typeof v.maxHitIdleSec === "number") state.maxHitIdleSec = v.maxHitIdleSec;
        state.minMissIdleSec = typeof v.minMissIdleSec === "number" ? v.minMissIdleSec : Infinity;
        state.learnedTtlSec = typeof v.learnedTtlSec === "number" ? v.learnedTtlSec : Infinity;
        if (typeof v.emaCacheHitRate === "number") state.emaCacheHitRate = v.emaCacheHitRate;
        if (typeof v.effectiveCacheRatio === "number") state.effectiveCacheRatio = v.effectiveCacheRatio;
        if (typeof v.cacheWriteRatio === "number") state.cacheWriteRatio = v.cacheWriteRatio;
        if (typeof v.longIdleHitCount === "number") state.longIdleHitCount = v.longIdleHitCount;
        if (typeof v.observations === "number") state.observations = v.observations;
        if (typeof v.emaTtftMs === "number") state.emaTtftMs = v.emaTtftMs;
      }
    } catch {
      /* no persisted model, or unreadable — start fresh */
    }
  }
}

function recomputeTtl(state: ModelCacheState): number {
  if (state.maxHitIdleSec < Infinity && state.minMissIdleSec < Infinity && state.maxHitIdleSec < state.minMissIdleSec) {
    return Math.round((state.maxHitIdleSec + state.minMissIdleSec) / 2);
  }
  if (state.minMissIdleSec < Infinity) {
    return Math.max(60, state.minMissIdleSec);
  }
  if (state.maxHitIdleSec > state.learnedTtlSec) {
    return Math.min(600, Math.round(state.maxHitIdleSec * 1.2));
  }
  return state.learnedTtlSec;
}
