/**
 * Anthropic Messages adapter: /v1/messages and /messages.
 *
 * Serves Claude Code, DSH Anthropic provider, and Anthropic-compatible
 * gateways. Lossless guarantees (§3.2):
 *   - `thinking` / `redacted_thinking` / `cache_control` / `image` blocks are
 *     preserved verbatim (never modified, never reordered);
 *   - encode() mutates the original body in place, patching only changed
 *     `text` and `tool_result` content.
 *
 * Usage accounting (Critical rule, §4.2): Anthropic's `input_tokens` is
 * UNCACHED input only, so total input = uncached + cacheRead + cacheWrite.
 */
import type { Transform } from "node:stream";
import {
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type ToolDefinition,
} from "@token-disrespector/core";
import type { DecodeContext, EncodedBody, ProtocolAdapter, RouteMatch, UsageExtract, UsageTeeCallbacks, UsageTeeMeta } from "./types.ts";
import { createUsageTee } from "./sse-usage.ts";

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export const anthropicAdapter: ProtocolAdapter = {
  name: "anthropic",

  match(method: string, path: string): RouteMatch | null {
    if (method !== "POST") return null;
    if (path === "/v1/messages" || path === "/messages") {
      return { protocol: "anthropic-messages" };
    }
    return null;
  },

  decode(body: Record<string, unknown>, ctx: DecodeContext): CanonicalRequest | null {
    const wireMessages = body.messages;
    if (!Array.isArray(wireMessages)) return null;
    const model = typeof body.model === "string" ? body.model : ctx.match.pathModel ?? "";
    const stream = body.stream === true;
    const systemText = anthropicSystemText(body.system);

    const messages: CanonicalMessage[] = [];
    wireMessages.forEach((wm, index) => {
      messages.push(decodeAnthropicMessage(wm, index));
    });
    const tools = decodeAnthropicTools(body.tools);

    return {
      protocol: "anthropic-messages",
      provider: "anthropic",
      model,
      upstreamHost: ctx.upstreamHost,
      stream,
      systemText,
      tools,
      messages,
      receivedAtMs: ctx.receivedAtMs,
    };
  },

  encode(req: CanonicalRequest, originalBody: Record<string, unknown>): EncodedBody {
    let changed = false;
    const wireMessages = originalBody.messages;
    if (Array.isArray(wireMessages)) {
      req.messages.forEach((cm, i) => {
        const w = wireMessages[i];
        if (w && typeof w === "object" && !Array.isArray(w)) {
          if (patchAnthropicContent(w as Record<string, unknown>, cm)) changed = true;
        }
      });
    }
    return { changed, body: originalBody };
  },

  createUsageTee(meta: UsageTeeMeta, callbacks: UsageTeeCallbacks): Transform {
    return createUsageTee(this, meta, callbacks);
  },

  parseSseEvent(eventName: string | null, dataLine: string): UsageExtract | null {
    let obj: unknown;
    try {
      obj = JSON.parse(dataLine);
    } catch {
      return null;
    }
    const o = (obj ?? {}) as Record<string, unknown>;
    if (eventName === "message_start") {
      const message = o.message as Record<string, unknown> | undefined;
      const usage = (message?.usage ?? {}) as Record<string, unknown>;
      const uncached = num(usage.input_tokens);
      const cacheRead = num(usage.cache_read_input_tokens);
      const cacheWrite = num(usage.cache_creation_input_tokens);
      return {
        inputTokens: uncached + cacheRead + cacheWrite,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        uncachedInputTokens: uncached,
        outputTokens: 0,
      };
    }
    if (eventName === "message_delta") {
      const usage = (o.usage ?? {}) as Record<string, unknown>;
      return {
        inputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: num(usage.output_tokens),
      };
    }
    return null;
  },

  parseResponseUsage(rawJson: unknown): UsageExtract | null {
    const o = (rawJson ?? {}) as Record<string, unknown>;
    const usage = (o.usage ?? {}) as Record<string, unknown>;
    if (!("input_tokens" in usage) && !("output_tokens" in usage)) return null;
    const uncached = num(usage.input_tokens);
    const cacheRead = num(usage.cache_read_input_tokens);
    const cacheWrite = num(usage.cache_creation_input_tokens);
    return {
      inputTokens: uncached + cacheRead + cacheWrite,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      uncachedInputTokens: uncached,
      outputTokens: num(usage.output_tokens),
    };
  },
};

// ---------------------------------------------------------------------------
// Decode helpers
// ---------------------------------------------------------------------------

function anthropicSystemText(system: unknown): string {
  if (typeof system === "string") return system;
  if (Array.isArray(system)) {
    return system
      .map((b) => {
        if (b && typeof b === "object" && !Array.isArray(b) && (b as Record<string, unknown>).type === "text") {
          return (b as Record<string, unknown>).text as string | undefined;
        }
        return undefined;
      })
      .filter((t): t is string => typeof t === "string")
      .join("\n");
  }
  return "";
}

