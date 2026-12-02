/**
 * Gemini adapter: generateContent / streamGenerateContent.
 *
 * Matches `/:version/models/:model:generateContent` (and
 * `:streamGenerateContent`) for v1/v1beta/v1alpha. Lossless guarantees:
 *   - `thought`/`thoughtSignature`/`fileData`/`executableCode`/
 *     `codeExecutionResult` parts are preserved verbatim;
 *   - encode() mutates the original body in place, patching only changed
 *     `text` and `functionResponse` parts.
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

const GEMINI_ROUTE_RE = /^\/(v1(?:beta|alpha)?)\/models\/([^/:]+):(generateContent|streamGenerateContent)$/;

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

export const geminiAdapter: ProtocolAdapter = {
  name: "gemini",

  match(method: string, path: string): RouteMatch | null {
    if (method !== "POST") return null;
    const m = GEMINI_ROUTE_RE.exec(path);
    if (!m) return null;
    return {
      protocol: "gemini-generate",
      pathModel: decodeURIComponent(m[2]),
      isStreamRoute: m[3] === "streamGenerateContent",
    };
  },

  decode(body: Record<string, unknown>, ctx: DecodeContext): CanonicalRequest | null {
    const wireContents = body.contents;
    if (!Array.isArray(wireContents)) return null;
    const model = typeof body.model === "string" ? body.model : ctx.match.pathModel ?? "";
    const stream = body.stream === true || ctx.match.isStreamRoute === true;

    const messages: CanonicalMessage[] = [];
    // Per-request FIFO pairing of id-less `functionCall` → `functionResponse`
    // parts: Gemini's wire format carries only `name`, so N parallel calls to
    // the same tool would otherwise collide on `id = name`. Positional IDs are
    // deterministic across turns (msgIndex/partIndex are stable for a prefix),
    // so they never disturb KV-cache fingerprinting.
    const pendingCallsByName = new Map<string, string[]>();
    wireContents.forEach((wc, index) => {
      messages.push(decodeGeminiContent(wc, index, pendingCallsByName));
    });
    const systemText = geminiSystemText(body.systemInstruction);
    const tools = decodeGeminiTools(body.tools);

    return {
      protocol: "gemini-generate",
      provider: "gemini",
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
    const wireContents = originalBody.contents;
    if (Array.isArray(wireContents)) {
      req.messages.forEach((cm, i) => {
        const wc = wireContents[i];
        if (wc && typeof wc === "object" && !Array.isArray(wc)) {
          if (patchGeminiParts(wc as Record<string, unknown>, cm)) changed = true;
        }
      });
    }
    if (opts?.toolsMutated === true) {
      encodeGeminiTools(req, originalBody);
      changed = true;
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
    return usageMetadataExtract(o.usageMetadata);
  },

  parseResponseUsage(rawJson: unknown): UsageExtract | null {
    const o = (rawJson ?? {}) as Record<string, unknown>;
    return usageMetadataExtract(o.usageMetadata);
  },
};

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

function usageMetadataExtract(u: unknown): UsageExtract | null {
  if (!u || typeof u !== "object") return null;
  const m = u as Record<string, unknown>;
  const prompt = num(m.promptTokenCount);
  const cached = num(m.cachedContentTokenCount);
  const candidates = num(m.candidatesTokenCount);
  const thoughts = num(m.thoughtsTokenCount);
  return {
    inputTokens: prompt,
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    uncachedInputTokens: Math.max(0, prompt - cached),
    outputTokens: candidates + thoughts,
  };
}

// ---------------------------------------------------------------------------
// Decode helpers
// ---------------------------------------------------------------------------

function geminiSystemText(systemInstruction: unknown): string {
  if (!systemInstruction || typeof systemInstruction !== "object" || Array.isArray(systemInstruction)) return "";
  const parts = (systemInstruction as Record<string, unknown>).parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) => {
      if (p && typeof p === "object" && !Array.isArray(p)) return (p as Record<string, unknown>).text as string | undefined;
      return undefined;
    })
    .filter((t): t is string => typeof t === "string")
    .join("\n");
}

function decodeGeminiContent(raw: unknown, index: number, pendingCallsByName: Map<string, string[]>): CanonicalMessage {
  const wc = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const role = wc.role === "model" ? "assistant" : "user";
  const parts: CanonicalPart[] = [];
  if (Array.isArray(wc.parts)) {
    for (const p of wc.parts) {
      if (!p || typeof p !== "object" || Array.isArray(p)) continue;
      // `parts.length` is the canonical part index — it counts only object
      // parts, exactly mirroring patchGeminiParts()'s `pi` counter.
      const partIndex = parts.length;
      parts.push(decodeGeminiPart(p as Record<string, unknown>, index, partIndex, pendingCallsByName));
    }
  }
  return { index, role, parts };
}

function decodeGeminiPart(
  p: Record<string, unknown>,
  msgIndex: number,
  partIndex: number,
  pendingCallsByName: Map<string, string[]>
): CanonicalPart {
  // Thinking part — verbatim (including thoughtSignature).
  if (p.thought === true) {
    return {
      kind: "thinking",
      text: typeof p.text === "string" ? p.text : undefined,
      signature: typeof p.thoughtSignature === "string" ? p.thoughtSignature : undefined,
      redacted: false,
      rawWire: p,
    };
  }
  if (typeof p.text === "string") {
    return { kind: "text", text: p.text };
  }
  if (p.inlineData && typeof p.inlineData === "object") {
    const d = p.inlineData as Record<string, unknown>;
    const mimeType = typeof d.mimeType === "string" ? d.mimeType : "";
    const data = typeof d.data === "string" ? d.data : undefined;
    if (mimeType.startsWith("image/")) {
      return { kind: "image", mimeType, base64: data, rawWire: p };
    }
    return { kind: "raw", wireType: "inlineData", rawWire: p };
  }
  if (p.functionCall && typeof p.functionCall === "object") {
    const fc = p.functionCall as Record<string, unknown>;
    const name = typeof fc.name === "string" ? fc.name : "";
    const args = fc.args ?? {};
    const argsRaw = JSON.stringify(args);
    let id: string;
    if (typeof fc.id === "string" && fc.id.length > 0) {
      id = fc.id;
    } else {
      id = `gemini_call_${msgIndex}_${partIndex}`;
      const queue = pendingCallsByName.get(name);
      if (queue) queue.push(id);
      else pendingCallsByName.set(name, [id]);
    }
    return {
      kind: "tool_call",
      id,
      name,
      argumentsObj: args as Record<string, unknown>,
      argumentsRaw: argsRaw,
      opaque: p.thoughtSignature !== undefined ? { thoughtSignature: p.thoughtSignature } : undefined,
    };
  }
  if (p.functionResponse && typeof p.functionResponse === "object") {
    const fr = p.functionResponse as Record<string, unknown>;
    const name = typeof fr.name === "string" ? fr.name : "";
    let id: string;
    if (typeof fr.id === "string" && fr.id.length > 0) {
      id = fr.id;
    } else {
      id = shiftPendingCall(pendingCallsByName, name) ?? `gemini_resp_${msgIndex}_${partIndex}`;
    }
    const unwrapped = unwrapResponse(fr.response);
    return {
      kind: "tool_result",
      toolCallId: id,
      toolName: name,
      content: unwrapped.content,
      isError: unwrapped.isError,
    };
  }
  if (p.fileData !== undefined || p.executableCode !== undefined || p.codeExecutionResult !== undefined) {
    return { kind: "raw", wireType: "fileData/executableCode", rawWire: p };
  }
  return { kind: "raw", wireType: "unknown", rawWire: p };
}

function decodeGeminiTools(tools: unknown): ToolDefinition[] {
  if (!Array.isArray(tools)) return [];
  const out: ToolDefinition[] = [];
  for (const t of tools) {
    if (!t || typeof t !== "object" || Array.isArray(t)) continue;
    const decls = (t as Record<string, unknown>).functionDeclarations;
    if (!Array.isArray(decls)) continue;
    for (const d of decls) {
      if (!d || typeof d !== "object" || Array.isArray(d)) continue;
      const o = d as Record<string, unknown>;
      out.push({
        name: typeof o.name === "string" ? o.name : "",
        description: typeof o.description === "string" ? o.description : undefined,
        inputSchema: (o.parameters ?? {}) as Record<string, unknown>,
        strict: false,
        rawWire: d,
      });
    }
  }
  return out;
}

function stringifyResponse(response: unknown): string {
  if (typeof response === "string") return response;
  if (response === undefined || response === null) return "";
  try {
    return JSON.stringify(response);
  } catch {
    return String(response);
  }
}

/** Shift the oldest pending synthesized call id for `name` (FIFO), if any. */
function shiftPendingCall(pendingCallsByName: Map<string, string[]>, name: string): string | undefined {
  const queue = pendingCallsByName.get(name);
  if (!queue || queue.length === 0) return undefined;
  const id = queue.shift()!;
  if (queue.length === 0) pendingCallsByName.delete(name);
  return id;
}

