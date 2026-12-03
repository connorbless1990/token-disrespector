// harness.test.js — unit tests for the tds+DSH A/B harness.
// Run with `node --test` (no external dependencies).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseLine, normalize, summarize } from '../lib/tds-parser.js';
import {
  buildTurn, computeIdleGaps, estimateReasoningTokens, ACTION_TOOLS,
} from '../lib/dsh-parser.js';
import {
  matchTds, joinSession, annotateTurn, normalizeModel, modelCompatible, providerCompatible,
} from '../lib/joiner.js';
import {
  median, mean, bootstrapCI, wilcoxonSignedRank, signTest, goNoGo, pairRuns,
} from '../lib/stats.js';
import {
  buildRunId, validateRunArgs, buildSessionRecord, validateRecord,
  deriveComprehension, loadSuite, isDemystifyTask, appendJsonl, CLI_PATH,
} from '../lib/runner.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

// ---------------------------------------------------------------------------
// tds-parser
// ---------------------------------------------------------------------------

const SAMPLE_TDS_LINE = JSON.stringify({
  ts: '2026-12-03T01:17:37.780Z',
  project: 'default',
  model: 'gemini-4-neon',
  path: '/v1beta/models/gemini-4-neon:streamGenerateContent',
  tokensBefore: 2982,
  tokensAfter: 2982,
  tokensSaved: 0,
  provider: 'gemini',
  protocol: 'gemini-generate',
  profile: 'short-ttl-cloud',
  epochId: 0,
  rebaseTriggered: false,
  rebaseReason: 'none',
  activeContextTokens: 2982,
  usage: { inputTokens: 13536, uncachedInputTokens: 13536, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 328, ttftMs: 6986, latencyMs: 9016 },
  ttftMs: 6986,
  estimatedCostBilledUsd: 0.040608,
  cacheBustPenaltyUsd: 0,
  estimatedCostRawUsd: 0.040608,
  estNetUsdSaved: 0,
});

test('tds-parser: parseLine normalizes a real-shaped line', () => {
  const r = parseLine(SAMPLE_TDS_LINE);
  assert.ok(r, 'record parsed');
  assert.equal(r.ts, '2026-12-03T01:17:37.780Z');
  assert.equal(r.tsMs, Date.parse('2026-12-03T01:17:37.780Z'));
  assert.equal(r.project, 'default');
  assert.equal(r.provider, 'gemini');
  assert.equal(r.model, 'gemini-4-neon');
  assert.equal(r.profile, 'short-ttl-cloud');
  assert.equal(r.tokensBefore, 2982);
  assert.equal(r.tokensAfter, 2982);
  assert.equal(r.tokensSaved, 0);
  assert.equal(r.activeContextTokens, 2982);
  assert.equal(r.usage.inputTokens, 13536);
  assert.equal(r.usage.uncachedInputTokens, 13536);
  assert.equal(r.usage.cacheReadTokens, 0);
  assert.equal(r.usage.cacheWriteTokens, 0);
  assert.equal(r.usage.outputTokens, 328);
  assert.equal(r.rebaseTriggered, false);
  assert.equal(r.rebaseReason, 'none');
  assert.equal(r.cacheBustPenaltyUsd, 0);
  assert.equal(r.estimatedCostBilledUsd, 0.040608);
  assert.equal(r.estimatedCostRawUsd, 0.040608);
  assert.equal(r.estNetUsdSaved, 0);
});

test('tds-parser: parseLine returns null for blank/invalid lines', () => {
  assert.equal(parseLine(''), null);
  assert.equal(parseLine('   '), null);
  assert.equal(parseLine('not json'), null);
  assert.equal(parseLine('42'), null);
});

