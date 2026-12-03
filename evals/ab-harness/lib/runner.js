// runner.js — practical execution runner for the 12-task A/B/C suite.
//
// Wires the raw-log → abharness.session.v1 → Wilcoxon/bootstrap pipeline into
// runnable commands:
//   * export-prompts / run-plan  : emit ready-to-run Arm A/B/C prompt files,
//                                  a grading checklist, and a run-plan manifest
//                                  with explicit `run_id` tags.
//   * score-session              : parse one real DSH session, join it against
//                                  ~/.tds/stats/*.jsonl, and append a validated
//                                  `abharness.session.v1` record to runs.jsonl.
//   * pilot-replay               : build a grounded empirical pilot from real
//                                  historical sessions/stats (clearly labeled as
//                                  historical replay) and run summarize over it.
//
// Pure Node ESM, zero external dependencies (reuses tds-parser / dsh-parser /
// joiner). The only optional external binary is `zstd`, used by dsh-parser.

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, statSync,
} from 'node:fs';
import { dirname, join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { listStatsFiles, streamFile, DEFAULT_STATS_DIR } from './tds-parser.js';
import {
  findSessionFiles, parseSession, DEFAULT_SESSIONS_DIR, locateZstd,
} from './dsh-parser.js';
import { joinSession } from './joiner.js';

export const HERE = dirname(fileURLToPath(import.meta.url));
export const HARNESS_DIR = resolve(HERE, '..');
// HARNESS_DIR is <repo>/evals/ab-harness, so the repo root is two levels up.
export const REPO_ROOT = resolve(HARNESS_DIR, '..', '..');
export const CLI_PATH = join(HARNESS_DIR, 'cli.js');
export const SUITE_PATH = join(HARNESS_DIR, 'tasks', 'suite-12.json');

export const ARMS = ['A', 'B', 'C'];
export const DEMYSTIFY_CATEGORY = 'architecture-demystify';
export const DEFAULT_PASS_THRESHOLD = 0.6; // 3 / 5 rubric points

// ---------------------------------------------------------------------------
// suite + commit resolution
// ---------------------------------------------------------------------------

export function loadSuite(suitePath = SUITE_PATH) {
  return JSON.parse(readFileSync(suitePath, 'utf8'));
}

/**
 * Resolve the pinned commit for the target repo. Uses env overrides for
 * testability (ABH_REPO, ABH_COMMIT), then `git rev-parse HEAD`.
 * Returns null when unavailable (labeled "unpinned" downstream).
 */
export function resolveCommit(repoRoot = REPO_ROOT, { env = process.env } = {}) {
  if (env.ABH_COMMIT) return String(env.ABH_COMMIT);
  const repo = env.ABH_REPO || repoRoot;
  try {
    const r = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch {
    /* git unavailable */
  }
  return null;
}

export function resolveRepoRoot({ env = process.env } = {}) {
  return env.ABH_REPO ? resolve(env.ABH_REPO) : REPO_ROOT;
}

// ---------------------------------------------------------------------------
// run_id
// ---------------------------------------------------------------------------

/** Deterministic, URL-safe run_id. This is the value to pass as the tds
 * `project` tag (provider path prefix `/p/<run_id>/`) so joiner can correlate. */
export function buildRunId({ suite, task, arm, commit }) {
  const suiteName = String(suite.suite || 'ab-harness-suite-12');
  const m = /suite[-_ ]?(\d+)/i.exec(suiteName);
  const suiteSlug = m ? `suite${m[1]}` : suiteName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const commit8 = commit ? String(commit).slice(0, 8) : 'nocommit';
  return `abharness-${suiteSlug}-${String(task).toUpperCase()}-${String(arm).toUpperCase()}-${commit8}`;
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

export function round(x, digits = 3) {
  const n = Number(x);
  if (!Number.isFinite(n)) return null;
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** Clamp a value into [lo, hi]; returns null when not finite. */
export function clamp(x, lo, hi) {
  const n = Number(x);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, n));
}

export function isDemystifyTask(task) {
  return !!(task && task.category === DEMYSTIFY_CATEGORY);
}

export function normalizeArm(arm) {
  return String(arm || '').toUpperCase();
}

/** Validation: arm ∈ {A,B,C}, task ∈ suite ids, score ∈ [0,1]. */
export function validateRunArgs({ arm, task, score, suite }) {
  const errors = [];
  const armUp = normalizeArm(arm);
  const taskUp = String(task || '').toUpperCase();
  if (!ARMS.includes(armUp)) errors.push(`arm must be one of A|B|C (got "${arm}")`);
  const ids = new Set(suite.tasks.map((t) => t.id));
  if (!ids.has(taskUp)) errors.push(`task must be one of ${[...ids].join(', ')} (got "${task}")`);
  const scoreN = Number(score);
  if (!Number.isFinite(scoreN) || scoreN < 0 || scoreN > 1) {
    errors.push(`score must be a number in [0,1] (got "${score}")`);
  }
  return { ok: errors.length === 0, errors, arm: armUp, task: taskUp, score: scoreN };
}

// ---------------------------------------------------------------------------
// tds / session I/O
// ---------------------------------------------------------------------------

/** Stream every ~/.tds/stats/*.jsonl file into a ts-sorted record list. */
export async function loadTdsRecords({ statsDir = DEFAULT_STATS_DIR, sinceMs = 0 } = {}) {
  const files = listStatsFiles(statsDir, sinceMs);
  const records = [];
  for (const f of files) {
    await streamFile(f.path, (r) => records.push(r));
  }
  records.sort((a, b) => (a.tsMs || 0) - (b.tsMs || 0));
  return records;
}

/** Resolve a `--session` argument (path to a file/dir, or a session id). */
export function resolveSessionPath(sessionArg, sessionsDir = DEFAULT_SESSIONS_DIR) {
  if (!sessionArg) return null;
  const s = String(sessionArg);
  if (existsSync(s)) {
    let st;
    try {
      st = statSync(s);
    } catch {
      return null;
    }
    if (st.isDirectory()) {
      const v4 = join(s, 'session.v4.jsonl.zstd');
      if (existsSync(v4)) return v4;
      const v3 = join(s, 'session.v3.jsonl.zstd');
      if (existsSync(v3)) return v3;
      return null;
    }
    return s;
  }
  // Treat as a session id: match against the session directory name.
  const files = findSessionFiles(sessionsDir, {});
  const hit = files.find((f) => {
    const dir = basename(f.sessionDir);
    return dir === s || f.sessionDir === s || dir.endsWith(s) || f.sessionDir.includes(s);
  });
  return hit ? hit.filePath : null;
}

// ---------------------------------------------------------------------------
// record building + validation
// ---------------------------------------------------------------------------

/** Derive a grounded comprehension proxy (0-5) from a session's real closing text. */
export function deriveComprehension(turns) {
  const texts = turns
    .map((t) => (typeof t.finalText === 'string' ? t.finalText.trim() : ''))
    .filter((s) => s.length > 0);
  if (texts.length === 0) return null;
  const last = texts[texts.length - 1];
  const words = last.split(/\s+/).filter(Boolean).length;
  const sentences = last.split(/[.!?]+/).filter((s) => s.trim().length > 0).length;
  const byWords = Math.min(3, words / 60);   // ~180 words => 3
  const bySentences = Math.min(2, sentences / 2); // 4 sentences => 2
  return round(Math.min(5, byWords + bySentences), 1);
}

/**
 * Augment a joined `session` (from joiner.joinSession) into a consumable
 * `abharness.session.v1` run record. `comprehension` may be supplied directly
 * (pilot proxy) or derived from `score` for demystify tasks (live path).
 */
export function buildSessionRecord({
  session, task, arm, score, runId, suite, source = 'live-paired', passThreshold = DEFAULT_PASS_THRESHOLD,
  commit = null, pilot = false, comprehension,
}) {
  const taskDef = suite.tasks.find((t) => t.id === task) || null;
  const demystify = isDemystifyTask(taskDef);
  const comp = comprehension !== undefined
    ? comprehension
    : (demystify ? round((Number(score) || 0) * 5, 2) : null);
  const billed = Number(session.billed_usd);
  const raw = Number(session.raw_usd);
  const cost = (billed > 0 ? billed : (raw > 0 ? raw : 0));
  return {
    ...session,
    type: 'abharness.session.v1',
    task_id: task,
    arm,
    run_id: runId,
    source,
    pilot: !!pilot,
    pinned_commit: commit ?? null,
    score: score === undefined || score === null ? null : round(score, 3),
    comprehension: comp,
    clarification: (session.clarifications || 0) > 0,
    cost_usd: round(cost, 6),
    passed: score === undefined || score === null ? null : Number(score) >= passThreshold,
  };
}

/** Validate a built record for append. Returns {ok, errors}. */
export function validateRecord(record, suite) {
  const errors = [];
  if (!record || record.type !== 'abharness.session.v1') errors.push('record type must be abharness.session.v1');
  if (!record.task_id) errors.push('missing task_id');
  if (!ARMS.includes(normalizeArm(record.arm))) errors.push(`bad arm "${record.arm}"`);
  const ids = new Set(suite.tasks.map((t) => t.id));
  if (!ids.has(record.task_id)) errors.push(`unknown task_id "${record.task_id}"`);
  if (record.cost_usd !== null && record.cost_usd !== undefined && !Number.isFinite(record.cost_usd)) {
    errors.push('cost_usd must be finite');
  }
  if (record.session_id == null) errors.push('missing session_id');
  return { ok: errors.length === 0, errors };
}

export function appendJsonl(file, record) {
  mkdirSync(dirname(resolve(file)), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  return resolve(file);
}

// ---------------------------------------------------------------------------
// export-prompts / run-plan
// ---------------------------------------------------------------------------

/**
 * Emit ready-to-run prompt files + grading checklist + run-plan manifest.
 * Returns the run-plan (array of runs) and the list of written files.
 */
export function exportPrompts({ outDir, suite, commit, repoRoot }) {
  const dir = resolve(outDir);
  const promptsDir = join(dir, 'prompts');
  mkdirSync(promptsDir, { recursive: true });

  const written = [];
  const runs = [];

  const armHeader = (task, armId) => {
    const arm = suite.arms[armId];
    const taskPrompt = task.arms[armId].prompt;
    const runId = buildRunId({ suite, task: task.id, arm: armId, commit });
    const tdsTag = `/p/${runId}/`;
    return {
      runId,
      tdsTag,
      md: `# AbHarness Run — ${task.id} Arm ${armId}

- **run_id** : \`${runId}\`
- **task**   : ${task.id} — ${task.title} (${task.category})
- **arm**    : ${armId} — ${arm.name}
- **target repo** : \`${repoRoot}\`
- **pinned commit** : \`${commit ?? 'unpinned'}\`

## Correlation (set this before you run)
Route the model provider through the tds proxy with the project tag in the path
so \`joiner.js\` can correlate the session to tds stats by exact project match:

    provider base URL path prefix = \`${tdsTag}\`

(i.e. tds records this run as \`project = "${runId}"\`.)

## System overlay (arm ${armId})

${arm.system_overlay}

## Prompt overlay (arm ${armId})

${arm.prompt_overlay}

## Task prompt

${taskPrompt}

## Task description

${task.description}

## Grading rubric

- max_score: ${task.rubric.max_score}
- scoring: ${task.rubric.scoring}
${task.rubric.clarification_trigger ? `- clarification_trigger: ${task.rubric.clarification_trigger}` : ''}${task.rubric.comprehension ? `- comprehension: ${task.rubric.comprehension}` : ''}

## Score this session after it completes

    node cli.js score-session --session <path-or-id> --arm ${armId} --task ${task.id} --score 0.0-1.0 --out runs.jsonl
`,
    };
  };

  for (const task of suite.tasks) {
    for (const armId of ARMS) {
      const h = armHeader(task, armId);
      const file = join(promptsDir, `${task.id}-${armId}.md`);
      writeFileSync(file, h.md, 'utf8');
      written.push(file);
      runs.push({
        run_id: h.runId,
        task: task.id,
        arm: armId,
        category: task.category,
        title: task.title,
        prompt_file: `${task.id}-${armId}.md`,
        tds_project_tag: h.runId,
        tds_path_prefix: h.tdsTag,
        score_command: `node cli.js score-session --session <path-or-id> --arm ${armId} --task ${task.id} --score <0..1> --out runs.jsonl`,
      });
    }
  }

  // grading checklist
  let checklist = `# AbHarness Grading Checklist (${suite.suite})\n\n`;
  checklist += `Target repo: \`${repoRoot}\` · pinned commit: \`${commit ?? 'unpinned'}\`\n\n`;
  checklist += `For each (task, arm) run, score 0..1 against the rubric, then record it with\n\`score-session\`. Demystify tasks (T07–T09) also carry a 0–5 comprehension score.\n\n`;
  for (const task of suite.tasks) {
    checklist += `## ${task.id} — ${task.title}\n`;
    checklist += `- category: ${task.category}\n`;
    checklist += `- rubric: /${task.rubric.max_score} — ${task.rubric.scoring}\n`;
    if (task.rubric.comprehension) checklist += `- comprehension: ${task.rubric.comprehension}\n`;
    checklist += `- [ ] Arm A — \`${task.arms.A.prompt}\`\n`;
    checklist += `- [ ] Arm B — \`${task.arms.B.prompt}\`\n`;
    checklist += `- [ ] Arm C — \`${task.arms.C.prompt}\`\n\n`;
  }
  const checklistFile = join(dir, 'grading-checklist.md');
  writeFileSync(checklistFile, checklist, 'utf8');
  written.push(checklistFile);

  // run-plan manifest
  const manifest = {
    suite: suite.suite,
    version: suite.version,
    generated_at: new Date().toISOString(),
    target_repo: repoRoot,
    pinned_commit: commit ?? null,
    arm_count: ARMS.length,
    task_count: suite.tasks.length,
    total_runs: runs.length,
    arms: suite.arms,
    runs,
  };
  const manifestFile = join(dir, 'run-plan.json');
  writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  written.push(manifestFile);

  return { runs, manifest, written, promptsDir, dir };
}

// ---------------------------------------------------------------------------
// score-session
// ---------------------------------------------------------------------------

/**
 * Parse a real completed DSH session, join it with ~/.tds/stats, and append a
 * validated `abharness.session.v1` record to `out`.
 */
export async function scoreSession({
  sessionArg, arm, task, score, out, suite, commit,
  passThreshold = DEFAULT_PASS_THRESHOLD, statsDir = DEFAULT_STATS_DIR,
}) {
  const v = validateRunArgs({ arm, task, score, suite });
  if (!v.ok) return { ok: false, errors: v.errors };

  const path = resolveSessionPath(sessionArg);
  if (!path) return { ok: false, errors: [`session not found: "${sessionArg}"`] };

  let parsed;
  try {
    parsed = await parseSession(path);
  } catch (err) {
    return { ok: false, errors: [`session parse failed: ${err.message}`] };
  }
  if (!parsed.meta || !parsed.meta.session_id) {
    return { ok: false, errors: ['session has no session_id (unparseable transcript?)'] };
  }
  if (!parsed.turns.length) {
    return { ok: false, errors: ['session has no turns — nothing to score'] };
  }

  const tdsRecords = await loadTdsRecords({ statsDir });
  const runId = buildRunId({ suite, task: v.task, arm: v.arm, commit });
  const { session } = joinSession(parsed, tdsRecords, { projectTag: runId });

  const record = buildSessionRecord({
    session, task: v.task, arm: v.arm, score: v.score, runId, suite,
    source: 'live-paired', passThreshold, commit, pilot: false,
  });

  const valid = validateRecord(record, suite);
  if (!valid.ok) return { ok: false, errors: valid.errors };

  const outFile = appendJsonl(out, record);
  return { ok: true, record, session, runId, path, outFile, matched: session.matched_turns };
}

// ---------------------------------------------------------------------------
// pilot-replay
// ---------------------------------------------------------------------------

/**
 * Build a grounded empirical pilot from real historical sessions + tds stats.
 * Historical sessions are assigned to (task, arm) by observed billed cost rank
 * (expensive -> Arm A, mid -> Arm B, cheap -> Arm C) as a transparent proxy for
 * the verbose -> token-efficient hypothesis — NOT a controlled comparison.
 *
 * Writes `abharness.session.v1` rows (source = "historical-replay") to `out`,
 * then runs `node cli.js summarize <out>` and returns its result.
 */
export async function pilotReplay({
  out, suite, commit, maxSessions = 36,
  statsDir = DEFAULT_STATS_DIR, sessionsDir = DEFAULT_SESSIONS_DIR,
}) {
  const tdsRecords = await loadTdsRecords({ statsDir });
  const files = findSessionFiles(sessionsDir, {});

  const joined = [];
  for (const f of files) {
    let parsed;
    try {
      parsed = await parseSession(f.filePath);
    } catch {
      continue;
    }
    if (!parsed.meta || !parsed.meta.session_id || !parsed.turns.length) continue;
    const { session, turns } = joinSession(parsed, tdsRecords);
    if ((session.billed_usd || 0) <= 0 && (session.raw_usd || 0) <= 0) continue; // no cost signal
    joined.push({ session, turns, file: f });
  }

  joined.sort((a, b) => {
    const ca = a.session.billed_usd || a.session.raw_usd || 0;
    const cb = b.session.billed_usd || b.session.raw_usd || 0;
    return cb - ca;
  });

  const tasks = suite.tasks.map((t) => t.id);
  const taskCount = tasks.length;
  const n = Math.min(maxSessions, joined.length);

  // Assign by rank so every task gets A then B then C as sessions allow.
  const records = [];
  const assignments = [];
  for (let i = 0; i < n; i++) {
    const arm = ARMS[Math.floor(i / taskCount) % ARMS.length];
    const task = tasks[i % taskCount];
    if (!arm || !task) break;
    const { session, turns } = joined[i];
    const runId = buildRunId({ suite, task, arm, commit });
    const demystify = isDemystifyTask(suite.tasks.find((t) => t.id === task));
    const comprehension = demystify ? deriveComprehension(turns) : null;
    const record = buildSessionRecord({
      session, task, arm, score: null, runId, suite,
      source: 'historical-replay', passThreshold: DEFAULT_PASS_THRESHOLD,
      commit, pilot: true, comprehension,
    });
    records.push(record);
    assignments.push({
      rank: i, task, arm, session_id: session.session_id,
      billed_usd: record.cost_usd, matched_turns: session.matched_turns,
    });
  }

  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(out, records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''), 'utf8');

  const summarize = spawnSync(process.execPath, [CLI_PATH, 'summarize', out], {
    encoding: 'utf8',
    cwd: HARNESS_DIR,
    env: { ...process.env, NO_COLOR: '1' },
  });

  return {
    ok: summarize.status === 0,
    out,
    rows: records.length,
    assignments,
    labeled_as: 'historical-replay',
    summarize: {
      status: summarize.status,
      stdout: summarize.stdout,
      stderr: summarize.stderr,
    },
    zstd: locateZstd(),
  };
}
