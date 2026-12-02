/**
 * BirthPipeline — Phase A (Birth v2, S = 0).
 *
 * A single block of freshly-arriving text is unwrapped, routed through the
 * five lean compressors, stored in CCR first (I8), and replaced only when the
 * marked result is strictly smaller than the original (I3). Shared by both the
 * EngineMessage `compress()` path and the canonical `LifecycleEngine`.
 */
import { CcrStore, renderMarker } from "./ccr.ts";
import { ContentRouter } from "./compressors/index.ts";
import { countWords, estimateTokens } from "./estimate.ts";
import { detectAnyWrapper, reassembleWrapper, type WrapperSpec } from "./unwrap.ts";
import type { BlockCompressor, CompressContext, ResolvedEngineConfig, TransformRecord } from "./types.ts";
import type { CanonicalPart, CanonicalRequest } from "./ir.ts";

export interface BirthResult {
  out: string;
  ccrStored: number;
  replaced: number;
}

export class BirthPipeline {
  readonly config: ResolvedEngineConfig;
  readonly ccr: CcrStore;
  readonly router: ContentRouter;

  constructor(config: ResolvedEngineConfig, ccr: CcrStore, router: ContentRouter) {
    this.config = config;
    this.ccr = ccr;
    this.router = router;
  }

  /** Extract paths referenced in the latest user turn (search/code protection). */
  extractReferencedPaths(request: CanonicalRequest): string[] {
    for (let i = request.messages.length - 1; i >= 0; i--) {
      const m = request.messages[i];
      if (m.role !== "user") continue;
      const text = m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" ");
      return extractPathRefs(text);
    }
    return [];
  }

  /** Extract a filename hint for a tool_result part (from the wrapper). */
  extractFileHint(request: CanonicalRequest, messageIndex: number, partIndex: number): string | undefined {
    const msg = request.messages[messageIndex];
    if (!msg) return undefined;
    const part = msg.parts[partIndex];
    if (!part || part.kind !== "tool_result") return undefined;
    const spec = detectAnyWrapper(part.content);
    return spec?.filePath ?? spec?.path;
  }

  /** Compress one text block (I3/I4/I5/I8/I10). Returns null on passthrough. */
  async compressText(
    part: string,
    ctx: CompressContext,
    messageIndex: number,
    partIndex: number,
    transforms: TransformRecord[]
  ): Promise<BirthResult | null> {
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
      hash12 = await this.ccr.store(part, { kind: "text", filePath: spec?.filePath ?? spec?.path, turnBorn: messageIndex });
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
}

/** The text a part contributes to token accounting. */
export function canonicalText(part: CanonicalPart): string {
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
export function birthTargetText(part: CanonicalPart, role: string): string | null {
  if (part.kind === "tool_result") return part.content;
  if (part.kind === "text" && role !== "assistant") return part.text;
  return null;
}

/** Cheap path-reference extraction from a user turn. */
export function extractPathRefs(text: string): string[] {
  const paths = new Set<string>();
  for (const match of text.matchAll(/([/\\][\w.$-]{2,}[/\\.\w-]{2,})/g)) paths.add(match[1]);
  for (const match of text.matchAll(/\b([\w-]+\.\w{1,5})(?![\w.])\b/g)) paths.add(match[1]);
  return [...paths].slice(0, 25);
}
