/**
 * OpenAI-compatible adapter: /chat/completions and /responses.
 *
 * Serves OpenAI, GitHub Copilot, DeepSeek, Kimi (Moonshot), GLM (Zhipu),
 * vLLM, Ollama, llama.cpp, and MLX — anything speaking the OpenAI wire shape.
 *
 * Lossless guarantees (§3.2):
 *   - untouched parts re-emit their original wire object / text verbatim;
 *   - DeepSeek `reasoning_content` and OpenAI Responses item fields survive;
 *   - encode() mutates the original body in place (only patching changed
 *     text), so all untouched fields keep their original key order.
 */
import type { Transform } from "node:stream";
import {
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type ProviderKind,
  type ToolDefinition,
} from "@token-disrespector/core";
import type { DecodeContext, EncodedBody, EncodeOptions, ProtocolAdapter, RouteMatch, UsageExtract, UsageTeeCallbacks, UsageTeeMeta } from "./types.ts";
import { createUsageTee } from "./sse-usage.ts";
import { isLocalHost } from "../upstream.ts";

// ---------------------------------------------------------------------------
// Provider classification
// ---------------------------------------------------------------------------

export function detectProvider(upstreamHost: string, model: string): ProviderKind {
  const host = (upstreamHost ?? "").toLowerCase();
  const m = (model ?? "").toLowerCase();
  if (isLocalHost(upstreamHost)) return "local";
  if (host.includes("api.githubcopilot.com") || host.includes("api.business.githubcopilot.com")) return "copilot";
  if (host.includes("api.deepseek.com") || m.startsWith("deepseek-")) return "deepseek";
  if (host.includes("api.moonshot.cn") || host.includes("api.moonshot.ai") || m.startsWith("kimi-") || m.startsWith("moonshot-")) return "kimi";
  if (host.includes("open.bigmodel.cn") || host.includes("api.z.ai") || m.startsWith("glm-")) return "glm";
  if (host.includes("api.openai.com")) return "openai";
  return "openai";
}

// ---------------------------------------------------------------------------
// Usage extraction
// ---------------------------------------------------------------------------

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Parse tool-call arguments JSON only when it is a plain object (never null/array/primitives). */
function tryParseArgs(args: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    /* not JSON */
  }
  return undefined;
}

