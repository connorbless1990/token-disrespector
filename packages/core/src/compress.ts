/**
 * compressMessages — the engine's public entry point (v2 Milestone 1).
 *
 * Milestone 1 is a *transitional birth-only pass*: every eligible block is
 * routed through the 5-compressor ContentRouter and, when it strictly
 * shrinks, replaced with a CCR-backed marker. There is no session registry
 * and no frozen-prefix tracking yet — those return in Milestone 2 via
 * `lifecycle.ts` (two-phase epoch-frozen lifecycle + atomic rebase).
 *
 * Invariants preserved in Milestone 1:
 *   I1 system/developer never touched · I3 no growth · I4 below-min-size
 *   untouched · I5 any failure ⇒ passthrough · I8 CCR off ⇒ no lossy
 *   compression · I9 retrieve returns the exact original · I10 protected
 *   patterns pass through.
 */
import { CcrStore, renderMarker } from "./ccr.ts";
import { ContentRouter } from "./compressors/index.ts";
import { reassembleWrapper, type WrapperSpec } from "./unwrap.ts";
import { countWords, estimateTokens } from "./estimate.ts";
import type {
  BlockCompressor,
  CompressContext,
  CompressResult,
  EngineMessage,
  ResolvedEngineConfig,
  TransformRecord,
} from "./types.ts";
import type { CanonicalMessage, CanonicalPart, CanonicalRequest } from "./ir.ts";

/** What the proxy forwarded for one message: string content, or per-part texts. */
export type ForwardText = string | string[] | null;

/**
 * Extract the visible text of an OpenAI-compatible message: a string content,
 * or the text parts of an array content joined with the unit separator.
 */
export function messageText(m: EngineMessage): string {
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return m.content
      .map((p) => (typeof p.text === "string" ? p.text : ""))
      .join("\x1f");
  }
  return "";
}

/** Text parts of an array-content message (non-text parts → null). */
export function originalParts(m: EngineMessage): (string | null)[] {
  if (!Array.isArray(m.content)) return [];
  return m.content.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : null));
}

export interface CompressOptions {
  config: ResolvedEngineConfig;
  /** Inject a shared CCR store (tests use a temp dir). */
  ccr?: CcrStore;
  router?: ContentRouter;
  /** Paths referenced in the latest user message (search-compressor protection). */
  referencedPaths?: string[];
  /** Filename hint for file-read style blocks. */
  fileHint?: string;
}

export interface CompressOutput extends CompressResult {
  /** Per-message forwarded text (null = unchanged original). */
  forwardTexts: ForwardText[];
}

/** Result of processing a CanonicalRequest through the birth-only pass. */
export interface ProcessOutput {
  request: CanonicalRequest;
  /** True when at least one part was mutated (proxy may skip re-serialization otherwise). */
  mutated: boolean;
  tokensBefore: number;
  tokensAfter: number;
  tokensSaved: number;
  replaced: number;
  ccrStored: number;
  transforms: TransformRecord[];
}

export class Engine {
  private readonly ccr: CcrStore;
  private readonly router: ContentRouter;

  readonly config: ResolvedEngineConfig;

  constructor(config: ResolvedEngineConfig, options: Partial<CompressOptions> = {}) {
    this.config = config;
    this.ccr = options.ccr ?? new CcrStore({
      dir: config.ccr.dir,
      ttlMs: config.ccr.ttlMs,
      maxEntryBytes: config.ccr.maxEntryBytes,
      maxEntries: config.ccr.maxEntries,
    });
    this.router = options.router ?? ContentRouter.create();
  }

  /** Exposed for tests and diagnostics. */
  get ccrStore(): CcrStore {
    return this.ccr;
  }

  async compress(
    messages: EngineMessage[],
    extra: Partial<CompressOptions> = {}
  ): Promise<CompressOutput> {
    const { config } = this;
    const ctx: CompressContext = {
      referencedPaths: extra.referencedPaths ?? this.extractReferencedPaths(messages),
      fileHint: extra.fileHint,
    };

    const out: EngineMessage[] = messages.map((m) => ({ ...m }));
    const forwardTexts: ForwardText[] = new Array(messages.length).fill(null);

    const transforms: TransformRecord[] = [];
    let ccrStored = 0;
    let replaced = 0;

    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      // I1 system/developer immutable; I10 assistant prose never touched.
      if (config.protectedRoles.includes(m.role) || m.role === "assistant") continue;

      const parts = this.toParts(m);
      if (parts.length === 0) continue;

      let anyChanged = false;
      for (let pi = 0; pi < parts.length; pi++) {
        const part = parts[pi];
        if (part === null || part.length === 0) continue;
        const r = await this.compressPart(part, ctx, i, pi, transforms);
        if (r) {
          parts[pi] = r.out;
          anyChanged = true;
          ccrStored += r.ccrStored;
          replaced += r.replaced;
        }
      }

      if (anyChanged) {
        this.writeParts(out[i], m, parts);
        forwardTexts[i] = this.forwardForm(out[i]);
      }
    }

