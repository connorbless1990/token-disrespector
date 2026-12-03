// dsh-parser.js — parse DeepSeek Harness session transcripts.
//
// Session files live at ~/.dsh/sessions/<project>/<session>/session.v4.jsonl.zstd
// (older sessions may only have session.v3.jsonl.zstd). They are zstd-compressed
// JSONL. Each line is one event:
//
//   {"type":"session","version":4,"id":"...","createdAt":1791952193995,
//    "cwd":"/Users/akshaysingh/Dev","parentSession":"...","origin":"subagent",
//    "delegationDepth":1,"agentPreset":"cordis"}
//   {"type":"turn/start","seq":4,"time":1791952194039,"data":{"turn":1}}
//   {"type":"assistant/message","seq":16,"time":...,"data":{"turn":1,"step":1,
//     "message":{"role":"assistant","content":[{"type":"reasoning","text":"..."},
//       {"type":"text","text":"..."},{"type":"tool-call","id":"...","name":"bash",
//       "arguments":"{...}"}],
//     "source":{"kind":"model","provider":"incoai","model":"..."},
//     "usage":{"inputTokens":543,"outputTokens":136,"totalTokens":14087,
//              "cacheReadTokens":13408}}}}
//   {"type":"tool/call","seq":17,"time":...,"data":{"turn":1,"step":1,
//     "callId":"...","name":"bash","arguments":"{...}"}}
//   {"type":"turn/end","seq":40,"time":...,"data":{"turn":1,"reason":{"kind":"completed"}}}
//
// `time` is epoch milliseconds. `data.turn` is the 1-based turn index.
//
// This module uses the `zstd` CLI when available and degrades gracefully (returns a
// clear error, does not crash) when it is absent.

import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

export const DEFAULT_SESSIONS_DIR = join(homedir(), '.dsh', 'sessions');

/** Action tools used by the clarification heuristic (assistant asks instead of acting). */
export const ACTION_TOOLS = new Set(['edit', 'write', 'subagent', 'subagent_fork', 'search', 'bash']);

/** Locate the zstd CLI binary, or return null when unavailable. */
export function locateZstd() {
  const candidates = [];
  if (process.env.ZSTD) candidates.push(process.env.ZSTD);
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const d of pathDirs) candidates.push(join(d, 'zstd'));
  candidates.push('/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd', '/bin/zstd');
  for (const c of candidates) {
    if (c && existsSync(c)) return c;
  }
  return null;
}

/**
 * Recursively locate session transcript files.
 * Returns [{projectDir, sessionDir, filePath, version, mtimeMs, size}] sorted by mtime desc.
 * Prefers session.v4.jsonl.zstd and falls back to session.v3.jsonl.zstd.
 */
export function findSessionFiles(sessionsDir = DEFAULT_SESSIONS_DIR, { sinceMs = 0, limit = Infinity } = {}) {
  if (!existsSync(sessionsDir)) return [];
  const hits = [];
  walk(sessionsDir, 0);
  function walk(dir, depth) {
    if (depth > 4) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.name === 'session.v4.jsonl.zstd' || e.name === 'session.v3.jsonl.zstd') {
        try {
          const st = statSync(full);
          hits.push({
            projectDir: dirname(dirname(full)),
            sessionDir: dirname(full),
            filePath: full,
            version: e.name.includes('.v4.') ? 4 : 3,
            mtimeMs: st.mtimeMs,
            size: st.size,
          });
        } catch {
          /* ignore unreadable file */
        }
      }
    }
  }
  // Keep only the best (v4 over v3) file per session directory.
  const bySession = new Map();
  for (const h of hits) {
    const prev = bySession.get(h.sessionDir);
    if (!prev || h.version > prev.version) bySession.set(h.sessionDir, h);
  }
  const out = [...bySession.values()].filter((h) => !sinceMs || h.mtimeMs >= sinceMs);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return limit === Infinity ? out : out.slice(0, limit);
}

