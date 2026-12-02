/**
 * Canonical Internal Representation (IR) — wire-neutral conversation model.
 *
 * Every protocol adapter (OpenAI Chat/Responses, Anthropic Messages, Gemini
 * generateContent) decodes its wire request into a `CanonicalRequest`, hands
 * it to the engine, and encodes the result back onto the original wire body.
 * The engine never inspects OpenAI/Anthropic/Gemini JSON shapes directly.
 *
 * Lossless round-trip rule (§3.2):
 *   - untouched parts re-emit `rawWire` / `argumentsRaw` / `text` verbatim;
 *   - provider-proprietary metadata travels on `opaque` and is re-attached
 *     verbatim on encode;
 *   - a zero-mutation request is forwarded as the exact original Buffer.
 */
import { createHash } from "node:crypto";

/** High-level provider family used for cache-regime priors and telemetry bucketing. */
export type ProviderKind =
  | "openai"
  | "anthropic"
  | "gemini"
  | "deepseek"
  | "kimi"
  | "glm"
  | "copilot"
  | "local"
  | "unknown";

/** Wire dialect matched by a ProtocolAdapter. */
export type WireProtocol =
  | "openai-chat"
  | "openai-responses"
  | "anthropic-messages"
  | "gemini-generate";

export type CanonicalRole = "system" | "developer" | "user" | "assistant" | "tool";

export type CacheProfile = "short-ttl-cloud" | "persistent-cache" | "local-compute";

/** Text block — eligible for Birth v2 (non-protected roles) and Phase B aging/dedup. */
export interface TextPart {
  readonly kind: "text";
  text: string;
  /** Optional provider-specific annotations (e.g., Anthropic cache_control). */
  opaque?: Record<string, unknown>;
}

/** Inline or URL image — untouched at birth; eligible for Phase B stale-image eviction. */
export interface ImagePart {
  readonly kind: "image";
  /** Normalized media type, e.g. "image/png", "image/jpeg", "image/webp". */
  mimeType: string;
  /** Raw base64 payload (without data-URI prefix) when inline. */
  base64?: string;
  /** Remote or data URL when provided by reference (OpenAI image_url). */
  url?: string;
  /** Optional detail hint ("low" | "high" | "auto") or dimensions if known. */
  width?: number;
  height?: number;
  /** Exact wire object preserved for lossless passthrough when untouched. */
  rawWire: unknown;
}

/** Assistant tool invocation — eligible for Phase B schema-valid argument folding. */
export interface ToolCallPart {
  readonly kind: "tool_call";
  /** Call correlation ID (OpenAI tool_call.id, Anthropic tool_use.id, synthetic for Gemini). */
  id: string;
  /** Tool function name (e.g. "write", "edit", "bash", "read"). */
  name: string;
  /** Parsed JSON arguments object when valid JSON, else undefined. */
  argumentsObj?: Record<string, unknown>;
  /** Exact original JSON string as sent by the client (byte-exact round-trip). */
  argumentsRaw: string;
  /** True when argumentsObj was folded in Phase B; adapter re-serializes argumentsObj. */
  folded?: boolean;
  /** Opaque sibling fields (e.g., Gemini thoughtSignature on functionCall part). */
  opaque?: Record<string, unknown>;
}

/** Tool execution output — primary target of Birth v2 and Phase B superseding/aging. */
export interface ToolResultPart {
  readonly kind: "tool_result";
  /** Matches ToolCallPart.id (or tool name on Gemini functionResponse). */
  toolCallId: string;
  /** Tool name when known from wire format or paired assistant call. */
  toolName?: string;
  /** Output text payload (single string or concatenated text sub-parts). */
  content: string;
  /** Non-text sub-parts inside a tool result (e.g., screenshots returned by a browser tool). */
  attachments?: CanonicalPart[];
  isError?: boolean;
  opaque?: Record<string, unknown>;
}

/**
 * Reasoning / thinking trace — NEVER compressed or mutated by tds.
 * Preserved verbatim so multi-turn thinking signatures remain valid upstream.
 */