    // Accounting: before = the client-sent text; after = what we forward.
    let tokensBefore = 0;
    let tokensAfter = 0;
    for (let i = 0; i < messages.length; i++) {
      tokensBefore += estimateTokens(messageText(messages[i]));
      tokensAfter += estimateTokens(messageText(out[i]));
    }

    return {
      messages: out,
      tokensBefore,
      tokensAfter,
      transforms,
      replaced,
      ccrStored,
      tokensSaved: Math.max(0, tokensBefore - tokensAfter),
      forwardTexts,
    };
  }

  /**
   * Process a wire-neutral `CanonicalRequest` through the birth-only pass.
   * Mutates `request.messages` in place (only eligible text parts); the
   * protocol adapter encodes the result back onto the original wire body.
   */
  async process(
    request: CanonicalRequest,
    extra: Partial<CompressOptions> = {}
  ): Promise<ProcessOutput> {
    const ctx: CompressContext = {
      referencedPaths: extra.referencedPaths ?? this.extractReferencedPathsCanonical(request),
      fileHint: extra.fileHint,
    };

    let tokensBefore = 0;
    for (const msg of request.messages) {
      for (const part of msg.parts) tokensBefore += estimateTokens(canonicalText(part));
    }

    const transforms: TransformRecord[] = [];
    let ccrStored = 0;
    let replaced = 0;
    let mutated = false;

    for (const msg of request.messages) {
      if (msg.role === "system" || msg.role === "developer") continue; // I1
      for (let pi = 0; pi < msg.parts.length; pi++) {
        const part = msg.parts[pi];
        const text = birthTargetText(part, msg.role);
        if (text === null || text.length === 0) continue;
        const r = await this.compressPart(text, ctx, msg.index, pi, transforms);
        if (r) {
          if (part.kind === "tool_result") part.content = r.out;
          else if (part.kind === "text") part.text = r.out;
          mutated = true;
          ccrStored += r.ccrStored;
          replaced += r.replaced;
        }
      }
    }

    let tokensAfter = 0;
    for (const msg of request.messages) {
      for (const part of msg.parts) tokensAfter += estimateTokens(canonicalText(part));
    }

    return {
      request,
      mutated,
      tokensBefore,
      tokensAfter,
      tokensSaved: Math.max(0, tokensBefore - tokensAfter),
      replaced,
      ccrStored,
      transforms,
    };
  }

  // -------------------------------------------------------------------------
  // Shared birth-compression core
  // -------------------------------------------------------------------------

  private async compressPart(
    part: string,
    ctx: CompressContext,
    messageIndex: number,
    partIndex: number,
    transforms: TransformRecord[]
  ): Promise<{ out: string; ccrStored: number; replaced: number } | null> {
    const { config } = this;
    const routed = this.router.route(part);
    const passthrough = (transform: string, tokensBefore: number, tokensAfter: number): null => {
      transforms.push({ transform, type: routed.type, tokensBefore, tokensAfter, messageIndex, partIndex });
      return null;
    };

    // I4 — "too small" gate, in word-equivalents: whitespace words with a
    // floor of chars/4. Whitespace-free content must not read as "1 word".
    const words = Math.max(countWords(part), Math.floor(part.length / 4));
    if (words < config.minInputWords) return passthrough("passthrough", estimateTokens(part), estimateTokens(part));
    if (part.length > config.maxBlockChars) return passthrough("passthrough", estimateTokens(part), estimateTokens(part));
    if (config.protectedRegexes.some((re) => re.test(part))) return passthrough("passthrough", estimateTokens(part), estimateTokens(part)); // I10

    // A block that already carries tds markers is our own output from an
    // earlier session — never re-compress it (stable second pass).
    if (part.includes("[tds:")) {
      return passthrough("already-compressed", estimateTokens(part), estimateTokens(part));
    }

    // Wrapped tool output: compressors run on the INNER document; the wrapper
    // is re-attached around the result and the whole original goes to CCR.
    const spec: WrapperSpec | null = routed.unwrap ?? null;
    const target = spec ? spec.inner : part;
    let result: string | null = null;
    let resultComp: BlockCompressor | null = null;
    for (const comp of routed.candidates) {
      try {
        const r = comp.compress(target, ctx);
        if (r !== null && r.length < target.length) {
          // I8 in the loop: a lossy result needs the CCR; when it is disabled,
          // skip this candidate.
          if (comp.lossless !== true && !config.ccr.enabled) continue;
          const body = spec ? reassembleWrapper(spec, r) : r;
          if (body.length < part.length) {
            result = body; // I3 (whole block)
            resultComp = comp;
          }
        }
      } catch {
        /* I5 */
      }
      if (result !== null) break;
    }

    if (result === null) {
      return passthrough("passthrough", estimateTokens(part), estimateTokens(part));
    }

    // I8 — lossy compression requires the original to be stored.
    const lossless = resultComp?.lossless === true;
    let hash12: string | null = null;
    if (!lossless) {
      if (!config.ccr.enabled) {
        return passthrough("ccr-unavailable", estimateTokens(part), estimateTokens(part));
      }
      hash12 = await this.ccr.store(part);
      if (!hash12) {
        return passthrough("ccr-unavailable", estimateTokens(part), estimateTokens(part));
      }
    }

    let marked: string;
    if (lossless) {
      marked = result; // reformat: the output IS the data — no marker
    } else {
      const h = hash12!; // guaranteed non-null by the I8 block above
      marked = `${result}\n${renderMarker(h, estimateTokens(part), estimateTokens(result))}`;
    }
    // I3 with the marker included: the bytes the model sees must be strictly
    // smaller than the original block.
    if (marked.length >= part.length) {
      return passthrough("no-growth", estimateTokens(part), estimateTokens(part));
    }

    const ccrStored = lossless ? 0 : 1;
    transforms.push({
      transform: lossless ? "reformat" : "compressor",
      type: routed.type,
      tokensBefore: estimateTokens(part),
      tokensAfter: estimateTokens(marked),
      messageIndex,
      partIndex,
      ccrHash: hash12 ?? undefined,
    });
    return { out: marked, ccrStored, replaced: 1 };
  }

  // -------------------------------------------------------------------------
  // EngineMessage shape helpers (string | part-array content)
  // -------------------------------------------------------------------------

  private forwardForm(m: EngineMessage): ForwardText {
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((p) => (p.type === "text" && typeof p.text === "string" ? p.text : ""));
    }
    return null;
  }

  private toParts(m: EngineMessage): (string | null)[] {
    if (typeof m.content === "string") return [m.content];
    if (Array.isArray(m.content)) return originalParts(m);
    return [];
  }

  private writeParts(target: EngineMessage, original: EngineMessage, parts: (string | null)[]): void {
    if (typeof original.content === "string") {
      target.content = parts[0] ?? original.content;
      return;
    }
    if (Array.isArray(original.content)) {
      target.content = original.content.map((p, i) => {
        if (p.type !== "text" || parts[i] === null || parts[i] === p.text) return p;
        return { ...p, text: parts[i] };
      });
    }
  }

  private extractReferencedPaths(messages: EngineMessage[]): string[] {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role !== "user") continue;
      const text = messageText(m);
      return extractPathRefs(text);
    }
    return [];
  }

  private extractReferencedPathsCanonical(request: CanonicalRequest): string[] {
    for (let i = request.messages.length - 1; i >= 0; i--) {
      const m = request.messages[i];
      if (m.role !== "user") continue;
      const text = m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" ");
      return extractPathRefs(text);
    }
    return [];
  }
}

