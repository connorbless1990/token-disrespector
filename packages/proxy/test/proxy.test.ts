/**
 * Proxy integration tests — real ephemeral ports, real loopback sockets,
 * mock upstream = a tiny node:http server that captures the exact bytes it
 * receives (the only way to prove what the provider sees).
 *
 * v2 Milestone 1: OpenAI, Anthropic, and Gemini routing, /p/<project>
 * attribution, /health, and fail-open on malformed JSON.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CcrStore, Engine, resolveEngineConfig, type EngineConfig, type EngineMessage, type UsageTelemetry } from "@token-disrespector/core";
import { startProxy, StatsWriter, type RunningProxy } from "../src/index.ts";
import { estimateProviderPricing } from "../src/server.ts";

const corpus = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../../../benchmarks/corpus/${name}`, import.meta.url)), "utf8");

// ---------------------------------------------------------------------------
// Mock upstream
// ---------------------------------------------------------------------------
export interface CapturedRequest {
  method: string;
  path: string; // pathname + search
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
}

function startMockUpstream(): Promise<{
  server: Server;
  port: number;
  captured: CapturedRequest[];
  close(): Promise<void>;
}> {
  const captured: CapturedRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured.push({ method: req.method ?? "", path: req.url ?? "/", rawBody: Buffer.concat(chunks), headers: req.headers });
      const body = Buffer.concat(chunks).toString("utf8");
      const wantsSse = body.includes('"stream":true') || body.includes('"stream": true');
      if (wantsSse) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        const chunksSse = [
          'data: {"id":"1","delta":"Hel"}\n\n',
          'data: {"id":"1","delta":"lo"}\n\n',
          'data: [DONE]\n\n',
        ];
        let i = 0;
        const timer = setInterval(() => {
          if (i < chunksSse.length) {
            res.write(chunksSse[i++]);
          } else {
            clearInterval(timer);
            res.end();
          }
        }, 25);
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url, upstream: "mock" }));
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

// ---------------------------------------------------------------------------
// Test proxy harness
// ---------------------------------------------------------------------------
interface Harness {
  proxy: RunningProxy;
  upstream: Awaited<ReturnType<typeof startMockUpstream>>;
  home: string;
  cleanup(): Promise<void>;
}

async function makeHarness(config: Partial<EngineConfig> = {}): Promise<Harness> {
  const home = mkdtempSync(join(tmpdir(), "tds-proxy-"));
  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") }, ...config }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const upstream = await startMockUpstream();
  const proxy = await startProxy({
    port: 0,
    env: {},
    upstreamBase: `http://127.0.0.1:${upstream.port}`,
    engine,
    stats,
  });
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

async function waitFor<T>(fn: () => T | null | undefined | Promise<T | null | undefined>, timeoutMs = 3000, stepMs = 20): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== null && v !== undefined) return v;
    if (Date.now() > deadline) throw new Error("waitFor: timed out");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

/** Find a stats row in the harness home matching the predicate (or null). */
async function findStatsRow(h: Harness, match: (row: Record<string, unknown>) => boolean): Promise<Record<string, unknown> | null> {
  const files = await readdir(join(h.home, "stats")).catch(() => [] as string[]);
  for (const f of files) {
    const lines = (await readFile(join(h.home, "stats", f), "utf8").catch(() => "")).split("\n").filter(Boolean);
    for (const l of lines) {
      try {
        const s = JSON.parse(l) as Record<string, unknown>;
        if (match(s)) return s;
      } catch {
        /* skip malformed */
      }
    }
  }
  return null;
}

const systemMsg: EngineMessage = { role: "system", content: "You are a test harness system prompt with plenty of words to matter for the test and nothing sensitive, just filler text repeated enough times to be counted as a real system prompt body for the proxy tests." };
const smallUser: EngineMessage = { role: "user", content: "What failed?" };
const assistantMsg: EngineMessage = { role: "assistant", content: "Let me look." };
const bigJson: EngineMessage = { role: "tool", tool_call_id: "call_1", content: corpus("json-api-results.json") };