export interface ThinkingPart {
  readonly kind: "thinking";
  text?: string;
  signature?: string;
  redacted?: boolean;
  /**
   * Set by Phase B when a rebase mutates an earlier message, invalidating the
   * Anthropic cryptographic prefix binding of this thinking block. The block
   * is then omitted on encode (the part slot stays intact so canonical `pi`
   * indices never desync) and contributes 0 tokens to accounting. Gemini
   * `thoughtSignature` is part-local and is never dropped.
   */
  dropped?: boolean;
  /** Exact wire representation for lossless encode. */
  rawWire: unknown;
}

/**
 * Catch-all for unknown or provider-proprietary parts (audio, fileData,
 * OpenAI Responses item_reference, web_search_result, etc.). NEVER modified.
 */
export interface RawPart {
  readonly kind: "raw";
  /** Stable wire discriminator for debugging/fingerprinting. */
  wireType: string;
  /** Exact wire object preserved verbatim. */
  rawWire: unknown;
}

export type CanonicalPart =
  | TextPart
  | ImagePart
  | ToolCallPart
  | ToolResultPart
  | ThinkingPart
  | RawPart;

export interface CanonicalMessage {
  /** Index in the adapter's decoded message sequence. */
  readonly index: number;
  readonly role: CanonicalRole;
  parts: CanonicalPart[];
  /** Optional message-level name or correlation id. */
  name?: string;
  /**
   * Provider-specific message fields not represented in `parts`
   * (e.g. DeepSeek `reasoning_content`, OpenAI Responses item IDs).
   * Always re-attached verbatim during encode().
   */
  opaque?: Record<string, unknown>;
}

export interface ToolDefinition {
  readonly name: string;
  readonly description?: string;
  /** Standard JSON Schema object (parameters / input_schema / functionDeclarations.parameters). */
  readonly inputSchema?: Record<string, unknown>;
  /** True when upstream enforces strict JSON Schema validation on tool call args. */
  readonly strict?: boolean;
  /** Exact original wire definition so untouched tools re-emit byte-for-byte. */
  readonly rawWire: unknown;
}

export interface CanonicalRequest {
  readonly protocol: WireProtocol;
  readonly provider: ProviderKind;
  readonly model: string;
  readonly upstreamHost: string;
  readonly stream: boolean;
  /** System / developer instructions (top-level on Anthropic/Gemini, or leading system messages). */
  readonly systemText: string;
  /** Declared tools available to the model (used for schema-valid arg folding + v2.1 defer). */
  tools: ToolDefinition[];
  /** Ordered conversation messages. */
  messages: CanonicalMessage[];
  /** Explicit breakpoint index computed for Anthropic cache_control placement. */
  cacheBreakpointMessageIndex?: number;
  /** Wall-clock timestamp (ms) when the proxy received this request. */
  readonly receivedAtMs: number;
  /**
   * Top-level provider fields not represented structurally (temperature,
   * top_p, reasoning_effort, generationConfig, safetySettings, metadata, …).
   * The adapter keeps the full original JSON body around separately; this bag
   * carries the model-visible extras the engine may consult. Never mutated.
   */
  opaque?: Record<string, unknown>;
}

/** Real upstream usage & timing captured by the zero-buffering SSE usage tee. */
export interface UsageTelemetry {
  readonly provider: ProviderKind;
  readonly model: string;
  readonly protocol: WireProtocol;
  /** Total prompt/input tokens billed (uncached + cacheRead + cacheWrite). */
  readonly inputTokens: number;
  /** Prompt tokens served from upstream KV/prompt cache. */
  readonly cacheReadTokens: number;
  /** Prompt tokens written into upstream cache (Anthropic cache_creation_input_tokens; 0 elsewhere). */
  readonly cacheWriteTokens: number;
  /** Uncached prompt tokens billed at full input price. */
  readonly uncachedInputTokens: number;
  /** Completion / candidate output tokens (including thinking tokens where reported). */
  readonly outputTokens: number;
  /** Time from upstream request dispatch to first content/token chunk (ms). */
  readonly ttftMs: number;
  /** Total end-to-end upstream response duration (ms). */
  readonly latencyMs: number;
  /** Engine's pre-forward estimated token count for calibration. */
  readonly estimatedInputTokens: number;
  readonly timestampMs: number;
}