/** Async generator yielding decompressed lines from a zstd file. Throws if zstd is missing. */
export async function* decompressLines(filePath) {
  const zstd = locateZstd();
  if (!zstd) {
    throw new Error('zstd CLI not found; install `brew install zstd` or set ZSTD=/path/to/zstd');
  }
  const child = spawn(zstd, ['-dc', filePath], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  const rl = createInterface({ input: child.stdout });
  for await (const line of rl) {
    yield line;
  }
  const code = await new Promise((resolve) => child.on('close', resolve));
  if (code !== 0 && code !== null) {
    throw new Error(`zstd -dc exited ${code}: ${stderr.trim()}`);
  }
}

/** Estimate token count from raw text at ~4 chars/token (a clearly-labeled heuristic). */
export function estimateReasoningTokens(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  return Math.max(1, Math.ceil(text.length / 4));
}

/** Extract plain text from an assistant message's `content` blocks of a given type. */
function textOf(content, type) {
  if (!Array.isArray(content)) return '';
  let out = '';
  for (const b of content) {
    if (b && b.type === type && typeof b.text === 'string') out += b.text;
  }
  return out;
}

/** Extract tool-call names from an assistant message content (fallback to tool/call events). */
function toolCallsOf(content) {
  if (!Array.isArray(content)) return [];
  const names = [];
  for (const b of content) {
    if (b && b.type === 'tool-call' && b.name) names.push(b.name);
  }
  return names;
}

/**
 * Given the ordered events of one turn, produce a normalized turn record.
 */
export function buildTurn(turnIndex, events) {
  const turnStart = events.find((e) => e.type === 'turn/start');
  const turnEnd = events.find((e) => e.type === 'turn/end');
  const times = events.map((e) => e.time).filter((t) => typeof t === 'number');

  const ts_start = turnStart && typeof turnStart.time === 'number' ? turnStart.time : (times[0] ?? null);
  const ts_end = turnEnd && typeof turnEnd.time === 'number' ? turnEnd.time : (times[times.length - 1] ?? null);

  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let requests = 0;
  let reasoningText = '';
  let provider = null;
  let model = null;
  const toolCalls = [];
  let finalAssistantText = null;

  for (const e of events) {
    if (e.type === 'request/context' && e.data) {
      provider = provider ?? e.data.provider ?? null;
      model = model ?? e.data.model ?? null;
    }
    if (e.type === 'assistant/message') {
      const msg = e.data && e.data.message ? e.data.message : (e.data ?? {});
      const src = msg.source || {};
      provider = provider ?? src.provider ?? null;
      model = model ?? src.model ?? null;
      // v4 transcripts carry usage at data.usage; older ones at data.message.usage.
      const u = (e.data && e.data.usage) || msg.usage || {};
      if (u && (typeof u.inputTokens === 'number' || typeof u.outputTokens === 'number')) {
        inputTokens += u.inputTokens || 0;
        outputTokens += u.outputTokens || 0;
        cacheReadTokens += u.cacheReadTokens || 0;
        cacheWriteTokens += u.cacheWriteTokens || 0;
        requests += 1;
      }
      const reasoning = textOf(msg.content, 'reasoning');
      reasoningText += reasoning;
      for (const n of toolCallsOf(msg.content)) toolCalls.push(n);
      const visible = textOf(msg.content, 'text');
      if (visible.trim().length > 0) finalAssistantText = visible;
    }
    if (e.type === 'tool/call' && e.data && e.data.name) {
      toolCalls.push(e.data.name);
    }
  }

  const hasActionTool = toolCalls.some((n) => ACTION_TOOLS.has(n));
  const endsWithQuestion = typeof finalAssistantText === 'string'
    && finalAssistantText.trim().endsWith('?');
  const clarification = endsWithQuestion && !hasActionTool;

  return {
    turn_index: turnIndex,
    ts_start,
    ts_start_iso: ts_start ? new Date(ts_start).toISOString() : null,
    ts_end,
    ts_end_iso: ts_end ? new Date(ts_end).toISOString() : null,
    idle_gap_sec: null, // filled in after turns are sorted
    provider,
    model,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      requests,
    },
    reasoning_tokens_est: estimateReasoningTokens(reasoningText),
    tool_calls: [...new Set(toolCalls)],
    tool_call_count: toolCalls.length,
    hasActionTool,
    clarification,
    finalText: finalAssistantText ? finalAssistantText.trim().slice(0, 200) : null,
  };
}

/**
 * Fill `idle_gap_sec` on sorted turns (seconds from the previous turn's end to
 * this turn's start). Mutates and returns the array.
 */
export function computeIdleGaps(turns) {
  for (let i = 1; i < turns.length; i++) {
    const prevEnd = turns[i - 1].ts_end;
    const curStart = turns[i].ts_start;
    turns[i].idle_gap_sec = (prevEnd !== null && curStart !== null)
      ? Math.max(0, (curStart - prevEnd) / 1000)
      : null;
  }
  return turns;
}

/**
 * Parse a full session transcript into {meta, turns}.
 * Returns {meta, turns} where turns is sorted by turn_index with idle_gap_sec filled.
 */
export async function parseSession(filePath) {
  const events = [];
  let meta = null;
  for await (const line of decompressLines(filePath)) {
    if (!line || !line.trim()) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'session' && !meta) {
      meta = {
        session_id: ev.id ?? basename(dirname(filePath)),
        version: ev.version ?? null,
        cwd: ev.cwd ?? null,
        agentPreset: ev.agentPreset ?? null,
        origin: ev.origin ?? null,
        delegationDepth: ev.delegationDepth ?? null,
        createdAt: ev.createdAt ?? null,
        createdAtIso: ev.createdAt ? new Date(ev.createdAt).toISOString() : null,
        filePath,
      };
    }
    events.push(ev);
  }

  // Group events by turn number.
  const byTurn = new Map();
  for (const ev of events) {
    const tn = ev.data && typeof ev.data.turn === 'number' ? ev.data.turn : null;
    if (tn === null) continue;
    if (!byTurn.has(tn)) byTurn.set(tn, []);
    byTurn.get(tn).push(ev);
  }

  const turns = [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([tn, evs]) => buildTurn(tn, evs));

  computeIdleGaps(turns);

  return { meta, turns };
}

/** Convenience: parse several session files in sequence. */
export async function parseSessions(files) {
  const out = [];
  for (const f of files) {
    try {
      const parsed = await parseSession(typeof f === 'string' ? f : f.filePath);
      out.push(parsed);
    } catch (err) {
      out.push({ meta: { session_id: basename(dirname(typeof f === 'string' ? f : f.filePath)), filePath: typeof f === 'string' ? f : f.filePath }, turns: [], error: err.message });
    }
  }
  return out;
}
