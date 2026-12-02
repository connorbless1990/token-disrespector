/**
 * Engine configuration resolution: defaults + environment + explicit overrides.
 * The same resolver is used by the proxy, the MCP server, and (later) the DSH
 * plugin, so all surfaces behave identically.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { aliasLegacyEnv } from "./env.ts";
import { loadPricingOverrides } from "./pricing.ts";
import type { CacheProfile } from "./ir.ts";
import type { BudgetConfig, CcrConfig, EngineConfig, LocalConfig, RebaseConfig, ResolvedEngineConfig } from "./types.ts";

export interface EnvLike {
  [key: string]: string | undefined;
}

const DEFAULT_PROTECTED_ROLES = ["system", "developer"];
/**
 * Content patterns that mark a block protected (never compressed):
 * approval prompts, plan-mode markers — content where the model must see
 * every byte to make a decision.
 */
const DEFAULT_PROTECTED_PATTERNS = [
  "approval required",
  "plan mode",
  "awaiting user",
];

let cachedDefaultHome: string | undefined;

/**
 * Where the cache, stats and pidfiles live.
 *
 * `TDS_HOME` wins; the pre-rename `CTXROOM_HOME` is still honored. With neither
 * set we prefer `~/.tds`, but if a `~/.ctxroom` from the old name is already
 * there we keep using it — otherwise a rename would silently start a fresh
 * cache and strand every original that was already compressed.
 */
export function defaultHome(env: EnvLike = process.env): string {
  const explicit = env.TDS_HOME ?? env.CTXROOM_HOME;
  if (explicit) return explicit;
  if (cachedDefaultHome === undefined) {
    const legacy = path.join(os.homedir(), ".ctxroom");
    cachedDefaultHome = existsSync(legacy) ? legacy : path.join(os.homedir(), ".tds");
  }
  return cachedDefaultHome;
}

/** Clamp a numeric value into [min, max]. */
function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}

export function resolveEngineConfig(
  overrides: Partial<EngineConfig> = {},
  env: EnvLike = process.env
): ResolvedEngineConfig {
  env = aliasLegacyEnv(env);
  const envNum = (name: string, fallback: number): number => {
    const raw = env[name];
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  // Like envNum but accepts 0 (used for idle/cooldown knobs where 0 is meaningful).
  const envNonNegNum = (name: string, fallback: number): number => {
    const raw = env[name];
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  // Clamp a finite ratio to [min, max]; non-finite falls back.
  const envRatio = (name: string, fallback: number, min: number, max: number): number => {
    const raw = env[name];
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? clamp(n, min, max) : fallback;
  };
  const envBool = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.toLowerCase();
    if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
    if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
    return fallback;
  };

  const ccr: Partial<CcrConfig> = overrides.ccr ?? {};
  const budget: Partial<BudgetConfig> = overrides.budget ?? {};
  const local: Partial<LocalConfig> = overrides.local ?? {};
  const rebase: Partial<RebaseConfig> = overrides.rebase ?? {};

  const profileRaw = (overrides.profile ?? env.TDS_PROFILE ?? "auto").toLowerCase();
  const profile: CacheProfile | "auto" =
    profileRaw === "short-ttl-cloud" || profileRaw === "persistent-cache" || profileRaw === "local-compute"
      ? profileRaw
      : "auto";

  return {
    minInputWords: overrides.minInputWords ?? envNum("TDS_MIN_INPUT_WORDS", 120),
    protectedRoles:
      overrides.protectedRoles ??
      DEFAULT_PROTECTED_ROLES,
    protectedRegexes: (
      overrides.protectedPatterns ?? DEFAULT_PROTECTED_PATTERNS
    ).map((p) => new RegExp(p, "i")),
    maxBlockChars: overrides.maxBlockChars ?? envNum("TDS_MAX_BLOCK_CHARS", 1_000_000),
    ccr: {
      enabled: envBool("TDS_CCR", true) && ccr.enabled !== false,
      dir: ccr.dir ? path.resolve(ccr.dir) : path.join(defaultHome(), "cache"),
      ttlMs: ccr.ttlMs ?? envNum("TDS_CCR_TTL_MS", 7 * 24 * 60 * 60 * 1000),
      maxEntryBytes:
        ccr.maxEntryBytes ?? envNum("TDS_CCR_MAX_ENTRY", 20 * 1024 * 1024),
      maxEntries: ccr.maxEntries ?? envNum("TDS_CCR_MAX_ENTRIES", 10_000),
    },
    budget: {
      enabled: budget.enabled ?? envBool("TDS_BUDGET", false),
      tokenBudget: budget.tokenBudget ?? envNum("TDS_TOKEN_BUDGET", 120_000),
    },
    profile,
    local: {
      maxActiveTokens: local.maxActiveTokens ?? envNum("TDS_LOCAL_MAX_TOKENS", 28_000),
      idleRebaseSec: Math.max(0, local.idleRebaseSec ?? envNonNegNum("TDS_LOCAL_IDLE_REBASE_SEC", 60)),
      hysteresisRatio: clamp(local.hysteresisRatio ?? envRatio("TDS_LOCAL_CEILING_HYSTERESIS", 0.70, 0.30, 0.95), 0.30, 0.95),
      ceilingCooldownTurns: Math.max(0, Math.floor(local.ceilingCooldownTurns ?? envNonNegNum("TDS_LOCAL_CEILING_COOLDOWN", 3))),
    },
    rebase: {
      imageMaxAgeTurns: rebase.imageMaxAgeTurns ?? envNum("TDS_REBASE_IMG_AGE", 2),
      toolArgMaxAgeTurns: rebase.toolArgMaxAgeTurns ?? envNum("TDS_REBASE_ARGS_AGE", 3),
      obsMaxAgeTurns: rebase.obsMaxAgeTurns ?? envNum("TDS_REBASE_OBS_AGE", 5),
      minReclaimTokens: rebase.minReclaimTokens ?? envNum("TDS_REBASE_MIN_RECLAIM", 3_000),
      cliffHeadroomTokens: rebase.cliffHeadroomTokens ?? envNum("TDS_CLIFF_HEADROOM_TOKENS", 20_000),
      cliffHysteresisRatio: clamp(rebase.cliffHysteresisRatio ?? envRatio("TDS_CLIFF_HYSTERESIS", 0.75, 0.40, 0.95), 0.40, 0.95),
      cliffCooldownTurns: Math.max(0, Math.floor(rebase.cliffCooldownTurns ?? envNonNegNum("TDS_CLIFF_COOLDOWN", 3))),
    },
    pricingOverrides: {
      ...loadPricingOverrides(env, defaultHome(env)),
      ...(overrides.pricingOverrides ?? {}),
    },
  };
}