test('tds-parser: summarize aggregates savings and penalties', () => {
  const records = [
    normalize(JSON.parse(SAMPLE_TDS_LINE)),
    normalize({ ...JSON.parse(SAMPLE_TDS_LINE), tokensSaved: 100, estNetUsdSaved: 0.5, cacheBustPenaltyUsd: 0.2, rebaseReason: 'cold-window' }),
  ];
  const s = summarize(records);
  assert.equal(s.count, 2);
  assert.equal(s.tokensSaved, 100);
  assert.equal(s.estNetUsdSaved, 0.5);
  assert.equal(s.cacheBustPenaltyUsd, 0.2);
  assert.equal(s.cacheBustRows, 1);
  assert.equal(s.rebaseByReason.none, 1);
  assert.equal(s.rebaseByReason['cold-window'], 1);
});

// ---------------------------------------------------------------------------
// dsh-parser
// ---------------------------------------------------------------------------

function msgEvent(turn, step, { text = '', reasoning = '', tools = [], usage = null, model = 'incoai/qwen' } = {}) {
  const content = [];
  if (reasoning) content.push({ type: 'reasoning', text: reasoning });
  if (text) content.push({ type: 'text', text });
  for (const name of tools) content.push({ type: 'tool-call', id: `call_${name}`, name, arguments: '{}' });
  return {
    type: 'assistant/message',
    seq: step,
    time: 1000 + step,
    data: {
      turn, step,
      message: {
        role: 'assistant',
        content,
        source: { kind: 'model', provider: 'incoai', model },
        ...(usage ? { usage } : {}),
      },
    },
  };
}

test('dsh-parser: buildTurn extracts reasoning estimate, usage, and clarification', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    msgEvent(1, 1, { reasoning: 'abcdefgh', text: 'Here is my answer. Should I proceed?', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 } }),
    { type: 'turn/end', seq: 9, time: 3000, data: { turn: 1 } },
  ];
  const t = buildTurn(1, events);
  assert.equal(t.turn_index, 1);
  assert.equal(t.ts_start, 1000);
  assert.equal(t.ts_end, 3000);
  assert.equal(t.reasoning_tokens_est, 2); // 8 chars / 4 = 2
  assert.equal(t.usage.inputTokens, 100);
  assert.equal(t.usage.outputTokens, 20);
  assert.equal(t.usage.cacheReadTokens, 30);
  assert.equal(t.clarification, true); // ends with '?' and no action tool
  assert.equal(t.hasActionTool, false);
  assert.equal(t.model, 'incoai/qwen');
});

test('dsh-parser: clarification is false with an action tool call', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    msgEvent(1, 1, { text: 'Should I edit the file?', tools: ['bash'] }),
    { type: 'tool/call', seq: 5, time: 1500, data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{}' } },
    { type: 'turn/end', seq: 9, time: 3000, data: { turn: 1 } },
  ];
  const t = buildTurn(1, events);
  assert.equal(t.clarification, false); // ends with '?' but called bash
  assert.equal(t.hasActionTool, true);
  assert.deepEqual(t.tool_calls, ['bash']);
});

test('dsh-parser: clarification is false when text does not end with ?', () => {
  const events = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    msgEvent(1, 1, { text: 'Done.' }),
    { type: 'turn/end', seq: 9, time: 3000, data: { turn: 1 } },
  ];
  const t = buildTurn(1, events);
  assert.equal(t.clarification, false);
});

test('dsh-parser: computeIdleGaps fills idle_gap_sec in seconds', () => {
  const turns = [
    { turn_index: 1, ts_start: 1000, ts_end: 2000, idle_gap_sec: null },
    { turn_index: 2, ts_start: 2600, ts_end: 3000, idle_gap_sec: null },
  ];
  computeIdleGaps(turns);
  assert.equal(turns[0].idle_gap_sec, null);
  assert.equal(turns[1].idle_gap_sec, 0.6);
});

test('dsh-parser: estimateReasoningTokens uses ~4 chars/tok and floors at 1', () => {
  assert.equal(estimateReasoningTokens(''), 0);
  assert.equal(estimateReasoningTokens('a'), 1);
  assert.equal(estimateReasoningTokens('abcd'), 1);
  assert.equal(estimateReasoningTokens('abcde'), 2);
  assert.equal(estimateReasoningTokens('abcdefgh'), 2);
});

