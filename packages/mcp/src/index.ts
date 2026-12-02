#!/usr/bin/env node
/**
 * @token-disrespector/mcp — minimal MCP (Model Context Protocol) server over stdio.
 *
 * Hand-rolled JSON-RPC 2.0, newline-delimited (the MCP stdio transport).
 * Zero runtime dependencies. Exposes:
 *
 *   tds_retrieve {hash, maxChars?, offset?}
 *     Exact original text for a compressed block (I9: byte-exact), with
 *     windowed continuation for large originals.
 *   tds_stats {}
 *     CCR cache size + per-day token totals from the local stats JSONL.
 *
 * Home resolution: $TDS_HOME, else ~/.ctxroom (same as the engine).
 * Exits cleanly on stdin EOF.
 */
import { readFile, readdir } from "node:fs/promises";
import process from "node:process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CcrStore, defaultHome, isDirectEntry } from "@token-disrespector/core";
import { applyLegacyEnv } from "@token-disrespector/core";

// Honor pre-rename CTXROOM_* environment variables for this process.
applyLegacyEnv();

export const PROTOCOL_VERSION = "2024-11-05";
// Kept in lockstep with packages/mcp/package.json by a test in
// test/mcp.test.ts, so a release bump cannot leave the MCP handshake
// reporting a stale version to clients and directories.
export const SERVER_INFO = { name: "tds", version: "2.0.0" };

