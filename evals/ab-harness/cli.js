#!/usr/bin/env node
// cli.js — executable CLI for the tds+DSH A/B harness.
//
//   node cli.js inspect-live [--days 7] [--limit 10]
//   node cli.js summarize <runs.jsonl>
//   node cli.js list-tasks

import { parseArgs } from 'node:util';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';

import {
  DEFAULT_STATS_DIR, listStatsFiles, parseLine, streamFile, summarize as summarizeTds,
} from './lib/tds-parser.js';
import {
  DEFAULT_SESSIONS_DIR, findSessionFiles, parseSession, locateZstd,
} from './lib/dsh-parser.js';
import { joinSession } from './lib/joiner.js';
import { goNoGo, median, bootstrapCI, wilcoxonSignedRank, signTest } from './lib/stats.js';
import {
  loadSuite, resolveCommit, resolveRepoRoot, exportPrompts, scoreSession, pilotReplay,
  DEFAULT_PASS_THRESHOLD,
} from './lib/runner.js';

const DAY_MS = 86400000;
const IDLE_THRESHOLD_SEC = 300;
// Generous safety cap on how many in-window session files inspect-live will
// parse before ranking by token volume, so mega-sessions from earlier in the
// window are never hidden by tiny recent sessions. Display is still sliced to
// --limit after ranking.
const SESSION_SCAN_CAP = 200;

const USAGE = `ab-harness — tds + DSH A/B instrumentation

Usage:
  node cli.js inspect-live [--days 7] [--limit 10]
      Scan real ~/.tds/stats/ and recent ~/.dsh/sessions/, print a diagnostic report.

  node cli.js summarize <runs.jsonl>
      Paired Arm A/B/C statistical comparison and Go/No-Go verdict.
      runs.jsonl: one JSON object per line: {"task_id":"T01","arm":"A","cost_usd":0.05,
      "clarification":false,"comprehension":4.0,"passed":true}

  node cli.js list-tasks
      Print the 12-task benchmark suite table.

  node cli.js export-prompts --out <dir>          (alias: run-plan)
      Emit ready-to-run Arm A/B/C prompt files + grading checklist + run-plan.json
      for all 12 tasks, with explicit run_id tags for clean joiner correlation.

  node cli.js score-session --session <path-or-id> --arm <A|B|C> --task <T01..T12> --score <0..1> [--out runs.jsonl]
      Parse one real DSH session, join ~/.tds/stats/*.jsonl, append a validated
      abharness.session.v1 record to runs.jsonl.

  node cli.js pilot-replay --out <runs.jsonl> [--max-sessions 36]
      Build a grounded empirical pilot from real historical sessions/stats
      (labeled historical-replay, not live paired runs) and run summarize on it.
`;

function money(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return 'n/a';
  return `$${x.toFixed(4)}`;
}
function pct(x) {
  if (x === null || x === undefined || !Number.isFinite(x)) return 'n/a';
  return `${x.toFixed(2)}%`;
}

// ---------------------------------------------------------------------------
// tds helpers
// ---------------------------------------------------------------------------

async function loadTds(days) {
  const sinceMs = Date.now() - days * DAY_MS;
  const files = listStatsFiles(DEFAULT_STATS_DIR, sinceMs);
  const records = [];
  for (const f of files) {
    await streamFile(f.path, (r) => records.push(r));
  }
  records.sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0));
  return { files, records, summary: summarizeTds(records) };
}

/** Detect idle-ping TTL misses: idle gap > 300s followed by cache collapse (cacheRead -> 0). */
function detectIdleMisses(records) {
  const misses = [];
  for (let i = 1; i < records.length; i++) {
    const prev = records[i - 1];
    const cur = records[i];
    if (prev.tsMs === null || cur.tsMs === null) continue;
    if (prev.provider && cur.provider && prev.provider !== cur.provider) continue;
    const gap = (cur.tsMs - prev.tsMs) / 1000;
    if (gap <= IDLE_THRESHOLD_SEC) continue;
    const prevCache = prev.usage?.cacheReadTokens || 0;
    const curCache = cur.usage?.cacheReadTokens || 0;
    if (prevCache > 0 && curCache === 0) {
      misses.push({ gapSec: gap, fromTs: prev.ts, toTs: cur.ts, provider: prev.provider, model: prev.model, prevCache, curCache });
    }
  }
  return misses;
}

