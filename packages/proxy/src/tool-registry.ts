/**
 * v2.1 Opt-In Deferred Tool Registry (`--defer-tools` / `TDS_DEFER_TOOLS=on`).
 *
 * When enabled, full JSON schemas for non-core ("deferred") tools are stripped
 * from the outbound request and replaced with a compact `tds_load_tools`
 * meta-tool that lists the deferred catalog. The hot core tools stay pinned in
 * a deterministic, byte-stable prefix; deferred tools are appended (in a
 * deterministic activation order) only when the model explicitly asks for them
 * — either by calling `tds_load_tools`, by directly calling a deferred tool, or
 * by a forced `tool_choice` naming one.
 *
 * Isolation boundary (ENGINEERING_SPEC §9): this module has zero coupling to
 * `lifecycle.ts`, `cache-model.ts`, or the compressors. It plugs in as a single
 * seam between `adapter.decode()` and `adapter.encode()`.
 *
 * Fail-open (I5): when disabled — the default — tool arrays pass through
 * byte-for-byte. When enabled, any unexpected input shape returns `mutated:
 * false` so the original body is forwarded untouched.
 */
import {
  deriveSessionKey,
  estimateTokens,
  type CanonicalRequest,
  type ToolDefinition,
  type WireProtocol,
} from "@token-disrespector/core";

export interface EnvLike {
  [key: string]: string | undefined;
}

/**
 * Default hot-tool allowlist: high-frequency core tools plus common normalized
 * aliases. Matched case-insensitively. `tds_load_tools` always stays allowed.
 */
export const DEFAULT_HOT_TOOLS: readonly string[] = [
  "read",
  "write",
  "edit",
  "bash",
  "glob",
  "grep",
  "todo_write",
  "tds_retrieve",
  "tds_stats",
  "tds_load_tools",
  // common normalized aliases
  "view",
  "str_replace_editor",
  "run_terminal_command",
  "shell",
  "execute_command",
  "list_files",
  "find_files",
  "search_files",
];

export const DEFER_TOOLS_META_NAME = "tds_load_tools";

/** `TDS_DEFER_TOOLS=on|1|true|yes` (case-insensitive). */
export function isDeferToolsOn(env: EnvLike): boolean {
  const raw = env.TDS_DEFER_TOOLS?.toLowerCase();
  return raw === "on" || raw === "1" || raw === "true" || raw === "yes";
}

/** Parse a comma-separated `TDS_HOT_TOOLS` override; undefined when unset/empty. */
export function parseHotTools(env: EnvLike): string[] | undefined {
  const raw = env.TDS_HOT_TOOLS;
  if (!raw) return undefined;
  const parts = raw.split(",").map((s) => s.trim()).filter((s) => s.length > 0);
  return parts.length > 0 ? parts : undefined;
}

export interface ToolRegistryOptions {
  /** Enable deferred tool registry (default false — byte-transparent passthrough). */
  readonly deferTools?: boolean;
  /** Hot-tool allowlist override (normalized matching); defaults to DEFAULT_HOT_TOOLS. */
  readonly hotTools?: readonly string[];
}

export interface ToolFilterResult {
  /** Outbound tool list (frozen core + tds_load_tools + activated deferred). */
  readonly tools: ToolDefinition[];
  /** Number of deferred (stripped) tools in this session's catalog. */
  readonly deferredCount: number;
  /** Estimated input tokens saved by stripping still-deferred schemas. */
  readonly tokensSaved: number;
  /** False when the tool list was NOT rewritten (opt-out, no-op, or fail-open). */
  readonly mutated: boolean;
}

interface SessionToolState {
  readonly sessionKey: string;
  initialized: boolean;
  /** Pinned core header: hot tools, deterministic sorted order by name. */
  frozenCore: ToolDefinition[];
  /** Frozen `tds_load_tools` catalog meta-tool (never rewritten after turn 1). */
  frozenLoadTools: ToolDefinition;
  /** Activated deferred tools, in deterministic activation order (deduped, sticky). */
  activated: ToolDefinition[];
  activatedNames: Set<string>;
  /** Deferred catalog (normalized name -> original definition) frozen on turn 1. */
  deferredByName: Map<string, ToolDefinition>;
  allDeferredNames: Set<string>;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase();
}