export type RebaseReason =
  | "none"
  | "cold-window"
  | "model-change"
  | "client-compaction"
  | "eq2-warm"
  | "context-cliff"
  | "local-context-ceiling"
  | "local-idle";

export interface EvictionCounts {
  staleImages: number;
  supersededReads: number;
  foldedToolArgs: number;
  agedObservations: number;
  duplicateReminders: number;
}

export interface RebaseDecision {
  readonly shouldRebase: boolean;
  readonly reason: RebaseReason;
  readonly profile: CacheProfile;
  readonly reclaimableTokens: number;
  readonly activeTokensBefore: number;
  readonly activeTokensAfter: number;
  /** Positive uncached-equivalent token net benefit when evaluated under Eq. 2. */
  readonly expectedNetBenefit: number;
  readonly evictionCounts: EvictionCounts;
}

// ---------------------------------------------------------------------------
// Deterministic canonical hashing (Milestone 2 prefix matching + byte-identity)
// ---------------------------------------------------------------------------

/** SHA-256 hex digest of a UTF-8 string or raw buffer. */
export function sha256Hex(input: string | Buffer | Uint8Array): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * Stable part fingerprint. Because it hashes what the CLIENT sent (before any
 * proxy mutation), it is the basis for prefix matching across turns.
 */
export function fingerprintPart(part: CanonicalPart): string {
  switch (part.kind) {
    case "text":
      return "t:" + sha256Hex(part.text);
    case "image":
      return "i:" + (part.base64 ? sha256Hex(part.base64) : part.url ?? sha256Hex(JSON.stringify(part.rawWire)));
    case "tool_call":
      return "c:" + part.id + ":" + part.name + ":" + sha256Hex(part.argumentsRaw);
    case "tool_result":
      return "r:" + part.toolCallId + ":" + sha256Hex(part.content);
    case "thinking":
      return "h:" + (part.signature ?? part.text ?? sha256Hex(JSON.stringify(part.rawWire)));
    case "raw":
      return "w:" + part.wireType + ":" + sha256Hex(JSON.stringify(part.rawWire));
  }
}

/** Stable fingerprint of one message (role + ordered part fingerprints). */
export function fingerprintMessage(msg: CanonicalMessage): string {
  const parts = msg.parts.map(fingerprintPart).join("\x1e");
  return sha256Hex(msg.role + "\x1f" + parts);
}

/**
 * Session key: sha256(systemText + "\x00" + firstUserFingerprint).slice(0, 32).
 * Used by the Milestone 2 lifecycle engine to map an incoming request to a
 * session without any custom client headers.
 */
export function deriveSessionKey(req: CanonicalRequest): string;
export function deriveSessionKey(systemText: string, firstUserFingerprint: string): string;
export function deriveSessionKey(systemTextOrReq: string | CanonicalRequest, firstUserFingerprint?: string): string {
  if (typeof systemTextOrReq !== "string") {
    // CanonicalRequest overload — match lifecycle.ts exactly: hash the client
    // fingerprint of the FIRST user message (falling back to the first message).
    const fps = systemTextOrReq.messages.map(fingerprintMessage);
    const firstUserIdx = systemTextOrReq.messages.findIndex((m) => m.role === "user");
    const firstUserFp = firstUserIdx >= 0 ? fps[firstUserIdx] : (fps[0] ?? "");
    return deriveSessionKey(systemTextOrReq.systemText, firstUserFp);
  }
  return sha256Hex((systemTextOrReq || "∅") + "\x00" + (firstUserFingerprint || "∅")).slice(0, 32);
}