test('dsh-parser: ACTION_TOOLS includes the specified action set', () => {
  for (const t of ['edit', 'write', 'subagent', 'search', 'bash']) {
    assert.ok(ACTION_TOOLS.has(t), `${t} is an action tool`);
  }
});

test('dsh-parser: buildTurn reads usage from data.usage (v4) and falls back to data.message.usage', () => {
  // v4 transcript: usage lives at data.usage, message still present but with no usage.
  const v4 = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 2000,
      data: {
        turn: 1,
        step: 1,
        usage: { inputTokens: 500, outputTokens: 60, cacheReadTokens: 400, cacheWriteTokens: 0 },
        message: { role: 'assistant', content: [{ type: 'text', text: 'Here.' }] },
      },
    },
    { type: 'turn/end', seq: 9, time: 3000, data: { turn: 1 } },
  ];
  const t4 = buildTurn(1, v4);
  assert.equal(t4.usage.inputTokens, 500);
  assert.equal(t4.usage.outputTokens, 60);
  assert.equal(t4.usage.cacheReadTokens, 400);
  assert.equal(t4.usage.requests, 1);

  // v3 backwards-compat: usage still under data.message.usage (existing helper path).
  const v3 = [
    { type: 'turn/start', seq: 1, time: 1000, data: { turn: 1 } },
    msgEvent(1, 1, { text: 'Ok', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30 } }),
    { type: 'turn/end', seq: 9, time: 3000, data: { turn: 1 } },
  ];
  const t3 = buildTurn(1, v3);
  assert.equal(t3.usage.inputTokens, 100);
  assert.equal(t3.usage.outputTokens, 20);
  assert.equal(t3.usage.cacheReadTokens, 30);
});

// ---------------------------------------------------------------------------
// joiner
// ---------------------------------------------------------------------------

test('joiner: normalizeModel strips provider prefixes', () => {
  assert.equal(normalizeModel('incoai/Qwen3.8-27B-Splash'), 'qwen3.8 27b splash');
  assert.equal(modelCompatible('incoai/Qwen3.8-27B-Splash', 'qwen3.8-27b-splash'), true);
  assert.equal(modelCompatible('gemini-4-neon', 'gemini-4-neon'), true);
  assert.equal(modelCompatible('gemini-4-neon', 'claude-fable-5-2'), false);
});

test('joiner: providerCompatible maps aliases', () => {
  assert.equal(providerCompatible('local', 'incoai'), true);
  assert.equal(providerCompatible('gemini', 'google'), true);
  assert.equal(providerCompatible('gemini', 'anthropic'), false);
});

test('joiner: matchTds correlates by model within the time window', () => {
  const tds = [
    { tsMs: 5000, model: 'gemini-4-neon', provider: 'gemini', usage: { cacheReadTokens: 100, inputTokens: 200 }, activeContextTokens: 5000 },
  ];
  const turn = { ts_start: 5200, ts_end: 7000, model: 'gemini-4-neon', provider: 'gemini' };
  const m = matchTds(turn, tds);
  assert.equal(m.matched, true);
  assert.equal(m.matchMethod, 'model');
  assert.equal(m.tds.model, 'gemini-4-neon');
});

test('joiner: matchTds returns unmatched outside the window', () => {
  const tds = [{ tsMs: 5000, model: 'gemini-4-neon', provider: 'gemini' }];
  const turn = { ts_start: 20000, ts_end: 21000, model: 'gemini-4-neon', provider: 'gemini' };
  const m = matchTds(turn, tds);
  assert.equal(m.matched, false);
  assert.equal(m.tds, null);
});

test('joiner: annotateTurn flags cache-hit-collapse cliff', () => {
  const prev = { tds: { activeContextTokens: 1000, usage: { cacheReadTokens: 0, inputTokens: 100 } } };
  const turn = {
    tds: { activeContextTokens: 2000, usage: { cacheReadTokens: 30, inputTokens: 100 } }, // ratio 0.3 < 0.5, climbing
    idle_gap_sec: 10,
  };
  const t = annotateTurn(turn, prev);
  assert.equal(t.cacheHitRatio, 0.3);
  assert.equal(t.cliff.crossed, true);
  assert.equal(t.cliff.reason, 'cache-hit-collapse');
});

