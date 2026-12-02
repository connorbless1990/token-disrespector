/**
 * Protocol adapter contract + shared wire-neutral types.
 *
 * Each adapter decodes a wire request into a `CanonicalRequest`, hands it to
 * the engine, and encodes the result back onto the original wire body. The
 * adapter also supplies usage parsing (streaming SSE + non-streaming JSON)
 * for the zero-buffering usage tee.
 */
import type { Transform } from "node:stream";
import type { CanonicalRequest, ProviderKind, UsageTelemetry, WireProtocol } from "@token-disrespector/core";

export interface RouteMatch {
  readonly protocol: WireProtocol;
  /** Model extracted from URL path (Gemini) when absent from JSON body. */
  readonly pathModel?: string;
  readonly isStreamRoute?: boolean;
}

export interface DecodeContext {
  readonly path: string;
  readonly upstreamHost: string;
  readonly match: RouteMatch;
  readonly receivedAtMs: number;
}

export interface EncodedBody {
  /** True if the wire body was modified relative to the inbound JSON. */
  readonly changed: boolean;
  /** Mutated JSON object ready for JSON.stringify (only serialized when changed === true). */
  readonly body: Record<string, unknown>;
}

/**
 * Options controlling how an adapter encodes a `CanonicalRequest` back onto
 * the original wire body. `toolsMutated` is set by the v2.1 deferred tool
 * registry (`--defer-tools`) when `req.tools` was rewritten and the wire
 * `body.tools` must be rebuilt accordingly.
 */
export interface EncodeOptions {
  readonly toolsMutated?: boolean;
}

/**
 * Token-only usage extraction (before timing is attached by the tee). Each
 * field is concrete; 0 means "not reported". The tee merges partial extracts
 * across SSE events and computes the Anthropic input-token total.
 */
export interface UsageExtract {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
}

export interface UsageTeeCallbacks {
  readonly onUsage: (usage: UsageTelemetry) => void;
}

export interface UsageTeeMeta {
  readonly provider: ProviderKind;
  readonly model: string;
  readonly protocol: WireProtocol;
  readonly estimatedInputTokens: number;
  readonly startedAtMs: number;
  readonly contentType: string;
}

export interface ProtocolAdapter {
  readonly name: string;
  match(method: string, path: string): RouteMatch | null;
  decode(body: Record<string, unknown>, ctx: DecodeContext): CanonicalRequest | null;
  encode(req: CanonicalRequest, originalBody: Record<string, unknown>, opts?: EncodeOptions): EncodedBody;
  /**
   * Create a zero-buffering tap over the upstream HTTP response stream.
   * Calls `onUsage` once the final usage chunk (or JSON body) is observed.
   */
  createUsageTee(meta: UsageTeeMeta, callbacks: UsageTeeCallbacks): Transform;
  /** Extract token counts from one SSE event (event name + `data:` payload). */
  parseSseEvent(eventName: string | null, dataLine: string): UsageExtract | null;
  /** Extract token counts from a non-streaming JSON response body. */
  parseResponseUsage(rawJson: unknown): UsageExtract | null;
}

/** Return a zero-valued usage extract. */
export function emptyExtract(): UsageExtract {
  return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0, outputTokens: 0 };
}

/** Merge two partial extracts field-wise (max — disjoint fields across events). */
export function mergeExtract(a: UsageExtract, b: UsageExtract): UsageExtract {
  return {
    inputTokens: Math.max(a.inputTokens, b.inputTokens),
    cacheReadTokens: Math.max(a.cacheReadTokens, b.cacheReadTokens),
    cacheWriteTokens: Math.max(a.cacheWriteTokens, b.cacheWriteTokens),
    uncachedInputTokens: Math.max(a.uncachedInputTokens, b.uncachedInputTokens),
    outputTokens: Math.max(a.outputTokens, b.outputTokens),
  };
}