/** The text a part contributes to token accounting. */
function canonicalText(part: CanonicalPart): string {
  switch (part.kind) {
    case "text":
      return part.text;
    case "tool_result":
      return part.content;
    case "thinking":
      return part.text ?? "";
    default:
      return "";
  }
}

/**
 * The text a part is eligible for birth compression. Returns null for parts
 * the engine must never touch: assistant prose, images, tool calls, thinking,
 * and raw/provider-proprietary parts.
 */
function birthTargetText(part: CanonicalPart, role: string): string | null {
  if (part.kind === "tool_result") return part.content;
  if (part.kind === "text" && role !== "assistant") return part.text;
  return null;
}

/** Cheap path-reference extraction from a user turn (shared by both paths). */
function extractPathRefs(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(/([/\\][\w.$-]{2,}[/\\.\w-]{2,})/g)) paths.add(match[1]);
  for (const match of text.matchAll(/\b([\w-]+\.\w{1,5})(?![\w.])\b/g)) paths.add(match[1]);
  return [...paths].slice(0, 25);
}

/**
 * Convenience wrapper matching the Headroom `compress(messages)` shape.
 */
import { resolveEngineConfig } from "./config.ts";

export async function compressMessages(
  messages: EngineMessage[],
  options: Omit<CompressOptions, "config"> = {}
): Promise<CompressOutput> {
  const engine = new Engine(resolveEngineConfig(), options);
  return engine.compress(messages);
}

// Re-exported convenience (kept out of the class body for clarity).
export type { CanonicalMessage, CanonicalPart, CanonicalRequest };