function chatUsage(u: unknown): UsageExtract {
  const usage = (u ?? {}) as Record<string, unknown>;
  const prompt = num(usage.prompt_tokens);
  const details = (usage.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const cached = Math.max(num(details.cached_tokens), num(usage.prompt_cache_hit_tokens));
  return {
    inputTokens: prompt,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    uncachedInputTokens: Math.max(0, prompt - cached),
    outputTokens: num(usage.completion_tokens),
  };
}

function responsesUsage(u: unknown): UsageExtract {
  const usage = (u ?? {}) as Record<string, unknown>;
  const input = num(usage.input_tokens);
  const details = (usage.input_tokens_details ?? {}) as Record<string, unknown>;
  const cached = num(details.cached_tokens);
  return {
    inputTokens: input,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    uncachedInputTokens: Math.max(0, input - cached),
    outputTokens: num(usage.output_tokens),
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export const openaiAdapter: ProtocolAdapter = {
  name: "openai",

  match(method: string, path: string): RouteMatch | null {
    if (method !== "POST") return null;
    if (path === "/chat/completions" || path === "/v1/chat/completions") {
      return { protocol: "openai-chat" };
    }
    if (path === "/responses" || path === "/v1/responses") {
      return { protocol: "openai-responses" };
    }
    return null;
  },

  decode(body: Record<string, unknown>, ctx: DecodeContext): CanonicalRequest | null {
    const protocol = ctx.match.protocol;
    const model = typeof body.model === "string" ? body.model : ctx.match.pathModel ?? "";
    const provider = detectProvider(ctx.upstreamHost, model);
    const stream = body.stream === true;

    if (protocol === "openai-chat") {
      const wireMessages = body.messages;
      if (!Array.isArray(wireMessages)) return null;
      const messages: CanonicalMessage[] = [];
      let systemText = "";
      wireMessages.forEach((wm, index) => {
        const m = decodeChatMessage(wm, index);
        messages.push(m);
        if ((m.role === "system" || m.role === "developer") && typeof messageTextOf(m) === "string") {
          systemText += (systemText ? "\n" : "") + (messageTextOf(m) as string);
        }
      });
      const tools = decodeChatTools(body.tools);
      return {
        protocol,
        provider,
        model,
        upstreamHost: ctx.upstreamHost,
        stream,
        systemText,
        tools,
        messages,
        receivedAtMs: ctx.receivedAtMs,
      };
    }

    // openai-responses
    const input = body.input;
    if (typeof input !== "string" && !Array.isArray(input)) return null;
    const messages: CanonicalMessage[] = [];
    let systemText = typeof body.instructions === "string" ? body.instructions : "";
    let index = 0;
    if (typeof input === "string") {
      messages.push({ index: index++, role: "user", parts: [textPart(input)] });
    } else {
      for (const item of input) {
        const m = decodeResponsesItem(item, index);
        if (m) {
          messages.push(m);
          index++;
        }
      }
    }
    if (messages.length === 0) return null;
    const tools = decodeResponsesTools(body.tools);
    return {
      protocol,
      provider,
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
    if (req.protocol === "openai-chat") {
      const wireMessages = originalBody.messages;
      if (Array.isArray(wireMessages)) {
        req.messages.forEach((cm, i) => {
          const w = wireMessages[i];
          if (w && typeof w === "object" && !Array.isArray(w)) {
            if (patchChatContent(w as Record<string, unknown>, cm)) changed = true;
            if (patchChatToolCalls(w as Record<string, unknown>, cm)) changed = true;
          }
        });
      }
      if (opts?.toolsMutated === true) {
        encodeChatTools(req, originalBody);
        changed = true;
      }
    } else {
      const input = originalBody.input;
      if (typeof input === "string") {
        const cm = req.messages[0];
        if (cm && cm.parts[0] && cm.parts[0].kind === "text" && cm.parts[0].text !== input) {
          originalBody.input = cm.parts[0].text;
          changed = true;
        }
      } else if (Array.isArray(input)) {
        let mi = 0;
        for (let idx = 0; idx < input.length; idx++) {
          const item = input[idx];
          if (!isMessageLikeResponsesItem(item)) continue;
          const cm = req.messages[mi++];
          if (!cm) continue;
          if (typeof item === "string") {
            const p = cm.parts[0];
            if (p && p.kind === "text" && p.text !== item) {
              input[idx] = p.text;
              changed = true;
            }
            continue;
          }
          if (patchResponsesItem(item, cm)) changed = true;
        }
      }
      if (opts?.toolsMutated === true) {
        encodeResponsesTools(req, originalBody);
        changed = true;
      }
    }
    return { changed, body: originalBody };
  },

  createUsageTee(meta: UsageTeeMeta, callbacks: UsageTeeCallbacks): Transform {
    return createUsageTee(this, meta, callbacks);
  },

  parseSseEvent(_eventName: string | null, dataLine: string): UsageExtract | null {
    let obj: unknown;
    try {
      obj = JSON.parse(dataLine);
    } catch {
      return null;
    }
    const o = (obj ?? {}) as Record<string, unknown>;
    if (o.usage) return chatUsage(o.usage);
    if (o.response && typeof o.response === "object") {
      const resp = o.response as Record<string, unknown>;
      if (resp.usage) return responsesUsage(resp.usage);
    }
    return null;
  },

  parseResponseUsage(rawJson: unknown): UsageExtract | null {
    const o = (rawJson ?? {}) as Record<string, unknown>;
    if (o.usage && typeof o.usage === "object") {
      const usage = o.usage as Record<string, unknown>;
      // Chat Completions vs Responses are distinguishable by field presence.
      if ("prompt_tokens" in usage || "completion_tokens" in usage) return chatUsage(usage);
      if ("input_tokens" in usage || "output_tokens" in usage) return responsesUsage(usage);
    }
    return null;
  },
};

// ---------------------------------------------------------------------------
// Decode helpers
// ---------------------------------------------------------------------------

function textPart(text: string): CanonicalPart {
  return { kind: "text", text };
}

function messageTextOf(m: CanonicalMessage): string {
  return m.parts.map((p) => (p.kind === "text" ? p.text : "")).join("\x1f");
}

/** Map a content part array into canonical parts (OpenAI `type` names). */
function partsFromContent(content: unknown): CanonicalPart[] {
  if (typeof content === "string") return [textPart(content)];
  if (!Array.isArray(content)) return [];
  const parts: CanonicalPart[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const p = raw as Record<string, unknown>;
    const type = typeof p.type === "string" ? p.type : "";
    if (type === "text" || type === "input_text" || type === "output_text") {
      parts.push({ kind: "text", text: typeof p.text === "string" ? p.text : "", opaque: restOf(p, ["type", "text"]) });
    } else if (type === "image_url" || type === "input_image" || type === "output_image") {
      parts.push(imagePart(p, type));
    } else if (type === "function_call" || type === "tool_use") {
      parts.push(functionCallPart(p, type));
    } else {
      parts.push({ kind: "raw", wireType: type || "unknown", rawWire: raw });
    }
  }
  return parts;
}

function imagePart(p: Record<string, unknown>, type: string): CanonicalPart {
  const url = typeof p.url === "string" ? p.url : undefined;
  const imageUrl = (typeof p.image_url === "object" && p.image_url !== null ? (p.image_url as Record<string, unknown>).url : undefined) as string | undefined;
  const src = (imageUrl ?? url) as string | undefined;
  const parsed = parseImageSrc(src);
  return {
    kind: "image",
    mimeType: parsed.mimeType,
    base64: parsed.base64,
    url: parsed.url,
    rawWire: p,
  };
}

function parseImageSrc(src: string | undefined): { mimeType: string; base64?: string; url?: string } {
  if (!src) return { mimeType: "image/unknown" };
  if (src.startsWith("data:")) {
    const m = /^data:([^;]+);base64,(.*)$/s.exec(src);
    if (m) return { mimeType: m[1], base64: m[2] };
    return { mimeType: "image/unknown", url: src };
  }
  return { mimeType: "image/unknown", url: src };
}

function functionCallPart(p: Record<string, unknown>, type: string): CanonicalPart {
  const fn = (typeof p.function === "object" && p.function !== null ? p.function : p) as Record<string, unknown>;
  const name = typeof fn.name === "string" ? fn.name : "";
  const id = typeof p.id === "string" ? p.id : name;
  const args = typeof fn.arguments === "string" ? fn.arguments : "";
  return {
    kind: "tool_call",
    id,
    name,
    argumentsObj: tryParseArgs(args),
    argumentsRaw: args,
    opaque: restOf(p, ["type", "function", "id", "name", "arguments"]),
  };
}

function decodeChatMessage(raw: unknown, index: number): CanonicalMessage {
  const m = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const role = mapRole(typeof m.role === "string" ? m.role : "user");
  const parts = partsFromContent(m.content);

  // assistant.tool_calls[] → ToolCallPart (arguments preserved raw).
  if (Array.isArray(m.tool_calls)) {
    for (const tc of m.tool_calls) {
      if (!tc || typeof tc !== "object") continue;
      const t = tc as Record<string, unknown>;
      const fn = (typeof t.function === "object" && t.function !== null ? t.function : {}) as Record<string, unknown>;
      const name = typeof fn.name === "string" ? fn.name : "";
      const id = typeof t.id === "string" ? t.id : name;
      const args = typeof fn.arguments === "string" ? fn.arguments : "";
      parts.push({
        kind: "tool_call",
        id,
        name,
        argumentsObj: tryParseArgs(args),
        argumentsRaw: args,
        opaque: restOf(t, ["type", "function", "id"]),
      });
    }
  }

  // DeepSeek reasoning_content → message-level opaque (verbatim on encode).
  const opaque: Record<string, unknown> = {};
  if (typeof m.reasoning_content === "string") opaque.reasoning_content = m.reasoning_content;

  // role "tool" → ToolResultPart.
  if (role === "tool") {
    const toolCallId = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
    const content = toolResultContent(m.content);
    return {
      index,
      role,
      parts: [{ kind: "tool_result", toolCallId, content, isError: false }],
      name: typeof m.name === "string" ? m.name : undefined,
      opaque,
    };
  }

  return {
    index,
    role,
    parts,
    name: typeof m.name === "string" ? m.name : undefined,
    opaque: Object.keys(opaque).length > 0 ? opaque : undefined,
  };
}

function toolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => {
      if (c && typeof c === "object" && !Array.isArray(c)) {
        const p = c as Record<string, unknown>;
        if (typeof p.text === "string") return p.text;
      }
      return typeof c === "string" ? c : "";
    }).join("\n");
  }
  return "";
}

function mapRole(role: string): "system" | "developer" | "user" | "assistant" | "tool" {
  switch (role) {
    case "system":
    case "developer":
    case "user":
    case "assistant":
    case "tool":
      return role;
    default:
      return "user";
  }
}

function decodeChatTools(tools: unknown): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  const out: ToolDefinition[] = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const o = t as Record<string, unknown>;
    const fn = (typeof o.function === "object" && o.function !== null ? o.function : {}) as Record<string, unknown>;
    out.push({
      name: typeof fn.name === "string" ? fn.name : "",
      description: typeof fn.description === "string" ? fn.description : undefined,
      inputSchema: fn.parameters as Record<string, unknown> | undefined,
      strict: fn.strict === true,
      rawWire: t,
    });
  }
  return out;
}