test('joiner: annotateTurn flags idle-cache-collapse cliff', () => {
  const prev = { tds: { activeContextTokens: 1000, usage: { cacheReadTokens: 5000, inputTokens: 5200 } } };
  const turn = {
    tds: { activeContextTokens: 1000, usage: { cacheReadTokens: 0, inputTokens: 5200 } }, // cache collapsed after idle
    idle_gap_sec: 400,
  };
  const t = annotateTurn(turn, prev);
  assert.equal(t.cliff.crossed, true);
  assert.ok(t.cliff.reason.includes('idle-cache-collapse'));
});

test('joiner: joinSession emits session summary with matched/cliff counts', () => {
  const parsed = {
    meta: { session_id: 's1', cwd: '/tmp', agentPreset: 'cordis' },
    turns: [
      { turn_index: 1, ts_start: 5000, ts_end: 6000, idle_gap_sec: null, model: 'gemini-4-neon', provider: 'gemini', clarification: false, hasActionTool: true, tool_calls: [], reasoning_tokens_est: 0, usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, requests: 1 } },
    ],
  };
  const tds = [{ tsMs: 5000, model: 'gemini-4-neon', provider: 'gemini', tokensSaved: 10, estNetUsdSaved: 0.01, estimatedCostBilledUsd: 0.05, estimatedCostRawUsd: 0.06, cacheBustPenaltyUsd: 0, usage: { cacheReadTokens: 0, inputTokens: 10 }, activeContextTokens: 100 }];
  const { session, turns } = joinSession(parsed, tds);
  assert.equal(session.session_id, 's1');
  assert.equal(session.turn_count, 1);
  assert.equal(session.matched_turns, 1);
  assert.equal(session.tokens_saved, 10);
  assert.equal(turns[0].matched, true);
});

// ---------------------------------------------------------------------------
// stats
// ---------------------------------------------------------------------------

test('stats: median and mean', () => {
  assert.equal(median([1, 2, 3, 4, 5]), 3);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  assert.equal(mean([1, 2, 3]), 2);
});

test('stats: bootstrapCI is deterministic and contains the median', () => {
  const sample = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const a = bootstrapCI(sample, { seed: 42 });
  const b = bootstrapCI(sample, { seed: 42 });
  assert.deepEqual(a, b, 'same seed => identical CI');
  assert.equal(a.estimate, 5.5);
  assert.ok(a.lower <= 5.5 && 5.5 <= a.upper, 'CI contains true median');
  const c = bootstrapCI(sample, { seed: 7 });
  assert.equal(c.estimate, 5.5);
  assert.ok(c.lower <= 5.5 && 5.5 <= c.upper, 'different seed still yields a valid CI');
});

test('stats: wilcoxonSignedRank matches a known paired result', () => {
  // 5 pairs all shifted by +1 -> p = 1/16 = 0.0625 (two-sided exact)
  const x = [1, 3, 5, 7, 9];
  const y = [0, 2, 4, 6, 8];
  const r = wilcoxonSignedRank(x, y);
  assert.equal(r.method, 'exact');
  assert.equal(r.n, 5);
  assert.ok(Math.abs(r.pValue - 0.0625) < 1e-9, `p=${r.pValue}`);
});

test('stats: wilcoxonSignedRank handles all-zero diffs', () => {
  const r = wilcoxonSignedRank([1, 2, 3], [1, 2, 3]);
  assert.equal(r.n, 0);
  assert.equal(r.pValue, null);
});

test('stats: signTest returns exact binomial p', () => {
  const r = signTest([1, 1, 1], [0, 0, 0]);
  assert.equal(r.neg, 3);
  assert.equal(r.pos, 0);
  assert.equal(r.n, 3);
  assert.ok(Math.abs(r.pValue - 0.25) < 1e-9, `p=${r.pValue}`);
});