function byName(a: ToolDefinition, b: ToolDefinition): number {
  const an = normalizeName(a.name);
  const bn = normalizeName(b.name);
  if (an !== bn) return an < bn ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

/**
 * A tool the registry can defer: a named function tool (not empty-named, not a
 * server/non-function wire entry, and not the `tds_load_tools` meta-tool the
 * registry itself owns). Server tools (e.g. Anthropic `{ type: "web_search_..." }`
 * or OpenAI `{ type: "code_interpreter" }`) are never deferred — encode() keeps
 * them verbatim from the original body.
 */
function isDeferrableNamed(t: ToolDefinition): boolean {
  if (typeof t.name !== "string" || t.name.trim() === "") return false;
  if (normalizeName(t.name) === DEFER_TOOLS_META_NAME) return false;
  const w = t.rawWire;
  if (isRecord(w)) {
    const type = w.type;
    if (typeof type === "string" && type !== "function" && type !== "custom") return false;
  }
  return true;
}

function compactDescription(desc: string | undefined): string {
  const s = (desc ?? "").replace(/\s+/g, " ").trim();
  return s.length > 120 ? s.slice(0, 120) : s;
}

const LOAD_TOOLS_INPUT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    names: {
      type: "array",
      items: { type: "string" },
      description: "Exact tool names from the catalog above to activate.",
    },
  },
  required: ["names"],
  additionalProperties: false,
};

/** Build the protocol-specific wire object for the `tds_load_tools` meta-tool. */
function loadToolsWire(protocol: WireProtocol, description: string): unknown {
  switch (protocol) {
    case "openai-chat":
      return { type: "function", function: { name: DEFER_TOOLS_META_NAME, description, parameters: LOAD_TOOLS_INPUT_SCHEMA } };
    case "openai-responses":
      return { type: "function", name: DEFER_TOOLS_META_NAME, description, parameters: LOAD_TOOLS_INPUT_SCHEMA };
    case "anthropic-messages":
      return { name: DEFER_TOOLS_META_NAME, description, input_schema: LOAD_TOOLS_INPUT_SCHEMA };
    case "gemini-generate":
      return { name: DEFER_TOOLS_META_NAME, description, parameters: LOAD_TOOLS_INPUT_SCHEMA };
  }
}

function buildLoadTools(protocol: WireProtocol, deferred: readonly ToolDefinition[]): ToolDefinition {
  const sorted = deferred.slice().sort(byName);
  const lines = sorted.map((t) => `- ${t.name}: ${compactDescription(t.description)}`);
  const description = `Load full schemas for deferred tools before calling them. Available deferred tools:\n${lines.join("\n")}`;
  return {
    name: DEFER_TOOLS_META_NAME,
    description,
    inputSchema: LOAD_TOOLS_INPUT_SCHEMA,
    rawWire: loadToolsWire(protocol, description),
  };
}

/**
 * Deferred tool registry. One instance per proxy; sessions are tracked by the
 * same `deriveSessionKey` the lifecycle engine uses (see `sessionKeyFor`).
 */
export class ToolRegistry {
  readonly deferTools: boolean;
  readonly hotNames: ReadonlySet<string>;
  private readonly sessions = new Map<string, SessionToolState>();
  /** Global catalog of deferred tool schemas (normalized name -> original) for lookup/handoff. */
  private readonly knownDeferred = new Map<string, ToolDefinition>();
  private latestSessionKey: string | null = null;

  constructor(options: ToolRegistryOptions = {}) {
    this.deferTools = options.deferTools ?? false;
    const hot = new Set<string>((options.hotTools ?? DEFAULT_HOT_TOOLS).map(normalizeName));
    hot.add(DEFER_TOOLS_META_NAME); // tds_load_tools always stays allowed
    this.hotNames = hot;
  }