function decodeResponsesTools(tools: unknown): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  const out: ToolDefinition[] = [];
  for (const t of tools) {
    if (!t || typeof t !== "object") continue;
    const o = t as Record<string, unknown>;
    out.push({
      name: typeof o.name === "string" ? o.name : "",
      description: typeof o.description === "string" ? o.description : undefined,
      inputSchema: (o.parameters ?? o.input_schema) as Record<string, unknown> | undefined,
      strict: o.strict === true,
      rawWire: t,
    });
  }
  return out;
}

function decodeResponsesItem(item: unknown, index: number): CanonicalMessage | null {
  if (typeof item === "string") {
    return { index, role: "user", parts: [textPart(item)] };
  }
  if (!item || typeof item !== "object" || Array.isArray(item)) return null;
  const it = item as Record<string, unknown>;
  const type = typeof it.type === "string" ? it.type : "";
  if (type === "message") {
    const role = mapRole(typeof it.role === "string" ? it.role : "user");
    const parts = partsFromContent(it.content);
    return {
      index,
      role,
      parts,
      name: typeof it.name === "string" ? it.name : undefined,
      opaque: restOf(it, ["type", "role", "content", "name"]),
    };
  }
  if (type === "function_call") {
    const name = typeof it.name === "string" ? it.name : "";
    const args = typeof it.arguments === "string" ? it.arguments : "";
    return {
      index,
      role: "assistant",
      parts: [{ kind: "tool_call", id: typeof it.call_id === "string" ? it.call_id : name, name, argumentsObj: tryParseArgs(args), argumentsRaw: args, opaque: restOf(it, ["type", "name", "arguments", "call_id"]) }],
    };
  }
  if (type === "function_call_output") {
    const callId = typeof it.call_id === "string" ? it.call_id : "";
    const output = toolResultContent(it.output);
    return {
      index,
      role: "tool",
      parts: [{ kind: "tool_result", toolCallId: callId, content: output, isError: false, opaque: restOf(it, ["type", "call_id", "output"]) }],
    };
  }
  // reasoning / item_reference / web_search_call / anything else: not a message.
  return null;
}