test('stats: goNoGo PASS when all thresholds met', () => {
  const costA = Array(10).fill(1.0);
  const costB = Array(10).fill(0.7);   // 30% median drop
  const costC = Array(10).fill(0.55);  // ~21% drop vs B
  const clarA = Array(10).fill(0);
  const clarB = Array(10).fill(0);
  const compA = Array(10).fill(3.0);
  const compB = Array(10).fill(4.0);   // +1.0 comprehension gain
  const v = goNoGo({ costA, costB, costC, clarA, clarB, compA, compB });
  assert.equal(v.armB.meetsCost, true);
  assert.equal(v.armB.passed, true);
  assert.equal(v.tier2.passed, true);
  assert.equal(v.armC.passed, true);
  assert.equal(v.decision, 'GO');
});

test('stats: goNoGo NO-GO when Arm B cost drop is below 20%', () => {
  const costA = Array(10).fill(1.0);
  const costB = Array(10).fill(0.95);  // only 5% drop
  const costC = Array(10).fill(0.8);
  const clarA = Array(10).fill(0);
  const clarB = Array(10).fill(0);
  const compA = Array(10).fill(3.0);
  const compB = Array(10).fill(4.0);
  const v = goNoGo({ costA, costB, costC, clarA, clarB, compA, compB });
  assert.equal(v.armB.meetsCost, false);
  assert.equal(v.decision, 'NO-GO');
  assert.ok(v.armB.reasons.some((r) => r.includes('20%')));
});

test('stats: goNoGo NO-GO when clarification quality degrades significantly', () => {
  const costA = Array(10).fill(1.0);
  const costB = Array(10).fill(0.7);
  const costC = Array(10).fill(0.55);
  // A never clarifies, B clarifies on 8/10 tasks (significant degradation)
  const clarA = Array(10).fill(0);
  const clarB = [1, 1, 1, 1, 1, 1, 1, 1, 0, 0];
  const compA = Array(10).fill(3.0);
  const compB = Array(10).fill(4.0);
  const v = goNoGo({ costA, costB, costC, clarA, clarB, compA, compB });
  assert.equal(v.armB.quality.nonInferior, false);
  assert.equal(v.armB.passed, false);
  assert.equal(v.decision, 'NO-GO');
});

test('stats: pairRuns pairs arms by task_id', () => {
  const rows = [
    { task_id: 'T01', arm: 'A', cost_usd: 1 },
    { task_id: 'T01', arm: 'B', cost_usd: 0.7 },
    { task_id: 'T01', arm: 'C', cost_usd: 0.5 },
    { task_id: 'T02', arm: 'A', cost_usd: 1 },
    { task_id: 'T02', arm: 'B', cost_usd: 0.6 },
  ];
  const tasks = pairRuns(rows);
  assert.equal(tasks.length, 2);
  assert.equal(tasks[0].task_id, 'T01');
  assert.equal(tasks[0].c.cost_usd, 0.5);
  assert.equal(tasks[1].c, null);
});

// ---------------------------------------------------------------------------
// suite-12 integrity
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const suitePath = join(dirname(fileURLToPath(import.meta.url)), '..', 'tasks', 'suite-12.json');

test('suite-12.json: 12 tasks T01..T12 across all four categories', () => {
  const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
  assert.equal(suite.tasks.length, 12);
  const ids = suite.tasks.map((t) => t.id);
  const expected = Array.from({ length: 12 }, (_, i) => `T${String(i + 1).padStart(2, '0')}`);
  assert.deepEqual(ids, expected);
  const cats = new Set(suite.tasks.map((t) => t.category));
  for (const c of ['debugging', 'multi-file-refactor', 'architecture-demystify', 'ceiling-idle']) {
    assert.ok(cats.has(c), `category ${c} present`);
  }
});

test('suite-12.json: every task has A/B/C arms and a rubric', () => {
  const suite = JSON.parse(readFileSync(suitePath, 'utf8'));
  for (const t of suite.tasks) {
    assert.ok(t.arms.A, `${t.id} has Arm A`);
    assert.ok(t.arms.B, `${t.id} has Arm B`);
    assert.ok(t.arms.C, `${t.id} has Arm C`);
    assert.ok(t.rubric && typeof t.rubric.max_score === 'number', `${t.id} has rubric max_score`);
  }
});

