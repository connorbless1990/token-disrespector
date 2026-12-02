/**
 * Zero-buffering SSE usage tee.
 *
 * A `node:stream` Transform that taps the upstream response to extract usage
 * telemetry WITHOUT adding latency or modifying a single response byte:
 *
 *   - every chunk is pushed downstream immediately (`this.push(chunk); cb()`);
 *   - a synchronous, bounded tap scans for SSE usage lines (fast substring
 *     pre-filter) or accumulates a small non-streaming JSON body;
 *   - all telemetry parsing is wrapped in try/catch so a malformed frame can
 *     never abort or stall the client stream (I5).
 *
 * Guards:
 *   - SSE line scratch capped at 64 KiB per line;
 *   - non-SSE JSON buffer capped at 2 MiB (beyond which telemetry is skipped);
 *   - ttftMs recorded on the first non-empty chunk.
 */
import { Transform } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { UsageTelemetry } from "@token-disrespector/core";
import { emptyExtract, mergeExtract, type UsageExtract, type UsageTeeCallbacks, type UsageTeeMeta } from "./types.ts";

export interface UsageParser {
  parseSseEvent(eventName: string | null, dataLine: string): UsageExtract | null;
  parseResponseUsage(rawJson: unknown): UsageExtract | null;
}

const MAX_SSE_LINE_BYTES = 64 * 1024;
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
/** Fast substring pre-filter: only these lines are worth a JSON.parse. */
const SSE_FILTER_TOKENS = ["usage", "message_start", "message_delta"];

export function createUsageTee(
  parser: UsageParser,
  meta: UsageTeeMeta,
  callbacks: UsageTeeCallbacks
): Transform {
  const isSse = (meta.contentType ?? "").toLowerCase().includes("text/event-stream");
  let startedAt = meta.startedAtMs;
  let ttftMs = 0;
  let sawContent = false;

  // SSE line framing state.
  const sseDecoder = new StringDecoder("utf8");
  let lineScratch = "";
  let currentEvent: string | null = null;
  let sseDisabled = false;
  // Non-streaming JSON accumulation state.
  const jsonChunks: Buffer[] = [];
  let jsonBytes = 0;
  let jsonDisabled = false;

  // Accumulated usage (merged across events).
  let acc: UsageExtract = emptyExtract();
  let emitted = false;

  const finalizeUsage = (): UsageTelemetry | null => {
    // Anthropic accounting: input_tokens is uncached-only; total input is
    // uncached + cacheRead + cacheWrite. Providers that report a total
    // directly (OpenAI/Gemini) leave inputTokens non-zero already.
    if (acc.inputTokens === 0) {
      acc.inputTokens = acc.uncachedInputTokens + acc.cacheReadTokens + acc.cacheWriteTokens;
    }
    if (acc.inputTokens === 0 && acc.outputTokens === 0 && acc.cacheReadTokens === 0 && acc.cacheWriteTokens === 0 && acc.uncachedInputTokens === 0) {
      return null; // nothing observed
    }
    return {
      provider: meta.provider,
      model: meta.model,
      protocol: meta.protocol,
      inputTokens: acc.inputTokens,
      cacheReadTokens: acc.cacheReadTokens,
      cacheWriteTokens: acc.cacheWriteTokens,
      uncachedInputTokens: acc.uncachedInputTokens,
      outputTokens: acc.outputTokens,
      ttftMs: ttftMs,
      latencyMs: Date.now() - startedAt,
      estimatedInputTokens: meta.estimatedInputTokens,
      timestampMs: Date.now(),
    };
  };

  const emit = (): void => {
    if (emitted) return;
    emitted = true;
    try {
      const usage = finalizeUsage();
      if (usage) callbacks.onUsage(usage);
    } catch {
      /* I5 — telemetry failure never propagates */
    }
  };

  const tapSseLine = (line: string): void => {
    if (line === "") {
      // Blank separator between SSE events — reset the current event name.
      currentEvent = null;
      return;
    }
    if (line.startsWith(":")) return; // SSE comment
    if (line.startsWith("event:")) {
      currentEvent = line.slice("event:".length).trim() || null;
      return;
    }
    if (!line.startsWith("data:")) return;
    const data = line.slice("data:".length).trim();
    if (data === "" || data === "[DONE]") return;
    if (!SSE_FILTER_TOKENS.some((t) => data.includes(t))) return; // fast pre-filter
    try {
      const ex = parser.parseSseEvent(currentEvent, data);
      if (ex) acc = mergeExtract(acc, ex);
    } catch {
      /* I5 */
    }
  };

  const tap = (chunk: Buffer): void => {
    // Record TTFT on the first byte of upstream content.
    if (!sawContent && chunk.length > 0) {
      sawContent = true;
      ttftMs = Date.now() - startedAt;
    }
    if (isSse) {
      if (sseDisabled) return;
      // StringDecoder keeps any split multi-byte UTF-8 sequence buffered so
      // line framing never corrupts on chunk boundaries.
      lineScratch += sseDecoder.write(chunk);
      let nl: number;
      while ((nl = lineScratch.indexOf("\n")) >= 0) {
        const line = lineScratch.slice(0, nl).replace(/\r$/, "");
        lineScratch = lineScratch.slice(nl + 1);
        tapSseLine(line);
      }
      if (lineScratch.length > MAX_SSE_LINE_BYTES) {
        // A single pathological line: stop tapping, keep pure passthrough.
        lineScratch = "";
        sseDisabled = true;
      }
    } else {
      if (jsonDisabled) return;
      jsonBytes += chunk.length;
      if (jsonBytes > MAX_JSON_BODY_BYTES) {
        jsonChunks.length = 0;
        jsonDisabled = true;
        return;
      }
      jsonChunks.push(chunk);
    }
  };

  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      // Immediate pass-through — zero wait, zero backpressure.
      this.push(chunk);
      try {
        tap(chunk);
      } catch {
        /* I5 */
      }
      cb();
    },
    flush(cb) {
      try {
        if (isSse && !sseDisabled) {
          // Flush any trailing decoder bytes + a final line with no trailing
          // newline (some upstreams omit the closing blank line).
          lineScratch += sseDecoder.end();
          const finalLine = lineScratch.replace(/\r$/, "");
          if (finalLine !== "") tapSseLine(finalLine);
          lineScratch = "";
        }
        if (!isSse && !jsonDisabled && jsonChunks.length > 0) {
          const raw = Buffer.concat(jsonChunks).toString("utf8");
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            parsed = undefined;
          }
          if (parsed !== undefined) {
            const ex = parser.parseResponseUsage(parsed);
            if (ex) acc = mergeExtract(acc, ex);
          }
        }
        emit();
      } catch {
        /* I5 */
      }
      cb();
    },
  });
}
