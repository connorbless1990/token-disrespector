/**
 * Protocol adapter tests: lossless round-trip identity, opaque-field
 * preservation, usage extraction (streaming + non-streaming), zero-buffering,
 * and malformed-input fail-open across OpenAI (Chat + Responses), Anthropic,
 * and Gemini.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable, Writable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CcrStore, Engine, resolveEngineConfig, type UsageTelemetry } from "@token-disrespector/core";
import { openaiAdapter } from "../src/adapters/openai.ts";
import { anthropicAdapter } from "../src/adapters/anthropic.ts";
import { geminiAdapter } from "../src/adapters/gemini.ts";
import { selectAdapter, selectRoute, type DecodeContext, type ProtocolAdapter, type UsageTeeMeta } from "../src/adapters/index.ts";

const ctx = (adapter: ProtocolAdapter, path: string, upstreamHost = "api.openai.com"): DecodeContext => ({
  path,
  upstreamHost,
  match: adapter.match("POST", path)!,
  receivedAtMs: 1234,
});

function assertRoundTrip(adapter: ProtocolAdapter, path: string, fixture: Record<string, unknown>): void {
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const snapshot = JSON.stringify(body);
  const req = adapter.decode(body, ctx(adapter, path));
  assert.ok(req, `${adapter.name} must decode ${path}`);
  const encoded = adapter.encode(req!, body);
  assert.equal(encoded.changed, false, `${adapter.name} unmutated round-trip must report unchanged`);
  assert.equal(JSON.stringify(encoded.body), snapshot, `${adapter.name} must not drop or reorder keys`);
}

// ---------------------------------------------------------------------------
// Route selection
// ---------------------------------------------------------------------------

test("selectRoute picks the right adapter and protocol", () => {
  assert.equal(selectRoute("POST", "/v1/chat/completions")?.adapter.name, "openai");
  assert.equal(selectRoute("POST", "/v1/chat/completions")?.match.protocol, "openai-chat");
  assert.equal(selectRoute("POST", "/responses")?.match.protocol, "openai-responses");
  assert.equal(selectRoute("POST", "/v1/messages")?.adapter.name, "anthropic");
  assert.equal(selectRoute("POST", "/v1beta/models/gemini-2.5-pro:generateContent")?.adapter.name, "gemini");
  assert.equal(selectRoute("POST", "/v1beta/models/gemini-2.5-pro:streamGenerateContent")?.match.isStreamRoute, true);
  assert.equal(selectRoute("POST", "/models"), null);
  assert.equal(selectRoute("GET", "/v1/chat/completions"), null);
  assert.equal(selectAdapter("POST", "/v1/chat/completions")?.name, "openai");
  assert.equal(selectAdapter("POST", "/embeddings"), null);
});

// ---------------------------------------------------------------------------
// Round-trip identity + opaque preservation
// ---------------------------------------------------------------------------

test("OpenAI Chat Completions round-trips losslessly (reasoning_content + tool_calls + images)", () => {
  const fixture = {
    model: "deepseek-reasoner",
    stream: false,
    temperature: 0.7,
    messages: [
      { role: "system", content: "You are helpful." },
      { role: "user", content: [{ type: "text", text: "hello" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA", detail: "high" } }] },
      { role: "assistant", content: "hi", tool_calls: [{ id: "call_1", type: "function", function: { name: "read", arguments: '{"path":"a.ts"}' } }], reasoning_content: "thinking step by step…" },
      { role: "tool", tool_call_id: "call_1", content: "file content" },
    ],
    tools: [{ type: "function", function: { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } }, strict: true } }],
  };
  assertRoundTrip(openaiAdapter, "/v1/chat/completions", fixture);

  // Opaque reasoning_content is captured on the canonical message.
  const req = openaiAdapter.decode(fixture as unknown as Record<string, unknown>, ctx(openaiAdapter, "/v1/chat/completions"))!;
  assert.equal(req.messages[2].opaque?.reasoning_content, "thinking step by step…");
  assert.equal(req.messages[2].parts.length, 2, "prose + one tool_call part");
  const call = req.messages[2].parts[1];
  assert.equal(call.kind, "tool_call");
  if (call.kind === "tool_call") {
    assert.equal(call.name, "read");
    assert.equal(call.argumentsRaw, '{"path":"a.ts"}');
  }
  assert.equal(req.messages[3].parts[0].kind, "tool_result");
});

test("OpenAI Responses round-trips losslessly (function_call + function_call_output + reasoning item)", () => {
  const fixture = {
    model: "gpt-4o",
    instructions: "You are helpful.",
    input: [
      "hello",
      { type: "message", role: "user", content: [{ type: "input_text", text: "look at this" }] },
      { type: "function_call", call_id: "c1", name: "bash", arguments: '{"cmd":"ls"}' },
      { type: "function_call_output", call_id: "c1", output: "file1.txt" },
      { type: "reasoning", summary: [{ type: "summary_text", text: "..." }] },
    ],
    tools: [{ type: "function", name: "bash", description: "Run a command", parameters: { type: "object" } }],
  };
  assertRoundTrip(openaiAdapter, "/responses", fixture);

  const req = openaiAdapter.decode(fixture as unknown as Record<string, unknown>, ctx(openaiAdapter, "/responses"))!;
  assert.equal(req.systemText, "You are helpful.");
  assert.equal(req.messages.length, 4, "reasoning item is not a message");
  assert.equal(req.messages[2].parts[0].kind, "tool_call");
  assert.equal(req.messages[3].parts[0].kind, "tool_result");
});

test("Anthropic round-trips losslessly (thinking + redacted_thinking + cache_control + images)", () => {
  const fixture = {
    model: "claude-sonnet-4-6",
    max_tokens: 1024,
    stream: false,
    system: [{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: [{ type: "text", text: "hello", cache_control: { type: "ephemeral" } }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "reason", signature: "sig-1" }, { type: "text", text: "hi" }, { type: "tool_use", id: "t1", name: "read", input: { path: "a.ts" } }] },
      { role: "user", content: [{ type: "redacted_thinking", data: "==" }, { type: "tool_result", tool_use_id: "t1", content: "content", is_error: false }] },
    ],
    tools: [{ name: "read", description: "Read", input_schema: { type: "object" } }],
  };
  assertRoundTrip(anthropicAdapter, "/v1/messages", fixture);

  const req = anthropicAdapter.decode(fixture as unknown as Record<string, unknown>, ctx(anthropicAdapter, "/v1/messages"))!;
  assert.equal(req.systemText, "You are helpful.");
  const assistant = req.messages[1];
  assert.equal(assistant.parts[0].kind, "thinking");
  assert.equal(assistant.parts[2].kind, "tool_call");
  const redacted = req.messages[2].parts[0];
  assert.equal(redacted.kind, "thinking");
  assert.equal(req.messages[2].parts[1].kind, "tool_result");
});

test("Anthropic string-content messages round-trip and mutate correctly", () => {
  const fixture = {
    model: "claude-test",
    max_tokens: 32,
    messages: [
      { role: "user", content: "hello there" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ],
  } as Record<string, unknown>;
  assertRoundTrip(anthropicAdapter, "/v1/messages", fixture);

  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = anthropicAdapter.decode(body, ctx(anthropicAdapter, "/v1/messages"))!;
  assert.equal(req.messages[0].parts[0].kind, "text");
  assert.equal((req.messages[0].parts[0] as { text: string }).text, "hello there");

  // Mutate the string-content message text and encode it back.
  req.messages[0].parts[0] = { kind: "text", text: "REPLACED" };
  const encoded = anthropicAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  assert.equal((encoded.body.messages as Record<string, unknown>[])[0].content, "REPLACED");
});

test("Anthropic tool_result preserves nested image attachments when text mutates", () => {
  const image = { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } };
  const fixture = {
    model: "claude-test",
    messages: [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "big tool output" }, image] }] },
    ],
  } as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = anthropicAdapter.decode(body, ctx(anthropicAdapter, "/v1/messages"))!;
  const tr = req.messages[0].parts[0];
  assert.equal(tr.kind, "tool_result");
  if (tr.kind === "tool_result") {
    assert.equal(tr.content, "big tool output");
    assert.equal(tr.attachments?.length, 1);
    assert.equal(tr.attachments![0].kind, "image");
    tr.content = "[tds:compressed …]";
  }
  const encoded = anthropicAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  const outer = (encoded.body.messages as Record<string, unknown>[])[0] as { content: { content: Record<string, unknown>[] }[] };
  const rebuilt = outer.content[0].content;
  assert.equal(rebuilt[0].text, "[tds:compressed …]");
  assert.deepEqual(rebuilt[1], image, "image block preserved verbatim");
});

test("Gemini round-trips losslessly (thought + thoughtSignature + functionCall + functionResponse + fileData)", () => {
  const fixture = {
    contents: [
      { role: "user", parts: [{ text: "hello" }] },
      { role: "model", parts: [{ thought: true, text: "reasoning", thoughtSignature: "sig-1" }, { text: "hi" }, { functionCall: { name: "read", args: { path: "a.ts" } }, thoughtSignature: "sig-2" }] },
      { role: "user", parts: [{ functionResponse: { name: "read", response: { result: "content" } } }, { fileData: { mimeType: "image/png", fileUri: "gs://x/y" } }] },
    ],
    systemInstruction: { parts: [{ text: "You are helpful." }] },
    tools: [{ functionDeclarations: [{ name: "read", description: "Read", parameters: { type: "object" } }] }],
    generationConfig: { temperature: 0.5 },
  };
  assertRoundTrip(geminiAdapter, "/v1beta/models/gemini-2.5-pro:generateContent", fixture);

  const req = geminiAdapter.decode(fixture as unknown as Record<string, unknown>, ctx(geminiAdapter, "/v1beta/models/gemini-2.5-pro:generateContent", "generativelanguage.googleapis.com"))!;
  assert.equal(req.systemText, "You are helpful.");
  assert.equal(req.model, "gemini-2.5-pro");
  const model = req.messages[1];
  assert.equal(model.parts[0].kind, "thinking");
  assert.equal(model.parts[1].kind, "text");
  assert.equal(model.parts[2].kind, "tool_call");
  const call = model.parts[2];
  if (call.kind === "tool_call") assert.equal(call.opaque?.thoughtSignature, "sig-2");
  assert.equal(req.messages[2].parts[0].kind, "tool_result");
  assert.equal(req.messages[2].parts[1].kind, "raw");
});

test("mutation is written back to the wire body (changed: true) and preserved fields stay intact", () => {
  const fixture = {
    model: "deepseek-reasoner",
    messages: [
      { role: "system", content: "sys" },
      { role: "tool", tool_call_id: "c1", content: "a very long tool result that would be compressed away by the engine" },
    ],
    custom_top_level: { keep: "me" },
  } as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = openaiAdapter.decode(body, ctx(openaiAdapter, "/v1/chat/completions"))!;
  req.messages[1].parts[0] = { kind: "tool_result", toolCallId: "c1", content: "[tds:compressed …]" };
  const encoded = openaiAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  assert.equal((encoded.body.messages as Record<string, unknown>[])[1].content, "[tds:compressed …]");
  assert.deepEqual((encoded.body as Record<string, unknown>).custom_top_level, { keep: "me" });
  assert.equal((encoded.body.messages as Record<string, unknown>[])[0].content, "sys");
});

// ---------------------------------------------------------------------------
// Usage extraction — non-streaming JSON
// ---------------------------------------------------------------------------

test("OpenAI chat usage (prompt_tokens_details.cached_tokens)", () => {
  const u = openaiAdapter.parseResponseUsage({
    usage: { prompt_tokens: 100, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 40 } },
  });
  assert.ok(u);
  assert.equal(u!.inputTokens, 100);
  assert.equal(u!.outputTokens, 50);
  assert.equal(u!.cacheReadTokens, 40);
  assert.equal(u!.uncachedInputTokens, 60);
});

test("DeepSeek chat usage (prompt_cache_hit_tokens)", () => {
  const u = openaiAdapter.parseResponseUsage({
    usage: { prompt_tokens: 100, completion_tokens: 50, prompt_cache_hit_tokens: 25 },
  });
  assert.ok(u);
  assert.equal(u!.cacheReadTokens, 25);
  assert.equal(u!.uncachedInputTokens, 75);
});

test("OpenAI Responses usage (input_tokens_details.cached_tokens)", () => {
  const u = openaiAdapter.parseResponseUsage({
    usage: { input_tokens: 200, output_tokens: 80, input_tokens_details: { cached_tokens: 60 } },
  });
  assert.ok(u);
  assert.equal(u!.inputTokens, 200);
  assert.equal(u!.outputTokens, 80);
  assert.equal(u!.cacheReadTokens, 60);
  assert.equal(u!.uncachedInputTokens, 140);
});

test("Anthropic usage: total input = uncached + cacheRead + cacheWrite", () => {
  const u = anthropicAdapter.parseResponseUsage({
    usage: { input_tokens: 100, cache_read_input_tokens: 30, cache_creation_input_tokens: 10, output_tokens: 50 },
  });
  assert.ok(u);
  assert.equal(u!.uncachedInputTokens, 100);
  assert.equal(u!.cacheReadTokens, 30);
  assert.equal(u!.cacheWriteTokens, 10);
  assert.equal(u!.outputTokens, 50);
  // total is computed directly, so parseResponseUsage is self-consistent
  // even when called outside the tee.
  assert.equal(u!.inputTokens, 140);
});

test("Gemini usageMetadata (cachedContentTokenCount + thoughtsTokenCount)", () => {
  const u = geminiAdapter.parseResponseUsage({
    usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 40, candidatesTokenCount: 30, thoughtsTokenCount: 10 },
  });
  assert.ok(u);
  assert.equal(u!.inputTokens, 100);
  assert.equal(u!.cacheReadTokens, 40);
  assert.equal(u!.uncachedInputTokens, 60);
  assert.equal(u!.outputTokens, 40);
});

// ---------------------------------------------------------------------------
// Usage extraction — SSE (via the tee, including split-boundary)
// ---------------------------------------------------------------------------

const META: UsageTeeMeta = {
  provider: "openai",
  model: "m",
  protocol: "openai-chat",
  estimatedInputTokens: 1000,
  startedAtMs: Date.now(),
  contentType: "text/event-stream",
};

function collectTee(
  adapter: ProtocolAdapter,
  contentType: string,
  chunks: string[]
): Promise<{ output: string; usage: UsageTelemetry | null }> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    let usage: UsageTelemetry | null = null;
    const tee = adapter.createUsageTee(
      { ...META, contentType },
      { onUsage: (u) => { usage = u; } }
    );
    tee.on("data", (c: Buffer) => out.push(c));
    tee.on("end", () => resolve({ output: Buffer.concat(out).toString("utf8"), usage }));
    for (const c of chunks) tee.write(Buffer.from(c, "utf8"));
    tee.end();
  });
}

test("OpenAI SSE usage: final chunk split across chunk boundaries", async () => {
  const payload = 'data: {"id":"x","choices":[],"usage":{"prompt_tokens":100,"completion_tokens":50,"prompt_tokens_details":{"cached_tokens":40}}}\n\n';
  // Split at awkward boundaries (mid-key, mid-value, mid-JSON).
  const chunks = [payload.slice(0, 7), payload.slice(7, 33), payload.slice(33, 61), payload.slice(61)];
  const { output, usage } = await collectTee(openaiAdapter, "text/event-stream", chunks);
  assert.equal(output, payload, "every byte passes through verbatim");
  assert.ok(usage, "usage must be extracted");
  assert.equal(usage!.inputTokens, 100);
  assert.equal(usage!.outputTokens, 50);
  assert.equal(usage!.cacheReadTokens, 40);
});

test("Anthropic SSE usage: message_start + message_delta merged across boundaries", async () => {
  const ms = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":30,"cache_creation_input_tokens":10}}}\n\n';
  const md = 'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":50}}\n\n';
  const chunks = [ms.slice(0, 9), ms.slice(9), md.slice(0, 4), md.slice(4)];
  const { usage } = await collectTee(anthropicAdapter, "text/event-stream", chunks);
  assert.ok(usage, "usage must be extracted");
  assert.equal(usage!.inputTokens, 140, "Anthropic total = uncached + cacheRead + cacheWrite");
  assert.equal(usage!.cacheReadTokens, 30);
  assert.equal(usage!.cacheWriteTokens, 10);
  assert.equal(usage!.uncachedInputTokens, 100);
  assert.equal(usage!.outputTokens, 50);
});

test("Gemini SSE usage: usageMetadata in a data line", async () => {
  const payload = 'data: {"candidates":[{"content":{}}],"usageMetadata":{"promptTokenCount":100,"cachedContentTokenCount":40,"candidatesTokenCount":30,"thoughtsTokenCount":10}}\n\n';
  const { usage } = await collectTee(geminiAdapter, "text/event-stream", [payload.slice(0, 11), payload.slice(11)]);
  assert.ok(usage);
  assert.equal(usage!.inputTokens, 100);
  assert.equal(usage!.cacheReadTokens, 40);
  assert.equal(usage!.outputTokens, 40);
});

test("non-streaming JSON usage through the tee (split body)", async () => {
  const body = JSON.stringify({ usage: { prompt_tokens: 90, completion_tokens: 45, prompt_tokens_details: { cached_tokens: 30 } } });
  const { usage } = await collectTee(openaiAdapter, "application/json", [body.slice(0, 5), body.slice(5)]);
  assert.ok(usage);
  assert.equal(usage!.inputTokens, 90);
  assert.equal(usage!.outputTokens, 45);
});

// ---------------------------------------------------------------------------
// Zero-buffering proof
// ---------------------------------------------------------------------------

test("zero-buffering: first chunk is pushed before the stream ends", async () => {
  const adapter = openaiAdapter;
  const tee = adapter.createUsageTee(
    { ...META, contentType: "text/event-stream" },
    { onUsage: () => {} }
  );
  let received = false;
  const sink = new Writable({
    write(_chunk, _enc, cb) {
      received = true;
      cb();
    },
  });
  const source = new Readable({ read() { /* manual push */ } });
  source.pipe(tee).pipe(sink);
  source.push(Buffer.from('data: {"delta":"hi"}\n\n'));
  // Do NOT end the stream. If the tee buffered (waited for flush), `received`
  // would stay false — flush only runs on stream end.
  await new Promise((r) => setTimeout(r, 60));
  assert.ok(received, "the first chunk must arrive before the stream ends");
  source.push(null);
  await new Promise((r) => setTimeout(r, 20));
});

