/**
 * replay-v2 — zero-oracle multi-regime deterministic replay harness.
 *
 * Feeds a committed synthetic coding-agent session turn-by-turn through the
 * real v2 `Engine` (`engine.process(canonicalReq)`) using ONLY information
 * available at request time: the wall-clock timestamp (`receivedAtMs`), the
 * request payload, and prior simulated `UsageTelemetry` fed back through
 * `engine.observeUsage(usage, out.turnMeta)`. There is NO future-turn
 * lookahead anywhere in this file.
 *
 * Exact provider KV-cache simulation & bust accounting:
 *   - Both the unoptimized baseline (raw requests) and the v2 (engine-processed
 *     requests) sides simulate the provider's prefix cache with the SAME TTL
 *     and the SAME `(c, w)` pricing priors the `CacheModel` uses.
 *   - On a warm turn (`idleSec < ttlSec`) the exact longest-common-prefix
 *     (LCP) token overlap between the serialized prompt of turn `t` and
 *     turn `t-1` is computed (message-walked and counted with `partTokens`, so
 *     images are billed by the provider's image-token estimate). The exact
 *     provider invoice is `lcp * c + suffix * w`; the bust penalty is the extra
 *     `(w - c)` paid on the SURVIVING prefix tokens a warm rebase/drift
 *     invalidated — never on evicted tokens that were not sent. Any prefix
 *     mismatch on a warm turn where `out.rebaseTriggered === false` is counted
 *     as an unintended warm-turn prefix drift (must be 0).
 *
 * Honesty rule: thresholds are never lowered. If a metric misses a target the
 * fixture/profile is diagnosed and tuned — never the accounting.
 */
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CcrStore,
  Engine,
  estimateTokens,
  partTokens,
  resolveEngineConfig,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type CacheProfile,
  type ProviderKind,
  type UsageTelemetry,
  type WireProtocol,
} from "@token-disrespector/core";
import { buildBatchSession, buildFixtureSession, type FixtureSession, type FixtureTurn } from "./fixtures-v2.ts";

/** Nominal blended uncached-input price (USD/token) — matches the proxy's constant. */
const PRICE_PER_TOKEN = 3e-6; // ~$3 / 1M input tokens

/** Acceptance targets (committed; the test asserts exactly these). */
export const TARGETS = {
  shortTtlNetDollarReduction: 0.4,
  shortTtlBustPctOfGross: 0.05,
  persistentInputReduction: 0.25,
  persistentNetDollarReduction: 0.12,
  localPrefillReduction: 0.3,
} as const;

// ---------------------------------------------------------------------------
// Regimes
// ---------------------------------------------------------------------------

export interface Regime {
  readonly id: string;
  readonly name: string;
  readonly profile: CacheProfile;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly upstreamHost: string;
  readonly protocol: WireProtocol;
  /** Simulated provider KV-cache TTL (sec). Infinity ⇒ persistent. */
  readonly ttlSec: number;
  /** Cached-read price ratio (c) — matches cache-model.ts priors. */
  readonly c: number;
  /** Cache-write price ratio (w) — matches cache-model.ts priors. */
  readonly w: number;
  /** local-compute only: active-context ceiling. */
  readonly maxActiveTokens?: number;
}

const REGIMES: readonly Regime[] = [
  {
    id: "short-ttl-cloud/anthropic", name: "short-ttl-cloud",
    profile: "short-ttl-cloud", provider: "anthropic", model: "claude-sonnet-4-6",
    upstreamHost: "api.anthropic.com", protocol: "anthropic-messages",
    ttlSec: 300, c: 0.1, w: 1.25,
  },
  {
    id: "short-ttl-cloud/gemini", name: "short-ttl-cloud",
    profile: "short-ttl-cloud", provider: "gemini", model: "gemini-2.5-pro",
    upstreamHost: "generativelanguage.googleapis.com", protocol: "gemini-generate",
    ttlSec: 300, c: 0.05, w: 1.0,
  },
  {
    id: "short-ttl-cloud/openai", name: "short-ttl-cloud",
    profile: "short-ttl-cloud", provider: "openai", model: "gpt-5.1",
    upstreamHost: "api.openai.com", protocol: "openai-chat",
    ttlSec: 300, c: 0.1, w: 1.0,
  },
  {
    id: "persistent-cache/deepseek", name: "persistent-cache",
    profile: "persistent-cache", provider: "deepseek", model: "deepseek-chat",
    upstreamHost: "api.deepseek.com", protocol: "openai-chat",
    ttlSec: Infinity, c: 0.033, w: 1.0,
  },
  {
    id: "local-compute/qwen", name: "local-compute",
    profile: "local-compute", provider: "local", model: "qwen3-coder-30b",
    upstreamHost: "127.0.0.1:8000", protocol: "openai-chat",
    ttlSec: Infinity, c: 0.1, w: 1.0, maxActiveTokens: 28_000,
  },
];