  /**
   * The session key the lifecycle engine derives for a request — MUST match so
   * activation state stays scoped to the correct session.
   */
  static sessionKeyFor(req: CanonicalRequest): string {
    return deriveSessionKey(req);
  }

  /**
   * Filter `req.tools` down to hot core + `tds_load_tools` catalog + activated
   * deferred tools. Returns `mutated: false` when disabled, when there is
   * nothing to defer, or on unexpected input (fail-open).
   */
  filterTools(req: CanonicalRequest, sessionKey: string, rawBody?: Record<string, unknown>): ToolFilterResult {
    if (!this.deferTools) {
      return { tools: req.tools, deferredCount: 0, tokensSaved: 0, mutated: false };
    }
    const tools = req.tools;
    if (!Array.isArray(tools) || tools.length === 0) {
      return { tools, deferredCount: 0, tokensSaved: 0, mutated: false };
    }

    const named = tools.filter(isDeferrableNamed);
    if (named.length === 0) {
      // Only non-function / server tools present — nothing to defer.
      return { tools, deferredCount: 0, tokensSaved: 0, mutated: false };
    }

    // Register every deferred tool's schema globally (for activation + lookup).
    const deferredNow = named.filter((t) => !this.hotNames.has(normalizeName(t.name)));
    for (const t of deferredNow) {
      const key = normalizeName(t.name);
      if (!this.knownDeferred.has(key)) this.knownDeferred.set(key, t);
    }

    // 0-deferred no-op: every named tool is hot → pass through untouched.
    if (deferredNow.length === 0) {
      return { tools, deferredCount: 0, tokensSaved: 0, mutated: false };
    }

    const session = this.getSession(sessionKey);
    this.latestSessionKey = sessionKey;

    // Always record any newly seen deferred tools into THIS session's map (even
    // on warm turns) WITHOUT mutating the frozen core / load-tools header, so
    // activation resolves the exact schema for this session + protocol.
    for (const t of deferredNow) {
      session.deferredByName.set(normalizeName(t.name), t);
    }

    // Freeze the pinned core header + catalog meta-tool on the first turn only.
    if (!session.initialized) {
      session.initialized = true;
      session.frozenCore = named.filter((t) => this.hotNames.has(normalizeName(t.name))).slice().sort(byName);
      session.frozenLoadTools = buildLoadTools(req.protocol, deferredNow);
      session.allDeferredNames = new Set(deferredNow.map((t) => normalizeName(t.name)));
    }

    // Passive history detection + forced tool_choice fail-open.
    const requested = this.detectActivations(req, rawBody);
    if (requested.length > 0) {
      this.activateNames(session, requested, deferredNow);
    }

    const stillDeferred = deferredNow.filter((t) => !session.activatedNames.has(normalizeName(t.name)));
    const tokensSaved = stillDeferred.reduce((acc, t) => acc + estimateTokens(JSON.stringify(t.rawWire ?? {})), 0);

    return {
      tools: [...session.frozenCore, session.frozenLoadTools, ...session.activated],
      deferredCount: session.allDeferredNames.size,
      tokensSaved,
      mutated: true,
    };
  }

  /** Activate tool names for a specific session (sticky; returns newly activated names). */
  activate(sessionKey: string, names: readonly string[]): string[] {
    const session = this.sessions.get(sessionKey);
    if (!session) return [];
    return this.activateNames(session, names, []);
  }

  /** Activate tool names across every tracked session (returns union of new names). */
  activateAll(names: readonly string[]): string[] {
    const out = new Set<string>();
    for (const session of this.sessions.values()) {
      for (const n of this.activateNames(session, names, [])) out.add(n);
    }
    return [...out];
  }

  /** Activate tool names for the most-recently-filtered session only. */
  activateLatest(names: readonly string[]): string[] {
    if (!this.latestSessionKey) return [];
    const session = this.sessions.get(this.latestSessionKey);
    return session ? this.activateNames(session, names, []) : [];
  }