function decodeAnthropicMessage(raw: unknown, index: number): CanonicalMessage {
  const m = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const role = m.role === "assistant" ? "assistant" : "user";
  const parts: CanonicalPart[] = [];
  if (typeof m.content === "string") {
    parts.push({ kind: "text", text: m.content });
  } else if (Array.isArray(m.content)) {
    for (const block of m.content) {
      if (!block || typeof block !== "object" || Array.isArray(block)) continue;
      const b = block as Record<string, unknown>;
      const type = typeof b.type === "string" ? b.type : "";
      if (type === "text") {
        parts.push({
          kind: "text",
          text: typeof b.text === "string" ? b.text : "",
          opaque: b.cache_control !== undefined ? { cache_control: b.cache_control } : undefined,
        });
      } else if (type === "image") {
        const source = (b.source ?? {}) as Record<string, unknown>;
        parts.push({
          kind: "image",
          mimeType: typeof source.media_type === "string" ? source.media_type : "image/unknown",
          base64: typeof source.data === "string" ? source.data : undefined,
          rawWire: block,
        });
      } else if (type === "tool_use") {
        const name = typeof b.name === "string" ? b.name : "";
        const id = typeof b.id === "string" ? b.id : name;
        const input = (b.input ?? {}) as Record<string, unknown>;
        parts.push({
          kind: "tool_call",
          id,
          name,
          argumentsObj: input,
          argumentsRaw: JSON.stringify(input),
          opaque: b.cache_control !== undefined ? { cache_control: b.cache_control } : undefined,
        });
      } else if (type === "tool_result") {
        const toolCallId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
        const isError = b.is_error === true;
        const attachments = anthropicToolResultAttachments(b.content);
        parts.push({
          kind: "tool_result",
          toolCallId,
          content: anthropicToolResultContent(b.content),
          attachments: attachments.length > 0 ? attachments : undefined,
          isError,
        });
      } else if (type === "thinking") {
        parts.push({
          kind: "thinking",
          text: typeof b.thinking === "string" ? b.thinking : undefined,
          signature: typeof b.signature === "string" ? b.signature : undefined,
          redacted: false,
          rawWire: block,
        });
      } else if (type === "redacted_thinking") {
        parts.push({ kind: "thinking", redacted: true, rawWire: block });
      } else {
        parts.push({ kind: "raw", wireType: type || "unknown", rawWire: block });
      }
    }
  }
  return { index, role, parts };
}

function anthropicToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (b && typeof b === "object" && !Array.isArray(b) && (b as Record<string, unknown>).type === "text") {
          return (b as Record<string, unknown>).text as string | undefined;
        }
        return undefined;
      })
      .filter((t): t is string => typeof t === "string")
      .join("\n");
  }
  return "";
}

/** Non-text blocks (images, etc.) inside a tool_result content array. */
function anthropicToolResultAttachments(content: unknown): CanonicalPart[] {
  if (!Array.isArray(content)) return [];
  const out: CanonicalPart[] = [];
  for (const b of content) {
    if (!b || typeof b !== "object" || Array.isArray(b)) continue;
    const block = b as Record<string, unknown>;
    const type = typeof block.type === "string" ? block.type : "";
    if (type === "image") {
      const source = (block.source ?? {}) as Record<string, unknown>;
      out.push({
        kind: "image",
        mimeType: typeof source.media_type === "string" ? source.media_type : "image/unknown",
        base64: typeof source.data === "string" ? source.data : undefined,
        rawWire: block,
      });
    } else if (type !== "text") {
      out.push({ kind: "raw", wireType: type || "unknown", rawWire: block });
    }
  }
  return out;
}

function decodeAnthropicTools(tools: unknown): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((t) => {
    const o = (t ?? {}) as Record<string, unknown>;
    return {
      name: typeof o.name === "string" ? o.name : "",
      description: typeof o.description === "string" ? o.description : undefined,
      inputSchema: (o.input_schema ?? {}) as Record<string, unknown>,
      strict: false,
      rawWire: t,
    };
  });
}

// ---------------------------------------------------------------------------
// Encode helpers
// ---------------------------------------------------------------------------

function patchAnthropicContent(wire: Record<string, unknown>, cm: CanonicalMessage): boolean {
  if (typeof wire.content === "string") {
    const p = cm.parts[0];
    if (p && p.kind === "text" && p.text !== wire.content) {
      wire.content = p.text;
      return true;
    }
    return false;
  }
  if (!Array.isArray(wire.content)) return false;
  let changed = false;
  let pi = 0;
  for (const block of wire.content) {
    // Non-object blocks are skipped by decode() without pushing a part — do
    // NOT advance pi here or the canonical index desyncs.
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const b = block as Record<string, unknown>;
    const type = typeof b.type === "string" ? b.type : "";
    const cp = cm.parts[pi];
    if (type === "text") {
      if (cp && cp.kind === "text" && typeof b.text === "string" && cp.text !== b.text) {
        b.text = cp.text;
        changed = true;
      }
    } else if (type === "tool_result") {
      if (cp && cp.kind === "tool_result") {
        if (typeof b.content === "string") {
          if (cp.content !== b.content) {
            b.content = cp.content;
            changed = true;
          }
        } else if (Array.isArray(b.content)) {
          // Patch only text blocks, preserving non-text blocks (images, …).
          if (anthropicToolResultContent(b.content) !== cp.content) {
            const rebuilt: unknown[] = [];
            let inserted = false;
            for (const blk of b.content) {
              if (blk && typeof blk === "object" && !Array.isArray(blk) && (blk as Record<string, unknown>).type === "text") {
                if (!inserted) {
                  rebuilt.push({ ...(blk as Record<string, unknown>), text: cp.content });
                  inserted = true;
                }
                // additional text blocks are folded into cp.content — drop
              } else {
                rebuilt.push(blk); // preserve non-text blocks intact
              }
            }
            if (!inserted) rebuilt.unshift({ type: "text", text: cp.content });
            b.content = rebuilt;
            changed = true;
          }
        }
      }
    }
    pi++;
  }
  return changed;
}