// ---------------------------------------------------------------------------
// Prompt token accounting + exact LCP token overlap
//
// Token counts use the SAME `partTokens` the Engine uses, so an image is billed
// by the provider's image-token estimate (not as raw base64 text) and the
// harness totals agree with `out.tokensBefore/tokensAfter` exactly.
// ---------------------------------------------------------------------------

function partText(p: CanonicalPart): string {
  switch (p.kind) {
    case "text":
      return p.text;
    case "tool_result":
      return p.content + (p.attachments ? p.attachments.map(partText).join("\x1d") : "");
    case "tool_call":
      return p.name + "\x1f" + p.argumentsRaw;
    case "image":
      return "[img:" + (p.base64 ?? p.url ?? "") + "]";
    case "thinking":
      return p.text ?? "";
    case "raw":
      return JSON.stringify(p.rawWire);
  }
}

/** Byte-identity serialization of one message (used ONLY for prefix equality). */
function serializeMessage(m: CanonicalMessage): string {
  return m.role + "\x1e" + m.parts.map(partText).join("\x1d");
}

/** Provider token cost of one message (sum of `partTokens`, matching the Engine). */
function messageTokens(m: CanonicalMessage): number {
  let t = 0;
  for (const p of m.parts) t += partTokens(p);
  return t;
}

/** Provider token cost of the full prompt: system text + every message. */
function promptTokens(systemText: string, msgs: readonly CanonicalMessage[]): number {
  let t = estimateTokens(systemText);
  for (const m of msgs) t += messageTokens(m);
  return t;
}

/** Sum of `partTokens` over the leading byte-identical parts of two messages. */
function matchingPartTokens(a: CanonicalMessage, b: CanonicalMessage): number {
  if (a.role !== b.role) return 0;
  let t = 0;
  const n = Math.min(a.parts.length, b.parts.length);
  for (let i = 0; i < n; i++) {
    if (partText(a.parts[i]) !== partText(b.parts[i])) break;
    t += partTokens(a.parts[i]);
  }
  return t;
}

/**
 * Warm-turn LCP token overlap between two prompts: the (constant) system text
 * plus byte-identical leading messages, then byte-identical leading parts of
 * the first differing message. Tokens are counted with `partTokens`, never by
 * re-tokenizing a serialized base64 blob.
 */
function lcpTokens(systemText: string, cur: readonly CanonicalMessage[], prev: readonly CanonicalMessage[]): number {
  let t = estimateTokens(systemText);
  const n = Math.min(cur.length, prev.length);
  let i = 0;
  while (i < n && serializeMessage(cur[i]) === serializeMessage(prev[i])) {
    t += messageTokens(cur[i]);
    i++;
  }
  if (i < n) t += matchingPartTokens(cur[i], prev[i]);
  return t;
}

// ---------------------------------------------------------------------------
// Turn metrics + regime results
// ---------------------------------------------------------------------------

export interface TurnMetrics {
  readonly turn: number;
  readonly idleSec: number;
  readonly rawTokens: number;      // engine tokensBefore
  readonly v2Tokens: number;       // engine tokensAfter
  readonly activeContext: number;  // engine activeContextTokens
  readonly rebaseTriggered: boolean;
  readonly rebaseReason: string;
  readonly evictionCounts: Record<string, number>;
  readonly baseBilledEquiv: number;
  readonly baseBustEquiv: number;
  readonly v2BilledEquiv: number;
  readonly v2BustEquiv: number;
  readonly v2Drift: boolean;
  readonly falsePositiveColdBust: boolean;
}

export interface RegimeResult {
  readonly regime: Regime;
  readonly turns: TurnMetrics[];
  readonly rawInputTokens: number;
  readonly v2InputTokens: number;
  readonly inputReductionPct: number;
  readonly baselineUsd: number;
  readonly v2Usd: number;
  readonly grossSavingsUsd: number;
  readonly bustPenaltyUsd: number;
  readonly bustPctOfGross: number;
  readonly netReductionPct: number;
  readonly drifts: number;
  readonly falsePositiveColdBusts: number;
  readonly peakRawContext: number;
  readonly peakV2Context: number;
  readonly rebases: { total: number; cold: number; warm: number; cliff: number; ceiling: number; idle: number; other: number };
  readonly postRebaseMaxActiveContext: number | null;
  readonly maxActiveTokens: number;
  readonly ccStored: number;
}