// ---------------------------------------------------------------------------
// Fail-open: malformed JSON / SSE never throws
// ---------------------------------------------------------------------------

test("malformed SSE data and JSON do not throw (I5)", () => {
  assert.equal(openaiAdapter.parseSseEvent(null, "this is not json"), null);
  assert.equal(anthropicAdapter.parseSseEvent("message_start", "not json"), null);
  assert.equal(geminiAdapter.parseSseEvent(null, '{"no":"usage"}'), null);
  assert.equal(openaiAdapter.parseResponseUsage("garbage"), null);
  assert.equal(openaiAdapter.parseResponseUsage({ usage: "not-an-object" }), null);
});

test("malformed SSE through the tee passes bytes through and never emits usage or throws", async () => {
  const chunks = ['data: {broken json\n\n', 'data: [DONE]\n\n'];
  const { output, usage } = await collectTee(openaiAdapter, "text/event-stream", chunks);
  assert.equal(output, chunks.join(""), "bytes pass through verbatim");
  assert.equal(usage, null, "no usage on malformed stream");
});

test("malformed JSON body through the tee passes bytes through and never throws", async () => {
  const { output, usage } = await collectTee(openaiAdapter, "application/json", ['{"usage": {"prompt_tokens":', "1"]);
  assert.equal(output, '{"usage": {"prompt_tokens":1');
  assert.equal(usage, null);
});

