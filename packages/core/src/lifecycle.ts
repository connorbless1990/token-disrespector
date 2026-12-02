/**
 * Two-Phase Lifecycle Engine (Phase A Birth v2 + Phase B Atomic Epoch Rebase).
 *
 * Maintains an LRU session registry keyed by `deriveSessionKey`, reconciles
 * each incoming `CanonicalRequest` against the previous turn's client
 * fingerprints, and either replays the frozen epoch byte-identically (I2) or
 * performs ONE atomic 5-class rebase gated by the closed-loop `CacheModel`
 * (I11). All five eviction classes fire together in a single epoch transition,
 * never staggered across warm turns.
 */
import { CcrStore } from "./ccr.ts";
import { BirthPipeline } from "./birth.ts";
import { CacheModel, eq2Gate, type RebasePlan, type TurnMeta } from "./cache-model.ts";
import { estimateImageTokens, estimateTokens } from "./estimate.ts";
import { detectAnyWrapper } from "./unwrap.ts";
import {
  deriveSessionKey,
  fingerprintMessage,
  type CacheProfile,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type EvictionCounts,
  type ImagePart,
  type ProviderKind,
  type RebaseReason,
  type TextPart,
  type ToolCallPart,
  type ToolDefinition,
  type ToolResultPart,
} from "./ir.ts";
import type { ResolvedEngineConfig, TransformRecord } from "./types.ts";

const SESSION_LRU_CAPACITY = 64;
const PH = "0".repeat(12); // placeholder 12-hex for length-preserving stubs

const READ_TOOLS = new Set(["read", "view", "view_file", "read_file", "open_file", "cat", "sed", "get_file_content", "read_lints"]);
const MUTATE_TOOLS = new Set(["write", "edit", "multi_edit", "apply_patch", "replace", "create_file", "notebook_edit"]);
const FOLDABLE_TOOLS = new Set(["bash", "shell", "write", "create_file", "edit", "replace", "apply_patch", "todo_write", "notebook_edit"]);

export interface PartRef {
  readonly messageIndex: number;
  readonly partIndex: number;
  readonly turnBorn: number;
}

export interface SessionEpochState {
  readonly sessionKey: string;
  epochId: number;
  turnCount: number; // 1-indexed turns processed
  lastRequestAtMs: number;
  lastModel: string;
  prevIncomingFingerprints: string[];
  frozenMessages: CanonicalMessage[];
  messageBornTurn: number[];
  lastReadByPath: Map<string, PartRef>;
  mutatedPaths: Map<string, number>;
  lastReminderByKey: Map<string, { partRef: PartRef; body: string }>;
  anthropicBreakpointIndex?: number;
  everMutated: boolean;
  /** Turn number (1-indexed) of the last eq2-warm rebase; -Infinity = never. */
  lastWarmRebaseTurn: number;
  /** Turn number (1-indexed) of the last local-context-ceiling rebase; -Infinity = never. */
  lastCeilingRebaseTurn: number;
  /** Turn number (1-indexed) of the last context-cliff rebase; -Infinity = never. */
  lastCliffRebaseTurn: number;
}

export interface LifecycleOutput {
  request: CanonicalRequest;
  mutated: boolean;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  replaced: number;
  ccrStored: number;
  transforms: TransformRecord[];
  rebaseReason: RebaseReason;
  rebaseTriggered: boolean;
  rebaseReclaimed: number;
  evictionCounts: EvictionCounts;
  activeContextTokens: number;
  turnMeta: TurnMeta;
  epochId: number;
  profile: CacheProfile;
}

const emptyCounts = (): EvictionCounts => ({ staleImages: 0, supersededReads: 0, foldedToolArgs: 0, agedObservations: 0, duplicateReminders: 0 });

function clonePart(p: CanonicalPart): CanonicalPart {
  const base = { ...p } as CanonicalPart;
  if (base.kind === "tool_result" && (base as ToolResultPart).attachments) {
    (base as ToolResultPart).attachments = (base as ToolResultPart).attachments!.map(clonePart);
  }
  return base;
}

function cloneMessage(m: CanonicalMessage): CanonicalMessage {
  return { ...m, parts: m.parts.map(clonePart), opaque: m.opaque ? { ...m.opaque } : m.opaque };
}

function cloneMessages(msgs: CanonicalMessage[]): CanonicalMessage[] {
  return msgs.map(cloneMessage);
}

/** Token cost of a part (text, tool args, images, tool output). */
export function partTokens(part: CanonicalPart): number {
  switch (part.kind) {
    case "text":
      return estimateTokens(part.text);
    case "tool_result": {
      let t = estimateTokens(part.content);
      for (const a of part.attachments ?? []) t += partTokens(a);
      return t;
    }
    case "tool_call":
      return estimateTokens(part.argumentsRaw);
    case "image":
      return estimateImageTokens((part.base64?.length ?? 0) * 0.75, part.width, part.height);
    case "thinking":
      return part.dropped === true ? 0 : estimateTokens(part.text ?? "");
    default:
      return 0;
  }
}

/** Estimated token cost of the declared tool definitions (0 when empty). */
export function estimateToolsTokens(tools: readonly ToolDefinition[]): number {
  if (tools.length === 0) return 0;
  let total = 0;
  for (const t of tools) {
    try {
      total += estimateTokens(JSON.stringify(t.rawWire));
    } catch {
      /* non-serializable rawWire — skip */
    }
  }
  return total;
}

/** Normalized file path from a tool-call arguments object, if any. */
function filePathFromArgs(name: string, args: Record<string, unknown> | undefined): string | undefined {
  if (!args) return undefined;
  for (const k of ["file_path", "filePath", "path", "file", "target"]) {
    const v = args[k];
    if (typeof v === "string" && v.length > 0) return v;
  }
  void name;
  return undefined;
}