  /** Look up stored original wire schemas for MCP handoff / the control endpoint. */
  lookupSchemas(names: readonly string[]): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const n of names) {
      const def = this.knownDeferred.get(normalizeName(n));
      if (def) out[def.name] = def.rawWire;
    }
    return out;
  }

  /** Number of tracked sessions. */
  get sessionCount(): number {
    return this.sessions.size;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private getSession(sessionKey: string): SessionToolState {
    let session = this.sessions.get(sessionKey);
    if (!session) {
      session = {
        sessionKey,
        initialized: false,
        frozenCore: [],
        frozenLoadTools: buildLoadTools("openai-chat", []),
        activated: [],
        activatedNames: new Set(),
        deferredByName: new Map(),
        allDeferredNames: new Set(),
      };
      this.sessions.set(sessionKey, session);
    }
    return session;
  }

  private findDefinition(key: string, currentNamed: readonly ToolDefinition[], session: SessionToolState): ToolDefinition | undefined {
    const inCurrent = currentNamed.find((t) => normalizeName(t.name) === key);
    if (inCurrent) return inCurrent;
    // Session-scoped ONLY: never fall back to the cross-session `knownDeferred`
    // map, or an Anthropic session could receive an OpenAI-shaped rawWire.
    return session.deferredByName.get(key);
  }

  private activateNames(session: SessionToolState, names: readonly string[], currentNamed: readonly ToolDefinition[]): string[] {
    const activated: string[] = [];
    const sorted = [...new Set(names.map(normalizeName))].sort();
    for (const key of sorted) {
      if (session.activatedNames.has(key)) continue;
      const def = this.findDefinition(key, currentNamed, session);
      if (!def) continue;
      session.activated.push(def);
      session.activatedNames.add(key);
      activated.push(def.name);
    }
    return activated;
  }

  /** Names to auto-activate from passive history + forced `tool_choice`. */
  private detectActivations(req: CanonicalRequest, rawBody?: Record<string, unknown>): string[] {
    const found = new Set<string>();
    for (const msg of req.messages) {
      if (msg.role !== "assistant") continue;
      for (const part of msg.parts) {
        if (part.kind !== "tool_call") continue;
        if (part.name === DEFER_TOOLS_META_NAME) {
          const names = part.argumentsObj?.names;
          if (Array.isArray(names)) {
            for (const n of names) if (typeof n === "string" && n.length > 0) found.add(n);
          }
        } else if (this.knownDeferred.has(normalizeName(part.name))) {
          found.add(part.name);
        }
      }
    }
    for (const n of this.forcedToolChoiceNames(req.protocol, rawBody)) found.add(n);
    return [...found].filter((n) => this.knownDeferred.has(normalizeName(n)));
  }

  /** Inspect the wire request for forced tool selection (all 4 wire formats). */
  private forcedToolChoiceNames(protocol: WireProtocol, rawBody?: Record<string, unknown>): string[] {
    if (!isRecord(rawBody)) return [];
    switch (protocol) {
      case "openai-chat": {
        const tc = rawBody.tool_choice;
        if (isRecord(tc) && isRecord(tc.function) && typeof tc.function.name === "string") return [tc.function.name];
        return [];
      }
      case "openai-responses": {
        const tc = rawBody.tool_choice;
        if (isRecord(tc) && tc.type === "function" && typeof tc.name === "string") return [tc.name];
        return [];
      }
      case "anthropic-messages": {
        const tc = rawBody.tool_choice;
        if (isRecord(tc) && tc.type === "tool" && typeof tc.name === "string") return [tc.name];
        return [];
      }
      case "gemini-generate": {
        const toolConfig = rawBody.toolConfig;
        if (isRecord(toolConfig)) {
          const fcc = toolConfig.functionCallingConfig;
          if (isRecord(fcc) && Array.isArray(fcc.allowedFunctionNames)) {
            return fcc.allowedFunctionNames.filter((n): n is string => typeof n === "string");
          }
        }
        return [];
      }
    }
  }
}