/**
 * Gemini requires `functionResponse.response` to be a JSON object, so clients
 * (DSH / pi-ai) wrap tool output as `{ output | result | error: "..." }`.
 * Unwrap the single-key string form to the raw payload so birth compression
 * and DSH `<path>` detection see the real document instead of a 1-key JSON
 * blob.
 */
function unwrapResponse(response: unknown): { content: string; isError: boolean } {
  if (response !== null && typeof response === "object" && !Array.isArray(response)) {
    const keys = Object.keys(response);
    if (keys.length === 1) {
      const k = keys[0]!;
      if ((k === "output" || k === "result" || k === "error") && typeof (response as Record<string, unknown>)[k] === "string") {
        return { content: (response as Record<string, unknown>)[k] as string, isError: k === "error" };
      }
    }
  }
  return { content: stringifyResponse(response), isError: false };
}

/** Return the single-key wrapper key (`output`|`result`|`error`) or null. */
function singleKeyWrapperKey(response: unknown): string | null {
  if (response !== null && typeof response === "object" && !Array.isArray(response)) {
    const keys = Object.keys(response);
    if (keys.length === 1) {
      const k = keys[0]!;
      if ((k === "output" || k === "result" || k === "error") && typeof (response as Record<string, unknown>)[k] === "string") {
        return k;
      }
    }
  }
  return null;
}