// ---------------------------------------------------------------------------
// inspect-live
// ---------------------------------------------------------------------------

async function inspectLive({ days = 7, limit = 10 }) {
  const sinceMs = Date.now() - days * DAY_MS;
  console.log('== tds + DSH A/B live diagnostic ==');
  console.log(`window: last ${days} day(s) | ${new Date(sinceMs).toISOString()} .. now`);
  console.log();

  // --- tds aggregate ---
  const tds = await loadTds(days);
  const s = tds.summary;
  console.log('── tds stats aggregate ──');
  console.log(`  files scanned        : ${tds.files.length} (${tds.files.map((f) => f.name).join(', ') || 'none'})`);
  console.log(`  requests logged      : ${s.count}`);
  console.log(`  tokens saved         : ${s.tokensSaved}`);
  console.log(`  est net USD saved    : ${money(s.estNetUsdSaved)}`);
  console.log(`  billed USD           : ${money(s.billedUsd)}  (raw ${money(s.rawUsd)})`);
  console.log(`  cache-bust penalty   : ${money(s.cacheBustPenaltyUsd)} across ${s.cacheBustRows} row(s)`);
  console.log(`  rebase reasons       : ${JSON.stringify(s.rebaseByReason)}`);
  console.log(`  providers            : ${JSON.stringify(s.providerBreakdown)}`);
  console.log();

  // --- idle-ping TTL misses ---
  const misses = detectIdleMisses(tds.records);
  console.log('── idle-ping TTL misses (gap > 300s then cacheRead->0) ──');
  if (misses.length === 0) {
    console.log('  none detected');
  } else {
    for (const m of misses.slice(0, 20)) {
      console.log(`  gap ${m.gapSec.toFixed(0)}s | ${m.fromTs} -> ${m.toTs} | ${m.provider}/${m.model} | cache ${m.prevCache}->${m.curCache}`);
    }
    if (misses.length > 20) console.log(`  ...and ${misses.length - 20} more`);
  }
  console.log();

  // --- sessions ---
  console.log('── DSH sessions (recent, parsed for turns/cliffs) ──');
  const zstd = locateZstd();
  if (!zstd) {
    console.log('  zstd CLI not found — session parsing skipped (install `brew install zstd`).');
    console.log('  tds-only report complete.');
    return;
  }
  const sessionFiles = findSessionFiles(DEFAULT_SESSIONS_DIR, { sinceMs, limit: SESSION_SCAN_CAP });
  console.log(`  session files in window: ${sessionFiles.length} (scan cap ${SESSION_SCAN_CAP}, display limit ${limit}) | zstd: ${zstd}`);
  if (sessionFiles.length === 0) {
    console.log('  none found in window.');
    return;
  }

  const sessions = [];
  for (const f of sessionFiles) {
    try {
      const parsed = await parseSession(f.filePath);
      const { session, turns } = joinSession(parsed, tds.records);
      sessions.push({ file: f, parsed, session, turns });
    } catch (err) {
      sessions.push({ file: f, parsed: { meta: { session_id: f.sessionDir }, turns: [] }, session: null, turns: [], error: err.message });
    }
  }

  // Rank all in-window sessions by actual cost (billed USD), falling back to
  // token volume for $0 (e.g. local) sessions, so an expensive earlier
  // mega-session is never hidden by cheap recent traffic. Display is then
  // sliced to --limit after ranking.
  const byTokens = sessions
    .filter((x) => x.session)
    .map((x) => {
      const dsh = (x.session.dsh_input_tokens || 0) + (x.session.dsh_output_tokens || 0) + (x.session.dsh_cache_read_tokens || 0);
      const tds = (x.session.tds_input_tokens || 0) + (x.session.tds_output_tokens || 0);
      return {
        id: x.session.session_id,
        tokens: dsh || tds,
        turns: x.session.turn_count,
        billed: x.session.billed_usd,
        cliffs: x.session.cliff_crossings,
        matched: x.session.matched_turns,
      };
    })
    .sort((a, b) => (b.billed || 0) - (a.billed || 0) || b.tokens - a.tokens);

  console.log('  top sessions by billed USD (token volume tiebreak):');
  for (const t of byTokens.slice(0, limit)) {
    console.log(`    ${t.id.slice(0, 16)}  tokens=${t.tokens}  turns=${t.turns}  matched=${t.matched}  billed=${money(t.billed)}  cliffs=${t.cliffs}`);
  }
  console.log();

  const cliffSessions = sessions.filter((x) => x.session && x.session.cliff_crossings > 0);
  console.log(`  profitability-cliff crossings: ${cliffSessions.length} session(s)`);
  for (const x of cliffSessions.slice(0, 10)) {
    const ct = x.turns.find((t) => t.cliff && t.cliff.crossed);
    console.log(`    ${x.session.session_id.slice(0, 16)}  cliffs=${x.session.cliff_crossings}  example=${ct ? ct.cliff.reason : '?'}`);
  }
  if (cliffSessions.length === 0) console.log('    none detected');
  console.log();

  const errs = sessions.filter((x) => x.error);
  if (errs.length) {
    console.log(`  ${errs.length} session(s) failed to parse (${errs[0].error})`);
  }
  console.log('== done ==');
}