export interface ToolSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolSpec[] = [
  {
    name: "tds_retrieve",
    description:
      "Fetch the byte-exact original text of a block that tds compressed. " +
      "When a tool result, file dump, log or search output in the conversation has been " +
      "replaced by a [tds:compressed <hash> · ...] marker, call this with that handle to read " +
      "what was actually there. Call it before answering any question that depends on specific " +
      "detail — line numbers, ids, timestamps, error text, exact wording — because the compressed " +
      "form is a summary and drops those. Returns the original bytes unchanged. Large originals " +
      "come back windowed: if the response ends mid-document, call again with offset set to the " +
      "number of characters already received. Returns a not-found message when the handle was " +
      "evicted by TTL or was written under a different TDS_HOME.",
    inputSchema: {
      type: "object",
      properties: {
        hash: {
          type: "string",
          description:
            "Handle taken from the marker: 12 lowercase hex characters, e.g. \"04e77bdc60ce\".",
          pattern: "^[0-9a-f]{12}$",
        },
        maxChars: {
          type: "number",
          description:
            "Maximum characters to return in this call. Default 20000. Raise it when you know " +
            "the original is small and you want it in one read.",
          default: 20000,
        },
        offset: {
          type: "number",
          description:
            "Character offset to resume from. Default 0. Used to page through an original " +
            "larger than maxChars; set it to the number of characters already returned.",
          default: 0,
        },
        includeData: {
          type: "boolean",
          description:
            "For image entries: also return the raw image bytes as an MCP image content block " +
            "(base64). Default false. Ignored for text/tool_args entries and for images over 4 MiB.",
          default: false,
        },
      },
      required: ["hash"],
      additionalProperties: false,
    },
  },
  {
    name: "tds_stats",
    description:
      "Report what tds has saved on this machine: cache entry count and total bytes, plus " +
      "per-day token totals before compression, after compression and saved, read from the local " +
      "stats log. Use it to answer questions like 'how much has this saved so far?' or to check " +
      "that the proxy is recording traffic at all. Read-only, takes no arguments, and never " +
      "modifies the cache.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

/**
 * v2.1 opt-in meta-tool (`--defer-tools` / `TDS_DEFER_TOOLS=on`): load the full
 * schemas for deferred tools by activating them in the proxy's tool registry.
 */
export const TDS_LOAD_TOOLS: ToolSpec = {
  name: "tds_load_tools",
  description:
    "Load full schemas for deferred tools before calling them. When the model " +
    "needs a tool whose schema was not present in the request (deferred by tds to " +
    "save tokens), call this with the exact tool names to activate them; it returns " +
    "each activated tool's full JSON schema as formatted text.",
  inputSchema: {
    type: "object",
    properties: {
      names: {
        type: "array",
        items: { type: "string" },
        description: "Exact tool names to activate (from the deferred catalog).",
      },
    },
    required: ["names"],
    additionalProperties: false,
  },
};

/**
 * Tools exposed by `tools/list`. `tds_load_tools` is appended only when the
 * deferred tool registry is opted in (`TDS_DEFER_TOOLS=on|1|true|yes`), so the
 * default surface stays exactly `[tds_retrieve, tds_stats]`.
 */
export function listTools(env: Record<string, string | undefined> = process.env): ToolSpec[] {
  const raw = env.TDS_DEFER_TOOLS?.toLowerCase();
  const on = raw === "on" || raw === "1" || raw === "true" || raw === "yes";
  return on ? [...TOOLS, TDS_LOAD_TOOLS] : TOOLS;
}

// NOTE: `code` is a plain property — parameter properties (readonly in a
// constructor) are not erasable TS and break Node type stripping.
class JsonRpcError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Dispatch one parsed JSON-RPC message. Returns the `result` payload, or
 * null for notifications (no response is written).
 */
export async function dispatch(msg: Record<string, unknown>): Promise<unknown> {
  switch (msg.method) {
    case "initialize": {
      return {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };
    }
    case "notifications/initialized":
      return null; // notification — no response
    case "tools/list":
      return { tools: listTools() };
    case "tools/call": {
      const params = (msg.params ?? {}) as { name?: unknown; arguments?: Record<string, unknown> };
      switch (params.name) {
        case "tds_retrieve":
          return handleRetrieve((params.arguments ?? {}) as Record<string, unknown>);
        case "tds_stats":
          return handleStats();
        case "tds_load_tools":
          return handleLoadTools((params.arguments ?? {}) as Record<string, unknown>);
        default:
          throw new JsonRpcError(-32602, `unknown tool: ${String(params.name)}`);
      }
    }
    default:
      throw new JsonRpcError(-32601, `Method not found: ${String(msg.method)}`);
  }
}

// ---------------------------------------------------------------------------
// Tool implementations
// ---------------------------------------------------------------------------

const DEFAULT_MAX_CHARS = 20_000;

let sharedStore: CcrStore | null = null;
function store(): CcrStore {
  // One instance per process: it cold-scans the cache dir on first use.
  return (sharedStore ??= new CcrStore());
}

async function retrieve(ref: string, options: { maxChars?: number; offset?: number; includeData?: boolean }) {
  const result = await store().retrieve(ref, options);
  if (result) return result;
  // A long-lived MCP process cold-scans only once, but the PROXY (a separate
  // process) keeps storing new entries for the whole session. A fresh
  // instance re-scans, so freshly stored originals resolve across processes.
  return new CcrStore().retrieve(ref, options);
}

async function handleRetrieve(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const hash = typeof args.hash === "string" ? args.hash : "";
  if (!hash) {
    return { content: [{ type: "text", text: "tds_retrieve: missing required argument `hash`." }], isError: true };
  }
  const maxChars = Number.isFinite(args.maxChars as number) ? (args.maxChars as number) : DEFAULT_MAX_CHARS;
  const offset = Number.isFinite(args.offset as number) ? (args.offset as number) : 0;
  const includeData = args.includeData === true;
  const result = await retrieve(hash, { maxChars, offset, includeData });
  if (!result) {
    return {
      content: [
        {
          type: "text",
          text: `tds: no original found for "${hash}" (TTL expired, evicted, or a different TDS_HOME?).`,
        },
      ],
      isError: true,
    };
  }
  if (result.kind === "image") {
    const content: Record<string, unknown>[] = [{ type: "text", text: result.text }];
    if (includeData && result.imageBase64 !== undefined && result.meta.byteSize <= 4 * 1024 * 1024) {
      content.push({ type: "image", data: result.imageBase64, mimeType: result.meta.mimeType ?? "image/unknown" });
    }
    return { content };
  }
  const content: Record<string, unknown>[] = [{ type: "text", text: result.text }];
  if (result.truncated) {
    const nextOffset = result.offset + result.text.length;
    content.push({
      type: "text",
      text: `[tds: showing chars ${result.offset}..${nextOffset} of ${result.totalChars}; call tds_retrieve with offset ${nextOffset} for the remainder.]`,
    });
  }
  return { content };
}

async function handleStats(): Promise<Record<string, unknown>> {
  const cache = await store().stats();
  const home = defaultHome();
  const statsDir = path.join(home, "stats");
  const days = new Map<string, { requests: number; before: number; after: number; saved: number }>();
  let requests = 0;
  let before = 0;
  let after = 0;
  let saved = 0;
  let estimatedCostRawUsd = 0;
  let estimatedCostBilledUsd = 0;
  let cacheBustPenaltyUsd = 0;
  let estNetUsdSaved = 0;
  let rebases = 0;
  let peakActiveContext = 0;
  const files = (await readdir(statsDir).catch(() => [] as string[])).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort();
  for (const f of files) {
    const raw = await readFile(path.join(statsDir, f), "utf8").catch(() => "");
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line) as Record<string, unknown>;
        const day = String(s.ts ?? f).slice(0, 10);
        const d = days.get(day) ?? { requests: 0, before: 0, after: 0, saved: 0 };
        d.requests++;
        d.before += Number(s.tokensBefore) || 0;
        d.after += Number(s.tokensAfter) || 0;
        d.saved += Number(s.tokensSaved) || 0;
        days.set(day, d);
        requests++;
        before += Number(s.tokensBefore) || 0;
        after += Number(s.tokensAfter) || 0;
        saved += Number(s.tokensSaved) || 0;
        estimatedCostRawUsd += Number(s.estimatedCostRawUsd) || 0;
        estimatedCostBilledUsd += Number(s.estimatedCostBilledUsd) || 0;
        cacheBustPenaltyUsd += Number(s.cacheBustPenaltyUsd) || 0;
        estNetUsdSaved += Number(s.estNetUsdSaved) || 0;
        if (s.rebaseTriggered === true) rebases++;
        if ((Number(s.activeContextTokens) || 0) > peakActiveContext) peakActiveContext = Number(s.activeContextTokens) || 0;
      } catch {
        /* skip malformed */
      }
    }
  }
  const lines = [
    `tds stats (home: ${home})`,
    `CCR cache: ${cache.entries} entr${cache.entries === 1 ? "y" : "ies"}, ${(cache.bytes / 1024).toFixed(1)} KiB`,
    `  breakdown: text ${cache.byKind.text}, image ${cache.byKind.image}, tool_args ${cache.byKind.tool_args}`,
    `Proxied requests: ${requests} (tokens ${before} → ${after}, saved ${saved}${before > 0 ? `, ${((saved / before) * 100).toFixed(1)}%` : ""})`,
    `Estimated $: raw $${estimatedCostRawUsd.toFixed(2)} → billed $${estimatedCostBilledUsd.toFixed(2)}, bust penalties $${cacheBustPenaltyUsd.toFixed(2)}, net saved $${estNetUsdSaved.toFixed(2)}`,
    `Rebases: ${rebases}; peak active context: ${peakActiveContext} tok`,
  ];
  for (const [day, d] of [...days.entries()].reverse()) {
    lines.push(`  ${day}: ${d.requests} reqs, ${d.before} → ${d.after} tok, saved ${d.saved}`);
  }
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