function isMessageLikeResponsesItem(item: unknown): boolean {
  if (typeof item === "string") return true;
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const type = (item as Record<string, unknown>).type;
  return type === "message" || type === "function_call" || type === "function_call_output";
}

// ---------------------------------------------------------------------------
// Encode (in-place patch) helpers
// ---------------------------------------------------------------------------

function patchChatContent(wire: Record<string, unknown>, cm: CanonicalMessage): boolean {
  // Tool message: a single ToolResultPart holds the (concatenated) content.
  const first = cm.parts[0];
  if (first && first.kind === "tool_result") {
    if (typeof wire.content === "string") {
      if (first.content !== wire.content) {
        wire.content = first.content;
        return true;
      }
      return false;
    }
    if (Array.isArray(wire.content)) {
      if (toolResultContent(wire.content) !== first.content) {
        wire.content = first.content;
        return true;
      }
      return false;
    }
    return false;
  }

  // Normal message: string content = single text part; array = parts.
  if (typeof wire.content === "string") {
    const p = cm.parts[0];
    if (p && p.kind === "text" && p.text !== wire.content) {
      wire.content = p.text;
      return true;
    }
    return false;
  }
  if (Array.isArray(wire.content)) {
    let changed = false;
    let pi = 0;
    const rebuilt: unknown[] = [];
    for (const wp of wire.content) {
      // Non-object parts are skipped by decode() without pushing a part — do
      // NOT advance pi here or the canonical index desyncs.
      if (!wp || typeof wp !== "object" || Array.isArray(wp)) {
        rebuilt.push(wp);
        continue;
      }
      const t = (wp as Record<string, unknown>).type;
      const cp = cm.parts[pi];
      if (cp && cp.kind === "text" && (t === "text" || t === "input_text" || t === "output_text")) {
        const wtext = (wp as Record<string, unknown>).text;
        if (typeof wtext === "string" && cp.text !== wtext) {
          (wp as Record<string, unknown>).text = cp.text;
          changed = true;
        }
        rebuilt.push(wp);
      } else if (cp && cp.kind === "text" && (t === "image_url" || t === "input_image" || t === "output_image")) {
        // Phase B Class 1: an evicted image became a text stub.
        rebuilt.push({ type: "text", text: cp.text });
        changed = true;
      } else {
        rebuilt.push(wp);
      }
      pi++;
    }
    if (changed) wire.content = rebuilt;
    return changed;
  }
  return false;
}

