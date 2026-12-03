// stats.js — statistical analysis for paired Arm A / Arm B / Arm C runs.
//
// Pure Node ESM, zero external dependencies. Implements:
//   * median + 90% bootstrap CI (deterministic seed, percentile method)
//   * paired Wilcoxon signed-rank test (exact for n<=20, normal approximation above)
//   * paired sign test (clarification counts, exact binomial)
//   * Go/No-Go evaluator with the exact A/B/C thresholds.

/** Median of a numeric array (ignoring null/undefined/NaN). */
export function median(arr) {
  const xs = arr.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  const mid = Math.floor(xs.length / 2);
  if (xs.length % 2 === 1) return xs[mid];
  return (xs[mid - 1] + xs[mid]) / 2;
}

export function mean(arr) {
  const xs = arr.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (xs.length === 0) return null;
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Deterministic 32-bit PRNG (mulberry32). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Bootstrap confidence interval for a statistic (default median).
 * Returns {estimate, lower, upper, alpha, B, n}. Deterministic given `seed`.
 */
export function bootstrapCI(sample, { stat = median, alpha = 0.10, B = 2000, seed = 42 } = {}) {
  const xs = sample.filter((v) => typeof v === 'number' && Number.isFinite(v));
  const n = xs.length;
  if (n === 0) return { estimate: null, lower: null, upper: null, alpha, B, n: 0 };
  const estimate = stat(xs);
  const rng = mulberry32(seed);
  const boot = new Array(B);
  for (let b = 0; b < B; b++) {
    const resample = new Array(n);
    for (let i = 0; i < n; i++) resample[i] = xs[Math.floor(rng() * n)];
    boot[b] = stat(resample);
  }
  boot.sort((a, b) => a - b);
  const lo = Math.floor((alpha / 2) * B);
  const hi = Math.min(B - 1, Math.ceil((1 - alpha / 2) * B) - 1);
  return { estimate, lower: boot[lo], upper: boot[hi], alpha, B, n };
}

/** Ranks of absolute values with average ties (ascending rank 1..n). */
function rankAbs(xs) {
  const idx = xs.map((v, i) => ({ v: Math.abs(v), i })).sort((a, b) => a.v - b.v);
  const ranks = new Array(xs.length);
  let j = 0;
  while (j < idx.length) {
    let k = j;
    while (k + 1 < idx.length && idx[k + 1].v === idx[j].v) k++;
    const avg = (j + 1 + k + 1) / 2; // ranks are 1-based
    for (let m = j; m <= k; m++) ranks[idx[m].i] = avg;
    j = k + 1;
  }
  return ranks;
}

/** Standard normal CDF. */
function normCdf(z) {
  return 0.5 * (1 + erf(z / Math.SQRT2));
}
function erf(x) {
  // Abramowitz & Stegun 7.1.26 approximation (|error| < 1.5e-7)
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax);
  return sign * y;
}

/**
 * Paired Wilcoxon signed-rank test.
 * x and y are paired observations of equal length; tests whether the median
 * of (x - y) differs from zero. Returns {W, n, ties, pValue, method}.
 */
export function wilcoxonSignedRank(x, y) {
  const n0 = Math.min(x.length, y.length);
  const diffs = [];
  let zeros = 0;
  for (let i = 0; i < n0; i++) {
    const d = x[i] - y[i];
    if (!Number.isFinite(d)) continue;
    if (d === 0) zeros++;
    else diffs.push(d);
  }
  const n = diffs.length;
  if (n === 0) return { W: 0, n: 0, ties: 0, pValue: null, method: 'none' };

  const ranks = rankAbs(diffs);
  const Wplus = diffs.reduce((acc, d, i) => (d > 0 ? acc + ranks[i] : acc), 0);
  const total = (n * (n + 1)) / 2;

  // tie-group sizes for variance correction
  const tieCount = new Map();
  for (const r of ranks) tieCount.set(r, (tieCount.get(r) || 0) + 1);
  const tieGroups = [...tieCount.values()].filter((c) => c > 1);

  let pValue;
  let method;
  if (n <= 20) {
    method = 'exact';
    // enumerate all 2^n sign assignments
    let countGE = 0;
    let countLE = 0;
    const limit = 1 << n;
    for (let mask = 0; mask < limit; mask++) {
      let s = 0;
      for (let i = 0; i < n; i++) {
        if (mask & (1 << i)) s += ranks[i];
      }
      if (s >= Wplus) countGE++;
      if (s <= Wplus) countLE++;
    }
    pValue = 2 * Math.min(countGE, countLE) / limit;
    pValue = Math.min(1, pValue);
  } else {
    method = 'normal';
    const mean = total / 2;
    let varTerm = (n * (n + 1) * (2 * n + 1)) / 24;
    for (const t of tieGroups) varTerm -= (t * (t - 1) * (t + 1)) / 48;
    const sd = Math.sqrt(varTerm);
    const z = (Wplus - mean) / sd;
    pValue = 2 * (1 - normCdf(Math.abs(z)));
  }

  return { W: Wplus, n, ties: tieGroups.reduce((a, b) => a + b, 0), pValue, method };
}