// ---------------------------------------------------------------------------
// runner (lib/runner.js)
// ---------------------------------------------------------------------------

const SUITE = loadSuite();
const PINNED = 'e89e3a475ef2e143e6b4faff41b347c88fb26ce3';

test('runner: buildRunId is deterministic, URL-safe, and commit-pinned', () => {
  const a = buildRunId({ suite: SUITE, task: 'T01', arm: 'A', commit: PINNED });
  const b = buildRunId({ suite: SUITE, task: 'T01', arm: 'A', commit: PINNED });
  assert.equal(a, b);
  assert.equal(a, 'abharness-suite12-T01-A-e89e3a47');
  assert.ok(!/[^a-zA-Z0-9-]/.test(a), 'run_id is URL-safe (path prefix /p/<run_id>/ safe)');
  const noCommit = buildRunId({ suite: SUITE, task: 'T07', arm: 'C', commit: null });
  assert.ok(noCommit.endsWith('-nocommit'));
});

test('runner: validateRunArgs accepts valid input and rejects bad arm/task/score', () => {
  const ok = validateRunArgs({ arm: 'b', task: 't01', score: '0.75', suite: SUITE });
  assert.equal(ok.ok, true);
  assert.equal(ok.arm, 'B');
  assert.equal(ok.task, 'T01');
  assert.equal(ok.score, 0.75);

  assert.equal(validateRunArgs({ arm: 'X', task: 'T01', score: 0.5, suite: SUITE }).ok, false);
  assert.equal(validateRunArgs({ arm: 'A', task: 'T99', score: 0.5, suite: SUITE }).ok, false);
  assert.equal(validateRunArgs({ arm: 'A', task: 'T01', score: 1.5, suite: SUITE }).ok, false);
  assert.equal(validateRunArgs({ arm: 'A', task: 'T01', score: 'nope', suite: SUITE }).ok, false);
});

test('runner: isDemystifyTask true only for the architecture-demystify category', () => {
  const byId = Object.fromEntries(SUITE.tasks.map((t) => [t.id, t]));
  for (const id of ['T07', 'T08', 'T09']) assert.equal(isDemystifyTask(byId[id]), true, id);
  for (const id of ['T01', 'T05', 'T10']) assert.equal(isDemystifyTask(byId[id]), false, id);
});

test('runner: buildSessionRecord derives comprehension for demystify tasks and cost fallback', () => {
  const base = {
    session_id: 's1', turn_count: 3, matched_turns: 2, clarifications: 1,
    billed_usd: 0.5, raw_usd: 0.6, tokens_saved: 10,
  };
  // demystify task: comprehension = score * 5
  const dem = buildSessionRecord({
    session: base, task: 'T07', arm: 'A', score: 0.8, runId: 'r1', suite: SUITE,
  });
  assert.equal(dem.type, 'abharness.session.v1');
  assert.equal(dem.task_id, 'T07');
  assert.equal(dem.comprehension, 4);
  assert.equal(dem.clarification, true);
  assert.equal(dem.cost_usd, 0.5);
  assert.equal(dem.passed, true); // 0.8 >= default 0.6 threshold
  assert.equal(dem.source, 'live-paired');

  // non-demystify task: comprehension is null (sparse, filtered by tier-2 gate)
  const nd = buildSessionRecord({
    session: base, task: 'T01', arm: 'B', score: 0.4, runId: 'r2', suite: SUITE,
  });
  assert.equal(nd.comprehension, null);
  assert.equal(nd.passed, false);

  // pilot path passes an explicit comprehension through (score is null)
  const pilot = buildSessionRecord({
    session: base, task: 'T08', arm: 'B', score: null, runId: 'r3', suite: SUITE,
    source: 'historical-replay', pilot: true, comprehension: 2.4,
  });
  assert.equal(pilot.comprehension, 2.4);
  assert.equal(pilot.score, null);
  assert.equal(pilot.passed, null);
  assert.equal(pilot.pilot, true);
});