export interface ReplayResult {
  readonly session: { id: string; turns: number };
  /** Turns in the local-compute batch session. */
  readonly batchTurns: number;
  readonly regimes: RegimeResult[];
}

function billTurn(
  total: number,
  prevTotal: number,
  newTailTokens: number,
  warm: boolean,
  regime: Regime,
  lcp: number
): { billedEquiv: number; bustEquiv: number; cacheRead: number; cacheWrite: number } {
  const { c, w } = regime;
  if (!warm) {
    return { billedEquiv: total * w, bustEquiv: 0, cacheRead: 0, cacheWrite: w > 1 ? total : 0 };
  }
  const suffix = Math.max(0, total - lcp);
  // Exact provider invoice: cached prefix at `c`, the rest at `w`. No extra
  // charge on top — every invalidated surviving token is ALREADY inside
  // `suffix` and ALREADY billed at `w`.
  const billedEquiv = lcp * c + suffix * w;
  // The bust penalty is the extra `(w - c)` paid on the SURVIVING prefix tokens
  // a warm rebase/drift invalidated (re-billed at `w` instead of `c`). Tokens
  // that were evicted and never sent are not part of the invoice, so they are
  // not charged.
  const sSurviving = Math.max(0, (total - newTailTokens) - lcp);
  const bustEquiv = lcp < prevTotal ? (w - c) * sSurviving : 0;
  return { billedEquiv, bustEquiv, cacheRead: lcp, cacheWrite: w > 1 ? suffix : 0 };
}

function buildRequest(
  session: FixtureSession,
  regime: Regime,
  messages: readonly CanonicalMessage[],
  receivedAtMs: number
): CanonicalRequest {
  return {
    protocol: regime.protocol,
    provider: regime.provider,
    model: regime.model,
    upstreamHost: regime.upstreamHost,
    stream: false,
    systemText: session.systemText,
    tools: session.tools.map((t) => ({ ...t })),
    messages: messages.map((m) => ({ ...m, parts: m.parts.slice() })),
    receivedAtMs,
  };
}

function isLocal(regime: Regime): boolean {
  return regime.profile === "local-compute";
}

