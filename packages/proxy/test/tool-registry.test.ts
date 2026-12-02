/**
 * Milestone 4 (v2.1) — Opt-In Deferred Tool Registry tests.
 *
 * Two layers:
 *   1. Registry unit tests: drive `ToolRegistry.filterTools` + the adapter
 *      `encode(…, { toolsMutated })` directly (no network) across all four
 *      wire protocols.
 *   2. Proxy integration tests: a real loopback proxy + mock upstream prove the
 *      `/_tds/activate-tools` endpoint, /health `deferTools`, and end-to-end
 *      byte stability through the full decode → filter → encode seam.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CcrStore, Engine, resolveEngineConfig } from "@token-disrespector/core";
import { startProxy, StatsWriter, ToolRegistry, type RunningProxy } from "../src/index.ts";
import type { ProtocolAdapter } from "../src/adapters/types.ts";
import { openaiAdapter } from "../src/adapters/openai.ts";
import { anthropicAdapter } from "../src/adapters/anthropic.ts";
import { geminiAdapter } from "../src/adapters/gemini.ts";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const CHAT_TOOLS = [
  { type: "function", function: { name: "bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } } } } },
  { type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } } },
  { type: "function", function: { name: "github_create_pr", description: "Create a pull request on GitHub", parameters: { type: "object", properties: { title: { type: "string" } } } } },
  { type: "function", function: { name: "linear_search_issues", description: "Search Linear issues by query", parameters: { type: "object", properties: { query: { type: "string" } } } } },
];

const RESPONSES_TOOLS = [
  { type: "function", name: "bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } } } },
  { type: "function", name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
  { type: "function", name: "github_create_pr", description: "Create a pull request on GitHub", parameters: { type: "object", properties: { title: { type: "string" } } } },
];

const ANTHROPIC_TOOLS = [
  { name: "bash", description: "Run a shell command", input_schema: { type: "object", properties: { command: { type: "string" } } } },
  { name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } },
  { name: "github_create_pr", description: "Create a pull request on GitHub", input_schema: { type: "object", properties: { title: { type: "string" } } } },
];

const GEMINI_TOOLS = [
  {
    functionDeclarations: [
      { name: "bash", description: "Run a shell command", parameters: { type: "object", properties: { command: { type: "string" } } } },
      { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } },
      { name: "github_create_pr", description: "Create a pull request on GitHub", parameters: { type: "object", properties: { title: { type: "string" } } } },
    ],
  },
];

const SYSTEM = { role: "system", content: "You are a test harness system prompt." };
const USER = { role: "user", content: "do the thing" };

type Builder = (extra?: unknown[], tools?: unknown[]) => Record<string, unknown>;

function chatBody(extra: unknown[] = [], tools: unknown[] = CHAT_TOOLS): Record<string, unknown> {
  return { model: "m", messages: [SYSTEM, USER, ...extra], tools: structuredClone(tools) };
}

function responsesBody(extra: unknown[] = [], tools: unknown[] = RESPONSES_TOOLS): Record<string, unknown> {
  return { model: "m", input: [{ type: "message", role: "user", content: USER.content }, ...extra], tools: structuredClone(tools) };
}

function anthropicBody(extra: unknown[] = [], tools: unknown[] = ANTHROPIC_TOOLS): Record<string, unknown> {
  return { model: "m", max_tokens: 32, system: SYSTEM.content, messages: [{ role: "user", content: USER.content }, ...extra], tools: structuredClone(tools) };
}

function geminiBody(extra: unknown[] = [], tools: unknown[] = GEMINI_TOOLS): Record<string, unknown> {
  return { contents: [{ role: "user", parts: [{ text: USER.content }] }, ...extra], systemInstruction: { parts: [{ text: SYSTEM.content }] }, tools: structuredClone(tools) };
}

// ---------------------------------------------------------------------------
// Decode → filter → encode helper (mirrors the server seam)
// ---------------------------------------------------------------------------

interface WireCase {
  adapter: ProtocolAdapter;
  path: string;
  build: Builder;
}

const CASES: WireCase[] = [
  { adapter: openaiAdapter, path: "/v1/chat/completions", build: chatBody },
  { adapter: openaiAdapter, path: "/responses", build: responsesBody },
  { adapter: anthropicAdapter, path: "/v1/messages", build: anthropicBody },
  { adapter: geminiAdapter, path: "/v1beta/models/gemini-2.5-pro:generateContent", build: geminiBody },
];

function runFilter(c: WireCase, body: Record<string, unknown>, registry: ToolRegistry) {
  const copy = structuredClone(body) as Record<string, unknown>;
  const match = c.adapter.match("POST", c.path)!;
  const req = c.adapter.decode(copy, { path: c.path, upstreamHost: "api.openai.com", match, receivedAtMs: 1 })!;
  const sessionKey = ToolRegistry.sessionKeyFor(req);
  const result = registry.filterTools(req, sessionKey, copy);
  if (result.mutated) req.tools = result.tools;
  const encoded = c.adapter.encode(req, copy, { toolsMutated: result.mutated });
  return { req, sessionKey, result, encoded };
}

// ---------------------------------------------------------------------------
// 1. Opt-in isolation (default off)
// ---------------------------------------------------------------------------

test("opt-in isolation: deferTools=false passes tools through byte-for-byte (all 4 protocols)", () => {
  const registry = new ToolRegistry({ deferTools: false });
  for (const c of CASES) {
    const body = c.build();
    const snapshot = JSON.stringify(body.tools);
    const { result, encoded } = runFilter(c, body, registry);
    assert.equal(result.mutated, false, `${c.adapter.name} must not mutate when disabled`);
    assert.equal(JSON.stringify(encoded.body.tools), snapshot, `${c.adapter.name} tools must be byte-identical when disabled`);
    assert.equal(encoded.changed, false, `${c.adapter.name} encode must report unchanged`);
  }
});

test("opt-in isolation: deferTools=false leaves the whole body round-trip lossless", () => {
  const registry = new ToolRegistry({ deferTools: false });
  for (const c of CASES) {
    const body = c.build();
    const snapshot = JSON.stringify(body);
    const { encoded } = runFilter(c, body, registry);
    assert.equal(JSON.stringify(encoded.body), snapshot, `${c.adapter.name} body must round-trip losslessly`);
  }
});

// ---------------------------------------------------------------------------
// 2. Core tool header stability (zero cache bust)
// ---------------------------------------------------------------------------

test("core header stability: warm turns with no new activation are byte-identical (all 4 protocols)", () => {
  for (const c of CASES) {
    const registry = new ToolRegistry({ deferTools: true });
    const body = c.build();
    const r1 = runFilter(c, body, registry);
    assert.equal(r1.result.mutated, true, `${c.adapter.name} turn 1 must defer`);

    // Warm turn: the client resends the same tool set; no new activation.
    const r2 = runFilter(c, body, registry);
    assert.equal(
      JSON.stringify(r2.encoded.body.tools),
      JSON.stringify(r1.encoded.body.tools),
      `${c.adapter.name} tools array must be byte-identical across warm turns`
    );
  }
});

test("core header stability: hot tools are frozen in deterministic sorted order", () => {
  const registry = new ToolRegistry({ deferTools: true });
  const { result } = runFilter(CASES[0], chatBody(), registry);
  const names = result.tools.map((t) => t.name);
  assert.deepEqual(names, ["bash", "read", "tds_load_tools"]);
  assert.ok(!names.includes("github_create_pr"));
  assert.ok(!names.includes("linear_search_issues"));
});

test("tds_load_tools catalog lists deferred tools sorted with compact descriptions", () => {
  const registry = new ToolRegistry({ deferTools: true });
  const { result } = runFilter(CASES[0], chatBody(), registry);
  const meta = result.tools.find((t) => t.name === "tds_load_tools")!;
  assert.ok(meta.description!.includes("github_create_pr"));
  assert.ok(meta.description!.includes("linear_search_issues"));
  assert.ok(meta.description!.indexOf("github_create_pr") < meta.description!.indexOf("linear_search_issues"));
  const schema = meta.inputSchema as { required?: string[]; additionalProperties?: boolean };
  assert.deepEqual(schema.required, ["names"]);
  assert.equal(schema.additionalProperties, false);
});

// ---------------------------------------------------------------------------
// 3. Dynamic activation (explicit API + passive history)
// ---------------------------------------------------------------------------

test("explicit activate(): appends exact original schema after the frozen header without reordering", () => {
  for (const c of CASES) {
    const registry = new ToolRegistry({ deferTools: true });
    const body = c.build();
    const r1 = runFilter(c, body, registry);

    const activated = registry.activate(r1.sessionKey, ["github_create_pr"]);
    assert.deepEqual(activated, ["github_create_pr"], `${c.adapter.name} reports the newly activated name`);

    const r2 = runFilter(c, body, registry);
    const names = r2.result.tools.map((t) => t.name);
    assert.deepEqual(names, ["bash", "read", "tds_load_tools", "github_create_pr"], `${c.adapter.name} activation appends after header`);
    // The frozen header is byte-identical (prefix untouched).
    assert.deepEqual(r2.result.tools.slice(0, r1.result.tools.length), r1.result.tools, `${c.adapter.name} header prefix preserved`);

    // Sticky + deduped.
    const r3 = runFilter(c, body, registry);
    const names3 = r3.result.tools.map((t) => t.name);
    assert.deepEqual(names3, names, `${c.adapter.name} activation is sticky and deduped`);
  }
});

test("passive history: an assistant tds_load_tools call auto-activates the named tools", () => {
  const registry = new ToolRegistry({ deferTools: true });
  const r1 = runFilter(CASES[0], chatBody(), registry);

  const turn2 = chatBody([
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_load", type: "function", function: { name: "tds_load_tools", arguments: '{"names":["github_create_pr"]}' } }],
    },
    { role: "tool", tool_call_id: "call_load", content: "activated" },
  ]);
  const r2 = runFilter(CASES[0], turn2, registry);
  assert.deepEqual(r2.result.tools.map((t) => t.name), ["bash", "read", "tds_load_tools", "github_create_pr"]);
  assert.equal(r1.result.tools.length, 3, "turn 1 has no activation");
});

test("passive history: a direct call to a known deferred tool auto-activates it", () => {
  const registry = new ToolRegistry({ deferTools: true });
  runFilter(CASES[0], chatBody(), registry);
  const turn2 = chatBody([
    {
      role: "assistant",
      content: null,
      tool_calls: [{ id: "call_pr", type: "function", function: { name: "github_create_pr", arguments: '{"title":"x"}' } }],
    },
  ]);
  const r2 = runFilter(CASES[0], turn2, registry);
  assert.deepEqual(r2.result.tools.map((t) => t.name), ["bash", "read", "tds_load_tools", "github_create_pr"]);
});

// ---------------------------------------------------------------------------
// 4. Forced tool_choice fail-open
// ---------------------------------------------------------------------------

test("forced tool_choice auto-promotes deferred tools (all 4 wire formats)", () => {
  const entries: { name: string; adapter: ProtocolAdapter; path: string; body: Record<string, unknown> }[] = [
    { name: "openai-chat", adapter: openaiAdapter, path: "/v1/chat/completions", body: { ...chatBody(), tool_choice: { type: "function", function: { name: "github_create_pr" } } } },
    { name: "openai-responses", adapter: openaiAdapter, path: "/responses", body: { ...responsesBody(), tool_choice: { type: "function", name: "github_create_pr" } } },
    { name: "anthropic", adapter: anthropicAdapter, path: "/v1/messages", body: { ...anthropicBody(), tool_choice: { type: "tool", name: "github_create_pr" } } },
    { name: "gemini", adapter: geminiAdapter, path: "/v1beta/models/gemini-2.5-pro:generateContent", body: { ...geminiBody(), toolConfig: { functionCallingConfig: { allowedFunctionNames: ["github_create_pr"] } } } },
  ];
  for (const e of entries) {
    const registry = new ToolRegistry({ deferTools: true });
    const copy = structuredClone(e.body) as Record<string, unknown>;
    const match = e.adapter.match("POST", e.path)!;
    const req = e.adapter.decode(copy, { path: e.path, upstreamHost: "api.openai.com", match, receivedAtMs: 1 })!;
    const sessionKey = ToolRegistry.sessionKeyFor(req);
    const result = registry.filterTools(req, sessionKey, copy);
    assert.deepEqual(result.tools.map((t) => t.name), ["bash", "read", "tds_load_tools", "github_create_pr"], `${e.name} forced tool_choice promotes the tool`);
  }
});

// ---------------------------------------------------------------------------
// 5. Non-function / server tools preserved
// ---------------------------------------------------------------------------

test("Gemini googleSearch and Anthropic server tools survive alongside deferred tools", () => {
  const gemRegistry = new ToolRegistry({ deferTools: true });
  const gem = geminiBody([], [
    { googleSearch: {} },
    { functionDeclarations: [
      { name: "read", description: "Read a file", parameters: { type: "object" } },
      { name: "github_create_pr", description: "Create a PR", parameters: { type: "object" } },
    ] },
  ]);
  const gemR = runFilter(CASES[3], gem, gemRegistry);
  const gemTools = gemR.encoded.body.tools as Record<string, unknown>[];
  assert.ok(gemTools.some((t) => t.googleSearch !== undefined), "Gemini googleSearch preserved");
  const decls = gemTools.find((t) => Array.isArray(t.functionDeclarations)) as { functionDeclarations: { name: string }[] } | undefined;
  assert.deepEqual(decls?.functionDeclarations.map((d) => d.name), ["read", "tds_load_tools"], "Gemini functionDeclarations rebuilt (deferred stripped)");

  const antRegistry = new ToolRegistry({ deferTools: true });
  const ant = anthropicBody([], [
    { type: "web_search_20250305", name: "web_search", max_uses: 3 },
    { name: "read", description: "Read a file", input_schema: { type: "object" } },
    { name: "github_create_pr", description: "Create a PR", input_schema: { type: "object" } },
  ]);
  const antR = runFilter(CASES[2], ant, antRegistry);
  const antTools = antR.encoded.body.tools as { type?: string; name?: string }[];
  assert.ok(antTools.some((t) => t.type === "web_search_20250305"), "Anthropic server tool preserved");
  const names = antTools.filter((t) => t.type !== "web_search_20250305").map((t) => t.name);
  assert.deepEqual(names, ["read", "tds_load_tools"]);
});

// ---------------------------------------------------------------------------
// 6. Custom TDS_HOT_TOOLS override + 0-deferred no-op
// ---------------------------------------------------------------------------

test("custom hot-tools allowlist keeps only the named tools hot", () => {
  const registry = new ToolRegistry({ deferTools: true, hotTools: ["bash", "read"] });
  const { result } = runFilter(CASES[0], chatBody(), registry);
  assert.deepEqual(result.tools.map((t) => t.name), ["bash", "read", "tds_load_tools"]);
  assert.equal(result.deferredCount, 2);
});

test("tds_load_tools always stays allowed even when omitted from a custom allowlist", () => {
  const registry = new ToolRegistry({ deferTools: true, hotTools: ["read"] });
  const body = chatBody([], [
    { type: "function", function: { name: "read", description: "Read", parameters: { type: "object" } } },
    { type: "function", function: { name: "tds_load_tools", description: "meta", parameters: { type: "object" } } },
    { type: "function", function: { name: "deploy_app", description: "Deploy", parameters: { type: "object" } } },
  ]);
  const { result } = runFilter(CASES[0], body, registry);
  assert.equal(result.tools.some((t) => t.name === "tds_load_tools"), true);
  assert.equal(result.tools.filter((t) => t.name === "tds_load_tools").length, 1, "exactly one meta-tool");
});

test("0-deferred no-op: all tools hot ⇒ mutated=false, no tds_load_tools injected", () => {
  const registry = new ToolRegistry({ deferTools: true });
  const hotOnly = chatBody([], [
    { type: "function", function: { name: "read", description: "Read", parameters: { type: "object" } } },
    { type: "function", function: { name: "bash", description: "Bash", parameters: { type: "object" } } },
  ]);
  const { result } = runFilter(CASES[0], hotOnly, registry);
  assert.equal(result.mutated, false);
  assert.equal(result.tools.some((t) => t.name === "tds_load_tools"), false);
});

test("0-deferred no-op: empty tools ⇒ mutated=false", () => {
  const registry = new ToolRegistry({ deferTools: true });
  const { result } = runFilter(CASES[0], chatBody([], []), registry);
  assert.equal(result.mutated, false);
  assert.deepEqual(result.tools, []);
});

// ---------------------------------------------------------------------------
// 7. Proxy integration: /health, control endpoint, end-to-end stability
// ---------------------------------------------------------------------------

interface Captured {
  method: string;
  path: string;
  rawBody: Buffer;
}

function startMockUpstream(): Promise<{ server: Server; port: number; captured: Captured[]; close(): Promise<void> }> {
  const captured: Captured[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured.push({ method: req.method ?? "", path: req.url ?? "/", rawBody: Buffer.concat(chunks) });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      const port = a && typeof a === "object" ? a.port : 0;
      resolve({ server, port, captured, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

async function makeProxy(deferTools: boolean, hotTools?: readonly string[]): Promise<{ proxy: RunningProxy; upstream: Awaited<ReturnType<typeof startMockUpstream>>; home: string; cleanup(): Promise<void> }> {
  const home = mkdtempSync(join(tmpdir(), "tds-toolreg-"));
  const upstream = await startMockUpstream();
  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") } }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstream.port}`, engine, stats, deferTools, hotTools });
  return {
    proxy,
    upstream,
    home,
    cleanup: async () => {
      await proxy.close();
      await upstream.close();
      await rm(home, { recursive: true, force: true }).catch(() => {});
    },
  };
}

const post = (port: number, path: string, body: unknown) =>
  fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("proxy: deferTools=false forwards tools byte-for-byte upstream", async () => {
  const h = await makeProxy(false);
  try {
    const res = await post(h.proxy.port, "/v1/chat/completions", chatBody());
    assert.equal(res.status, 200);
    await res.text();
    const upstream = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { tools: unknown[] };
    assert.equal(JSON.stringify(upstream.tools), JSON.stringify(CHAT_TOOLS), "tools must pass through byte-for-byte");
  } finally {
    await h.cleanup();
  }
});

test("proxy: deferTools=true strips deferred schemas and reports deferTools in /health", async () => {
  const h = await makeProxy(true);
  try {
    await post(h.proxy.port, "/v1/chat/completions", chatBody());
    const upstream = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { tools: { name?: string; function?: { name?: string } }[] };
    const names = upstream.tools.map((t) => t.function?.name ?? t.name ?? "");
    assert.deepEqual(names, ["bash", "read", "tds_load_tools"]);
    assert.ok(!names.includes("github_create_pr"));

    const health = (await (await fetch(`http://127.0.0.1:${h.proxy.port}/health`)).json()) as { deferTools: boolean };
    assert.equal(health.deferTools, true);
  } finally {
    await h.cleanup();
  }
});

test("proxy: /_tds/activate-tools endpoint activates names and returns schemas", async () => {
  const h = await makeProxy(true);
  try {
    await post(h.proxy.port, "/v1/chat/completions", chatBody());

    const res = await post(h.proxy.port, "/_tds/activate-tools", { names: ["github_create_pr"] });
    assert.equal(res.status, 200);
    const payload = (await res.json()) as { ok: boolean; activated: string[]; schemas: Record<string, unknown> };
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.activated, ["github_create_pr"]);
    assert.ok(payload.schemas.github_create_pr, "schemas map carries the original wire schema");

    await post(h.proxy.port, "/v1/chat/completions", chatBody());
    const upstream = JSON.parse(h.upstream.captured[1].rawBody.toString("utf8")) as { tools: { function?: { name?: string } }[] };
    assert.deepEqual(upstream.tools.map((t) => t.function?.name), ["bash", "read", "tds_load_tools", "github_create_pr"]);
  } finally {
    await h.cleanup();
  }
});

test("proxy: /_tds/activate-tools returns 404 when defer-tools is disabled", async () => {
  const h = await makeProxy(false);
  try {
    const res = await post(h.proxy.port, "/_tds/activate-tools", { names: ["github_create_pr"] });
    assert.equal(res.status, 404);
  } finally {
    await h.cleanup();
  }
});

test("proxy: end-to-end warm-turn tools byte-identity with defer-tools on", async () => {
  const h = await makeProxy(true);
  try {
    await post(h.proxy.port, "/v1/chat/completions", chatBody());
    await post(h.proxy.port, "/v1/chat/completions", chatBody([{ role: "user", content: "next" }]));

    const t1 = (JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { tools: unknown[] }).tools;
    const t2 = (JSON.parse(h.upstream.captured[1].rawBody.toString("utf8")) as { tools: unknown[] }).tools;
    assert.equal(JSON.stringify(t2), JSON.stringify(t1), "upstream tools prefix must be byte-identical across warm turns");
  } finally {
    await h.cleanup();
  }
});

test("proxy: env TDS_DEFER_TOOLS=on resolves deferTools", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-toolreg-env-"));
  const upstream = await startMockUpstream();
  const proxy = await startProxy({
    port: 0,
    env: { TDS_DEFER_TOOLS: "on", TDS_HOT_TOOLS: "read" },
    upstreamBase: `http://127.0.0.1:${upstream.port}`,
    stats: new StatsWriter(join(home, "stats"), home),
  });
  try {
    assert.equal(proxy.deferTools, true);
    const health = (await (await fetch(`http://127.0.0.1:${proxy.port}/health`)).json()) as { deferTools: boolean };
    assert.equal(health.deferTools, true);
  } finally {
    await proxy.close();
    await upstream.close();
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// 8. Regression tests (Lead Orchestrator review round 1)
// ---------------------------------------------------------------------------

test("Anthropic: cache_control breakpoint lands on the rebuilt tools tail and never leaks into cached rawWire", () => {
  const registry = new ToolRegistry({ deferTools: true });
  const body = anthropicBody();

  const run = (b: Record<string, unknown>, reg: ToolRegistry) => {
    const copy = structuredClone(b) as Record<string, unknown>;
    const match = anthropicAdapter.match("POST", "/v1/messages")!;
    const req = anthropicAdapter.decode(copy, { path: "/v1/messages", upstreamHost: "api.anthropic.com", match, receivedAtMs: 1 })!;
    // Simulate the engine computing a frozen-epoch tail index so the adapter
    // runs cache_control breakpoint placement.
    req.cacheBreakpointMessageIndex = 0;
    const sessionKey = ToolRegistry.sessionKeyFor(req);
    const result = reg.filterTools(req, sessionKey, copy);
    if (result.mutated) req.tools = result.tools;
    const encoded = anthropicAdapter.encode(req, copy, { toolsMutated: result.mutated });
    return { sessionKey, result, encoded };
  };

  // Turn 1: tds_load_tools is the last tool → it receives the static breakpoint.
  const r1 = run(body, registry);
  const tools1 = r1.encoded.body.tools as Record<string, unknown>[];
  const last1 = tools1[tools1.length - 1] as Record<string, unknown>;
  assert.equal((last1.cache_control as { type?: string } | undefined)?.type, "ephemeral", "static breakpoint on rebuilt tools tail");
  for (const t of tools1.slice(0, -1)) {
    assert.equal((t as Record<string, unknown>).cache_control, undefined, "no cache_control on earlier tools");
  }

  // Activate a deferred tool and re-encode: the NEW last tool gets the marker,
  // and the frozen tds_load_tools must NOT leak the previous turn's marker.
  const activated = registry.activate(r1.sessionKey, ["github_create_pr"]);
  assert.deepEqual(activated, ["github_create_pr"]);
  const r2 = run(body, registry);
  const tools2 = r2.encoded.body.tools as Record<string, unknown>[];
  const names2 = (tools2 as unknown[]).map((t) => (t as { name?: string }).name);
  assert.deepEqual(names2, ["bash", "read", "tds_load_tools", "github_create_pr"]);
  const last2 = tools2[tools2.length - 1] as Record<string, unknown>;
  assert.equal((last2.cache_control as { type?: string } | undefined)?.type, "ephemeral");
  for (const t of tools2.slice(0, -1)) {
    assert.equal((t as Record<string, unknown>).cache_control, undefined, "cached rawWire must not accumulate cache_control across turns");
  }
});

test("cross-session isolation: activateAll does not leak one session's rawWire into another", () => {
  const registry = new ToolRegistry({ deferTools: true });

  // Session A (OpenAI Chat): distinct system + user + deferred github_create_pr.
  const bodyA = {
    model: "m",
    messages: [
      { role: "system", content: "Session A system prompt." },
      { role: "user", content: "session a user turn" },
    ],
    tools: [
      { type: "function", function: { name: "read", description: "Read", parameters: { type: "object" } } },
      { type: "function", function: { name: "github_create_pr", description: "Create PR", parameters: { type: "object" } } },
    ],
  };
  runFilter(CASES[0], bodyA, registry);

  // Session B (Anthropic): distinct system + user + a DIFFERENT deferred tool.
  const bodyB = {
    model: "m",
    max_tokens: 32,
    system: "Session B system prompt.",
    messages: [{ role: "user", content: "session b user turn" }],
    tools: [
      { name: "read", description: "Read", input_schema: { type: "object" } },
      { name: "deploy_app", description: "Deploy", input_schema: { type: "object" } },
    ],
  };
  const rB = runFilter(CASES[2], bodyB, registry);
  assert.deepEqual(rB.result.tools.map((t) => t.name), ["read", "tds_load_tools"]);

  // The endpoint's no-sessionKey path activates across every tracked session.
  const activated = registry.activateAll(["github_create_pr"]);
  assert.deepEqual(activated, ["github_create_pr"], "only Session A has github_create_pr");

  // Session B must NOT gain github_create_pr (and never an OpenAI-shaped one).
  const rB2 = runFilter(CASES[2], bodyB, registry);
  assert.deepEqual(rB2.result.tools.map((t) => t.name), ["read", "tds_load_tools"], "Session B unchanged");
  assert.ok(!rB2.result.tools.some((t) => t.name === "github_create_pr"));

  // Session A DID activate its own (OpenAI) github_create_pr.
  const rA2 = runFilter(CASES[0], bodyA, registry);
  assert.deepEqual(rA2.result.tools.map((t) => t.name), ["read", "tds_load_tools", "github_create_pr"]);
});

test("proxy: injected ToolRegistry is authoritative for deferTools", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-toolreg-inject-"));
  const upstream = await startMockUpstream();
  const injected = new ToolRegistry({ deferTools: true });
  const proxy = await startProxy({
    port: 0,
    env: {}, // no TDS_DEFER_TOOLS anywhere
    upstreamBase: `http://127.0.0.1:${upstream.port}`,
    stats: new StatsWriter(join(home, "stats"), home),
    toolRegistry: injected, // deferTools option deliberately omitted
  });
  try {
    assert.equal(proxy.deferTools, true, "injected registry's deferTools wins");
    const health = (await (await fetch(`http://127.0.0.1:${proxy.port}/health`)).json()) as { deferTools: boolean };
    assert.equal(health.deferTools, true);
    const res = await post(proxy.port, "/_tds/activate-tools", { names: ["x"] });
    assert.equal(res.status, 200, "endpoint enabled when the injected registry is opted in");
  } finally {
    await proxy.close();
    await upstream.close();
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});