/** Re-serialize folded assistant `tool_calls[].function.arguments` (Phase B Class 3). */
function patchChatToolCalls(wire: Record<string, unknown>, cm: CanonicalMessage): boolean {
  const wireCalls = wire.tool_calls;
  if (!Array.isArray(wireCalls)) return false;
  let changed = false;
  let ci = 0;
  for (const tc of wireCalls) {
    if (!tc || typeof tc !== "object" || Array.isArray(tc)) continue;
    // Find the next canonical tool_call part.
    let cp: CanonicalPart | undefined;
    while (ci < cm.parts.length && cm.parts[ci].kind !== "tool_call") ci++;
    cp = cm.parts[ci];
    if (cp && cp.kind === "tool_call" && cp.folded === true && cp.argumentsObj) {
      const fn = (tc as Record<string, unknown>).function;
      const serialized = JSON.stringify(cp.argumentsObj);
      if (fn && typeof fn === "object" && !Array.isArray(fn)) {
        if ((fn as Record<string, unknown>).arguments !== serialized) {
          (fn as Record<string, unknown>).arguments = serialized;
          changed = true;
        }
      }
    }
    ci++;
  }
  return changed;
}

function patchResponsesItem(item: unknown, cm: CanonicalMessage): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const it = item as Record<string, unknown>;
  const type = it.type;
  if (type === "message") {
    if (typeof it.content === "string") {
      const p = cm.parts[0];
      if (p && p.kind === "text" && p.text !== it.content) {
        it.content = p.text;
        return true;
      }
      return false;
    }
    if (Array.isArray(it.content)) {
      let changed = false;
      let pi = 0;
      const rebuilt: unknown[] = [];
      for (const wp of it.content) {
        if (!wp || typeof wp !== "object" || Array.isArray(wp)) {
          rebuilt.push(wp);
          continue;
        }
        const t = (wp as Record<string, unknown>).type;
        const cp = cm.parts[pi];
        if (cp && cp.kind === "text" && (t === "text" || t === "input_text" || t === "output_text")) {
          const wtext = (wp as Record<string, unknown>).text;
          if (typeof wtext === "string" && cp.text !== wtext) {
            (wp as Record<string, unknown>).text = cp.text;
            changed = true;
          }
          rebuilt.push(wp);
        } else if (cp && cp.kind === "text" && (t === "input_image" || t === "output_image" || t === "image_url")) {
          rebuilt.push({ type: "input_text", text: cp.text });
          changed = true;
        } else {
          rebuilt.push(wp);
        }
        pi++;
      }
      if (changed) it.content = rebuilt;
      return changed;
    }
  }
  if (type === "function_call") {
    const p = cm.parts[0];
    if (p && p.kind === "tool_call" && p.folded === true && p.argumentsObj) {
      const serialized = JSON.stringify(p.argumentsObj);
      if (it.arguments !== serialized) {
        it.arguments = serialized;
        return true;
      }
    }
    return false;
  }
  if (type === "function_call_output") {
    const p = cm.parts[0];
    if (p && p.kind === "tool_result") {
      // Decode concatenated the original output into `content`; a mutation
      // replaces the whole output with a single string (valid Responses form).
      if (toolResultContent(it.output) !== p.content) {
        it.output = p.content;
        return true;
      }
    }
  }
  return false;
}

