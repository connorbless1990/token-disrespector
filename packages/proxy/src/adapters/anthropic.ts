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
import type { DecodeContext, EncodedBody, EncodeOptions, ProtocolAdapter, RouteMatch, UsageExtract, UsageTeeCallbacks, UsageTeeMeta } from "./types.ts";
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

  encode(req: CanonicalRequest, originalBody: Record<string, unknown>, opts?: EncodeOptions): EncodedBody {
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
    if (opts?.toolsMutated === true) {
      // Rebuild `body.tools` FIRST, so the static-prefix cache breakpoint that
      // `applyAnthropicCacheControl` places lands on the rebuilt tool list (not
      // on a tool that `encodeAnthropicTools` is about to strip).
      encodeAnthropicTools(req, originalBody);
      changed = true;
    }
    if (applyAnthropicCacheControl(req, originalBody)) changed = true;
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
  const rebuilt: unknown[] = [];
  for (const block of wire.content) {
    // Non-object blocks are skipped by decode() without pushing a part — do
    // NOT advance pi here or the canonical index desyncs.
    if (!block || typeof block !== "object" || Array.isArray(block)) {
      rebuilt.push(block);
      continue;
    }
    const b = block as Record<string, unknown>;
    const type = typeof b.type === "string" ? b.type : "";
    const cp = cm.parts[pi];
    if (type === "text") {
      if (cp && cp.kind === "text" && typeof b.text === "string" && cp.text !== b.text) {
        b.text = cp.text;
        changed = true;
      }
      rebuilt.push(b);
    } else if (type === "image") {
      if (cp && cp.kind === "text") {
        // Phase B Class 1: an evicted image became a text stub.
        rebuilt.push({ type: "text", text: cp.text });
        changed = true;
      } else {
        rebuilt.push(b);
      }
    } else if (type === "tool_use") {
      if (cp && cp.kind === "tool_call" && cp.folded === true && cp.argumentsObj) {
        b.input = cp.argumentsObj;
        changed = true;
      }
      rebuilt.push(b);
    } else if (type === "tool_result") {
      if (cp && cp.kind === "tool_result") {
        if (typeof b.content === "string") {
          if (cp.content !== b.content) {
            b.content = cp.content;
            changed = true;
          }
        } else if (Array.isArray(b.content)) {
          const wireNonText = (b.content as unknown[]).filter(
            (blk) => blk && typeof blk === "object" && !Array.isArray(blk) && (blk as Record<string, unknown>).type !== "text"
          );
          const atts = cp.attachments ?? [];
          const attachmentsChanged = wireNonText.length !== atts.length;
          const originalText = anthropicToolResultContent(b.content);
          if (originalText !== cp.content || attachmentsChanged) {
            const rebuild: unknown[] = [];
            if (cp.content) rebuild.push({ type: "text", text: cp.content });
            for (const a of atts) {
              if ((a.kind === "image" || a.kind === "raw") && a.rawWire !== undefined) rebuild.push(a.rawWire);
            }
            b.content = rebuild;
            changed = true;
          }
        }
      }
      rebuilt.push(b);
    } else if (type === "thinking" || type === "redacted_thinking") {
      // Phase B rebase may mark a thinking/redacted_thinking block `dropped`
      // (its Anthropic prefix binding was invalidated by an earlier-message
      // mutation). Omit it, but keep `pi` advancing so the canonical part
      // index stays 1-to-1 with the remaining wire blocks. Non-dropped blocks
      // re-emit verbatim (signature + data byte-for-byte).
      if (cp && cp.kind === "thinking" && cp.dropped === true) {
        changed = true;
      } else {
        rebuilt.push(b);
      }
    } else {
      rebuilt.push(b);
    }
    pi++;
  }
  if (changed && rebuilt.length === 0) {
    // Anthropic rejects an empty content array; send a blank text block.
    rebuilt.push({ type: "text", text: " " });
  }
  if (changed) wire.content = rebuilt;
  return changed;
}

// ---------------------------------------------------------------------------
// Explicit cache_control breakpoint placement (§4.2B)
// ---------------------------------------------------------------------------