function stubImg(hash12: string, mimeType: string, dims: string, turn: number): string {
  return `[tds:img ${hash12} ${mimeType} ${dims} turn ${turn} · retrieve with tds_retrieve("${hash12}")]`;
}
function stubSuperseded(hash12: string, filePath: string, reason: string, turn: number): string {
  return `[tds:superseded ${hash12} ${filePath} (${reason} at turn ${turn}) · retrieve with tds_retrieve("${hash12}")]`;
}
function argsMarker(hash12: string, before: number, after: number): string {
  return `[tds:args ${hash12} · ${before}→${after} tok · retrieve with tds_retrieve("${hash12}")]`;
}
function stubAged(hash12: string, before: number, after: number, turn: number): string {
  return `[tds:aged ${hash12} · ${before}→${after} tok · turn ${turn} · retrieve with tds_retrieve("${hash12}")]`;
}
function stubReminder(hash12: string, reminderKey: string, turn: number): string {
  return `[tds:reminder-superseded ${reminderKey} (latest at turn ${turn}) · orig ${hash12}]`;
}

// ---------------------------------------------------------------------------
// Tool-call argument folding (Class 3) — strict schema-valid (I11)
// ---------------------------------------------------------------------------

/**
 * Fold a tool-call arguments object: keep identifying scalar fields verbatim,
 * replace large string fields (> 160 chars) with a schema-valid `[tds:args …]`
 * string, preserve every required property + JSON type, never inject `_tds`
 * when additionalProperties === false, and fail-safe (null) when the fold
 * cannot strictly shrink.
 */
export function foldToolCallArgs(part: ToolCallPart, toolDef: ToolDefinition | undefined, hash12: string): string | null {
  const original = part.argumentsRaw;
  const obj = part.argumentsObj;
  if (!obj || typeof obj !== "object") return null;
  const schema = toolDef?.inputSchema as Record<string, unknown> | undefined;
  const required = new Set<string>(Array.isArray(schema?.required) ? (schema.required as string[]) : []);
  const props = (schema?.properties ?? {}) as Record<string, unknown>;
  const allowsExtra = schema?.additionalProperties !== false && toolDef?.strict !== true;

  let foldedAny = false;
  const folded: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.length > 160) {
      const before = estimateTokens(v);
      const marker = argsMarker(hash12, before, estimateTokens(argsMarker(hash12, before, before)));
      folded[k] = marker;
      foldedAny = true;
    } else if (typeof v === "string" && v.length > 0 && isPathKey(k)) {
      // keep short identifying path fields verbatim (no fold needed)
      folded[k] = v;
    } else {
      folded[k] = v;
    }
  }
  if (!foldedAny) return null;

  // Ensure every required property is present and unmodified in type.
  for (const r of required) {
    if (!(r in folded)) return null;
  }
  // Additional-properties safety: only ever fold existing string fields; we
  // never add `_tds`, so strict schemas remain satisfied.
  void allowsExtra;
  void props;

  const serialized = JSON.stringify(folded);
  if (serialized.length >= original.length) return null; // I3
  return serialized;
}

function isPathKey(k: string): boolean {
  return /path|file/i.test(k);
}

// ---------------------------------------------------------------------------
// Reminder extraction (Class 5)
// ---------------------------------------------------------------------------

const REMINDER_RE = /<(system-reminder|available_skills)\b[^>]*>([\s\S]*?)<\/\1>/gi;