test("decoding a non-message payload returns null (fail-open at the server)", () => {
  assert.equal(openaiAdapter.decode({ model: "m", messages: "not-an-array" } as unknown as Record<string, unknown>, ctx(openaiAdapter, "/v1/chat/completions")), null);
  assert.equal(anthropicAdapter.decode({ model: "m", messages: "x" } as unknown as Record<string, unknown>, ctx(anthropicAdapter, "/v1/messages")), null);
  assert.equal(geminiAdapter.decode({ model: "m", contents: "x" } as unknown as Record<string, unknown>, ctx(geminiAdapter, "/v1beta/models/m:generateContent")), null);
});

// ---------------------------------------------------------------------------
// Phase B re-encode: evicted images (Class 1), folded tool args (Class 3),
// and Anthropic cache_control breakpoints.
// ---------------------------------------------------------------------------

test("OpenAI Chat: evicted image re-encodes as a text stub (Class 1)", () => {
  const fixture = {
    model: "gpt-4o",
    messages: [
      { role: "user", content: [
        { type: "text", text: "look at this" },
        { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      ]},
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = openaiAdapter.decode(body, ctx(openaiAdapter, "/v1/chat/completions"))!;
  assert.equal(req.messages[0].parts[1].kind, "image");
  // Simulate Phase B Class 1: the image was evicted into a text stub.
  req.messages[0].parts[1] = { kind: "text", text: "[tds:image ab12cd34ef56 …]" };
  const encoded = openaiAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  const content = (encoded.body.messages as Record<string, unknown>[])[0].content as Record<string, unknown>[];
  assert.equal(content.length, 2);
  assert.equal(content[0].type, "text");
  assert.equal(content[1].type, "text", "image block replaced by a text stub");
  assert.equal((content[1] as { text: string }).text, "[tds:image ab12cd34ef56 …]");
});

test("OpenAI Chat: folded tool-call args re-serialize as JSON (Class 3)", () => {
  const fixture = {
    model: "gpt-4o",
    messages: [
      { role: "assistant", content: null, tool_calls: [
        { id: "call_1", type: "function", function: { name: "write", arguments: '{"file_path":"/a.ts","content":"tiny"}' } },
      ]},
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = openaiAdapter.decode(body, ctx(openaiAdapter, "/v1/chat/completions"))!;
  const tc = req.messages[0].parts[0];
  assert.equal(tc.kind, "tool_call");
  if (tc.kind === "tool_call") {
    tc.folded = true;
    tc.argumentsObj = { file_path: "/a.ts", content: "x".repeat(400) };
  }
  const encoded = openaiAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  const calls = (encoded.body.messages as Record<string, unknown>[])[0].tool_calls as Record<string, unknown>[];
  const fn = calls[0].function as Record<string, unknown>;
  assert.deepEqual(JSON.parse(fn.arguments as string), { file_path: "/a.ts", content: "x".repeat(400) });
});

test("OpenAI Responses: folded function_call args re-serialize as JSON (Class 3)", () => {
  const fixture = {
    model: "gpt-4o",
    input: [
      { type: "function_call", call_id: "call_1", name: "bash", arguments: '{"command":"ls"}' },
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = openaiAdapter.decode(body, ctx(openaiAdapter, "/responses"))!;
  const tc = req.messages[0].parts[0];
  assert.equal(tc.kind, "tool_call");
  if (tc.kind === "tool_call") {
    tc.folded = true;
    tc.argumentsObj = { command: "ls -la && echo done" };
  }
  const encoded = openaiAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  const item = (encoded.body.input as Record<string, unknown>[])[0] as Record<string, unknown>;
  assert.deepEqual(JSON.parse(item.arguments as string), { command: "ls -la && echo done" });
});

test("Anthropic: cache_control breakpoints only when the engine sets a breakpoint index", () => {
  const fixture = {
    model: "claude-test",
    system: [{ type: "text", text: "You are helpful." }],
    tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ],
  } as unknown as Record<string, unknown>;

  // Untouched round-trip (no breakpoint index) stays lossless (I2).
  const body1 = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req1 = anthropicAdapter.decode(body1, ctx(anthropicAdapter, "/v1/messages"))!;
  const enc1 = anthropicAdapter.encode(req1, body1);
  assert.equal(enc1.changed, false, "no cache_control on an unmutated request");
  assert.equal(JSON.stringify(enc1.body), JSON.stringify(fixture));

  // With a breakpoint index, the static prefix (last tool) and the tail get cache_control.
  const body2 = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req2 = anthropicAdapter.decode(body2, ctx(anthropicAdapter, "/v1/messages"))!;
  req2.cacheBreakpointMessageIndex = 1;
  const enc2 = anthropicAdapter.encode(req2, body2);
  assert.equal(enc2.changed, true);
  const tools = (enc2.body as Record<string, unknown>).tools as Record<string, unknown>[];
  assert.deepEqual(tools[tools.length - 1].cache_control, { type: "ephemeral" });
  const msgs = (enc2.body as Record<string, unknown>).messages as Record<string, unknown>[];
  const tailContent = (msgs[1] as { content: Record<string, unknown>[] }).content;
  assert.deepEqual(tailContent[tailContent.length - 1].cache_control, { type: "ephemeral" });
});

test("Anthropic: cache_control never lands on a thinking block", () => {
  const fixture = {
    model: "claude-test",
    system: "You are helpful.",
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "thinking", thinking: "hmm", signature: "s" }] },
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = anthropicAdapter.decode(body, ctx(anthropicAdapter, "/v1/messages"))!;
  req.cacheBreakpointMessageIndex = 1;
  const enc = anthropicAdapter.encode(req, body);
  assert.equal(enc.changed, true, "static system breakpoint still placed");
  const msgs = (enc.body as Record<string, unknown>).messages as Record<string, unknown>[];
  const tailContent = (msgs[1] as { content: Record<string, unknown>[] }).content;
  assert.equal(tailContent[tailContent.length - 1].cache_control, undefined, "thinking block skipped");
});

test("Gemini: folded functionCall.args re-serialize, thoughtSignature preserved (Class 3)", () => {
  const fixture = {
    contents: [
      { role: "model", parts: [
        { functionCall: { name: "read", args: { path: "/a.ts" } }, thoughtSignature: "sig-1" },
      ]},
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = geminiAdapter.decode(body, ctx(geminiAdapter, "/v1beta/models/gemini-2.5-pro:generateContent", "generativelanguage.googleapis.com"))!;
  const tc = req.messages[0].parts[0];
  assert.equal(tc.kind, "tool_call");
  if (tc.kind === "tool_call") {
    tc.folded = true;
    tc.argumentsObj = { path: "/a.ts", extra: "folded" };
  }
  const encoded = geminiAdapter.encode(req, body);
  assert.equal(encoded.changed, true);
  const parts = (encoded.body.contents as Record<string, unknown>[])[0].parts as Record<string, unknown>[];
  assert.deepEqual((parts[0].functionCall as Record<string, unknown>).args, { path: "/a.ts", extra: "folded" });
  assert.equal(parts[0].thoughtSignature, "sig-1", "thoughtSignature preserved");
});

test("Anthropic: a client-provided static breakpoint is not double-marked", () => {
  const fixture = {
    model: "claude-test",
    system: [{ type: "text", text: "You are helpful.", cache_control: { type: "ephemeral" } }],
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = anthropicAdapter.decode(body, ctx(anthropicAdapter, "/v1/messages"))!;
  req.cacheBreakpointMessageIndex = 1;
  const enc = anthropicAdapter.encode(req, body);
  assert.equal(enc.changed, true, "tail breakpoint still placed");
  const sys = (enc.body as Record<string, unknown>).system as Record<string, unknown>[];
  assert.equal(sys.length, 1, "system block not duplicated");
  assert.deepEqual(sys[0].cache_control, { type: "ephemeral" }, "client breakpoint left as-is (not double-marked)");
  const msgs = (enc.body as Record<string, unknown>).messages as Record<string, unknown>[];
  const tailContent = (msgs[1] as { content: Record<string, unknown>[] }).content;
  assert.deepEqual(tailContent[tailContent.length - 1].cache_control, { type: "ephemeral" });
});

test("Anthropic: a bare string system is not promoted when tools exist", () => {
  const fixture = {
    model: "claude-test",
    system: "You are helpful.",
    tools: [{ name: "read", input_schema: { type: "object", properties: {} } }],
    messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: [{ type: "text", text: "hi" }] },
    ],
  } as unknown as Record<string, unknown>;
  const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req = anthropicAdapter.decode(body, ctx(anthropicAdapter, "/v1/messages"))!;
  req.cacheBreakpointMessageIndex = 1;
  const enc = anthropicAdapter.encode(req, body);
  assert.equal(enc.changed, true);
  assert.equal(typeof (enc.body as Record<string, unknown>).system, "string", "bare string system stays a string when tools carry the breakpoint");
  const tools = (enc.body as Record<string, unknown>).tools as Record<string, unknown>[];
  assert.deepEqual(tools[tools.length - 1].cache_control, { type: "ephemeral" }, "last tool carries the static breakpoint");
});

// ---------------------------------------------------------------------------
// Fix 1 — Anthropic thinking / redacted_thinking prefix-binding invalidation
// ---------------------------------------------------------------------------

test("Anthropic encode: dropped thinking/redacted_thinking blocks are omitted; empty content gets a blank text", () => {
  const fixture = {
    model: "claude-test",
    messages: [
      { role: "assistant", content: [
        { type: "thinking", thinking: "keep me", signature: "sig-keep" },
        { type: "redacted_thinking", data: "==" },
      ]},
    ],
  } as unknown as Record<string, unknown>;

  // Non-dropped: both blocks round-trip verbatim.
  const body1 = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req1 = anthropicAdapter.decode(body1, ctx(anthropicAdapter, "/v1/messages"))!;
  assert.equal(req1.messages[0].parts[0].kind, "thinking");
  assert.equal(req1.messages[0].parts[1].kind, "thinking");
  const enc1 = anthropicAdapter.encode(req1, body1);
  assert.equal(enc1.changed, false, "non-dropped thinking blocks round-trip unchanged");
  const c1 = (enc1.body.messages as Record<string, unknown>[])[0].content as Record<string, unknown>[];
  assert.deepEqual(c1[0], { type: "thinking", thinking: "keep me", signature: "sig-keep" });
  assert.deepEqual(c1[1], { type: "redacted_thinking", data: "==" });

  // Drop only the thinking block; the redacted_thinking block survives verbatim.
  const body2 = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req2 = anthropicAdapter.decode(body2, ctx(anthropicAdapter, "/v1/messages"))!;
  (req2.messages[0].parts[0] as { dropped?: boolean }).dropped = true;
  const enc2 = anthropicAdapter.encode(req2, body2);
  assert.equal(enc2.changed, true);
  const c2 = (enc2.body.messages as Record<string, unknown>[])[0].content as Record<string, unknown>[];
  assert.equal(c2.length, 1, "dropped thinking omitted");
  assert.deepEqual(c2[0], { type: "redacted_thinking", data: "==" });

  // Drop both blocks → empty content becomes a blank text block.
  const body3 = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
  const req3 = anthropicAdapter.decode(body3, ctx(anthropicAdapter, "/v1/messages"))!;
  (req3.messages[0].parts[0] as { dropped?: boolean }).dropped = true;
  (req3.messages[0].parts[1] as { dropped?: boolean }).dropped = true;
  const enc3 = anthropicAdapter.encode(req3, body3);
  assert.equal(enc3.changed, true);
  const c3 = (enc3.body.messages as Record<string, unknown>[])[0].content as Record<string, unknown>[];
  assert.deepEqual(c3, [{ type: "text", text: " " }], "empty content gets a blank text block");
});

test("Anthropic end-to-end: Phase B rebase drops invalidated thinking, warm turns replay identically, new thinking survives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tds-anth-e2e-"));
  const cfg = resolveEngineConfig(
    {
      ccr: { enabled: true, dir: join(dir, "cache") },
      profile: "short-ttl-cloud",
      rebase: { minReclaimTokens: 0, imageMaxAgeTurns: 2, toolArgMaxAgeTurns: 3, obsMaxAgeTurns: 5 },
      local: { maxActiveTokens: 28_000, idleRebaseSec: 60 },
    },
    {} as NodeJS.ProcessEnv
  );
  let clock = 0;
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(dir, "cache") }), now: () => clock });

  const content1 = "/src/a.ts\n" + "original file content line\n".repeat(300);
  const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);

  const t1 = [
    { role: "user", content: [{ type: "text", text: "read the file" }] },
    { role: "assistant", content: [
      { type: "thinking", thinking: "hmm", signature: "sig-1" },
      { type: "tool_use", id: "c_read", name: "read", input: { path: "/src/a.ts" } },
    ]},
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c_read", content: content1 }] },
    { role: "assistant", content: [
      { type: "redacted_thinking", data: "==" },
      { type: "text", text: "ok" },
    ]},
  ];
  // Turn 2 rebase tail begins at index 4 = matchedFrozenLen. The assistant
  // response's thinking here was signed over the pre-rebase prefix, so it must
  // be omitted on encode even though it arrives in this turn's tail (the exact
  // live Claude Fable 5.2 sequence).
  const t2 = [
    ...t1,
    { role: "assistant", content: [
      { type: "thinking", thinking: "hmm2", signature: "sig-2" },
      { type: "tool_use", id: "c_read2", name: "read", input: { path: "/src/a.ts" } },
    ]},
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c_read2", content: content2 }] },
  ];
  // Turn 3 — non-rebase: this brand-new thinking block is signed over the
  // post-rebase prefix and must survive verbatim.
  const t3 = [
    ...t2,
    { role: "assistant", content: [
      { type: "thinking", thinking: "new", signature: "sig-3" },
      { type: "text", text: "all good" },
    ]},
  ];

  const decodeCtx = (receivedAtMs: number): DecodeContext => ({
    path: "/v1/messages",
    upstreamHost: "api.anthropic.com",
    match: anthropicAdapter.match("POST", "/v1/messages")!,
    receivedAtMs,
  });

  const run = async (wireMessages: unknown[], receivedAtMs: number) => {
    const body = JSON.parse(JSON.stringify({ model: "claude-test", max_tokens: 1024, messages: wireMessages })) as Record<string, unknown>;
    const req = anthropicAdapter.decode(body, decodeCtx(receivedAtMs))!;
    const out = await engine.process(req);
    const enc = anthropicAdapter.encode(out.request, body);
    return { out, body: enc.body };
  };

  const blockTypes = (m: Record<string, unknown>): string[] =>
    (Array.isArray(m.content) ? m.content : []).map((b) =>
      b && typeof b === "object" ? (b as Record<string, unknown>).type as string : "?"
    );

  try {
    clock = 0;
    await run(t1, 0); // turn 1
    clock += 300_000; // cold window
    const r2 = await run(t2, clock); // turn 2 — rebase
    assert.equal(r2.out.rebaseTriggered, true, "superseded read must trigger a rebase");
    const b2 = r2.body.messages as Record<string, unknown>[];

    // m1 thinking preserved (before firstEvictedMsgIdx).
    assert.deepEqual((b2[1].content as Record<string, unknown>[])[0], { type: "thinking", thinking: "hmm", signature: "sig-1" });
    // m3 redacted_thinking dropped; the text block survives.
    assert.deepEqual(blockTypes(b2[3]), ["text"], "redacted_thinking after the evicted message is omitted");
    // m4 is the previous assistant response in the rebase-turn tail: its
    // thinking (signed over the pre-rebase prefix) is omitted, tool_use kept.
    assert.deepEqual(blockTypes(b2[4]), ["tool_use"], "assistant thinking in the rebase turn's tail is omitted");

    // Turn 3 — non-rebase: the prefix replays the same thinking/omission shape
    // (zero drift), and a brand-new thinking block (index 6) survives verbatim.
    clock += 1000;
    const r3 = await run(t3, clock);
    assert.equal(r3.out.rebaseTriggered, false, "warm turn does not rebase");
    const b3 = r3.body.messages as Record<string, unknown>[];
    assert.deepEqual((b3[1].content as Record<string, unknown>[])[0], { type: "thinking", thinking: "hmm", signature: "sig-1" });
    assert.deepEqual(blockTypes(b3[3]), ["text"], "warm turn replays the same dropped redacted_thinking");
    assert.deepEqual(blockTypes(b3[4]), ["tool_use"], "warm turn replays the same dropped tail thinking");
    assert.deepEqual((b3[6].content as Record<string, unknown>[])[0], { type: "thinking", thinking: "new", signature: "sig-3" }, "brand-new thinking on a non-rebase turn survives verbatim");
    assert.deepEqual(blockTypes(b3[1]), blockTypes(b2[1]));
    assert.deepEqual(blockTypes(b3[3]), blockTypes(b2[3]));
    assert.deepEqual(blockTypes(b3[4]), blockTypes(b2[4]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Gemini id-less parallel tool calls (Bug 1) + {output|result|error} unwrap (Bug 2)
// ---------------------------------------------------------------------------

const GEMINI_PATH = "/v1beta/models/gemini-2.5-pro:generateContent";
const geminiCtx = (receivedAtMs = 1234): DecodeContext =>
  ctx(geminiAdapter, GEMINI_PATH, "generativelanguage.googleapis.com") as DecodeContext;

test("Gemini: id-less parallel functionCall/functionResponse pair 1-to-1 with distinct deterministic ids", () => {
  const fixture = {
    contents: [
      { role: "model", parts: [
        { functionCall: { name: "read", args: { path: "01-research.md" } } },
        { functionCall: { name: "read", args: { path: "02-app-spec.md" } } },
        { functionCall: { name: "read", args: { path: "geometry-table.json" } } },
      ]},
      { role: "user", parts: [
        { functionResponse: { name: "read", response: { output: "content-1" } } },
        { functionResponse: { name: "read", response: { output: "content-2" } } },
        { functionResponse: { name: "read", response: { output: "content-3" } } },
      ]},
    ],
  };
  const decode = () => geminiAdapter.decode(JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>, geminiCtx())!;

  const req1 = decode();
  const calls = req1.messages[0].parts.filter((p) => p.kind === "tool_call");
  const results = req1.messages[1].parts.filter((p) => p.kind === "tool_result");
  assert.equal(calls.length, 3);
  assert.equal(results.length, 3);
  const callIds = calls.map((c) => (c as { id: string }).id);
  const resultIds = results.map((r) => (r as { toolCallId: string }).toolCallId);
  assert.equal(new Set(callIds).size, 3, "3 parallel reads must get 3 distinct call ids");
  assert.equal(callIds[0], "gemini_call_0_0");
  assert.equal(callIds[1], "gemini_call_0_1");
  assert.equal(callIds[2], "gemini_call_0_2");
  assert.deepEqual(resultIds, callIds, "functionResponses must pair 1-to-1 (FIFO) with their functionCalls");

  // Deterministic across re-decodes of the same prefix.
  const req2 = decode();
  assert.deepEqual(req2.messages[0].parts.map((p) => (p as { id: string }).id), callIds);
  assert.deepEqual(req2.messages[1].parts.map((p) => (p as { toolCallId: string }).toolCallId), resultIds);

  // A longer tail must not shift the prefix ids (zero KV-cache drift).
  const extended = JSON.parse(JSON.stringify({ contents: [...fixture.contents, { role: "user", parts: [{ text: "next" }] }] })) as Record<string, unknown>;
  const req3 = geminiAdapter.decode(extended, geminiCtx())!;
  assert.deepEqual(req3.messages[0].parts.map((p) => (p as { id: string }).id), callIds);
});

test("Gemini: {output|result|error} single-key functionResponse unwraps on decode and re-wraps on encode", () => {
  const payload = "<path>/tmp/a.json</path>\n<type>file</type>\n<content>1: {\"a\":1}</content>";
  for (const key of ["output", "result", "error"] as const) {
    const fixture = {
      contents: [
        { role: "user", parts: [{ functionResponse: { name: "read", response: { [key]: payload } } }] },
      ],
    };
    const body = JSON.parse(JSON.stringify(fixture)) as Record<string, unknown>;
    const req = geminiAdapter.decode(body, geminiCtx())!;
    const part = req.messages[0].parts[0];
    assert.equal(part.kind, "tool_result", `${key}: decodes to tool_result`);
    if (part.kind === "tool_result") {
      assert.equal(part.content, payload, `${key}: unwraps to the raw string`);
      assert.equal(part.isError, key === "error", `${key}: isError only for "error"`);
      // Mutate the content → encode must re-wrap preserving the exact key.
      part.content = "[tds:compressed ab12cd34ef56 …]";
    }
    const encoded = geminiAdapter.encode(req, body);
    assert.equal(encoded.changed, true);
    const parts = (encoded.body.contents as Record<string, unknown>[])[0].parts as Record<string, unknown>[];
    const fr = parts[0].functionResponse as Record<string, unknown>;
    assert.deepEqual(fr.response, { [key]: "[tds:compressed ab12cd34ef56 …]" }, `${key}: re-wrapped under the same key`);
  }
});

test("Gemini end-to-end: parallel reads pair correctly (no false Class-2) and {output} JSON compresses + re-wraps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tds-gemini-e2e-"));
  const cfg = resolveEngineConfig(
    {
      ccr: { enabled: true, dir: join(dir, "cache") },
      profile: "local-compute",
      local: { maxActiveTokens: 2000, idleRebaseSec: 0 },
      rebase: { minReclaimTokens: 0, imageMaxAgeTurns: 2, toolArgMaxAgeTurns: 3, obsMaxAgeTurns: 5 },
    },
    {} as NodeJS.ProcessEnv
  );
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(dir, "cache") }) });

  // Deterministic large JSON dump (JsonCrusher-eligible: object > 25 items).
  const bigDump = () => JSON.stringify(
    { results: Array.from({ length: 800 }, (_, i) => ({ id: `r${i}`, status: i % 9 === 0 ? "error" : "ok", msg: "payload ".repeat(6) })) },
    null,
    2
  );

  const paths = ["/repo/01-research.md", "/repo/02-app-spec.md", "/repo/geometry-table.json"];
  const wireFor = (readPaths: string[], tailPaths: string[] = []): Record<string, unknown> => {
    const readCall = (p: string) => ({ functionCall: { name: "read", args: { path: p } } });
    const readResp = () => ({ functionResponse: { name: "read", response: { output: bigDump() } } });
    return JSON.parse(JSON.stringify({
      contents: [
        { role: "model", parts: readPaths.map(readCall) },
        { role: "user", parts: readPaths.map(readResp) },
        ...(tailPaths.length > 0
          ? [
              { role: "model", parts: tailPaths.map(readCall) },
              { role: "user", parts: tailPaths.map(readResp) },
            ]
          : []),
      ],
    })) as Record<string, unknown>;
  };

  const decodeAt = (body: Record<string, unknown>, turn: number) =>
    geminiAdapter.decode(body, { path: GEMINI_PATH, upstreamHost: "generativelanguage.googleapis.com", match: geminiAdapter.match("POST", GEMINI_PATH)!, receivedAtMs: turn * 1000 });

  try {
    // Turn 1: 3 parallel reads — each response is a big JSON dump under {output}.
    const body1 = wireFor(paths);
    const req1 = decodeAt(body1, 1)!;
    const out1 = await engine.process(req1);
    const enc1 = geminiAdapter.encode(out1.request, body1);
    assert.equal(enc1.changed, true, "birth compression must mutate the wire body");
    const fr0 = ((enc1.body.contents as Record<string, unknown>[])[1].parts as Record<string, unknown>[])[0].functionResponse as Record<string, unknown>;
    assert.ok(fr0.response && typeof fr0.response === "object" && "output" in fr0.response, "re-wrapped under the original {output} key");
    assert.match((fr0.response as Record<string, unknown>).output as string, /\[tds:compressed [0-9a-f]{12}/, "big JSON dump compressed at birth");

    // Turn 2: client resends the same prefix and re-reads ONLY the last file.
    const body2 = wireFor(paths, ["/repo/geometry-table.json"]);
    const req2 = decodeAt(body2, 2)!;
    const out2 = await engine.process(req2);
    assert.equal(out2.evictionCounts.supersededReads, 1, "only the re-read file is superseded — parallel reads must pair 1-to-1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