function countClientBreakpoints(body: Record<string, unknown>): number {
  let count = 0;
  const scan = (blocks: unknown): void => {
    if (!Array.isArray(blocks)) return;
    for (const b of blocks) {
      if (b && typeof b === "object" && !Array.isArray(b) && (b as Record<string, unknown>).cache_control !== undefined) count++;
    }
  };
  scan(body.system);
  scan(body.tools);
  const messages = body.messages;
  if (Array.isArray(messages)) {
    for (const m of messages) {
      if (!m || typeof m !== "object" || Array.isArray(m)) continue;
      scan((m as Record<string, unknown>).content);
    }
  }
  return count;
}

function hasStaticBreakpoint(body: Record<string, unknown>): boolean {
  const scan = (blocks: unknown): boolean =>
    Array.isArray(blocks) &&
    blocks.some((b) => b && typeof b === "object" && !Array.isArray(b) && (b as Record<string, unknown>).cache_control !== undefined);
  return scan(body.system) || scan(body.tools);
}

function applyAnthropicCacheControl(req: CanonicalRequest, body: Record<string, unknown>): boolean {
  if (req.protocol !== "anthropic-messages") return false;
  // Only manage breakpoints when the engine computed a frozen-epoch tail index;
  // an untouched request with no breakpoint stays lossless.
  if (req.cacheBreakpointMessageIndex === undefined) return false;
  let changed = false;
  let breakpoints = countClientBreakpoints(body);
  const add = (target: Record<string, unknown>): boolean => {
    if (breakpoints >= 4 || target.cache_control !== undefined) return false;
    target.cache_control = { type: "ephemeral" };
    breakpoints++;
    return true;
  };

  // Breakpoint 1 — static prefix (last tool / last system block), only when the
  // client has not already marked a static breakpoint (avoid double-marking).
  let placedStatic = false;
  if (!hasStaticBreakpoint(body)) {
    if (Array.isArray(body.tools) && body.tools.length > 0) {
      const last = body.tools[body.tools.length - 1] as Record<string, unknown>;
      if (last && typeof last === "object") placedStatic = add(last);
    }
    if (!placedStatic && Array.isArray(body.system) && body.system.length > 0) {
      const last = body.system[body.system.length - 1] as Record<string, unknown>;
      if (last && typeof last === "object") placedStatic = add(last);
    }
    if (!placedStatic && typeof body.system === "string" && breakpoints < 4 && (!Array.isArray(body.tools) || body.tools.length === 0)) {
      // Promote a bare string system to a text block with a breakpoint.
      body.system = [{ type: "text", text: body.system, cache_control: { type: "ephemeral" } }];
      breakpoints++;
      placedStatic = true;
    }
  }
  changed = changed || placedStatic;

  // Breakpoint 2 — frozen epoch tail.
  const idx = req.cacheBreakpointMessageIndex;
  if (idx !== undefined && Number.isInteger(idx) && Array.isArray(body.messages)) {
    const target = body.messages[idx];
    if (target && typeof target === "object" && !Array.isArray(target)) {
      const content = (target as Record<string, unknown>).content;
      if (Array.isArray(content) && content.length > 0) {
        const last = content[content.length - 1] as Record<string, unknown>;
        // Never place a breakpoint on a thinking block (Anthropic rejects it).
        if (last && typeof last === "object" && last.type !== "thinking" && last.type !== "redacted_thinking") {
          changed = add(last) || changed;
        }
      }
    }
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Deferred tool registry encode (Milestone 4): rebuild body.tools from req.tools
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Anthropic function tool wire shape: `{ name, description, input_schema }`. */
function anthropicToolWire(t: ToolDefinition): unknown {
  // Shallow-clone so `applyAnthropicCacheControl` can attach `cache_control`
  // to the rebuilt body WITHOUT mutating the ToolRegistry's cached rawWire
  // object (which would otherwise accumulate stale markers across turns).
  if (isRecord(t.rawWire)) return { ...t.rawWire };
  return {
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  };
}

/** Anthropic tool entries that are NOT standard function tools (server tools with `type` and no `input_schema`). */
function isAnthropicNonStandard(t: unknown): boolean {
  if (!isRecord(t)) return false;
  // A standard function tool is `{ name, description?, input_schema }`.
  return !(typeof t.name === "string" && t.name !== "" && t.input_schema !== undefined);
}

function encodeAnthropicTools(req: CanonicalRequest, body: Record<string, unknown>): void {
  const original = Array.isArray(body.tools) ? body.tools : [];
  const nonStandard = original.filter(isAnthropicNonStandard);
  body.tools = [...nonStandard, ...req.tools.map(anthropicToolWire)];
}