/** Two-sided exact binomial test p-value for count k out of n (p = 0.5). */
function binomialTwoSidedP(k, n) {
  if (n === 0) return null;
  // probability of exactly j successes under p=0.5
  let total = 0;
  const logHalf = Math.log(0.5);
  const logChoose = (nn, kk) => {
    let s = 0;
    for (let i = 0; i < kk; i++) s += Math.log(nn - i) - Math.log(i + 1);
    return s;
  };
  let probs = [];
  for (let j = 0; j <= n; j++) probs.push(Math.exp(logChoose(n, j) + n * logHalf));
  const obs = probs[k];
  let p = 0;
  for (let j = 0; j <= n; j++) {
    if (probs[j] <= obs + 1e-12) p += probs[j];
  }
  return Math.min(1, p);
}

/**
 * Paired sign test between two paired samples (x, y).
 * Counts b< a (neg: y smaller) and b > a (pos: y larger).
 * Returns {neg, pos, ties, n, pValue}.
 */
export function signTest(x, y) {
  const n0 = Math.min(x.length, y.length);
  let neg = 0;
  let pos = 0;
  let ties = 0;
  for (let i = 0; i < n0; i++) {
    if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) { ties++; continue; }
    if (x[i] > y[i]) neg++;
    else if (x[i] < y[i]) pos++;
    else ties++;
  }
  const k = Math.min(neg, pos);
  const n = neg + pos;
  return { neg, pos, ties, n, pValue: binomialTwoSidedP(k, n) };
}

/** Pair per-task run rows into {a, b, c} objects keyed by task_id. */
export function pairRuns(rows) {
  const byTask = new Map();
  for (const row of rows) {
    if (!row || !row.task_id) continue;
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, {});
    const arm = String(row.arm || '').toUpperCase();
    if (arm) byTask.get(row.task_id)[arm] = row;
  }
  const tasks = [];
  for (const [task_id, arms] of byTask) {
    if (arms.A && arms.B) tasks.push({ task_id, a: arms.A, b: arms.B, c: arms.C || null });
  }
  tasks.sort((p, q) => String(p.task_id).localeCompare(String(q.task_id)));
  return tasks;
}

/**
 * Go/No-Go evaluator.
 * Inputs:
 *   costA/costB/costC : per-task cost arrays (aligned by task)
 *   clarA/clarB       : per-task clarification flags (0/1 or booleans)
 *   compA/compB       : per-task comprehension scores (0-5, may be sparse -> filtered)
 *
 * Thresholds:
 *   Arm B : >= 20% median cost drop vs A AND non-inferior clarification quality
 *   Tier-2: <= 5% cost overhead AND >= 0.5/5 mean comprehension gain
 *   Arm C : >= 15% median cost drop vs B
 */
