// joiner.js — correlate DSH session turns to tds stats rows and flag
// "profitability-cliff" crossings (closing gap G2).
//
// Correlation strategy (best-effort, and explicitly fuzzy because tds and DSH use
// different model/name namespaces):
//   1. exact `project` / run-tag match when both sides carry one;
//   2. otherwise timestamp ±5s around the turn window, preferring (in order)
//      normalized-model match, then provider match, then nearest-time fallback.
//
// Every joined turn emits an `abharness.turn.v1` record; every session emits an
// `abharness.session.v1` record.

const TIME_WINDOW_MS = 5000;
const CLIFF_CACHE_HIT_THRESHOLD = 0.5;
const IDLE_CLIFF_SEC = 300;

/** Normalize a model string for fuzzy cross-namespace matching. */
export function normalizeModel(model) {
  if (!model) return '';
  let m = String(model).toLowerCase().trim();
  // strip provider prefixes commonly seen in DSH: "incoai/", "openai/", "anthropic/", "google/"
  m = m.replace(/^(incoai|openai|anthropic|google|gemini|vertex|azure|ollama|lmstudio)\//, '');
  // drop "/v1" style suffixes and collapse whitespace/punctuation
  m = m.replace(/\s+/g, ' ').replace(/[-_/]+/g, ' ').trim();
  return m;
}

const PROVIDER_ALIASES = {
  gemini: new Set(['gemini', 'google', 'vertex']),
  anthropic: new Set(['anthropic', 'claude']),
  local: new Set(['local', 'incoai', 'lmstudio', 'mlx', 'ollama', 'openai']),
};

/** True when two provider names plausibly denote the same backend. */
export function providerCompatible(a, b) {
  if (!a || !b) return false;
  const A = String(a).toLowerCase();
  const B = String(b).toLowerCase();
  if (A === B) return true;
  const find = (x) => {
    for (const [key, set] of Object.entries(PROVIDER_ALIASES)) {
      if (set.has(x)) return key;
    }
    return null;
  };
  const ka = find(A);
  const kb = find(B);
  if (ka && kb && ka === kb) return true;
  return false;
}

/** Model match: exact normalized equality, or one is a containment of the other. */
export function modelCompatible(a, b) {
  const A = normalizeModel(a);
  const B = normalizeModel(b);
  if (!A || !B) return false;
  if (A === B) return true;
  return A.includes(B) || B.includes(A);
}

/** Build a ts-sorted index of tds records. */
export function indexTds(tdsRecords) {
  return [...tdsRecords]
    .filter((r) => typeof r.tsMs === 'number')
    .sort((a, b) => a.tsMs - b.tsMs);
}

/** Find the best tds record for a turn using project -> model -> provider -> time. */
export function matchTds(turn, tdsIndex, projectTag = null) {
  if (!turn || typeof turn.ts_start !== 'number') return { tds: null, matched: false, matchMethod: null };

  // 1. exact project / run-tag
  if (projectTag) {
    for (const r of tdsIndex) {
      if (r.project === projectTag && Math.abs(r.tsMs - turn.ts_start) <= TIME_WINDOW_MS) {
        return { tds: r, matched: true, matchMethod: 'project' };
      }
    }
  }

  // 2. timestamp window (±5s) with model/provider preference
  let best = null;
  let bestScore = -1;
  let bestDistance = Infinity;
  for (const r of tdsIndex) {
    const d = Math.abs(r.tsMs - turn.ts_start);
    if (d > TIME_WINDOW_MS) continue;
    let score = 0;
    if (modelCompatible(turn.model, r.model)) score = 3;
    else if (providerCompatible(turn.provider, r.provider)) score = 2;
    else if (turn.provider && r.provider) score = 1;
    if (score > bestScore || (score === bestScore && d < bestDistance)) {
      bestScore = score;
      bestDistance = d;
      best = r;
    }
  }

  if (!best) return { tds: null, matched: false, matchMethod: null };
  const method = bestScore >= 3 ? 'model' : bestScore === 2 ? 'provider' : 'time';
  return { tds: best, matched: true, matchMethod: method };
}

/** Annotate a joined turn with its cache-hit ratio and cliff flag. */
export function annotateTurn(turn, prev) {
  const t = { ...turn, cacheHitRatio: null, cliff: { crossed: false, reason: null } };
  const u = turn.tds && turn.tds.usage;
  if (u && typeof u.inputTokens === 'number' && u.inputTokens > 0) {
    t.cacheHitRatio = (u.cacheReadTokens || 0) / u.inputTokens;
  }

  const activeClimbing =
    typeof turn.tds?.activeContextTokens === 'number' &&
    typeof prev?.tds?.activeContextTokens === 'number' &&
    turn.tds.activeContextTokens > prev.tds.activeContextTokens;

  const cacheCollapsed =
    typeof turn.tds?.usage?.cacheReadTokens === 'number' &&
    typeof prev?.tds?.usage?.cacheReadTokens === 'number' &&
    turn.tds.usage.cacheReadTokens === 0 &&
    prev.tds.usage.cacheReadTokens > 0;

  if (t.cacheHitRatio !== null && t.cacheHitRatio < CLIFF_CACHE_HIT_THRESHOLD && activeClimbing) {
    t.cliff = { crossed: true, reason: 'cache-hit-collapse' };
  }
  if (typeof turn.idle_gap_sec === 'number' && turn.idle_gap_sec > IDLE_CLIFF_SEC && cacheCollapsed) {
    t.cliff = { crossed: true, reason: t.cliff.reason ? t.cliff.reason + '+idle-cache-collapse' : 'idle-cache-collapse' };
  }
  return t;
}

/**
 * Join one parsed session ({meta, turns}) against tds records.
 * Returns {session, turns} with annotated turns plus an `abharness.session.v1` summary.
 */
export function joinSession(parsed, tdsRecords, { projectTag = null } = {}) {
  const tdsIndex = indexTds(tdsRecords);
  const joinedTurns = [];
  let prev = null;

  for (const rawTurn of parsed.turns) {
    const { tds, matched, matchMethod } = matchTds(rawTurn, tdsIndex, projectTag);
    const withTds = { ...rawTurn, tds, matched, matchMethod };
    const annotated = annotateTurn(withTds, prev);
    joinedTurns.push(annotated);
    prev = annotated;
  }

  const meta = parsed.meta || {};
  const matchedCount = joinedTurns.filter((t) => t.matched).length;
  const cliffCount = joinedTurns.filter((t) => t.cliff && t.cliff.crossed).length;
  const clarifications = joinedTurns.filter((t) => t.clarification).length;

  const sum = (fn) => joinedTurns.reduce((acc, t) => acc + (fn(t) || 0), 0);

  const session = {
    type: 'abharness.session.v1',
    session_id: meta.session_id ?? null,
    cwd: meta.cwd ?? null,
    agentPreset: meta.agentPreset ?? null,
    origin: meta.origin ?? null,
    turn_count: joinedTurns.length,
    matched_turns: matchedCount,
    cliff_crossings: cliffCount,
    clarifications,
    dsh_input_tokens: sum((t) => t.usage?.inputTokens),
    dsh_output_tokens: sum((t) => t.usage?.outputTokens),
    dsh_cache_read_tokens: sum((t) => t.usage?.cacheReadTokens),
    reasoning_tokens_est: sum((t) => t.reasoning_tokens_est),
    tds_input_tokens: sum((t) => t.tds?.usage?.inputTokens),
    tds_output_tokens: sum((t) => t.tds?.usage?.outputTokens),
    tds_cache_read_tokens: sum((t) => t.tds?.usage?.cacheReadTokens),
    tokens_saved: sum((t) => t.tds?.tokensSaved),
    est_net_usd_saved: sum((t) => t.tds?.estNetUsdSaved),
    billed_usd: sum((t) => t.tds?.estimatedCostBilledUsd),
    raw_usd: sum((t) => t.tds?.estimatedCostRawUsd),
    cache_bust_penalty_usd: sum((t) => t.tds?.cacheBustPenaltyUsd),
  };

  return { session, turns: joinedTurns };
}

/** Serialize a joined turn as an `abharness.turn.v1` JSONL line. */
export function toTurnRecord(turn) {
  return {
    type: 'abharness.turn.v1',
    session_id: turn.session_id ?? null,
    turn_index: turn.turn_index,
    ts_start: turn.ts_start,
    ts_start_iso: turn.ts_start_iso,
    ts_end: turn.ts_end,
    ts_end_iso: turn.ts_end_iso,
    idle_gap_sec: turn.idle_gap_sec,
    provider: turn.provider,
    model: turn.model,
    clarification: turn.clarification,
    hasActionTool: turn.hasActionTool,
    tool_calls: turn.tool_calls,
    reasoning_tokens_est: turn.reasoning_tokens_est,
    usage: turn.usage,
    matched: turn.matched,
    matchMethod: turn.matchMethod,
    cacheHitRatio: turn.cacheHitRatio,
    cliff: turn.cliff,
    tds: turn.tds ?? null,
  };
}

/** Emit JSONL text for a list of already-shaped records. */
export function toJsonl(records) {
  return records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : '');
}