async function runRegime(session: FixtureSession, regime: Regime, ccrDir: string): Promise<RegimeResult> {
  const config = resolveEngineConfig(
    {
      profile: regime.profile,
      ccr: { enabled: true, dir: ccrDir },
      ...(regime.maxActiveTokens !== undefined
        ? { local: { maxActiveTokens: regime.maxActiveTokens, idleRebaseSec: 0 } }
        : {}),
    },
    {}
  );
  const engine = new Engine(config);
  const turns: TurnMetrics[] = [];
  const BASE_MS = 1_733_011_200_000; // fixed epoch for determinism

  let clientMessages: CanonicalMessage[] = [];
  let elapsedSec = 0;
  let prevBaseMessages: readonly CanonicalMessage[] = [];
  let prevBaseTokens = 0;
  let prevV2Messages: readonly CanonicalMessage[] = [];
  let prevV2Tokens = 0;

  let ccStored = 0;

  for (let t = 0; t < session.turns.length; t++) {
    const turn: FixtureTurn = session.turns[t];
    elapsedSec += turn.idleSec;
    const receivedAtMs = BASE_MS + elapsedSec * 1000;
    clientMessages = clientMessages.concat(turn.appended);

    const req = buildRequest(session, regime, clientMessages, receivedAtMs);
    const rawMessages = clientMessages;
    const rawTokens = promptTokens(session.systemText, rawMessages);

    const out = await engine.process(req);
    ccStored += out.ccrStored;
    const v2Messages = out.request.messages;
    const v2Tokens = promptTokens(session.systemText, v2Messages);

    const warm = t > 0 && turn.idleSec < regime.ttlSec;
    const baseLcpTokens = warm ? lcpTokens(session.systemText, rawMessages, prevBaseMessages) : 0;
    const v2LcpTokens = warm ? lcpTokens(session.systemText, v2Messages, prevV2Messages) : 0;
    // Token cost of the newly appended messages (raw on baseline; the
    // birth-compressed tail on v2) — everything else in `total` is surviving
    // prefix that a warm rebase/drift may have invalidated.
    const baseNewTail = promptTokens("", turn.appended);
    const v2NewTail = promptTokens("", v2Messages.slice(v2Messages.length - turn.appended.length));

    const baseBill = billTurn(rawTokens, prevBaseTokens, baseNewTail, warm, regime, baseLcpTokens);
    const v2Bill = billTurn(v2Tokens, prevV2Tokens, v2NewTail, warm, regime, v2LcpTokens);

    // Unintended warm-turn prefix drift: the cache was hot, the engine did NOT
    // rebase, yet the forwarded prefix differs from the previous turn.
    const v2Drift = warm && !out.rebaseTriggered && v2LcpTokens < prevV2Tokens;
    // Idle-based false-positive cold bust: the engine treated the cache as cold
    // (cold-window rebase) while the simulated provider cache was actually warm.
    const falsePositiveColdBust = out.rebaseReason === "cold-window" && turn.idleSec < regime.ttlSec;

    turns.push({
      turn: t + 1,
      idleSec: turn.idleSec,
      rawTokens: out.tokensBefore,
      v2Tokens: out.tokensAfter,
      activeContext: out.activeContextTokens,
      rebaseTriggered: out.rebaseTriggered,
      rebaseReason: out.rebaseReason,
      evictionCounts: { ...out.evictionCounts },
      baseBilledEquiv: baseBill.billedEquiv,
      baseBustEquiv: baseBill.bustEquiv,
      v2BilledEquiv: v2Bill.billedEquiv,
      v2BustEquiv: v2Bill.bustEquiv,
      v2Drift,
      falsePositiveColdBust,
    });

    // Zero-oracle closed loop: feed back the SIMULATED upstream usage for this
    // turn (the ground-truth cache state the harness computed above).
    const usage: UsageTelemetry = {
      provider: regime.provider,
      model: regime.model,
      protocol: regime.protocol,
      inputTokens: v2Tokens,
      cacheReadTokens: v2Bill.cacheRead,
      cacheWriteTokens: v2Bill.cacheWrite,
      uncachedInputTokens: Math.max(0, v2Tokens - v2Bill.cacheRead),
      outputTokens: 180,
      ttftMs: isLocal(regime) ? 820 : 440,
      latencyMs: isLocal(regime) ? 2300 : 1800,
      estimatedInputTokens: v2Tokens,
      timestampMs: receivedAtMs,
    };
    engine.observeUsage(usage, out.turnMeta);

    prevBaseMessages = rawMessages;
    prevBaseTokens = rawTokens;
    prevV2Messages = v2Messages;
    prevV2Tokens = v2Tokens;
  }

  let rawInputTokens = 0;
  let v2InputTokens = 0;
  let baselineEquiv = 0;
  let v2Equiv = 0;
  let bustEquiv = 0;
  let baseBustEquiv = 0;
  let drifts = 0;
  let falsePositiveColdBusts = 0;
  let peakRawContext = 0;
  let peakV2Context = 0;
  const rebases = { total: 0, cold: 0, warm: 0, cliff: 0, ceiling: 0, idle: 0, other: 0 };
  let postRebaseMaxActiveContext = -1;
  let rebaseCount = 0;

  for (const tm of turns) {
    rawInputTokens += tm.rawTokens;
    v2InputTokens += tm.v2Tokens;
    baselineEquiv += tm.baseBilledEquiv;
    v2Equiv += tm.v2BilledEquiv;
    bustEquiv += tm.v2BustEquiv;
    baseBustEquiv += tm.baseBustEquiv;
    if (tm.v2Drift) drifts++;
    if (tm.falsePositiveColdBust) falsePositiveColdBusts++;
    if (tm.rawTokens > peakRawContext) peakRawContext = tm.rawTokens;
    if (tm.activeContext > peakV2Context) peakV2Context = tm.activeContext;
    if (tm.rebaseTriggered) {
      rebaseCount++;
      rebases.total++;
      switch (tm.rebaseReason) {
        case "cold-window": rebases.cold++; break;
        case "eq2-warm": rebases.warm++; break;
        case "context-cliff": rebases.cliff++; break;
        case "local-context-ceiling": rebases.ceiling++; break;
        case "local-idle": rebases.idle++; break;
        default: rebases.other++; break;
      }
      if (tm.activeContext > postRebaseMaxActiveContext) postRebaseMaxActiveContext = tm.activeContext;
    }
  }

  const inputReductionPct = rawInputTokens > 0 ? (rawInputTokens - v2InputTokens) / rawInputTokens : 0;
  const baselineUsd = baselineEquiv * PRICE_PER_TOKEN;
  const v2Usd = v2Equiv * PRICE_PER_TOKEN;
  const bustPenaltyUsd = bustEquiv * PRICE_PER_TOKEN;
  // net savings = gross savings − bust penalty, so gross = net + bust.
  const grossSavingsUsd = (baselineUsd - v2Usd) + bustPenaltyUsd;
  const bustPctOfGross = grossSavingsUsd > 0 ? bustPenaltyUsd / grossSavingsUsd : bustPenaltyUsd > 0 ? Infinity : 0;
  const netReductionPct = baselineUsd > 0 ? (baselineUsd - v2Usd) / baselineUsd : 0;

  return {
    regime,
    turns,
    rawInputTokens,
    v2InputTokens,
    inputReductionPct,
    baselineUsd,
    v2Usd,
    grossSavingsUsd,
    bustPenaltyUsd,
    bustPctOfGross,
    netReductionPct,
    drifts,
    falsePositiveColdBusts,
    peakRawContext,
    peakV2Context,
    rebases,
    postRebaseMaxActiveContext: rebaseCount > 0 ? postRebaseMaxActiveContext : null,
    maxActiveTokens: regime.maxActiveTokens ?? 0,
    ccStored,
  };
}

