/**
 * compressMessages / Engine — the public entry point.
 *
 * v2 keeps two surfaces:
 *   - `engine.compress(messages)` — the legacy EngineMessage birth-only pass
 *     (backward-compatible for `packages/evals` and `tds simulate`);
 *   - `engine.process(canonicalRequest)` — the full two-phase lifecycle engine
 *     (Phase A birth + Phase B atomic epoch rebase), used by the proxy.
 */
import { CcrStore } from "./ccr.ts";
import { BirthPipeline } from "./birth.ts";
import { CacheModel, type ConfiguredProfile } from "./cache-model.ts";
import { ContentRouter } from "./compressors/index.ts";
import { estimateTokens } from "./estimate.ts";
import { LifecycleEngine, type LifecycleOutput } from "./lifecycle.ts";
import type {
  CompressContext,
  CompressResult,
  EngineMessage,
  ResolvedEngineConfig,
  TransformRecord,
} from "./types.ts";
import type { CanonicalMessage, CanonicalPart, CanonicalRequest, UsageTelemetry } from "./ir.ts";
import type { TurnMeta } from "./cache-model.ts";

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
  /** Inject a cache model (tests use in-memory). */
  cacheModel?: CacheModel;
  /** Clock injection for lifecycle idle-time tests. */
  now?: () => number;
  /** Paths referenced in the latest user message (search-compressor protection). */
  referencedPaths?: string[];
  /** Filename hint for file-read style blocks. */
  fileHint?: string;
}

export interface CompressOutput extends CompressResult {
  /** Per-message forwarded text (null = unchanged original). */
  forwardTexts: ForwardText[];
}

/** Result of processing a CanonicalRequest through the lifecycle engine. */
export interface ProcessOutput extends LifecycleOutput {}

export class Engine {
  private readonly ccr: CcrStore;
  private readonly router: ContentRouter;
  private readonly birth: BirthPipeline;
  readonly cacheModel: CacheModel;
  private readonly lifecycle: LifecycleEngine;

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
    this.birth = new BirthPipeline(config, this.ccr, this.router);
    this.cacheModel = options.cacheModel ?? new CacheModel(config.profile as ConfiguredProfile, config.pricingOverrides);
    this.lifecycle = new LifecycleEngine({ config, ccr: this.ccr, birth: this.birth, cacheModel: this.cacheModel, now: options.now });
  }

  /** Exposed for tests and diagnostics. */
  get ccrStore(): CcrStore {
    return this.ccr;
  }

  get sessionsCount(): number {
    return this.lifecycle.sessionsCount;
  }
  get rebasesTotal(): number {
    return this.lifecycle.rebasesTotal;
  }
  get modelStates() {
    return this.lifecycle.modelStates;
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
   * Process a wire-neutral `CanonicalRequest` through the two-phase lifecycle
   * engine. Mutates `request.messages` to the frozen outbound forms.
   */
  async process(request: CanonicalRequest): Promise<ProcessOutput> {
    return this.lifecycle.process(request);
  }

  /** Feed a closed-loop usage observation back into the cache model (I12). */
  observeUsage(usage: UsageTelemetry, turnMeta?: TurnMeta): void {
    this.lifecycle.observeUsage(usage, turnMeta);
  }

  // -------------------------------------------------------------------------
  // Shared birth-compression core (EngineMessage path delegates to BirthPipeline)
  // -------------------------------------------------------------------------

  private compressPart(
    part: string,
    ctx: CompressContext,
    messageIndex: number,
    partIndex: number,
    transforms: TransformRecord[]
  ): Promise<{ out: string; ccrStored: number; replaced: number } | null> {
    return this.birth.compressText(part, ctx, messageIndex, partIndex, transforms);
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
}

/** Cheap path-reference extraction from a user turn (EngineMessage path). */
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