// ---------------------------------------------------------------------------
// summarize
// ---------------------------------------------------------------------------

async function readJsonl(file) {
  const rows = [];
  const rl = createInterface({ input: createReadStream(file) });
  for await (const line of rl) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object') rows.push(o);
    } catch {
      /* skip malformed line */
    }
  }
  return rows;
}

function costOf(row) {
  const v = row.cost_usd ?? row.cost ?? row.costUsd ?? row.estimated_cost_usd;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function clarOf(row) {
  const v = row.clarification ?? row.clarified;
  if (typeof v === 'boolean') return v ? 1 : 0;
  return v ? 1 : 0;
}
function compOf(row) {
  const v = row.comprehension ?? row.comp;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

async function summarizeRuns(file) {
  const rows = await readJsonl(file);
  const tasks = [];
  const byTask = new Map();
  for (const row of rows) {
    if (!row.task_id) continue;
    const arm = String(row.arm || '').toUpperCase();
    if (!byTask.has(row.task_id)) byTask.set(row.task_id, {});
    byTask.get(row.task_id)[arm] = row;
  }
  for (const [task_id, arms] of byTask) {
    if (arms.A && arms.B) tasks.push({ task_id, a: arms.A, b: arms.B, c: arms.C || null });
  }
  tasks.sort((p, q) => String(p.task_id).localeCompare(String(q.task_id)));

  const costA = tasks.map((t) => costOf(t.a)).filter((v) => v !== null);
  const costB = tasks.map((t) => costOf(t.b)).filter((v) => v !== null);
  const costC = tasks.map((t) => (t.c ? costOf(t.c) : null)).filter((v) => v !== null);
  const clarA = tasks.map((t) => clarOf(t.a));
  const clarB = tasks.map((t) => clarOf(t.b));
  const compA = tasks.map((t) => compOf(t.a));
  const compB = tasks.map((t) => compOf(t.b));

  console.log(`== paired A/B/C summary (${tasks.length} tasks) ==`);
  console.log(`  arm A tasks=${costA.length} | arm B tasks=${costB.length} | arm C tasks=${costC.length}`);
  console.log(`  median cost  A=${money(median(costA))}  B=${money(median(costB))}  C=${money(median(costC))}`);
  console.log(`  clarifications A=${clarA.reduce((a, b) => a + b, 0)}  B=${clarB.reduce((a, b) => a + b, 0)}`);
  console.log();

  const verdict = goNoGo({ costA, costB, costC, clarA, clarB, compA, compB });

  console.log('── Arm B vs A ──');
  console.log(`  median cost drop        : ${pct(verdict.armB.medianCostDropPct)} (need >= 20%)`);
  if (verdict.armB.ci90) {
    console.log(`  median delta 90% CI     : [${money(verdict.armB.ci90.lower)}, ${money(verdict.armB.ci90.upper)}]`);
  }
  if (verdict.armB.wilcoxon) {
    const w = verdict.armB.wilcoxon;
    console.log(`  Wilcoxon signed-rank    : W=${w.W} n=${w.n} p=${w.pValue === null ? 'n/a' : w.pValue.toFixed(4)} (${w.method})`);
  }
  const q = verdict.armB.quality;
  const signP = q.signTest && q.signTest.pValue;
  console.log(`  clarification quality   : A=${q.clarA} B=${q.clarB} degraded=${q.degraded} nonInferior=${q.nonInferior} (sign p=${signP === null || signP === undefined ? 'n/a' : signP.toFixed(4)})`);
  console.log(`  ARM B                   : ${verdict.armB.passed ? 'PASS' : 'FAIL'} ${verdict.armB.reasons.join('; ')}`);

  console.log('── Tier-2 demystify (B vs A) ──');
  console.log(`  cost overhead           : ${pct(verdict.tier2.costOverheadPct)} (need <= 5%)`);
  if (verdict.tier2.compGain !== undefined) {
    console.log(`  comprehension gain      : ${verdict.tier2.compGain.toFixed(2)}/5 (need >= 0.5)  [A=${verdict.tier2.compA?.toFixed(2)} B=${verdict.tier2.compB?.toFixed(2)}]`);
  }
  console.log(`  TIER-2                  : ${verdict.tier2.passed ? 'PASS' : 'FAIL'} ${verdict.tier2.reasons.join('; ')}`);

  console.log('── Arm C vs B ──');
  console.log(`  median cost drop vs B   : ${pct(verdict.armC.medianCostDropPct)} (need >= 15%)`);
  if (verdict.armC.wilcoxon) {
    const w = verdict.armC.wilcoxon;
    console.log(`  Wilcoxon signed-rank    : W=${w.W} n=${w.n} p=${w.pValue === null ? 'n/a' : w.pValue.toFixed(4)} (${w.method})`);
  }
  console.log(`  ARM C                   : ${verdict.armC.passed ? 'PASS' : 'FAIL'} ${verdict.armC.reasons.join('; ')}`);

  console.log();
  console.log(`  VERDICT: ${verdict.decision}`);
  if (verdict.decision === 'NO-GO' && verdict.reasons.length) {
    console.log(`  reasons: ${verdict.reasons.join(' | ')}`);
  }
}

// ---------------------------------------------------------------------------
// list-tasks
// ---------------------------------------------------------------------------

function listTasks() {
  const suite = JSON.parse(readFileSync(new URL('./tasks/suite-12.json', import.meta.url), 'utf8'));
  console.log(`suite: ${suite.suite} (${suite.tasks.length} tasks)`);
  console.log('arms:');
  for (const [id, a] of Object.entries(suite.arms)) {
    console.log(`  ${id}: ${a.name}`);
  }
  console.log();
  console.log('ID    category                title');
  console.log('----  ----------------------  --------------------------------------------');
  for (const t of suite.tasks) {
    const cat = t.category.padEnd(22);
    console.log(`${t.id}    ${cat}  ${t.title}  (rubric /${t.rubric.max_score})`);
  }
}

// ---------------------------------------------------------------------------
// export-prompts / run-plan
// ---------------------------------------------------------------------------

async function runExportPrompts({ out, commit }) {
  const suite = loadSuite();
  const repoRoot = resolveRepoRoot();
  const pinned = commit || resolveCommit(repoRoot);
  const { runs, manifest } = exportPrompts({ outDir: out, suite, commit: pinned, repoRoot });
  console.log('== export-prompts ==');
  console.log(`target repo   : ${repoRoot}`);
  console.log(`pinned commit : ${pinned ?? 'unpinned'}`);
  console.log(`tasks / arms  : ${manifest.task_count} tasks x ${manifest.arm_count} arms = ${manifest.total_runs} runs`);
  console.log(`wrote to      : ${out}`);
  console.log(`  run-plan.json, grading-checklist.md, prompts/<task>-<arm>.md (${manifest.total_runs})`);
  console.log();
  console.log(`sample run_id : ${runs[0]?.run_id ?? 'n/a'}`);
  console.log(`correlation   : route provider traffic through tds at /p/<run_id>/ so tds logs project=<run_id> for exact joiner match`);
}

// ---------------------------------------------------------------------------
// score-session
// ---------------------------------------------------------------------------

async function runScoreSession({ session, arm, task, score, out, pass, commit }) {
  const suite = loadSuite();
  const pinned = commit || resolveCommit();
  const res = await scoreSession({
    sessionArg: session, arm, task, score, out, suite, commit: pinned,
    passThreshold: pass !== undefined && pass !== null ? Number(pass) : DEFAULT_PASS_THRESHOLD,
  });
  if (!res.ok) {
    process.stderr.write(`score-session failed:\n  - ${res.errors.join('\n  - ')}\n`);
    process.exitCode = 1;
    return;
  }
  console.log('== score-session ==');
  console.log(`session   : ${res.session.session_id}`);
  console.log(`run_id    : ${res.runId}`);
  console.log(`task/arm  : ${task} / ${arm}`);
  console.log(`matched   : ${res.matched} tds turn(s)`);
  console.log(`cost_usd  : ${money(res.record.cost_usd)}  (tokens_saved=${res.session.tokens_saved})`);
  console.log(`clarif.   : ${res.record.clarification}`);
  console.log(`appended  : ${res.outFile}`);
}

// ---------------------------------------------------------------------------
// pilot-replay
// ---------------------------------------------------------------------------

async function runPilotReplay({ out, maxSessions, commit }) {
  const suite = loadSuite();
  const pinned = commit || resolveCommit();
  console.log('== pilot-replay (grounded empirical pilot) ==');
  console.log(`label         : historical-replay  (NOT live paired runs)`);
  console.log(`pinned commit : ${pinned ?? 'unpinned'}`);
  const res = await pilotReplay({ out, suite, commit: pinned, maxSessions });
  console.log(`replayed      : ${res.rows} historical session(s) -> ${res.out}`);
  console.log(`zstd          : ${res.zstd ?? 'missing'}`);
  console.log();
  console.log('── summarize (end-to-end verification) ──');
  if (res.summarize.stdout) process.stdout.write(res.summarize.stdout);
  if (res.summarize.stderr) process.stderr.write(res.summarize.stderr);
  if (res.summarize.status !== 0) {
    process.stderr.write(`pilot-replay: summarize exited ${res.summarize.status}\n`);
    process.exitCode = 1;
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      days: { type: 'string', default: '7' },
      limit: { type: 'string', default: '10' },
      help: { type: 'boolean', short: 'h', default: false },
      out: { type: 'string' },
      session: { type: 'string' },
      arm: { type: 'string' },
      task: { type: 'string' },
      score: { type: 'string' },
      pass: { type: 'string' },
      repo: { type: 'string' },
      commit: { type: 'string' },
      'max-sessions': { type: 'string' },
    },
  });

  const cmd = positionals[0];
  if (values.help || !cmd) {
    process.stdout.write(USAGE);
    return;
  }

  switch (cmd) {
    case 'inspect-live': {
      await inspectLive({ days: Number(values.days), limit: Number(values.limit) });
      break;
    }
    case 'summarize': {
      const file = positionals[1];
      if (!file) {
        process.stderr.write('summarize requires <runs.jsonl>\n');
        process.exitCode = 1;
        return;
      }
      await summarizeRuns(file);
      break;
    }
    case 'list-tasks': {
      listTasks();
      break;
    }
    case 'export-prompts':
    case 'run-plan': {
      const out = values.out;
      if (!out) {
        process.stderr.write(`${cmd} requires --out <dir>\n`);
        process.exitCode = 1;
        return;
      }
      await runExportPrompts({ out, commit: values.commit });
      break;
    }
    case 'score-session': {
      const { session, arm, task, score } = values;
      if (!session || !arm || !task || score === undefined || score === null || score === '') {
        process.stderr.write('score-session requires --session <path-or-id> --arm <A|B|C> --task <T01..T12> --score <0..1> [--out runs.jsonl]\n');
        process.exitCode = 1;
        return;
      }
      await runScoreSession({
        session, arm, task, score,
        out: values.out || 'runs.jsonl',
        pass: values.pass,
        commit: values.commit,
      });
      break;
    }
    case 'pilot-replay': {
      await runPilotReplay({
        out: values.out || 'runs.jsonl',
        maxSessions: values['max-sessions'] ? Number(values['max-sessions']) : 36,
        commit: values.commit,
      });
      break;
    }
    default: {
      process.stderr.write(`unknown command: ${cmd}\n\n${USAGE}`);
      process.exitCode = 1;
    }
  }
}

main().catch((err) => {
  process.stderr.write(`error: ${err.stack || err.message || err}\n`);
  process.exitCode = 1;
});