function wrapResponse(content: string): unknown {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch {
    /* fall through */
  }
  return { output: content };
}

// ---------------------------------------------------------------------------
// Encode helpers
// ---------------------------------------------------------------------------

function patchGeminiParts(wc: Record<string, unknown>, cm: CanonicalMessage): boolean {
  if (!Array.isArray(wc.parts)) return false;
  let changed = false;
  let pi = 0;
  const rebuilt: unknown[] = [];
  for (const p of wc.parts) {
    // Non-object parts are skipped by decode() without pushing a part — do
    // NOT advance pi here or the canonical index desyncs.
    if (!p || typeof p !== "object" || Array.isArray(p)) {
      rebuilt.push(p);
      continue;
    }
    const part = p as Record<string, unknown>;
    // Thinking parts are never mutated (I10) — skip before the text check.
    if (part.thought === true) {
      rebuilt.push(part);
      pi++;
      continue;
    }
    const cp = cm.parts[pi];
    if (typeof part.text === "string") {
      if (cp && cp.kind === "text" && cp.text !== part.text) {
        part.text = cp.text;
        changed = true;
      }
      rebuilt.push(part);
    } else if (part.inlineData && cp && cp.kind === "text") {
      // Phase B Class 1: an evicted image became a text stub.
      rebuilt.push({ text: cp.text });
      changed = true;
    } else if (part.functionCall && typeof part.functionCall === "object") {
      // Phase B Class 3: folded tool-call args (thoughtSignature preserved).
      if (cp && cp.kind === "tool_call" && cp.folded === true && cp.argumentsObj) {
        (part.functionCall as Record<string, unknown>).args = cp.argumentsObj;
        changed = true;
      }
      rebuilt.push(part);
    } else if (part.functionResponse && typeof part.functionResponse === "object") {
      if (cp && cp.kind === "tool_result") {
        const fr = part.functionResponse as Record<string, unknown>;
        const wrapperKey = singleKeyWrapperKey(fr.response);
        // Compare the same normalized form decode() produced (unwrapped raw
        // string for single-key wrappers, else the JSON stringified object).
        const originalContent = wrapperKey !== null
          ? (fr.response as Record<string, unknown>)[wrapperKey] as string
          : stringifyResponse(fr.response);
        if (originalContent !== cp.content) {
          fr.response = wrapperKey !== null ? { [wrapperKey]: cp.content } : wrapResponse(cp.content);
          changed = true;
        }
      }
      rebuilt.push(part);
    } else {
      rebuilt.push(part);
    }
    pi++;
  }
  if (changed) wc.parts = rebuilt;
  return changed;
}

// ---------------------------------------------------------------------------
// Deferred tool registry encode (Milestone 4): rebuild functionDeclarations
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/** Gemini functionDeclaration wire shape: `{ name, description, parameters }`. */
function geminiToolWire(t: ToolDefinition): unknown {
  if (isRecord(t.rawWire)) return t.rawWire;
  return {
    name: t.name,
    description: t.description ?? "",
    parameters: t.inputSchema ?? { type: "object", properties: {} },
  };
}

/** Gemini tool objects that are NOT functionDeclarations (googleSearch, codeExecution, …). */
function isGeminiNonFunctionDeclaration(t: unknown): boolean {
  return isRecord(t) && !Array.isArray(t.functionDeclarations);
}

function encodeGeminiTools(req: CanonicalRequest, body: Record<string, unknown>): void {
  const original = Array.isArray(body.tools) ? body.tools : [];
  const nonFunction = original.filter(isGeminiNonFunctionDeclaration);
  body.tools = [...nonFunction, { functionDeclarations: req.tools.map(geminiToolWire) }];
}