/**
 * v2.1 `tds_load_tools`: activate deferred tools in the running proxy via its
 * loopback-only control endpoint and return each activated schema as text.
 * Gracefully reports an unreachable proxy or unknown names (never throws).
 */
async function handleLoadTools(args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const names = Array.isArray(args.names) ? args.names.filter((n): n is string => typeof n === "string") : [];
  if (names.length === 0) {
    return { content: [{ type: "text", text: "tds_load_tools: missing required `names` array." }], isError: true };
  }
  const proxyUrl = process.env.TDS_PROXY_URL ?? `http://127.0.0.1:${process.env.TDS_PROXY_PORT ?? 18788}`;
  let res: Response;
  try {
    res = await fetch(`${proxyUrl}/_tds/activate-tools`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ names }),
    });
  } catch (e) {
    return {
      content: [
        {
          type: "text",
          text: `tds_load_tools: proxy unreachable at ${proxyUrl} (${String(e)}). Is \`tds proxy --defer-tools\` running?`,
        },
      ],
      isError: true,
    };
  }
  if (!res.ok) {
    return { content: [{ type: "text", text: `tds_load_tools: activate-tools returned HTTP ${res.status}.` }], isError: true };
  }
  let payload: Record<string, unknown>;
  try {
    payload = (await res.json()) as Record<string, unknown>;
  } catch {
    return { content: [{ type: "text", text: "tds_load_tools: proxy returned an invalid response." }], isError: true };
  }
  const activated = Array.isArray(payload.activated) ? (payload.activated as string[]) : [];
  const schemas = (payload.schemas ?? {}) as Record<string, unknown>;
  const lines: string[] = [];
  if (activated.length > 0) {
    lines.push(`Activated deferred tools: ${activated.join(", ")}`);
    lines.push("");
  }
  for (const [name, schema] of Object.entries(schemas)) {
    lines.push(`### ${name}`);
    lines.push(typeof schema === "string" ? schema : JSON.stringify(schema, null, 2));
    lines.push("");
  }
  if (activated.length === 0) {
    lines.push("No tools were newly activated (names may be unknown, hot, or already active).");
  }
  return { content: [{ type: "text", text: lines.join("\n") }] };
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio (newline-delimited)
// ---------------------------------------------------------------------------