const client = (port: number, path: string, opts: { method?: string; body?: string; headers?: Record<string, string> } = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: opts.method ?? (opts.body ? "POST" : "GET"),
    headers: opts.headers,
    body: opts.body,
  });

// ---------------------------------------------------------------------------
// OpenAI
// ---------------------------------------------------------------------------

test("compresses /chat/completions; upstream sees the replacement, client sees the response", async () => {
  const h = await makeHarness();
  try {
    const body = JSON.stringify({ model: "test-model", messages: [systemMsg, smallUser, assistantMsg, bigJson] });
    const res = await client(h.proxy.port, "/chat/completions", { body });
    assert.equal(res.status, 200);
    const resJson = (await res.json()) as { ok: boolean; path: string };
    assert.equal(resJson.ok, true);

    const upstreamBody = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { messages: EngineMessage[] };
    const got = upstreamBody.messages[3].content as string;
    assert.ok(got.includes("[tds:compressed"), "upstream must receive the CCR-marked replacement");
    assert.ok(got.length < (bigJson.content as string).length, "upstream bytes must be smaller");
    assert.equal(upstreamBody.messages[1].content, smallUser.content);
  } finally {
    await h.cleanup();
  }
});

test("/responses: message items compressed, non-message items untouched", async () => {
  const h = await makeHarness();
  try {
    const fnCall = { type: "function_call", name: "shell", arguments: '{"cmd":"ls"}' };
    const body = JSON.stringify({
      model: "m",
      input: [
        "short user turn",
        { type: "message", role: "tool", content: corpus("build-log.txt") },
        fnCall,
      ],
    });
    await (await client(h.proxy.port, "/responses", { body })).text();
    const upstreamBody = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { input: Record<string, unknown>[] };
    const input = upstreamBody.input;
    assert.equal(input.length, 3);
    assert.equal(input[0], "short user turn", "small string item untouched");
    assert.ok((input[1].content as string).includes("[tds:compressed"), "tool message compressed");
    assert.deepEqual(input[2], fnCall, "function_call item must be byte-identical");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Anthropic + Gemini routing
// ---------------------------------------------------------------------------

test("routes Anthropic /v1/messages and compresses a tool_result block", async () => {
  const h = await makeHarness();
  try {
    const body = JSON.stringify({
      model: "claude-test",
      max_tokens: 32,
      messages: [
        { role: "user", content: [{ type: "text", text: "look" }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: corpus("json-api-results.json") }] },
      ],
    });
    const res = await client(h.proxy.port, "/v1/messages", { body });
    assert.equal(res.status, 200);
    assert.equal(h.upstream.captured[0].path, "/v1/messages");
    const upstream = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as {
      messages: { role: string; content: { type: string; content?: unknown }[] }[];
    };
    const toolResult = upstream.messages[1].content[0];
    assert.ok(typeof toolResult.content === "string" && toolResult.content.includes("[tds:compressed"), "Anthropic tool_result must be compressed");
  } finally {
    await h.cleanup();
  }
});

test("routes Gemini generateContent (path model extracted)", async () => {
  const h = await makeHarness();
  try {
    const body = JSON.stringify({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      systemInstruction: { parts: [{ text: "sys" }] },
    });
    const res = await client(h.proxy.port, "/v1beta/models/gemini-2.5-pro:generateContent", { body });
    assert.equal(res.status, 200);
    assert.equal(h.upstream.captured[0].path, "/v1beta/models/gemini-2.5-pro:generateContent");
    const upstream = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { contents: { role: string; parts: { text?: string }[] }[] };
    assert.equal(upstream.contents[0].parts[0].text, "hello", "Gemini body round-trips");
  } finally {
    await h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Passthrough, headers, health, stats, fail-open
// ---------------------------------------------------------------------------

test("non-LLM paths are byte-transparent passthrough (exact bytes, method, query)", async () => {
  const h = await makeHarness();
  try {
    const odd = Buffer.from('{"custom":"ß∆✓","n":', "utf8"); // not even valid JSON — must pass through raw
    const res = await fetch(`http://127.0.0.1:${h.proxy.port}/v2/feedback`, { method: "POST", body: odd });
    await res.text();
    assert.deepEqual(h.upstream.captured[0].rawBody, odd, "passthrough body must be byte-identical");
    assert.equal(h.upstream.captured[0].path, "/v2/feedback");

    const res2 = await fetch(`http://127.0.0.1:${h.proxy.port}/models?limit=5`);
    await res2.text();
    assert.equal(h.upstream.captured[1].path, "/models?limit=5");
    assert.equal(h.upstream.captured[1].method, "GET");
  } finally {
    await h.cleanup();
  }
});

test("SSE responses stream back intact and in order", async () => {
  const h = await makeHarness();
  try {
    const body = JSON.stringify({ model: "m", stream: true, messages: [smallUser] });
    const res = await client(h.proxy.port, "/chat/completions", { body });
    assert.equal(res.headers.get("content-type"), "text/event-stream");
    assert.ok(res.body);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let got = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      got += decoder.decode(value, { stream: true });
    }
    assert.equal(got, 'data: {"id":"1","delta":"Hel"}\n\ndata: {"id":"1","delta":"lo"}\n\ndata: [DONE]\n\n');
  } finally {
    await h.cleanup();
  }
});

test("/p/<project>/ prefix is stripped for forwarding and attributed in stats", async () => {
  const h = await makeHarness();
  try {
    const body = JSON.stringify({ model: "m", messages: [smallUser] });
    await (await client(h.proxy.port, "/p/demo-project/v1/chat/completions", { body })).text();
    assert.equal(h.upstream.captured[0].path, "/v1/chat/completions", "/p/ must be stripped before forwarding");

    const row = await waitFor(() => findStatsRow(h, (s) => s.project === "demo-project"));
    assert.equal(row.project, "demo-project");
    assert.equal(row.path, "/v1/chat/completions");
  } finally {
    await h.cleanup();
  }
});

test("Authorization and custom headers are forwarded verbatim", async () => {
  const h = await makeHarness();
  try {
    await (
      await client(h.proxy.port, "/models", {
        headers: { authorization: "Bearer tok-abc-123", "x-corp-marker": "keep-me", accept: "application/json" },
      })
    ).text();
    assert.equal(h.upstream.captured[0].headers.authorization, "Bearer tok-abc-123");
    assert.equal(h.upstream.captured[0].headers["x-corp-marker"], "keep-me");
    assert.equal(h.upstream.captured[0].headers.accept, "application/json");
  } finally {
    await h.cleanup();
  }
});

test("stats row written per request with the spec fields", async () => {
  const h = await makeHarness();
  try {
    const body = JSON.stringify({ model: "stat-model", messages: [systemMsg, smallUser, bigJson] });
    await (await client(h.proxy.port, "/chat/completions", { body })).text();
    const row = await waitFor(() => findStatsRow(h, (s) => s.model === "stat-model"));
    for (const field of ["ts", "project", "model", "path", "tokensBefore", "tokensAfter", "tokensSaved", "transforms", "ccrStored", "ms"]) {
      assert.ok(field in row, `stats row missing ${field}`);
    }
    assert.equal(row.project, "default");
    assert.equal(row.path, "/chat/completions");
    assert.ok((row.transforms as string[]).some((t) => t.startsWith("compressor:")), "must record the compression transform");
    assert.equal(row.ccrStored, 1, "must record the CCR store");
    assert.ok((row.tokensBefore as number) > (row.tokensAfter as number), "must show savings");
  } finally {
    await h.cleanup();
  }
});

test("GET /health reports upstream, ccr, profile, sessions, version", async () => {
  const h = await makeHarness();
  try {
    const res = await client(h.proxy.port, "/health");
    assert.equal(res.status, 200);
    const j = (await res.json()) as Record<string, unknown>;
    assert.equal(j.ok, true);
    assert.equal(j.version, "1.0.1");
    assert.equal(j.upstreamBase, `http://127.0.0.1:${h.upstream.port}`);
    assert.equal(j.profileConfig, "auto");
    assert.equal((j.ccr as Record<string, unknown>).enabled, true);
    assert.equal(j.sessions, 0);
  } finally {
    await h.cleanup();
  }
});

test("KV-cache stability through the proxy: client resends originals, upstream gets identical bytes", async () => {
  const h = await makeHarness();
  try {
    const req1 = { model: "m", messages: [systemMsg, smallUser, assistantMsg, bigJson] };
    await (await client(h.proxy.port, "/chat/completions", { body: JSON.stringify(req1) })).text();
    const upstream1 = JSON.parse(h.upstream.captured[0].rawBody.toString("utf8")) as { messages: EngineMessage[] };
    const forwarded1 = upstream1.messages[3].content as string;
    assert.ok(forwarded1.includes("[tds:compressed"), "request 1 compresses at birth");

    const req2 = { model: "m", messages: [systemMsg, smallUser, assistantMsg, bigJson, { role: "user", content: "Now the log." }] };
    await (await client(h.proxy.port, "/chat/completions", { body: JSON.stringify(req2) })).text();
    const upstream2 = JSON.parse(h.upstream.captured[1].rawBody.toString("utf8")) as { messages: EngineMessage[] };
    const forwarded2 = upstream2.messages[3].content as string;

    assert.equal(forwarded2, forwarded1, "the provider's prefix must be byte-identical across requests");
    assert.notEqual(forwarded1, bigJson.content as string, "and it is the compressed form, not the original");
  } finally {
    await h.cleanup();
  }
});

test("upstream failure surfaces as 502 JSON, never a crash", async () => {
  const upstream = await startMockUpstream();
  await upstream.close(); // kill the upstream before starting the proxy
  const home = mkdtempSync(join(tmpdir(), "tds-proxy-502-"));
  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") } }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstream.port}`, engine, stats });
  try {
    const res = await client(proxy.port, "/chat/completions", { body: JSON.stringify({ messages: [smallUser] }) });
    assert.equal(res.status, 502);
    const j = (await res.json()) as { error: { message: string } };
    assert.match(j.error.message, /upstream unreachable/);
  } finally {
    await proxy.close();
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test("malformed JSON on a compressible route ⇒ byte-identical passthrough, 200, zero-savings stats (I5)", async () => {
  const h = await makeHarness();
  try {
    const broken = JSON.stringify({ model: "m", messages: [smallUser, bigJson] }).slice(0, 1200); // truncated mid-JSON
    const res = await client(h.proxy.port, "/chat/completions", { body: broken });
    assert.equal(res.status, 200, "a bad body must not 502");
    await res.text();
    assert.equal(h.upstream.captured[0].rawBody.toString("utf8"), broken, "upstream must receive the exact original bytes");

    const row = await waitFor(() => findStatsRow(h, (s) => s.path === "/chat/completions"));
    assert.equal(row.ccrStored, 0, "no CCR store without a parse");
    assert.equal(row.tokensSaved, 0);
  } finally {
    await h.cleanup();
  }
});

test("malformed JSON on an Anthropic route ⇒ byte-identical passthrough (I5)", async () => {
  const h = await makeHarness();
  try {
    const broken = '{"model":"m","messages":[{"role":"user","content":"unterminated"';
    const res = await client(h.proxy.port, "/v1/messages", { body: broken });
    assert.equal(res.status, 200);
    await res.text();
    assert.equal(h.upstream.captured[0].rawBody.toString("utf8"), broken);
  } finally {
    await h.cleanup();
  }
});

test("two concurrent sessions stay isolated (I2 per session, no cross-session bleed)", async () => {
  const h = await makeHarness();
  try {
    const sysA: EngineMessage = { role: "system", content: "Session A system prompt with enough words to be a real system prompt body for the proxy concurrency test and nothing else in it at all here." };
    const sysB: EngineMessage = { role: "system", content: "Session B system prompt with a different word count and different filler text so the two sessions are unambiguously distinct objects in any registry." };
    const toolA: EngineMessage = { role: "tool", tool_call_id: "call_a1", content: corpus("json-api-results.json") };
    const toolB: EngineMessage = { role: "tool", tool_call_id: "call_b1", content: corpus("build-log.txt") };

    const send = (msgs: EngineMessage[]) =>
      client(h.proxy.port, "/chat/completions", { body: JSON.stringify({ model: "m", messages: msgs }) }).then((r) => {
        assert.equal(r.status, 200);
        return r;
      });

    await Promise.all([
      send([sysA, smallUser, toolA]),
      send([sysB, { role: "user", content: "What broke?" }, toolB]),
    ]);
    await Promise.all([
      send([sysA, smallUser, toolA, { role: "user", content: "More A." }]),
      send([sysB, { role: "user", content: "What broke?" }, toolB, { role: "user", content: "More B." }]),
    ]);

    const seen = h.upstream.captured.map((c) => ({
      raw: c.rawBody.toString("utf8"),
      parsed: JSON.parse(c.rawBody.toString("utf8")) as { messages: EngineMessage[] },
    }));
    assert.equal(seen.length, 4, "four upstream requests expected");
    const isA = (s: { raw: string }) => s.raw.includes("Session A system");
    const isB = (s: { raw: string }) => s.raw.includes("Session B system");
    const a1 = seen.find((s) => isA(s) && !s.raw.includes("More A"));
    const a2 = seen.find((s) => isA(s) && s.raw.includes("More A"));
    const b1 = seen.find((s) => isB(s) && !s.raw.includes("More B"));
    const b2 = seen.find((s) => isB(s) && s.raw.includes("More B"));
    assert.ok(a1 && a2 && b1 && b2, "each session's two requests must be captured");

    const fwdA1 = a1!.parsed.messages[2].content as string;
    const fwdB1 = b1!.parsed.messages[2].content as string;
    const fwdA2 = a2!.parsed.messages[2].content as string;
    const fwdB2 = b2!.parsed.messages[2].content as string;

    assert.equal(fwdA2, fwdA1, "session A prefix must be byte-stable");
    assert.equal(fwdB2, fwdB1, "session B prefix must be byte-stable");
    assert.ok(fwdA1.includes("[tds:compressed"));
    assert.ok(fwdB1.includes("[tds:compressed"));
    const hashOf = (s: string) => (/\[tds:compressed ([0-9a-f]{12})/.exec(s) ?? [])[1];
    assert.notEqual(hashOf(fwdA1), hashOf(fwdB1), "distinct originals ⇒ distinct hashes");
    assert.ok(!b2!.raw.includes(hashOf(fwdA1) ?? "\u0000-nope"));
  } finally {
    await h.cleanup();
  }
});

test("onUsage callback fires on a proxied JSON response carrying usage", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-proxy-usage-"));
  const upstreamServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "chatcmpl-1", usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } } }));
    });
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstreamServer.address() as { port: number }).port;

  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") } }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  let usage: UsageTelemetry | null = null;
  const proxy = await startProxy({
    port: 0,
    env: {},
    upstreamBase: `http://127.0.0.1:${upPort}`,
    engine,
    stats,
    onUsage: (u) => { usage = u; },
  });
  try {
    const res = await client(proxy.port, "/chat/completions", { body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) });
    assert.equal(res.status, 200);
    await res.text();
    const seen = await waitFor(() => usage);
    assert.ok(seen, "onUsage must fire");
    assert.equal(seen.inputTokens, 10);
    assert.equal(seen.outputTokens, 5);
    assert.equal(seen.cacheReadTokens, 4);
    assert.equal(seen.protocol, "openai-chat");
    assert.equal(seen.model, "m");
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstreamServer.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

/** A 200 MiB body must stream through unbuffered — never a 502 (I5). */
test("200 MiB body streams through byte-identical (oversized bypass)", { timeout: 120_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-proxy-big-"));
  const { createHash } = await import("node:crypto");
  const captured: { bytes: number; hash: string; status: number }[] = [];
  const upstreamServer = createServer((req, res) => {
    const hash = createHash("sha256");
    let bytes = 0;
    req.on("data", (c: Buffer) => {
      bytes += c.length;
      hash.update(c);
    });
    req.on("end", () => {
      captured.push({ bytes, hash: hash.digest("hex"), status: 200 });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, bytes }));
    });
  });
  await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstreamServer.address() as { port: number }).port;

  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") } }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({
    port: 0,
    env: {},
    upstreamBase: `http://127.0.0.1:${upPort}`,
    engine,
    stats,
  });
  try {
    const size = 200 * 1024 * 1024;
    const body = Buffer.alloc(size, "x");
    const res = await fetch(`http://127.0.0.1:${proxy.port}/chat/completions`, {
      method: "POST",
      body: new Uint8Array(body),
    });
    assert.equal(res.status, 200, "oversized body must not fail the request");
    const j = (await res.json()) as { ok: boolean; bytes: number };
    assert.equal(j.ok, true);
    assert.equal(j.bytes, size, "the upstream must receive every byte");
    assert.equal(captured[0].bytes, size);
    assert.equal(captured[0].hash, createHash("sha256").update(body).digest("hex"), "bytes must be identical, in order");
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstreamServer.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Closed loop (I12): response usage → engine.observeUsage → /health
// ---------------------------------------------------------------------------

test("closed loop: upstream usage feeds the CacheModel and surfaces in /health", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-closed-loop-"));
  const captured: string[] = [];
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      captured.push(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 600 } },
      }));
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)));

  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") }, profile: "short-ttl-cloud" }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstreamPort}`, engine, stats });

  const sys = { role: "system", content: "You are a helpful assistant. This system prompt has enough words to be a stable, byte-identical prefix across turns." };
  const turn1User = { role: "user", content: "What is the cache hit rate of this conversation?" };
  try {
    // Turn 1 establishes the frozen prefix.
    await fetch(`http://127.0.0.1:${proxy.port}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [sys, turn1User] }),
    });
    // Turn 2 reuses the same prefix (clean warm turn → observation registers).
    await fetch(`http://127.0.0.1:${proxy.port}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [sys, turn1User, { role: "assistant", content: "ok" }, { role: "user", content: "and now?" }] }),
    });

    const health = await waitFor(async () => {
      const r = await fetch(`http://127.0.0.1:${proxy.port}/health`);
      if (!r.ok) return null;
      const j = (await r.json()) as { ok: boolean; sessions: number; models: Record<string, { observations: number }> };
      return Object.values(j.models).some((m) => m.observations >= 1) ? j : null;
    });

    assert.equal(health.ok, true);
    const model = health.models["local:m"];
    assert.ok(model, "closed-loop observation must create a model state");
    assert.ok(model.observations >= 1, "clean warm turn records an observation (I12)");
    assert.equal(health.sessions >= 1, true, "sessions counter reflects the session");
    assert.equal(captured.length, 2, "both turns forwarded upstream");
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test("local-compute stats rows record $0 dollar accounting", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-local-dollars-"));
  const upstream = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 600 } },
      }));
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)));

  // Loopback upstream ⇒ auto profile resolves to local-compute.
  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") } }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstreamPort}`, engine, stats });
  try {
    await fetch(`http://127.0.0.1:${proxy.port}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello local" }] }),
    });
    const row = await waitFor(async () => {
      const files = await readdir(join(home, "stats")).catch(() => [] as string[]);
      for (const f of files) {
        const lines = (await readFile(join(home, "stats", f), "utf8").catch(() => "")).split("\n").filter(Boolean);
        for (const l of lines) {
          try {
            const s = JSON.parse(l) as Record<string, unknown>;
            if (s.model === "m") return s;
          } catch { /* skip */ }
        }
      }
      return null;
    });
    assert.equal(row.profile, "local-compute");
    assert.equal(row.estimatedCostRawUsd, 0);
    assert.equal(row.estimatedCostBilledUsd, 0);
    assert.equal(row.cacheBustPenaltyUsd, 0);
    assert.equal(row.estNetUsdSaved, 0);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test("estimateProviderPricing: unified rate card for Fable 5.2 + overrides", () => {
  const fable = estimateProviderPricing("anthropic", "claude-fable-5-2");
  assert.equal(fable.pricePerToken, 8 / 1e6);
  assert.equal(fable.cacheReadRatio, 0.025);
  assert.equal(fable.cacheWriteRatio, 1.25);
  assert.equal(fable.longContextTokens, undefined);

  const overridden = estimateProviderPricing("anthropic", "claude-fable-5-2", {
    "claude-fable-5-2": { pricePerToken: 1e-6, longContextTokens: 1234, longContextMult: 3 },
  });
  assert.equal(overridden.pricePerToken, 1e-6);
  assert.equal(overridden.longContextTokens, 1234);
  assert.equal(overridden.longContextMult, 3);

  const haiku = estimateProviderPricing("anthropic", "claude-haiku-5-5");
  assert.equal(haiku.longContextTokens, 100_000);
  assert.equal(haiku.longContextMult, 5);
});

test("long-context multiplier billing: raw counterfactual captures the 2x cliff honestly", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-mult-"));
  const upstream = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "cliff-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 800, completion_tokens: 10, total_tokens: 810, prompt_tokens_details: { cached_tokens: 0 } },
      }));
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)));

  const cfg = resolveEngineConfig({
    ccr: { enabled: true, dir: join(home, "cache") },
    profile: "short-ttl-cloud",
    pricingOverrides: { "cliff-model": { pricePerToken: 1e-6, cacheReadRatio: 0.5, cacheWriteRatio: 1.0, longContextTokens: 1000, longContextMult: 2 } },
  }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstreamPort}`, engine, stats });
  try {
    const body = JSON.stringify({ model: "cliff-model", messages: [systemMsg, smallUser, bigJson] });
    await (await client(proxy.port, "/chat/completions", { body })).text();

    const row = await waitFor(async () => {
      const files = await readdir(join(home, "stats")).catch(() => [] as string[]);
      for (const f of files) {
        const lines = (await readFile(join(home, "stats", f), "utf8").catch(() => "")).split("\n").filter(Boolean);
        for (const l of lines) {
          try {
            const s = JSON.parse(l) as Record<string, unknown>;
            if (s.model === "cliff-model") return s;
          } catch { /* skip */ }
        }
      }
      return null;
    });

    const p = 1e-6;
    const tokensSaved = row.tokensSaved as number;
    // Billed at actualMult = 1 (input 800 ≤ cliff 1000).
    assert.ok(Math.abs((row.estimatedCostBilledUsd as number) - 800 * p) < 1e-9, `billed ${row.estimatedCostBilledUsd} ≈ 800e-6`);
    // Raw counterfactual: 800 + saved tokens, then 2x above the cliff.
    assert.ok(Math.abs((row.estimatedCostRawUsd as number) - (800 + tokensSaved) * p * 2) < 1e-9, `raw ${row.estimatedCostRawUsd} ≈ (800 + ${tokensSaved}) * 1e-6 * 2`);
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test("context-cliff rebase is a warm bust: penalty recorded and stats.rebases.cliff counted", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-cliff-bust-"));
  const upstream = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "cliff-model",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 2600, completion_tokens: 10, total_tokens: 2610, prompt_tokens_details: { cached_tokens: 1300 } },
      }));
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)));

  const cfg = resolveEngineConfig({
    ccr: { enabled: true, dir: join(home, "cache") },
    profile: "short-ttl-cloud",
    rebase: { minReclaimTokens: 0, imageMaxAgeTurns: 2, toolArgMaxAgeTurns: 3, obsMaxAgeTurns: 5, cliffHeadroomTokens: 500 },
    pricingOverrides: { "cliff-model": { pricePerToken: 1e-6, cacheReadRatio: 0.5, cacheWriteRatio: 1.25, longContextTokens: 2500, longContextMult: 2 } },
  }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstreamPort}`, engine, stats });
  try {
    const living = { role: "user", content: "living context line that stays put ".repeat(300) };
    const dead = (id: string) => ({ role: "tool", tool_call_id: id, content: "PASS suite_case_42_assertion\n".repeat(12) });
    const turn1 = { model: "cliff-model", messages: [{ role: "user", content: "read the logs" }, living, dead("c_1"), dead("c_2")] };
    const turn2 = { model: "cliff-model", messages: [...turn1.messages, { role: "user", content: "more" }] };

    await (await client(proxy.port, "/chat/completions", { body: JSON.stringify(turn1) })).text();
    await (await client(proxy.port, "/chat/completions", { body: JSON.stringify(turn2) })).text();

    const rebaseRow = await waitFor(async () => {
      const files = await readdir(join(home, "stats")).catch(() => [] as string[]);
      for (const f of files) {
        const lines = (await readFile(join(home, "stats", f), "utf8").catch(() => "")).split("\n").filter(Boolean);
        for (const l of lines) {
          try {
            const r = JSON.parse(l) as Record<string, unknown>;
            if (r.rebaseTriggered === true) return r;
          } catch { /* skip */ }
        }
      }
      return null;
    });
    assert.equal(rebaseRow.rebaseReason, "context-cliff");
    assert.ok((rebaseRow.cacheBustPenaltyUsd as number) > 0, "context-cliff is billed as a warm bust");

    const s = await stats.summary(0);
    assert.equal(s.rebases.cliff, 1, "stats.rebases.cliff counts the context-cliff rebase");
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});

test("cache-aware dollar accounting: warm turn bills cacheReadTokens at c, not flat $3/M", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-cache-dollars-"));
  const upstream = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: "chatcmpl-1",
        object: "chat.completion",
        model: "m",
        choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1000, completion_tokens: 50, total_tokens: 1050, prompt_tokens_details: { cached_tokens: 600 } },
      }));
    });
  });
  const upstreamPort = await new Promise<number>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve((upstream.address() as { port: number }).port)));

  // Explicit non-local profile so the loopback upstream still gets dollar
  // accounting (otherwise auto would resolve to local-compute → $0).
  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") }, profile: "short-ttl-cloud" }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const stats = new StatsWriter(join(home, "stats"), home);
  const proxy = await startProxy({ port: 0, env: {}, upstreamBase: `http://127.0.0.1:${upstreamPort}`, engine, stats });
  try {
    await fetch(`http://127.0.0.1:${proxy.port}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hello cache" }] }),
    });
    const row = await waitFor(async () => {
      const files = await readdir(join(home, "stats")).catch(() => [] as string[]);
      for (const f of files) {
        const lines = (await readFile(join(home, "stats", f), "utf8").catch(() => "")).split("\n").filter(Boolean);
        for (const l of lines) {
          try {
            const s = JSON.parse(l) as Record<string, unknown>;
            if (s.model === "m") return s;
          } catch { /* skip */ }
        }
      }
      return null;
    });

    assert.equal(row.profile, "short-ttl-cloud");
    const u = row.usage as { inputTokens: number; uncachedInputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
    assert.equal(u.cacheReadTokens, 600, "upstream reports 600 cached input tokens");
    const pricing = estimateProviderPricing(row.provider as string, row.model as string);
    const expectedBilled =
      (u.uncachedInputTokens * 1.0 + u.cacheReadTokens * pricing.cacheReadRatio + u.cacheWriteTokens * pricing.cacheWriteRatio) * pricing.pricePerToken;
    assert.ok(Math.abs((row.estimatedCostBilledUsd as number) - expectedBilled) < 1e-12, `billed ${row.estimatedCostBilledUsd} must equal cache-aware ${expectedBilled}`);
    assert.ok((row.estimatedCostBilledUsd as number) < u.inputTokens * 3e-6, "cache-aware billing must be below the flat $3/M uncached price");
  } finally {
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }
});