/** Shallow-copy the object minus the listed keys (extra provider fields). */
function restOf(o: Record<string, unknown>, omit: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!omit.includes(k)) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Deferred tool registry encode (Milestone 4): rebuild body.tools from req.tools
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** OpenAI Chat Completions function tool wire shape. */
function chatToolWire(t: ToolDefinition): unknown {
  if (isRecord(t.rawWire) && isRecord(t.rawWire.function)) return t.rawWire;
  return {
    type: "function",
    function: {
      name: t.name,
      description: t.description ?? "",
      parameters: t.inputSchema ?? { type: "object", properties: {} },
    },
  };
}

/** OpenAI Responses function tool wire shape. */
function responsesToolWire(t: ToolDefinition): unknown {
  if (isRecord(t.rawWire)) return t.rawWire;
  return {
    type: "function",
    name: t.name,
    description: t.description ?? "",
    parameters: t.inputSchema ?? { type: "object", properties: {} },
  };
}

/** Chat Completions tool entries that are NOT function tools (web_search, file_search, …). */
function isChatNonFunction(t: unknown): boolean {
  return isRecord(t) && !isRecord(t.function);
}

/** Responses tool entries that are NOT function tools (no `name`). */
function isResponsesNonFunction(t: unknown): boolean {
  return isRecord(t) && (typeof t.name !== "string" || t.name === "");
}

function encodeChatTools(req: CanonicalRequest, body: Record<string, unknown>): void {
  const original = Array.isArray(body.tools) ? body.tools : [];
  const nonFunction = original.filter(isChatNonFunction);
  body.tools = [...nonFunction, ...req.tools.map(chatToolWire)];
}

function encodeResponsesTools(req: CanonicalRequest, body: Record<string, unknown>): void {
  const original = Array.isArray(body.tools) ? body.tools : [];
  const nonFunction = original.filter(isResponsesNonFunction);
  body.tools = [...nonFunction, ...req.tools.map(responsesToolWire)];
}