function writeMessage(msg: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

function writeResult(id: unknown, result: unknown): void {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function writeError(id: unknown, code: number, message: string): void {
  writeMessage({ jsonrpc: "2.0", id, error: { code, message } });
}

// Deliberately lenient handshake: this v1 server answers tools/list and
// tools/call even before `notifications/initialized` arrives. A strict host
// (which always initializes first) works fine against it; a host that skips
// the handshake also gets working tools. Responses to requests are otherwise
// strictly one-line JSON-RPC per the 2024-11-05 stdio transport.
export function startServer(): void {
  let buffer = "";
  let pending: Promise<void> = Promise.resolve();

  const queue = (work: () => Promise<void>): void => {
    pending = pending.then(work, work); // keep the chain alive even on failure
  };

  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).replace(/\r$/, "");
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      queue(() => handleLine(line));
    }
  });
  process.stdin.on("end", () => {
    queue(async () => {
      // flush any in-flight responses, then exit cleanly
    });
    pending.finally(() => process.exit(0));
  });
  process.stdin.on("close", () => process.exit(0));
  process.stdin.resume();
}

async function handleLine(line: string): Promise<void> {
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    writeError(null, -32700, "Parse error");
    return;
  }
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    writeError(null, -32600, "Invalid Request");
    return;
  }
  const record = msg as Record<string, unknown>;
  if (typeof record.method !== "string") {
    writeError(record.id ?? null, -32600, "Invalid Request");
    return;
  }
  const id = record.id ?? null;
  const isNotification = record.id === undefined;
  try {
    const result = await dispatch(record);
    if (isNotification) return; // e.g. notifications/initialized: no response
    writeResult(id, result);
  } catch (e) {
    if (!isNotification) {
      const err = e as { code?: number; message?: string };
      writeError(id, err instanceof JsonRpcError ? err.code : -32603, err.message ?? String(e));
    }
  }
}

// Auto-run only when executed directly (not when imported by tests).
// npx launches the bin through a symlink, so this must resolve the link.
if (isDirectEntry(import.meta.url)) {
  startServer();
}