test('runner: deriveComprehension returns null without text and 0..5 otherwise', () => {
  assert.equal(deriveComprehension([]), null);
  assert.equal(deriveComprehension([{ finalText: '' }, { finalText: '  ' }]), null);
  const short = deriveComprehension([{ finalText: 'A short plain-English note.' }]);
  assert.ok(short !== null && short >= 0 && short <= 5, `short=${short}`);
  const long = deriveComprehension([{ finalText: 'A very long closing explanation. '.repeat(40) }]);
  assert.ok(long !== null && long >= 0 && long <= 5, `long=${long}`);
});

test('runner: validateRecord enforces the abharness.session.v1 contract', () => {
  const suite = SUITE;
  const good = { type: 'abharness.session.v1', task_id: 'T01', arm: 'A', session_id: 's1', cost_usd: 0.1 };
  assert.equal(validateRecord(good, suite).ok, true);
  assert.equal(validateRecord({ ...good, type: 'nope' }, suite).ok, false);
  assert.equal(validateRecord({ ...good, arm: 'X' }, suite).ok, false);
  assert.equal(validateRecord({ ...good, task_id: 'T99' }, suite).ok, false);
  assert.equal(validateRecord({ ...good, session_id: null }, suite).ok, false);
  assert.equal(validateRecord({ ...good, cost_usd: 'NaN' }, suite).ok, false);
});

test('runner: appendJsonl writes a parseable JSONL line', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abharness-append-'));
  try {
    const f = join(dir, 'runs.jsonl');
    appendJsonl(f, { type: 'abharness.session.v1', task_id: 'T01', arm: 'A', session_id: 's1', cost_usd: 0.1 });
    const text = readFileSync(f, 'utf8').trim();
    const parsed = JSON.parse(text.split('\n')[0]);
    assert.equal(parsed.task_id, 'T01');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// CLI smoke tests (real subprocess, no external data)
// ---------------------------------------------------------------------------

test('CLI: export-prompts emits 36 prompts + checklist + run-plan (exit 0)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abharness-export-'));
  try {
    const outDir = join(dir, 'out');
    const out = execFileSync(process.execPath, [CLI_PATH, 'export-prompts', '--out', outDir], {
      encoding: 'utf8',
      env: { ...process.env, ABH_COMMIT: PINNED },
    });
    assert.match(out, /36 runs/);
    for (const id of ['T01', 'T07', 'T12']) {
      for (const arm of ['A', 'B', 'C']) {
        assert.ok(existsSync(join(outDir, 'prompts', `${id}-${arm}.md`)), `${id}-${arm}.md present`);
      }
    }
    assert.ok(existsSync(join(outDir, 'grading-checklist.md')));
    const manifest = JSON.parse(readFileSync(join(outDir, 'run-plan.json'), 'utf8'));
    assert.equal(manifest.total_runs, 36);
    assert.equal(manifest.runs[0].run_id, 'abharness-suite12-T01-A-e89e3a47');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI: summarize exits 0 and returns GO on a fully-passing synthetic runs.jsonl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abharness-sum-'));
  try {
    const f = join(dir, 'runs.jsonl');
    const rows = [];
    for (let i = 1; i <= 12; i++) {
      const t = `T${String(i).padStart(2, '0')}`;
      rows.push({ task_id: t, arm: 'A', cost_usd: 1.0, clarification: false, comprehension: 3 });
      rows.push({ task_id: t, arm: 'B', cost_usd: 0.7, clarification: false, comprehension: 4 });
      rows.push({ task_id: t, arm: 'C', cost_usd: 0.55, clarification: false, comprehension: 4 });
    }
    writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    const out = execFileSync(process.execPath, [CLI_PATH, 'summarize', f], { encoding: 'utf8' });
    assert.match(out, /VERDICT: GO/);
    assert.match(out, /Wilcoxon signed-rank/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