// ---------------------------------------------------------------------------
// Top-level run
// ---------------------------------------------------------------------------

export async function runReplay(options: { ccrDir?: string; trace?: string; session?: FixtureSession } = {}): Promise<ReplayResult> {
  const human = options.session ?? buildFixtureSession();
  const batch = options.session ?? buildBatchSession();
  const ownDir = options.ccrDir ?? mkdtempSync(join(tmpdir(), "tds-replay-"));
  const results: RegimeResult[] = [];
  try {
    for (const regime of REGIMES) {
      const dir = join(ownDir, regime.id.replace(/[^a-z0-9-]/g, ""));
      const session = regime.profile === "local-compute" ? batch : human;
      results.push(await runRegime(session, regime, dir));
    }
  } finally {
    if (!options.ccrDir) {
      await rm(ownDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  const local = results.find((r) => r.regime.profile === "local-compute");
  return {
    session: { id: human.id, turns: human.turns.length },
    regimes: results,
    batchTurns: local ? local.turns.length : 0,
  };
}

// ---------------------------------------------------------------------------
// Acceptance evaluation
// ---------------------------------------------------------------------------

export interface Acceptance {
  readonly id: string;
  readonly label: string;
  readonly pass: boolean;
  readonly actual: number;
  readonly target: number;
  readonly detail: string;
}

export function evaluateAcceptance(result: ReplayResult): Acceptance[] {
  const out: Acceptance[] = [];
  const shortTtl = result.regimes.filter((r) => r.regime.name === "short-ttl-cloud");
  const persistent = result.regimes.filter((r) => r.regime.name === "persistent-cache");
  const local = result.regimes.filter((r) => r.regime.name === "local-compute");

  for (const r of shortTtl) {
    const pct = (x: number): string => (x * 100).toFixed(1) + "%";
    out.push({ id: `${r.regime.id}:net`, label: `net $ reduction`, pass: r.netReductionPct >= TARGETS.shortTtlNetDollarReduction, actual: r.netReductionPct, target: TARGETS.shortTtlNetDollarReduction, detail: `${pct(r.netReductionPct)} (baseline $${r.baselineUsd.toFixed(2)} → $${r.v2Usd.toFixed(2)})` });
    out.push({ id: `${r.regime.id}:bust`, label: `bust % of gross`, pass: r.bustPctOfGross < TARGETS.shortTtlBustPctOfGross, actual: r.bustPctOfGross, target: TARGETS.shortTtlBustPctOfGross, detail: `${pct(r.bustPctOfGross)} ($${r.bustPenaltyUsd.toFixed(3)} of $${r.grossSavingsUsd.toFixed(2)})` });
    out.push({ id: `${r.regime.id}:drift`, label: `warm-turn drifts`, pass: r.drifts === 0, actual: r.drifts, target: 0, detail: `${r.drifts}` });
  }

  for (const r of persistent) {
    out.push({ id: `${r.regime.id}:idle-bust`, label: `idle false-positive busts`, pass: r.falsePositiveColdBusts === 0, actual: r.falsePositiveColdBusts, target: 0, detail: `${r.falsePositiveColdBusts}` });
    out.push({ id: `${r.regime.id}:net`, label: `net $ reduction`, pass: r.netReductionPct >= TARGETS.persistentNetDollarReduction, actual: r.netReductionPct, target: TARGETS.persistentNetDollarReduction, detail: `${(r.netReductionPct * 100).toFixed(1)}%` });
    out.push({ id: `${r.regime.id}:input`, label: `input token reduction`, pass: r.inputReductionPct >= TARGETS.persistentInputReduction, actual: r.inputReductionPct, target: TARGETS.persistentInputReduction, detail: `${(r.inputReductionPct * 100).toFixed(1)}%` });
  }

  for (const r of local) {
    const postRebaseOk = r.postRebaseMaxActiveContext === null || r.postRebaseMaxActiveContext <= r.maxActiveTokens;
    out.push({ id: `${r.regime.id}:ceiling`, label: `post-rebase context ≤ ${r.maxActiveTokens}`, pass: postRebaseOk, actual: r.postRebaseMaxActiveContext ?? 0, target: r.maxActiveTokens, detail: `${r.postRebaseMaxActiveContext ?? "n/a"} ≤ ${r.maxActiveTokens}` });
    out.push({ id: `${r.regime.id}:prefill`, label: `prefill token reduction`, pass: r.inputReductionPct >= TARGETS.localPrefillReduction, actual: r.inputReductionPct, target: TARGETS.localPrefillReduction, detail: `${(r.inputReductionPct * 100).toFixed(1)}%` });
    out.push({ id: `${r.regime.id}:kv`, label: `KV drift between ceiling rebases`, pass: r.drifts === 0, actual: r.drifts, target: 0, detail: `${r.drifts}` });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Trace input (optional --trace <path>): local .jsonl / .jsonl.zst / .zstd
// ---------------------------------------------------------------------------

const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const;

/**
 * Decompress a (possibly multi-frame) zstd stream with zero external deps.
 *
 * Real DSH `session.v4.jsonl.zstd` files are concatenated multi-frame zstd
 * streams. A bare `zstdDecompressSync(buf)` decodes only the FIRST frame, so
 * we split the buffer on every zstd magic-byte sequence
 * `0x28 0xb5 0x2f 0xfd` and decode each frame separately, then concatenate.
 */
async function decompressZstd(raw: Uint8Array): Promise<Buffer> {
  const zlib = await import("node:zlib");
  const sync = (zlib as { zstdDecompressSync?: (b: Uint8Array) => Buffer }).zstdDecompressSync;
  if (typeof sync === "function") {
    const buf = Buffer.from(raw);
    const chunks: Buffer[] = [];
    let start = -1;
    for (let i = 0; i + 4 <= buf.length; i++) {
      if (buf[i] === ZSTD_MAGIC[0] && buf[i + 1] === ZSTD_MAGIC[1] && buf[i + 2] === ZSTD_MAGIC[2] && buf[i + 3] === ZSTD_MAGIC[3]) {
        if (start >= 0) chunks.push(sync(buf.subarray(start, i)));
        start = i;
      }
    }
    if (start >= 0) chunks.push(sync(buf.subarray(start)));
    return Buffer.concat(chunks);
  }
  const { spawnSync } = await import("node:child_process");
  const r = spawnSync("zstd", ["-dc"], { input: Buffer.from(raw), maxBuffer: 512 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r.stdout;
}

/** Extract a stable millisecond timestamp from a DSH event, else 0. */
function eventTs(rec: Record<string, unknown>): number {
  const t = rec.time;
  if (typeof t === "number" && Number.isFinite(t)) return t;
  if (typeof t === "string") {
    const p = Date.parse(t);
    if (Number.isFinite(p)) return p;
    const n = Number(t);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

/** Join the text (and reasoning) of a DSH content part array. */
function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const p of content) {
    const o = (p ?? {}) as Record<string, unknown>;
    if ((o.type === "text" || o.type === "reasoning") && typeof o.text === "string") out.push(o.text);
  }
  return out.join("\n");
}

/** Best-effort text extraction from a DSH event `data` object. */
function eventText(data: unknown): string {
  if (typeof data === "string") return data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const o = data as Record<string, unknown>;
  if (typeof o.text === "string") return o.text;
  if (typeof o.content === "string") return o.content;
  if (Array.isArray(o.content)) return textFromContent(o.content);
  const msg = o.message;
  if (msg && typeof msg === "object" && !Array.isArray(msg)) {
    const m = msg as Record<string, unknown>;
    if (typeof m.text === "string") return m.text;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) return textFromContent(m.content);
  }
  return "";
}

/** Map one DSH v4 event to the message(s) it appends to the client history. */
function dshEventMessages(rec: Record<string, unknown>, index: number): CanonicalMessage[] {
  const type = typeof rec.type === "string" ? rec.type : "";
  const data = rec.data;
  const d = (data && typeof data === "object" && !Array.isArray(data) ? data : {}) as Record<string, unknown>;
  switch (type) {
    case "user/message": {
      const t = eventText(data);
      if (!t) return [];
      return [{ index, role: "user", parts: [{ kind: "text", text: t }] }];
    }
    case "assistant/message": {
      const t = eventText(data);
      if (!t) return [];
      return [{ index, role: "assistant", parts: [{ kind: "text", text: t }] }];
    }
    case "tool/call": {
      const name = typeof d.name === "string" ? d.name : "";
      const callId = typeof d.callId === "string" ? d.callId : name;
      const argsRaw = typeof d.arguments === "string" ? d.arguments : "{}";
      let argumentsObj: Record<string, unknown> | undefined;
      try {
        const parsed = JSON.parse(argsRaw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) argumentsObj = parsed as Record<string, unknown>;
      } catch {
        /* not JSON */
      }
      return [{ index, role: "assistant", parts: [{ kind: "tool_call", id: callId, name, argumentsObj, argumentsRaw: argsRaw }] }];
    }
    case "tool/result": {
      const msg = (d.message && typeof d.message === "object" && !Array.isArray(d.message) ? d.message : {}) as Record<string, unknown>;
      const toolCallId = typeof msg.toolCallId === "string" ? msg.toolCallId : "";
      const content = textFromContent(msg.content);
      const isError = msg.isError === true;
      return [{ index, role: "tool", parts: [{ kind: "tool_result", toolCallId, content, isError }] }];
    }
    default:
      return [];
  }
}

/** Best-effort read of a local DSH session trace into a FixtureSession. */
export async function readTrace(path: string): Promise<FixtureSession> {
  const { readFile } = await import("node:fs/promises");
  let raw: Buffer = await readFile(path);
  if (path.endsWith(".zst") || path.endsWith(".zstd")) raw = await decompressZstd(raw);

  const turns: FixtureTurn[] = [];
  let idx = 0;
  let systemText = "";
  let buffer: CanonicalMessage[] = [];
  let lastTurnTs = 0;
  let hasFlushed = false;

  // Flush the buffered messages as ONE turn. `ts` is the timestamp of the
  // `assistant/message` that starts the next LLM step, so the idle gap is the
  // real inter-step pause (human think-time between steps, not the ~0.002 s
  // metadata gaps).
  const flush = (ts: number): void => {
    if (buffer.length === 0) return;
    const idleSec = hasFlushed && ts > lastTurnTs ? (ts - lastTurnTs) / 1000 : 0;
    turns.push({ idleSec, appended: buffer });
    buffer = [];
    lastTurnTs = ts;
    hasFlushed = true;
  };

  for (const line of raw.toString("utf8").split("\n")) {
    if (!line.trim()) continue;
    let rec: Record<string, unknown>;
    try {
      rec = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error(`trace line is not valid JSON: ${line.slice(0, 80)}…`);
    }
    const type = typeof rec.type === "string" ? rec.type : "";

    // --- DSH v4 event stream: one replay turn per real LLM step -------------
    if (type === "system/message") {
      systemText += (systemText ? "\n" : "") + eventText(rec.data);
      continue;
    }
    if (type === "assistant/message") {
      // The assistant/message marks the START of a new LLM step. The buffered
      // messages are exactly the conversation state that was sent to the model
      // on this step — flush them as one turn, then buffer the response for the
      // next step.
      flush(eventTs(rec));
      for (const m of dshEventMessages(rec, idx)) {
        buffer.push(m);
        idx++;
      }
      continue;
    }
    if (type === "user/message" || type === "tool/call" || type === "tool/result") {
      for (const m of dshEventMessages(rec, idx)) {
        buffer.push(m);
        idx++;
      }
      continue;
    }
    if (type.includes("/")) continue; // turn/start, step/start, permission/… — metadata

    // --- Generic .jsonl: each line is a request with `messages` (chat style).
    const wire = (Array.isArray(rec.messages) ? rec : (rec.request as Record<string, unknown> | undefined) ?? {}) as Record<string, unknown>;
    const messages = wire.messages;
    if (!Array.isArray(messages)) continue;
    const ts = eventTs(rec);
    const idleSec = ts && lastTurnTs ? Math.max(0, (ts - lastTurnTs) / 1000) : 0;
    if (ts) lastTurnTs = ts;
    const appended: CanonicalMessage[] = messages.map((m, i) => {
      const o = (m ?? {}) as Record<string, unknown>;
      const role = o.role === "assistant" || o.role === "system" || o.role === "developer" || o.role === "tool" ? o.role : "user";
      const content = o.content;
      const parts: CanonicalPart[] = [];
      if (typeof content === "string") parts.push({ kind: "text", text: content });
      else if (Array.isArray(content)) {
        for (const c of content) {
          const p = (c ?? {}) as Record<string, unknown>;
          if (p.type === "text" && typeof p.text === "string") parts.push({ kind: "text", text: p.text });
        }
      }
      if (role === "tool") parts.push({ kind: "tool_result", toolCallId: String(o.tool_call_id ?? ""), content: typeof content === "string" ? content : "", isError: false });
      return { index: i, role: role as CanonicalMessage["role"], parts: parts.length ? parts : [{ kind: "text", text: typeof content === "string" ? content : "" }] };
    });
    if (appended.length) turns.push({ idleSec, appended });
  }

  // Trailing buffered messages (the last step's tail, when the stream ends
  // without a following assistant/message).
  flush(lastTurnTs);

  if (turns.length === 0) throw new Error(`trace contained no recognizable turns: ${path}`);
  return { id: "trace", name: "local trace", systemText, tools: [], turns };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function fmtPct(f: number): string {
  return (f * 100).toFixed(1) + "%";
}

function fmtUsd(f: number): string {
  return f >= 0.01 ? `$${f.toFixed(2)}` : `$${f.toFixed(4)}`;
}

function renderTable(result: ReplayResult): string {
  const lines: string[] = [];
  lines.push(`replay-v2 · human-paced "${result.session.id}" · ${result.session.turns} turns · local batch ${result.batchTurns} turns (deterministic, zero-oracle)`);
  lines.push("");
  const hdr = "regime                         raw→v2 tok      input↓   base $ → v2 $      net↓    bust    drifts  rebases";
  lines.push(hdr);
  lines.push("-".repeat(hdr.length));
  for (const r of result.regimes) {
    const name = r.regime.id.padEnd(30);
    const tok = `${r.rawInputTokens.toLocaleString("en-US")}→${r.v2InputTokens.toLocaleString("en-US")}`.padEnd(17);
    const inputPct = fmtPct(r.inputReductionPct).padStart(8);
    const dollars = `${fmtUsd(r.baselineUsd)}→${fmtUsd(r.v2Usd)}`.padEnd(17);
    const netPct = fmtPct(r.netReductionPct).padStart(7);
    const bust = fmtPct(r.bustPctOfGross).padStart(7);
    const drifts = String(r.drifts).padStart(7);
    const rebases = `${r.rebases.total}(${r.rebases.cold}c/${r.rebases.warm}w/${r.rebases.cliff}cl/${r.rebases.ceiling}x)`;
    lines.push(`${name}${tok}${inputPct}  ${dollars}${netPct}${bust}${drifts}  ${rebases}`);
  }
  lines.push("");
  lines.push("acceptance:");
  for (const a of evaluateAcceptance(result)) {
    lines.push(`  ${a.pass ? "PASS" : "FAIL"}  ${a.id.padEnd(42)} ${a.label.padEnd(28)} ${a.detail}`);
  }
  return lines.join("\n");
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  let trace: string | undefined;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--trace") trace = args[++i];
    else if (args[i] === "--json") json = true;
    else {
      console.error(`unknown arg: ${args[i]}`);
      return 2;
    }
  }
  // Only pass a session override for a real --trace replay; otherwise
  // runReplay() must build the human AND batch fixtures independently
  // (local-compute uses the batch session, not the human one).
  const result = trace ? await runReplay({ session: await readTrace(trace) }) : await runReplay();
  if (json) {
    console.log(JSON.stringify({ ...result, acceptance: evaluateAcceptance(result) }, (_k, v) => (typeof v === "number" && !Number.isFinite(v) ? (v < 0 ? "-Infinity" : "Infinity") : v), 2));
  } else {
    console.log(renderTable(result));
  }
  return evaluateAcceptance(result).every((a) => a.pass) ? 0 : 1;
}

const isDirect = (): boolean => process.argv[1]?.endsWith("replay-v2.ts") === true;
if (isDirect()) {
  void main().then(
    (code) => process.exit(code),
    (e) => {
      console.error(String((e as Error)?.stack ?? e));
      process.exit(1);
    }
  );
}
