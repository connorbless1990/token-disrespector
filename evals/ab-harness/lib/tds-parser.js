// tds-parser.js — parse token-disrespector stats JSONL (~/.tds/stats/*.jsonl).
//
// On-disk shape (one JSON object per line), e.g.:
//   {"ts":"2026-12-03T01:17:37.780Z","project":"default","model":"gemini-4-neon",
//    "path":"/v1beta/models/...","tokensBefore":112,"tokensAfter":112,"tokensSaved":0,
//    "transforms":["passthrough:text"],"ccrStored":0,"ms":1,"provider":"gemini",
//    "protocol":"gemini-generate","profile":"short-ttl-cloud","epochId":0,
//    "rebaseTriggered":false,"rebaseReason":"none","rebaseReclaimed":0,
//    "evictionCounts":{...},"activeContextTokens":112,
//    "usage":{"inputTokens":248,"uncachedInputTokens":248,"cacheReadTokens":0,
//             "cacheWriteTokens":0,"outputTokens":85,"ttftMs":4655,"latencyMs":4771},
//    "ttftMs":4655,"estimatedCostBilledUsd":0.000744,"cacheBustPenaltyUsd":0,
//    "estimatedCostRawUsd":0.000744,"estNetUsdSaved":0}
//
// Pure Node ESM, zero external dependencies. Exports both a streaming reader and a
// one-shot reader so callers can choose based on memory needs.

import { readFileSync, existsSync, readdirSync, statSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { homedir } from 'node:os';

export const DEFAULT_STATS_DIR = join(homedir(), '.tds', 'stats');

/** Normalize one raw tds JSON object into a canonical per-request record. */
export function normalize(raw) {
  const usage = raw.usage && typeof raw.usage === 'object' ? raw.usage : {};
  const ts = raw.ts ?? null;
  const tsMs = ts ? Date.parse(ts) : null;

  return {
    ts,                                                       // original ISO string
    tsMs,                                                     // epoch milliseconds (null if unparseable)
    project: raw.project ?? null,
    provider: raw.provider ?? null,
    model: raw.model ?? null,
    profile: raw.profile ?? null,
    protocol: raw.protocol ?? null,
    path: raw.path ?? null,
    tokensBefore: num(raw.tokensBefore),
    tokensAfter: num(raw.tokensAfter),
    tokensSaved: num(raw.tokensSaved),
    activeContextTokens: num(raw.activeContextTokens),
    usage: {
      inputTokens: num(usage.inputTokens),
      uncachedInputTokens: num(usage.uncachedInputTokens),
      cacheReadTokens: num(usage.cacheReadTokens),
      cacheWriteTokens: num(usage.cacheWriteTokens),
      outputTokens: num(usage.outputTokens),
      ttftMs: num(usage.ttftMs),
      latencyMs: num(usage.latencyMs),
    },
    rebaseTriggered: raw.rebaseTriggered === true,
    rebaseReason: raw.rebaseReason ?? null,
    rebaseReclaimed: num(raw.rebaseReclaimed),
    cacheBustPenaltyUsd: num(raw.cacheBustPenaltyUsd),
    estimatedCostBilledUsd: num(raw.estimatedCostBilledUsd),
    estimatedCostRawUsd: num(raw.estimatedCostRawUsd),
    estNetUsdSaved: num(raw.estNetUsdSaved),
    epochId: num(raw.epochId),
    ms: num(raw.ms),
  };
}

function num(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Parse a single line; returns a normalized record or null when the line is blank/invalid. */
export function parseLine(line) {
  if (!line || !line.trim()) return null;
  try {
    const raw = JSON.parse(line);
    if (typeof raw !== 'object' || raw === null) return null;
    return normalize(raw);
  } catch {
    return null;
  }
}

/** List stats *.jsonl files (excluding *.bak), newest mtime first. */
export function listStatsFiles(statsDir = DEFAULT_STATS_DIR, sinceMs = 0) {
  if (!existsSync(statsDir)) return [];
  const out = [];
  for (const name of readdirSync(statsDir)) {
    if (!name.endsWith('.jsonl')) continue;
    const full = join(statsDir, name);
    const { mtimeMs } = statOrZero(full);
    if (sinceMs && mtimeMs < sinceMs) continue;
    out.push({ path: full, name, mtimeMs });
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out;
}

function statOrZero(p) {
  try {
    return statSync(p);
  } catch {
    return { mtimeMs: 0 };
  }
}

/**
 * Stream a stats file line by line, invoking onRecord(record, rawLine).
 * Returns a Promise resolving to the count of emitted records.
 */
export async function streamFile(filePath, onRecord) {
  let count = 0;
  const rl = createInterface({ input: createReadStream(filePath) });
  for await (const line of rl) {
    const rec = parseLine(line);
    if (rec) {
      onRecord(rec, line);
      count += 1;
    }
  }
  return count;
}

/** One-shot read: returns an array of normalized records. */
export function parseFile(filePath) {
  const text = readFileSync(filePath, 'utf8');
  return text
    .split('\n')
    .map(parseLine)
    .filter(Boolean);
}

/**
 * Aggregate summary over a list of normalized records.
 * Returns {count, tokensSaved, estNetUsdSaved, billedUsd, rawUsd, cacheBustPenaltyUsd,
 *          cacheBustRows, rebaseByReason, providerBreakdown}.
 */
export function summarize(records) {
  const s = {
    count: records.length,
    tokensSaved: 0,
    estNetUsdSaved: 0,
    billedUsd: 0,
    rawUsd: 0,
    cacheBustPenaltyUsd: 0,
    cacheBustRows: 0,
    rebaseByReason: {},
    providerBreakdown: {},
    modelBreakdown: {},
  };
  for (const r of records) {
    s.tokensSaved += r.tokensSaved ?? 0;
    s.estNetUsdSaved += r.estNetUsdSaved ?? 0;
    s.billedUsd += r.estimatedCostBilledUsd ?? 0;
    s.rawUsd += r.estimatedCostRawUsd ?? 0;
    if ((r.cacheBustPenaltyUsd ?? 0) > 0) {
      s.cacheBustPenaltyUsd += r.cacheBustPenaltyUsd;
      s.cacheBustRows += 1;
    }
    const rr = r.rebaseReason ?? 'none';
    s.rebaseByReason[rr] = (s.rebaseByReason[rr] || 0) + 1;
    const p = r.provider ?? 'unknown';
    s.providerBreakdown[p] = (s.providerBreakdown[p] || 0) + 1;
    const m = r.model ?? 'unknown';
    s.modelBreakdown[m] = (s.modelBreakdown[m] || 0) + 1;
  }
  return s;
}