function extractReminders(text: string): { key: string; block: string; start: number; end: number }[] {
  const out: { key: string; block: string; start: number; end: number }[] = [];
  REMINDER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = REMINDER_RE.exec(text)) !== null) {
    const tag = m[1];
    const body = m[2];
    const norm = body.replace(/\s+/g, " ").trim().slice(0, 80);
    out.push({ key: `${tag}:${norm}`, block: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Lifecycle engine
// ---------------------------------------------------------------------------

export interface LifecycleOptions {
  config: ResolvedEngineConfig;
  ccr: CcrStore;
  birth: BirthPipeline;
  cacheModel: CacheModel;
  now?: () => number;
}

export class LifecycleEngine {
  private readonly sessions = new Map<string, SessionEpochState>();
  private rebases = 0;
  private lastMeta: TurnMeta | null = null;
  private readonly options: LifecycleOptions;

  constructor(options: LifecycleOptions) {
    this.options = options;
  }

  get config(): ResolvedEngineConfig {
    return this.options.config;
  }
  get cacheModel(): CacheModel {
    return this.options.cacheModel;
  }
  get sessionsCount(): number {
    return this.sessions.size;
  }
  get rebasesTotal(): number {
    return this.rebases;
  }
  get lastTurnMeta(): TurnMeta | null {
    return this.lastMeta;
  }
  get modelStates(): Map<string, import("./cache-model.ts").ModelCacheState> {
    return this.cacheModel.modelStates();
  }

  private now(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private getOrCreateSession(sessionKey: string, model: string): SessionEpochState {
    let s = this.sessions.get(sessionKey);
    if (s) {
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, s); // LRU touch
      return s;
    }
    s = {
      sessionKey,
      epochId: 0,
      turnCount: 0,
      lastRequestAtMs: 0,
      lastModel: model,
      prevIncomingFingerprints: [],
      frozenMessages: [],
      messageBornTurn: [],
      lastReadByPath: new Map(),
      mutatedPaths: new Map(),
      lastReminderByKey: new Map(),
      everMutated: false,
      lastWarmRebaseTurn: -Infinity,
      lastCeilingRebaseTurn: -Infinity,
      lastCliffRebaseTurn: -Infinity,
    };
    this.sessions.set(sessionKey, s);
    while (this.sessions.size > SESSION_LRU_CAPACITY) {
      const oldest = this.sessions.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.sessions.delete(oldest);
    }
    return s;
  }

  /** Index a newly-arrived message's file reads/mutations/reminders (see indexNewMessages). */

  async process(request: CanonicalRequest): Promise<LifecycleOutput> {
    const { config, ccr, birth, cacheModel } = this.options;
    const now = this.now();
    const fps = request.messages.map(fingerprintMessage);
    const firstUserIdx = request.messages.findIndex((m) => m.role === "user");
    const firstUserFp = firstUserIdx >= 0 ? fps[firstUserIdx] : (fps[0] ?? "");
    const sessionKey = deriveSessionKey(request.systemText, firstUserFp);
    const session = this.getOrCreateSession(sessionKey, request.model);

    const prevFp = session.prevIncomingFingerprints;
    let k = 0;
    while (k < fps.length && k < prevFp.length && fps[k] === prevFp[k]) k++;
    const clientCompacted = k < prevFp.length || fps.length < prevFp.length;
    const modelChanged = session.turnCount > 0 && session.lastModel !== request.model;
    const turn = session.turnCount + 1;
    const idleSec = session.turnCount === 0 ? 0 : Math.max(0, (request.receivedAtMs - session.lastRequestAtMs) / 1000);

    const profile = cacheModel.resolveProfile(request.provider, request.model, request.upstreamHost, config.profile);
    const toolsByName = new Map<string, ToolDefinition>(request.tools.map((t) => [t.name, t]));

    const frozenLen = session.frozenMessages.length;
    const matchedFrozenLen = Math.min(k, frozenLen);

    // Active context (frozen prefix + system + live tail) drives the ceiling,
    // cliff, and deep-sweep decisions.
    const activeTokensBefore = this.activeContextTokens(request, session, matchedFrozenLen);

    // Projected input = active context + system/tools/observed tokenizer overhead.
    const toolsTokens = estimateToolsTokens(request.tools);
    const observedOverhead = cacheModel.getOverheadTokens(request.provider, request.model);
    const overheadTokens = Math.max(toolsTokens, observedOverhead);
    const projectedInputTokens = activeTokensBefore + overheadTokens;

    // Deep-sweep floor: when a ceiling/cliff is near, Pass 2 keeps reclaiming
    // down to this floor (0 normally = Pass 1 only, no behavior change).
    let deepSweepFloorTokens: number | undefined;
    if (profile === "local-compute") {
      if (activeTokensBefore >= config.local.maxActiveTokens) {
        deepSweepFloorTokens = Math.round(config.local.maxActiveTokens * config.local.hysteresisRatio);
      }
    } else {
      const pricing = cacheModel.getPricing(request.provider, request.model);
      if (
        pricing.longContextTokens !== undefined &&
        pricing.longContextTokens > config.rebase.cliffHeadroomTokens &&
        projectedInputTokens >= pricing.longContextTokens - config.rebase.cliffHeadroomTokens
      ) {
        const cliffGuard = pricing.longContextTokens - config.rebase.cliffHeadroomTokens;
        deepSweepFloorTokens = Math.max(0, Math.round(cliffGuard * config.rebase.cliffHysteresisRatio) - overheadTokens);
      }
    }

    // 1. Index newly-arriving messages so Class 2/5 can see this turn's reads.
    this.indexNewMessages(request, session, matchedFrozenLen, turn);

    // 2. Plan the atomic 5-class rebase over the frozen prefix.
    const plan = this.planEvictions(request, session, matchedFrozenLen, turn, toolsByName, profile, activeTokensBefore, deepSweepFloorTokens);

    const rebasePlan: RebasePlan = {
      profile,
      provider: request.provider,
      model: request.model,
      idleSec,
      modelChanged,
      clientCompacted,
      reclaimableTokens: plan.reclaimableTokens,
      activeTokensBefore: plan.activeTokensBefore,
      activeTokensAfter: Math.max(0, plan.activeTokensBefore - plan.reclaimableTokens),
      maxActiveTokens: config.local.maxActiveTokens,
      localIdleRebaseSec: config.local.idleRebaseSec,
      minReclaimTokens: config.rebase.minReclaimTokens,
      evictionCounts: plan.evictionCounts,
      turnsSinceLastWarmRebase: turn - session.lastWarmRebaseTurn,
      projectedInputTokens,
      cliffHeadroomTokens: config.rebase.cliffHeadroomTokens,
      turnsSinceLastCliffRebase: turn - session.lastCliffRebaseTurn,
      cliffCooldownTurns: config.rebase.cliffCooldownTurns,
      turnsSinceLastCeilingRebase: turn - session.lastCeilingRebaseTurn,
      localCeilingCooldownTurns: config.local.ceilingCooldownTurns,
    };
    const decision = cacheModel.decideRebase(rebasePlan);

    // 3. Apply (atomic) when authorized + min-reclaim gate passes.
    let frozen = cloneMessages(session.frozenMessages);
    let rebaseTriggered = false;
    let rebaseReclaimed = 0;
    let evictionCounts = emptyCounts();
    let ccrStored = 0;
    let firstEvictedMsgIdx = Infinity;
    if (decision.shouldRebase && plan.reclaimableTokens >= config.rebase.minReclaimTokens && plan.candidates.length > 0) {
      const res = await this.applyEvictions(plan.candidates, frozen, session, turn);
      ccrStored += res.ccrStored;
      evictionCounts = res.evictionCounts;
      rebaseTriggered = res.applied;
      rebaseReclaimed = res.reclaimed;
      if (res.applied) {
        session.epochId++;
        this.rebases++;
        if (decision.reason === "eq2-warm") {
          session.lastWarmRebaseTurn = turn;
        } else if (decision.reason === "context-cliff") {
          session.lastCliffRebaseTurn = turn;
          session.lastWarmRebaseTurn = turn;
        } else if (decision.reason === "local-context-ceiling") {
          session.lastCeilingRebaseTurn = turn;
        }
        firstEvictedMsgIdx = res.firstEvictedMsgIdx;
      }
    }

    // 4. Phase A birth over the live tail [matchedFrozenLen .. fps.length).
    const transforms: TransformRecord[] = [];
    let replaced = 0;
    const refs = birth.extractReferencedPaths(request);
    const outbound: CanonicalMessage[] = frozen.slice(0, matchedFrozenLen);
    const newBornTurns: number[] = session.messageBornTurn.slice(0, matchedFrozenLen);

    for (let i = matchedFrozenLen; i < request.messages.length; i++) {
      const incoming = request.messages[i];
      const born = await this.birthMessage(incoming, request, session, i, turn, refs, toolsByName, transforms);
      outbound.push(born.message);
      newBornTurns.push(turn);
      replaced += born.replaced;
      ccrStored += born.ccrStored;
    }

    // Anthropic binds every thinking/redacted_thinking signature to the exact
    // prefix before it. A rebase mutating an earlier message invalidates every
    // thinking block after it — including the previous turn's assistant
    // response that arrives in THIS turn's tail (just past matchedFrozenLen),
    // because its signature was computed over the pre-rebase prefix. Drop them
    // here on the full outbound (frozen + tail) so the adapter omits them on
    // encode; part slots stay intact so canonical `pi` indices never desync.
    // Gemini thinking is part-local and never dropped (gated on protocol).
    if (rebaseTriggered && request.protocol === "anthropic-messages" && firstEvictedMsgIdx < Infinity) {
      this.dropThinkingAfterRebase(outbound, firstEvictedMsgIdx);
    }

    // 5. Freeze + update session.
    session.frozenMessages = cloneMessages(outbound);
    session.messageBornTurn = newBornTurns;
    session.prevIncomingFingerprints = fps.slice();
    session.turnCount = turn;
    // Use the request's own clock, not Date.now(), so simulated/historical
    // timestamps (e.g. Milestone 3 deterministic replay) produce correct idleSec.
    session.lastRequestAtMs = request.receivedAtMs;
    session.lastModel = request.model;
    session.everMutated = session.everMutated || replaced > 0 || rebaseTriggered;

    // 6. Accounting.
    let tokensBefore = 0;
    for (const msg of request.messages) for (const p of msg.parts) tokensBefore += partTokens(p);
    let tokensAfter = 0;
    for (const msg of outbound) for (const p of msg.parts) tokensAfter += partTokens(p);

    const activeContextTokens = tokensAfter;
    request.messages = outbound;
    request.cacheBreakpointMessageIndex = this.computeBreakpoint(session, outbound.length, rebaseTriggered);

    const turnMeta: TurnMeta = {
      rebased: rebaseTriggered,
      prefixUnchanged: !rebaseTriggered && matchedFrozenLen > 0,
      idleSec,
      profile,
      provider: request.provider,
      model: request.model,
      modelChanged,
      clientCompacted,
    };
    this.lastMeta = turnMeta;

    return {
      request,
      mutated: session.everMutated,
      tokensBefore,
      tokensAfter,
      tokensSaved: Math.max(0, tokensBefore - tokensAfter),
      replaced,
      ccrStored,
      transforms,
      rebaseReason: rebaseTriggered ? decision.reason : "none",
      rebaseTriggered,
      rebaseReclaimed,
      evictionCounts,
      activeContextTokens,
      turnMeta,
      epochId: session.epochId,
      profile,
    };
  }

  observeUsage(usage: import("./ir.ts").UsageTelemetry, turnMeta?: TurnMeta): void {
    this.options.cacheModel.observe(usage, turnMeta ?? this.lastMeta ?? {
      rebased: false,
      prefixUnchanged: false,
      idleSec: 0,
      profile: "short-ttl-cloud",
      provider: usage.provider,
      model: usage.model,
      modelChanged: false,
      clientCompacted: false,
    });
  }

  // -- indices ---------------------------------------------------------------

  private indexNewMessages(request: CanonicalRequest, session: SessionEpochState, from: number, turn: number): void {
    const toolCallById = new Map<string, { name: string; args: Record<string, unknown> | undefined }>();
    for (const msg of request.messages) {
      for (const p of msg.parts) {
        if (p.kind === "tool_call") toolCallById.set(p.id, { name: p.name, args: p.argumentsObj });
      }
    }
    for (let i = from; i < request.messages.length; i++) {
      const msg = request.messages[i];
      for (let pi = 0; pi < msg.parts.length; pi++) {
        const part = msg.parts[pi];
        if (part.kind === "tool_call") {
          const path = filePathFromArgs(part.name, part.argumentsObj);
          if (path) {
            if (READ_TOOLS.has(part.name)) session.lastReadByPath.set(path, { messageIndex: i, partIndex: pi, turnBorn: turn });
            if (MUTATE_TOOLS.has(part.name)) session.mutatedPaths.set(path, turn);
          }
        } else if (part.kind === "tool_result") {
          const path = this.toolResultFilePath(part, toolCallById);
          if (path) session.lastReadByPath.set(path, { messageIndex: i, partIndex: pi, turnBorn: turn });
        }
        if (part.kind === "text" || part.kind === "tool_result") {
          const text = part.kind === "text" ? part.text : part.content;
          for (const rem of extractReminders(text)) {
            session.lastReminderByKey.set(rem.key, { partRef: { messageIndex: i, partIndex: pi, turnBorn: turn }, body: rem.block });
          }
        }
      }
    }
  }

  private toolResultFilePath(part: ToolResultPart, toolCallById: Map<string, { name: string; args: Record<string, unknown> | undefined }>): string | undefined {
    const call = toolCallById.get(part.toolCallId);
    if (call && READ_TOOLS.has(call.name)) {
      const p = filePathFromArgs(call.name, call.args);
      if (p) return p;
    }
    const spec = detectAnyWrapper(part.content);
    return spec?.filePath ?? spec?.path;
  }

  // -- Phase A birth ---------------------------------------------------------

  private async birthMessage(
    incoming: CanonicalMessage,
    request: CanonicalRequest,
    _session: SessionEpochState,
    messageIndex: number,
    _turn: number,
    refs: string[],
    toolsByName: Map<string, ToolDefinition>,
    transforms: TransformRecord[]
  ): Promise<{ message: CanonicalMessage; replaced: number; ccrStored: number }> {
    void toolsByName;
    const msg = cloneMessage(incoming);
    if (msg.role === "system" || msg.role === "developer") return { message: msg, replaced: 0, ccrStored: 0 }; // I1
    let replaced = 0;
    let ccrStored = 0;
    const ctx = { referencedPaths: refs };
    for (let pi = 0; pi < msg.parts.length; pi++) {
      const part = msg.parts[pi];
      const text = part.kind === "tool_result" ? part.content : part.kind === "text" && msg.role !== "assistant" ? part.text : null;
      if (text === null || text.length === 0) continue;
      const fileHint = part.kind === "tool_result" ? this.birthFileHint(part) : undefined;
      const r = await this.options.birth.compressText(text, { referencedPaths: refs, fileHint }, messageIndex, pi, transforms);
      if (r) {
        if (part.kind === "tool_result") part.content = r.out;
        else if (part.kind === "text") part.text = r.out;
        replaced += r.replaced;
        ccrStored += r.ccrStored;
      }
    }
    void request;
    return { message: msg, replaced, ccrStored };
  }

  private birthFileHint(part: ToolResultPart): string | undefined {
    const spec = detectAnyWrapper(part.content);
    return spec?.filePath ?? spec?.path;
  }

  // -- Phase B plan + apply --------------------------------------------------

  private planEvictions(
    request: CanonicalRequest,
    session: SessionEpochState,
    matchedLen: number,
    turn: number,
    toolsByName: Map<string, ToolDefinition>,
    profile: CacheProfile,
    activeTokensBefore: number,
    deepSweepFloorTokens: number | undefined
  ): { reclaimableTokens: number; activeTokensBefore: number; evictionCounts: EvictionCounts; candidates: Candidate[] } {
    const candidates: Candidate[] = [];
    const counts = emptyCounts();

    // I6: with CCR disabled there is nowhere to store evicted originals, so
    // Phase B eviction is fully disabled (Phase A lossy compression is gated
    // on ccr.enabled upstream). Active-context accounting above still runs.
    if (!this.config.ccr.enabled) {
      return { reclaimableTokens: 0, activeTokensBefore, evictionCounts: counts, candidates };
    }

    let latestUserText = "";
    for (let i = request.messages.length - 1; i >= 0; i--) {
      if (request.messages[i].role === "user") {
        latestUserText = request.messages[i].parts.map((p) => (p.kind === "text" ? p.text : "")).join(" ");
        break;
      }
    }
    const toolCallById = new Map<string, { name: string; args: Record<string, unknown> | undefined }>();
    for (const msg of request.messages) for (const p of msg.parts) if (p.kind === "tool_call") toolCallById.set(p.id, { name: p.name, args: p.argumentsObj });

    // Keys already queued (top-level part or a specific attachment) — Pass 2
    // must not double-queue a part Pass 1 already handled.
    const queued = new Set<string>();

    // I3: a candidate must strictly shrink the outbound (after < before).
    const push = (c: Candidate): void => {
      if (c.after >= c.before) return;
      candidates.push(c);
      queued.add(candidateKey(c));
    };

    for (let i = 0; i < matchedLen; i++) {
      const msg = session.frozenMessages[i];
      const bornTurn = session.messageBornTurn[i] ?? turn;
      const age = turn - bornTurn;
      if (msg.role === "system" || msg.role === "developer") continue; // I1
      for (let pi = 0; pi < msg.parts.length; pi++) {
        const part = msg.parts[pi];
        // Class 1: stale images (top-level + attachments)
        if (part.kind === "image" && age >= this.config.rebase.imageMaxAgeTurns) {
          const before = partTokens(part);
          const after = estimateTokens(stubImg(PH, part.mimeType, imageDims(part), bornTurn));
          push({
            classId: 1,
            messageIndex: i,
            partIndex: pi,
            before,
            after,
            apply: async (frozen) => {
              const hash12 = await this.storeImage(part, bornTurn);
              if (!hash12) return false;
              frozen[i].parts[pi] = { kind: "text", text: stubImg(hash12, part.mimeType, imageDims(part), bornTurn) };
              return true;
            },
          });
        } else if (part.kind === "tool_result") {
          // Iterate attachments in REVERSE so removing one does not shift the
          // indices of the others still queued (fix: multi-image Class 1).
          const atts = part.attachments ?? [];
          for (let ai = atts.length - 1; ai >= 0; ai--) {
            const att = atts[ai];
            if (att.kind === "image" && age >= this.config.rebase.imageMaxAgeTurns) {
              const before = partTokens(att);
              const after = estimateTokens(stubImg(PH, att.mimeType, imageDims(att), bornTurn));
              push({
                classId: 1,
                messageIndex: i,
                partIndex: pi,
                attachmentIndex: ai,
                before,
                after,
                apply: async (frozen) => {
                  const tp = frozen[i].parts[pi] as ToolResultPart;
                  const img = (tp.attachments ?? [])[ai] as ImagePart | undefined;
                  if (!img) return false;
                  const hash12 = await this.storeImage(img, bornTurn);
                  if (!hash12) return false;
                  const stub = stubImg(hash12, img.mimeType, imageDims(img), bornTurn);
                  tp.content = tp.content ? `${tp.content}\n${stub}` : stub;
                  tp.attachments = (tp.attachments ?? []).filter((_, idx) => idx !== ai);
                  return true;
                },
              });
            }
          }
          // Class 2: superseded file reads (takes precedence over Class 4).
          const filePath = this.toolResultFilePath(part, toolCallById) ?? detectAnyWrapper(part.content)?.filePath;
          let superseded = false;
          if (filePath) {
            const lastRead = session.lastReadByPath.get(filePath);
            const mutatedTurn = session.mutatedPaths.get(filePath);
            const reason = lastRead && lastRead.turnBorn > bornTurn ? "re-read" : mutatedTurn && mutatedTurn > bornTurn ? "mutated" : null;
            if (reason && !part.content.startsWith("[tds:superseded") && !this.isProtectedText(part.content)) {
              superseded = true;
              const before = estimateTokens(part.content);
              const after = estimateTokens(stubSuperseded(PH, filePath, reason, lastRead && lastRead.turnBorn > bornTurn ? lastRead.turnBorn : (mutatedTurn ?? bornTurn)));
              push({
                classId: 2,
                messageIndex: i,
                partIndex: pi,
                before,
                after,
                apply: async (frozen) => {
                  const hash12 = await this.options.ccr.store((frozen[i].parts[pi] as ToolResultPart).content, { kind: "text", filePath, toolName: (frozen[i].parts[pi] as ToolResultPart).toolName, turnBorn: bornTurn });
                  if (!hash12) return false;
                  const lp = session.lastReadByPath.get(filePath);
                  const latest = lp && lp.turnBorn > bornTurn ? lp.turnBorn : (session.mutatedPaths.get(filePath) ?? bornTurn);
                  (frozen[i].parts[pi] as ToolResultPart).content = stubSuperseded(hash12, filePath, reason, latest);
                  return true;
                },
              });
            }
          }
          // Class 4: aged tool observations (only when not superseded).
          if (!superseded && age >= this.config.rebase.obsMaxAgeTurns && estimateTokens(part.content) > 80 && !part.content.includes("[tds:aged") && !this.isProtectedText(part.content) && !this.fileReferenced(filePath, latestUserText)) {
            const before = estimateTokens(part.content);
            const digest = this.observationDigest(part);
            const after = estimateTokens(`${digest}\n${stubAged(PH, before, estimateTokens(digest), bornTurn)}`);
            push({
              classId: 4,
              messageIndex: i,
              partIndex: pi,
              before,
              after,
              apply: async (frozen) => {
                const tp = frozen[i].parts[pi] as ToolResultPart;
                const hash12 = await this.options.ccr.store(tp.content, { kind: "text", toolName: tp.toolName, filePath, turnBorn: bornTurn });
                if (!hash12) return false;
                const d = this.observationDigest(tp);
                const afterT = estimateTokens(d);
                tp.content = `${d}\n${stubAged(hash12, before, afterT, bornTurn)}`;
                return true;
              },
            });
          }
        } else if (part.kind === "tool_call") {
          // Class 3: folded tool-call args (skip already-folded stubs).
          if (part.folded !== true && age >= this.config.rebase.toolArgMaxAgeTurns && estimateTokens(part.argumentsRaw) > 100 && this.isFoldable(part)) {
            const toolDef = toolsByName.get(part.name);
            const foldedRaw = foldToolCallArgs(part, toolDef, PH);
            if (foldedRaw !== null && foldedRaw.length < part.argumentsRaw.length) {
              const before = estimateTokens(part.argumentsRaw);
              const after = estimateTokens(foldedRaw);
              push({
                classId: 3,
                messageIndex: i,
                partIndex: pi,
                before,
                after,
                apply: async (frozen) => {
                  const tp = frozen[i].parts[pi] as ToolCallPart;
                  const hash12 = await this.options.ccr.store(tp.argumentsRaw, { kind: "tool_args", toolName: tp.name, turnBorn: bornTurn });
                  if (!hash12) return false;
                  const folded = foldToolCallArgs(tp, toolsByName.get(tp.name), hash12);
                  if (!folded || folded.length >= tp.argumentsRaw.length) return false;
                  let obj: Record<string, unknown> | undefined;
                  try {
                    const parsed = JSON.parse(folded);
                    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
                  } catch { /* not JSON */ }
                  tp.argumentsObj = obj;
                  tp.argumentsRaw = folded; // reflect reclaimed tokens in accounting (I3)
                  tp.folded = true;
                  return true;
                },
              });
            }
          }
        } else if (part.kind === "text" && msg.role !== "assistant") {
          // Class 5: superseded reminders (inside user/tool only). Reverse
          // iteration so replacing one block does not shift the offsets of the
          // others still queued (fix: multi-reminder Class 5).
          const rems = extractReminders(part.text);
          for (let ri = rems.length - 1; ri >= 0; ri--) {
            const rem = rems[ri];
            const latest = session.lastReminderByKey.get(rem.key);
            if (latest && latest.partRef.turnBorn > bornTurn) {
              const before = estimateTokens(rem.block);
              const after = estimateTokens(stubReminder(PH, rem.key, latest.partRef.turnBorn));
              push({
                classId: 5,
                messageIndex: i,
                partIndex: pi,
                before,
                after,
                apply: async (frozen) => {
                  const tp = frozen[i].parts[pi] as TextPart;
                  const blocks = extractReminders(tp.text);
                  const block = blocks.find((b) => b.key === rem.key && b.start === rem.start);
                  if (!block) return false;
                  const hash12 = await this.options.ccr.store(block.block, { kind: "text", turnBorn: bornTurn });
                  if (!hash12) return false;
                  tp.text = tp.text.slice(0, block.start) + stubReminder(hash12, rem.key, latest.partRef.turnBorn) + tp.text.slice(block.end);
                  return true;
                },
              });
            }
          }
        }
      }
    }

    // Pass 2 — deep sweep (only when a ceiling/cliff floor is set). Reclaims
    // down to the floor even when the normal age gates would wait, but skips
    // protected/referenced content and anything Pass 1 already queued.
    if (deepSweepFloorTokens !== undefined) {
      let reclaimedSoFar = candidates.reduce((s, c) => s + Math.max(0, c.before - c.after), 0);
      outer: if (activeTokensBefore - reclaimedSoFar > deepSweepFloorTokens) {
        for (let i = 0; i < matchedLen; i++) {
          const msg = session.frozenMessages[i];
          if (msg.role === "system" || msg.role === "developer") continue; // I1
          const bornTurn = session.messageBornTurn[i] ?? turn;
          const age = turn - bornTurn;
          if (age < 1) continue;
          for (let pi = 0; pi < msg.parts.length; pi++) {
            if (activeTokensBefore - reclaimedSoFar <= deepSweepFloorTokens) break outer;
            const part = msg.parts[pi];
            const key = `m:${i}:p:${pi}`;
            if (part.kind === "image") {
              if (!queued.has(key)) {
                const before = partTokens(part);
                const after = estimateTokens(stubImg(PH, part.mimeType, imageDims(part), bornTurn));
                if (after < before) {
                  candidates.push({
                    classId: 1,
                    messageIndex: i,
                    partIndex: pi,
                    before,
                    after,
                    apply: async (frozen) => {
                      const hash12 = await this.storeImage(part, bornTurn);
                      if (!hash12) return false;
                      frozen[i].parts[pi] = { kind: "text", text: stubImg(hash12, part.mimeType, imageDims(part), bornTurn) };
                      return true;
                    },
                  });
                  queued.add(key);
                  reclaimedSoFar += Math.max(0, before - after);
                }
              }
            } else if (part.kind === "tool_result") {
              const atts = part.attachments ?? [];
              for (let ai = atts.length - 1; ai >= 0; ai--) {
                if (activeTokensBefore - reclaimedSoFar <= deepSweepFloorTokens) break outer;
                const att = atts[ai];
                if (att.kind === "image") {
                  const aKey = `${key}:a:${ai}`;
                  if (!queued.has(aKey)) {
                    const before = partTokens(att);
                    const after = estimateTokens(stubImg(PH, att.mimeType, imageDims(att), bornTurn));
                    if (after < before) {
                      candidates.push({
                        classId: 1,
                        messageIndex: i,
                        partIndex: pi,
                        attachmentIndex: ai,
                        before,
                        after,
                        apply: async (frozen) => {
                          const tp = frozen[i].parts[pi] as ToolResultPart;
                          const img = (tp.attachments ?? [])[ai] as ImagePart | undefined;
                          if (!img) return false;
                          const hash12 = await this.storeImage(img, bornTurn);
                          if (!hash12) return false;
                          const stub = stubImg(hash12, img.mimeType, imageDims(img), bornTurn);
                          tp.content = tp.content ? `${tp.content}\n${stub}` : stub;
                          tp.attachments = (tp.attachments ?? []).filter((_, idx) => idx !== ai);
                          return true;
                        },
                      });
                      queued.add(aKey);
                      reclaimedSoFar += Math.max(0, before - after);
                    }
                  }
                }
              }
              // Class 4 observation (deep sweep uses age >= 1, not the normal gate).
              const filePath = this.toolResultFilePath(part, toolCallById) ?? detectAnyWrapper(part.content)?.filePath;
              if (
                !queued.has(key) &&
                estimateTokens(part.content) > 80 &&
                !part.content.startsWith("[tds:superseded") &&
                !part.content.includes("[tds:aged") &&
                !this.isProtectedText(part.content) &&
                !this.fileReferenced(filePath, latestUserText)
              ) {
                const before = estimateTokens(part.content);
                const digest = this.observationDigest(part);
                const after = estimateTokens(`${digest}\n${stubAged(PH, before, estimateTokens(digest), bornTurn)}`);
                if (after < before) {
                  candidates.push({
                    classId: 4,
                    messageIndex: i,
                    partIndex: pi,
                    before,
                    after,
                    apply: async (frozen) => {
                      const tp = frozen[i].parts[pi] as ToolResultPart;
                      const hash12 = await this.options.ccr.store(tp.content, { kind: "text", toolName: tp.toolName, filePath, turnBorn: bornTurn });
                      if (!hash12) return false;
                      const d = this.observationDigest(tp);
                      const afterT = estimateTokens(d);
                      tp.content = `${d}\n${stubAged(hash12, before, afterT, bornTurn)}`;
                      return true;
                    },
                  });
                  queued.add(key);
                  reclaimedSoFar += Math.max(0, before - after);
                }
              }
            } else if (part.kind === "tool_call") {
              if (!queued.has(key) && part.folded !== true && estimateTokens(part.argumentsRaw) > 100 && this.isFoldable(part)) {
                const toolDef = toolsByName.get(part.name);
                const foldedRaw = foldToolCallArgs(part, toolDef, PH);
                if (foldedRaw !== null && foldedRaw.length < part.argumentsRaw.length) {
                  const before = estimateTokens(part.argumentsRaw);
                  const after = estimateTokens(foldedRaw);
                  if (after < before) {
                    candidates.push({
                      classId: 3,
                      messageIndex: i,
                      partIndex: pi,
                      before,
                      after,
                      apply: async (frozen) => {
                        const tp = frozen[i].parts[pi] as ToolCallPart;
                        const hash12 = await this.options.ccr.store(tp.argumentsRaw, { kind: "tool_args", toolName: tp.name, turnBorn: bornTurn });
                        if (!hash12) return false;
                        const folded = foldToolCallArgs(tp, toolsByName.get(tp.name), hash12);
                        if (!folded || folded.length >= tp.argumentsRaw.length) return false;
                        let obj: Record<string, unknown> | undefined;
                        try {
                          const parsed = JSON.parse(folded);
                          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) obj = parsed as Record<string, unknown>;
                        } catch { /* not JSON */ }
                        tp.argumentsObj = obj;
                        tp.argumentsRaw = folded; // reflect reclaimed tokens in accounting (I3)
                        tp.folded = true;
                        return true;
                      },
                    });
                    queued.add(key);
                    reclaimedSoFar += Math.max(0, before - after);
                  }
                }
              }
            }
          }
        }
      }
    }

    // Sort for attachment-index safety: attachment removal must run in
    // descending `attachmentIndex` order so it never shifts the indices of
    // other attachments queued across Pass 1 + Pass 2.
    candidates.sort(
      (a, b) =>
        a.messageIndex - b.messageIndex ||
        a.partIndex - b.partIndex ||
        (b.attachmentIndex ?? -1) - (a.attachmentIndex ?? -1)
    );

    // Count only the candidates that survived the I3 gate.
    for (const c of candidates) {
      switch (c.classId) {
        case 1: counts.staleImages++; break;
        case 2: counts.supersededReads++; break;
        case 3: counts.foldedToolArgs++; break;
        case 4: counts.agedObservations++; break;
        case 5: counts.duplicateReminders++; break;
      }
    }

    const reclaimableTokens = candidates.reduce((s, c) => s + Math.max(0, c.before - c.after), 0);
    void profile;
    return { reclaimableTokens, activeTokensBefore, evictionCounts: counts, candidates };
  }

  /** Total active context (frozen prefix + top-level system text + live tail). */
  private activeContextTokens(request: CanonicalRequest, session: SessionEpochState, matchedLen: number): number {
    let total = 0;
    for (let i = 0; i < matchedLen; i++) {
      const msg = session.frozenMessages[i];
      for (const p of msg.parts) total += partTokens(p);
    }
    const hasSystemMsg = request.messages.some((m) => m.role === "system" || m.role === "developer");
    if (request.systemText && !hasSystemMsg) total += estimateTokens(request.systemText);
    for (let i = matchedLen; i < request.messages.length; i++) {
      const msg = request.messages[i];
      for (const p of msg.parts) total += partTokens(p);
    }
    return total;
  }

  /** I10: never evict content that carries a protected pattern. */
  private isProtectedText(text: string): boolean {
    return this.config.protectedRegexes.some((re) => re.test(text));
  }

  private isFoldable(part: ToolCallPart): boolean {
    if (FOLDABLE_TOOLS.has(part.name)) return true;
    // single string argument > 400 chars
    const obj = part.argumentsObj;
    if (obj) {
      const strings = Object.values(obj).filter((v) => typeof v === "string");
      if (strings.length === 1 && strings[0]!.length > 400) return true;
    }
    return false;
  }

  private fileReferenced(filePath: string | undefined, latestUserText: string): boolean {
    if (!filePath) return false;
    return latestUserText.includes(filePath);
  }

  private observationDigest(part: ToolResultPart): string {
    const text = part.content;
    const head = text.split("\n").slice(0, 3).join(" ").trim().slice(0, 160);
    const tool = part.toolName ? `${part.toolName}: ` : "";
    const exit = /exit code (\d+)|exit (\d+)|(\d+) passed|(\d+) failed/i.exec(text);
    const status = exit ? ` ${exit[0]}` : "";
    return `${tool}${head}${status}`.slice(0, 240);
  }

  private async storeImage(img: ImagePart, turnBorn: number): Promise<string | null> {
    const bytes = img.base64 ? Buffer.from(img.base64, "base64") : Buffer.from(img.url ?? "", "utf8");
    return this.options.ccr.store(bytes, { kind: "image", mimeType: img.mimeType, width: img.width, height: img.height, turnBorn });
  }

  private async applyEvictions(
    candidates: Candidate[],
    frozen: CanonicalMessage[],
    _session: SessionEpochState,
    _turn: number
  ): Promise<{ applied: boolean; ccrStored: number; evictionCounts: EvictionCounts; reclaimed: number; firstEvictedMsgIdx: number }> {
    const counts = emptyCounts();
    let ccrStored = 0;
    let reclaimed = 0;
    let applied = false;
    let firstEvictedMsgIdx = Infinity;
    for (const c of candidates) {
      const ok = await c.apply(frozen).catch(() => false);
      if (ok) {
        applied = true;
        if (c.messageIndex < firstEvictedMsgIdx) firstEvictedMsgIdx = c.messageIndex;
        ccrStored += 1;
        reclaimed += Math.max(0, c.before - c.after);
        switch (c.classId) {
          case 1: counts.staleImages++; break;
          case 2: counts.supersededReads++; break;
          case 3: counts.foldedToolArgs++; break;
          case 4: counts.agedObservations++; break;
          case 5: counts.duplicateReminders++; break;
        }
      }
    }
    return { applied, ccrStored, evictionCounts: counts, reclaimed, firstEvictedMsgIdx };
  }

  /**
   * Anthropic thinking / redacted_thinking blocks are cryptographically bound
   * to the exact content before them. A Phase B rebase that mutates message
   * `firstEvictedMsgIdx` invalidates every thinking block in messages after
   * that index. Mark them `dropped` so the adapter omits them on encode; the
   * part slot stays intact so canonical `pi` indices never desync from
   * `wire.content`. This runs before `session.frozen` is frozen, so every
   * subsequent warm turn replays the exact same `dropped` flags (I2).
   */
  private dropThinkingAfterRebase(messages: CanonicalMessage[], firstEvictedMsgIdx: number): void {
    for (let m = firstEvictedMsgIdx + 1; m < messages.length; m++) {
      const parts = messages[m].parts;
      for (let pi = 0; pi < parts.length; pi++) {
        const part = parts[pi];
        if (part.kind === "thinking" && part.dropped !== true) {
          parts[pi] = { ...part, dropped: true };
        }
      }
    }
  }

  private computeBreakpoint(session: SessionEpochState, outboundLen: number, rebased: boolean): number | undefined {
    const tail = Math.max(0, outboundLen - 1);
    if (rebased || session.anthropicBreakpointIndex === undefined || (session.turnCount + 1) % 4 === 0) {
      session.anthropicBreakpointIndex = tail;
    }
    return session.anthropicBreakpointIndex;
  }
}

interface Candidate {
  classId: 1 | 2 | 3 | 4 | 5;
  messageIndex: number;
  partIndex: number;
  /** Present for tool_result image attachments (Class 1). */
  attachmentIndex?: number;
  before: number;
  after: number;
  apply: (frozen: CanonicalMessage[]) => Promise<boolean>;
}

/** Stable queued-key for a candidate (top-level part or a specific attachment). */
function candidateKey(c: Candidate): string {
  return c.attachmentIndex !== undefined
    ? `m:${c.messageIndex}:p:${c.partIndex}:a:${c.attachmentIndex}`
    : `m:${c.messageIndex}:p:${c.partIndex}`;
}

function imageDims(img: ImagePart): string {
  if (img.width && img.height) return `${img.width}×${img.height}`;
  const bytes = img.base64 ? img.base64.length * 0.75 : 0;
  return `${Math.max(1, Math.ceil(bytes / 1024))}KiB`;
}

// Re-export for tests.
export { eq2Gate };
export type { ModelCacheState } from "./cache-model.ts";
export type { ProviderKind };
