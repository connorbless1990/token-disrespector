/**
 * Engine configuration resolution: defaults + environment + explicit overrides.
 * The same resolver is used by the proxy, the MCP server, and (later) the DSH
 * plugin, so all surfaces behave identically.
 */
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { aliasLegacyEnv } from "./env.ts";
import type { BudgetConfig, CcrConfig, EngineConfig, ResolvedEngineConfig } from "./types.ts";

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
  const envBool = (name: string, fallback: boolean): boolean => {
    const raw = env[name]?.toLowerCase();
    if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
    if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
    return fallback;
  };

  const ccr: Partial<CcrConfig> = overrides.ccr ?? {};
  const budget: Partial<BudgetConfig> = overrides.budget ?? {};
  const llm = overrides.llmSummarizer;

  return {
    minInputWords: overrides.minInputWords ?? envNum("TDS_MIN_INPUT_WORDS", 120),
    protectedRoles:
      overrides.protectedRoles ??
      DEFAULT_PROTECTED_ROLES,
    protectedRegexes: (
      overrides.protectedPatterns ?? DEFAULT_PROTECTED_PATTERNS
    ).map((p) => new RegExp(p, "i")),
    maxBlockChars: envNum("TDS_MAX_BLOCK_CHARS", 1_000_000),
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
    llmSummarizer: llm
      ? {
          baseURL: llm.baseURL,
          model: llm.model,
          apiKey: llm.apiKey ?? env[llm.apiKeyEnv ?? ""] ?? "",
          maxTokens: llm.maxTokens ?? 400,
          timeoutMs: llm.timeoutMs ?? 15_000,
        }
      : undefined,
  };
}
