/**
 * Local, append-only request statistics. Zero telemetry by design: every
 * byte stays on this machine, in JSONL under the tds home dir
 * (`<home>/stats/YYYY-MM-DD.jsonl`, home resolved via `defaultHome()`).
 */
import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { defaultHome } from "@token-disrespector/core";

/** One JSONL line, one proxied request (v2 fields are optional/back-compatible). */
export interface RequestStats {
  ts: string;
  /** Project attribution (from the /p/<name> base prefix, or "default"). */
  project: string;
  model: string;
  /** Path as forwarded upstream (after /p/ stripping). */
  path: string;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  /** Compact transform summary, e.g. ["compressor:json", "passthrough:text"]. */
  transforms: string[];
  ccrStored: number;
  /** Proxy-side processing time (body read + parse + compression), ms. */
  ms: number;
  // ---- v2 (I12) fields ----
  provider?: string;
  protocol?: string;
  profile?: string;
  epochId?: number;
  rebaseTriggered?: boolean;
  rebaseReason?: string;
  rebaseReclaimed?: number;
  evictionCounts?: Record<string, number>;
  activeContextTokens?: number;
  usage?: {
    inputTokens?: number;
    uncachedInputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    ttftMs?: number;
    latencyMs?: number;
  };
  estimatedCostRawUsd?: number;
  estimatedCostBilledUsd?: number;
  cacheBustPenaltyUsd?: number;
  estNetUsdSaved?: number;
  ttftMs?: number;
}

export interface StatsAgg {
  requests: number;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
}

export interface ModelRegimeSummary {
  profile: string;
  requests: number;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  cacheHits: number;
  rebases: number;
}

export interface RebasesAgg {
  total: number;
  cold: number;
  warm: number;
  cliff: number;
  ceiling: number;
  other: number;
}

export interface StatsSummary {
  requests: number;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  /** Saved as a percentage of tokensBefore (0 when nothing before). */
  pct: number;
  byDay: Record<string, StatsAgg>;
  byModel: Record<string, StatsAgg>;
  byProject: Record<string, StatsAgg>;
  // v2 aggregates (separated — never mix token % with dollar %).
  estimatedCostRawUsd: number;
  estimatedCostBilledUsd: number;
  cacheBustPenaltyUsd: number;
  estNetUsdSaved: number;
  rebases: RebasesAgg;
  peakActiveContextTokens: number;
  medianTtftMs: number | null;
  models: Record<string, ModelRegimeSummary>;
}

const emptyAgg = (): StatsAgg => ({ requests: 0, tokensBefore: 0, tokensAfter: 0, tokensSaved: 0 });
const emptyRebases = (): RebasesAgg => ({ total: 0, cold: 0, warm: 0, cliff: 0, ceiling: 0, other: 0 });

function addTo(map: Map<string, StatsAgg>, key: string, s: RequestStats): void {
  const e = map.get(key) ?? emptyAgg();
  e.requests++;
  e.tokensBefore += s.tokensBefore ?? 0;
  e.tokensAfter += s.tokensAfter ?? 0;
  e.tokensSaved += s.tokensSaved ?? 0;
  map.set(key, e);
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : Math.round((s[mid - 1]! + s[mid]!) / 2);
}

export class StatsWriter {
  readonly dir: string;

  constructor(dir?: string, home?: string) {
    const base = home ?? defaultHome();
    this.dir = dir ? path.resolve(dir) : path.join(base, "stats");
  }

  /** Append one line. Never throws (stats must not break a request). */
  async record(s: RequestStats): Promise<void> {
    try {
      await mkdir(this.dir, { recursive: true });
      const day = new Date(s.ts).toISOString().slice(0, 10);
      await appendFile(path.join(this.dir, `${day}.jsonl`), JSON.stringify(s) + "\n", "utf8");
    } catch {
      /* fire and forget */
    }
  }