export function goNoGo({ costA = [], costB = [], costC = [], clarA = [], clarB = [], compA = [], compB = [] } = {}) {
  const result = {
    armB: { passed: false, reasons: [] },
    tier2: { passed: false, reasons: [] },
    armC: { passed: false, reasons: [] },
    decision: 'NO-GO',
    reasons: [],
  };

  // ---- Arm B vs A ----
  const mA = median(costA);
  const mB = median(costB);
  if (mA === null || mB === null || mA === 0) {
    result.armB.reasons.push('insufficient cost data');
  } else {
    result.armB.medianCostDropPct = ((mA - mB) / mA) * 100;
    const deltas = costA.map((a, i) => (costB[i] !== undefined ? a - costB[i] : null)).filter((v) => v !== null);
    result.armB.medianDelta = median(deltas);
    result.armB.ci90 = bootstrapCI(deltas, { seed: 42 });
    result.armB.wilcoxon = wilcoxonSignedRank(costA, costB);
    result.armB.meetsCost = result.armB.medianCostDropPct >= 20;
    if (!result.armB.meetsCost) {
      result.armB.reasons.push(`median cost drop ${result.armB.medianCostDropPct.toFixed(2)}% < 20%`);
    }
  }

  // quality: clarification count must not significantly degrade (B asks more than A)
  const clarCountA = clarA.filter((v) => !!v).length;
  const clarCountB = clarB.filter((v) => !!v).length;
  result.armB.quality = { clarA: clarCountA, clarB: clarCountB };
  const clarPairs = Math.min(clarA.length, clarB.length);
  const clarDiffs = [];
  for (let i = 0; i < clarPairs; i++) clarDiffs.push((clarB[i] ? 1 : 0) - (clarA[i] ? 1 : 0));
  const worse = clarDiffs.filter((d) => d > 0).length;
  const better = clarDiffs.filter((d) => d < 0).length;
  result.armB.quality.signTest = { worse, better, ties: clarDiffs.filter((d) => d === 0).length, pValue: binomialTwoSidedP(Math.min(worse, better), worse + better) };
  // degraded = B has strictly more clarifications AND the excess is significant (one-sided p<0.05)
  let oneSidedP = null;
  if (worse + better > 0) {
    oneSidedP = 0;
    const n = worse + better;
    for (let j = worse; j <= n; j++) oneSidedP += Math.exp(logChoose(n, j) + n * Math.log(0.5));
  }
  result.armB.quality.oneSidedP = oneSidedP;
  result.armB.quality.degraded = (clarCountB > clarCountA) && oneSidedP !== null && oneSidedP < 0.05;
  result.armB.quality.nonInferior = !result.armB.quality.degraded;
  if (!result.armB.quality.nonInferior) {
    result.armB.reasons.push(`clarification count degraded (A=${clarCountA} -> B=${clarCountB}, p=${oneSidedP.toFixed(4)})`);
  }

  result.armB.passed = result.armB.meetsCost === true && result.armB.quality.nonInferior === true;

  // ---- Tier-2 demystify (B vs A) ----
  const compPairs = [];
  for (let i = 0; i < Math.min(compA.length, compB.length); i++) {
    if (Number.isFinite(compA[i]) && Number.isFinite(compB[i])) compPairs.push([compA[i], compB[i]]);
  }
  const mCompA = mean(compPairs.map((p) => p[0]));
  const mCompB = mean(compPairs.map((p) => p[1]));
  if (mA === null || mB === null) {
    result.tier2.reasons.push('insufficient cost data');
  } else {
    result.tier2.costOverheadPct = ((mB - mA) / mA) * 100;
    result.tier2.meetsCost = result.tier2.costOverheadPct <= 5;
    if (!result.tier2.meetsCost) {
      result.tier2.reasons.push(`cost overhead ${result.tier2.costOverheadPct.toFixed(2)}% > 5%`);
    }
  }
  if (mCompA === null || mCompB === null) {
    result.tier2.reasons.push('insufficient comprehension data');
  } else {
    result.tier2.compGain = mCompB - mCompA;
    result.tier2.compA = mCompA;
    result.tier2.compB = mCompB;
    result.tier2.meetsComprehension = result.tier2.compGain >= 0.5;
    if (!result.tier2.meetsComprehension) {
      result.tier2.reasons.push(`comprehension gain ${result.tier2.compGain.toFixed(2)} < 0.5/5`);
    }
  }
  result.tier2.passed = result.tier2.meetsCost === true && result.tier2.meetsComprehension === true;

  // ---- Arm C vs B ----
  const mC = median(costC);
  if (mB === null || mC === null) {
    result.armC.reasons.push('insufficient cost data');
  } else {
    result.armC.medianCostDropPct = ((mB - mC) / mB) * 100;
    const deltasC = costB.map((b, i) => (costC[i] !== undefined ? b - costC[i] : null)).filter((v) => v !== null);
    result.armC.wilcoxon = wilcoxonSignedRank(costB, costC);
    result.armC.ci90 = bootstrapCI(deltasC, { seed: 42 });
    result.armC.meetsCost = result.armC.medianCostDropPct >= 15;
    if (!result.armC.meetsCost) {
      result.armC.reasons.push(`median cost drop vs B ${result.armC.medianCostDropPct.toFixed(2)}% < 15%`);
    }
  }
  result.armC.passed = result.armC.meetsCost === true;

  // ---- overall ----
  result.reasons = [...result.armB.reasons, ...result.tier2.reasons, ...result.armC.reasons];
  result.decision = (result.armB.passed && result.tier2.passed && result.armC.passed) ? 'GO' : 'NO-GO';
  return result;
}

function logChoose(n, k) {
  let s = 0;
  for (let i = 0; i < k; i++) s += Math.log(n - i) - Math.log(i + 1);
  return s;
}