  /**
   * Read all entries, newest day first. `days` bounds how far back we look
   * (days <= 0 means unbounded — used by tests that write same-day rows).
   */
  async readAll(days = 30): Promise<RequestStats[]> {
    const out: RequestStats[] = [];
    const files = (await readdir(this.dir).catch(() => [] as string[])).sort().reverse();
    for (const f of files) {
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)) continue;
      const day = f.slice(0, 10);
      if (days > 0) {
        const cutoff = Date.now() - days * 86_400_000;
        if (Date.parse(day) < cutoff) continue;
      }
      const raw = await readFile(path.join(this.dir, f), "utf8").catch(() => "");
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line) as RequestStats);
        } catch {
          /* skip malformed lines */
        }
      }
    }
    return out;
  }

  /** Aggregate for `tds stats`: per-day / per-model / per-project + v2 dollars. */
  async summary(days = 7): Promise<StatsSummary> {
    const all = await this.readAll(days);
    const byDay = new Map<string, StatsAgg>();
    const byModel = new Map<string, StatsAgg>();
    const byProject = new Map<string, StatsAgg>();
    const models = new Map<string, ModelRegimeSummary>();
    let tokensBefore = 0;
    let tokensAfter = 0;
    let tokensSaved = 0;
    let estimatedCostRawUsd = 0;
    let estimatedCostBilledUsd = 0;
    let cacheBustPenaltyUsd = 0;
    let estNetUsdSaved = 0;
    const rebases = emptyRebases();
    let peakActiveContextTokens = 0;
    const ttfts: number[] = [];

    for (const s of all) {
      addTo(byDay, s.ts.slice(0, 10), s);
      addTo(byModel, s.model || "unknown", s);
      addTo(byProject, s.project || "default", s);
      tokensBefore += s.tokensBefore ?? 0;
      tokensAfter += s.tokensAfter ?? 0;
      tokensSaved += s.tokensSaved ?? 0;

      estimatedCostRawUsd += s.estimatedCostRawUsd ?? 0;
      estimatedCostBilledUsd += s.estimatedCostBilledUsd ?? 0;
      cacheBustPenaltyUsd += s.cacheBustPenaltyUsd ?? 0;
      estNetUsdSaved += s.estNetUsdSaved ?? 0;
      if ((s.activeContextTokens ?? 0) > peakActiveContextTokens) peakActiveContextTokens = s.activeContextTokens ?? 0;
      const ttft = s.usage?.ttftMs ?? s.ttftMs;
      if (typeof ttft === "number" && ttft > 0) ttfts.push(ttft);

      if (s.rebaseTriggered) {
        rebases.total++;
        switch (s.rebaseReason) {
          case "cold-window": rebases.cold++; break;
          case "eq2-warm": rebases.warm++; break;
          case "context-cliff": rebases.cliff++; break;
          case "local-context-ceiling": rebases.ceiling++; break;
          default: rebases.other++; break;
        }
      }

      const mk = s.model || "unknown";
      const m = models.get(mk) ?? { profile: s.profile ?? "auto", requests: 0, tokensBefore: 0, tokensAfter: 0, tokensSaved: 0, cacheHits: 0, rebases: 0 };
      m.requests++;
      m.tokensBefore += s.tokensBefore ?? 0;
      m.tokensAfter += s.tokensAfter ?? 0;
      m.tokensSaved += s.tokensSaved ?? 0;
      if (s.rebaseTriggered) m.rebases++;
      const cached = s.usage?.cacheReadTokens ?? 0;
      const input = s.usage?.inputTokens ?? 0;
      if (input > 0 && cached / input >= 0.25) m.cacheHits++;
      if (m.profile === "auto" && s.profile) m.profile = s.profile;
      models.set(mk, m);
    }

    return {
      requests: all.length,
      tokensBefore,
      tokensAfter,
      tokensSaved,
      pct: tokensBefore > 0 ? (tokensSaved / tokensBefore) * 100 : 0,
      byDay: Object.fromEntries(byDay),
      byModel: Object.fromEntries(byModel),
      byProject: Object.fromEntries(byProject),
      estimatedCostRawUsd,
      estimatedCostBilledUsd,
      cacheBustPenaltyUsd,
      estNetUsdSaved,
      rebases,
      peakActiveContextTokens,
      medianTtftMs: median(ttfts),
      models: Object.fromEntries(models),
    };
  }
}
