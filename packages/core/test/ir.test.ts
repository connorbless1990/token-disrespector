/**
 * Canonical IR — hashing helpers, part fingerprints, and opaque-field
 * preservation at the data-model level.
 *
 * The wire-level decode/encode round-trip (DeepSeek `reasoning_content`,
 * Gemini `thoughtSignature`, Anthropic `thinking`/`redacted_thinking`/
 * `cache_control`) is exercised end-to-end in `packages/proxy/test/adapters.test.ts`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  deriveSessionKey,
  fingerprintMessage,
  fingerprintPart,
  sha256Hex,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type TextPart,
  type ThinkingPart,
  type ToolCallPart,
} from "../src/index.ts";

test("sha256Hex is deterministic and matches a known vector", () => {
  assert.equal(sha256Hex(""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  assert.equal(sha256Hex(Buffer.from("abc", "utf8")), sha256Hex("abc"), "string vs Buffer agree");
});

test("sha256Hex is stable and 64 hex chars", () => {
  const h = sha256Hex("token-disrespector canonical ir");
  assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(sha256Hex("token-disrespector canonical ir"), h, "repeat call identical");
});

test("fingerprintPart distinguishes kind and content", () => {
  const text: TextPart = { kind: "text", text: "hello" };
  const text2: TextPart = { kind: "text", text: "hello" };
  const other: TextPart = { kind: "text", text: "world" };
  assert.equal(fingerprintPart(text), fingerprintPart(text2), "identical parts fingerprint identically");
  assert.notEqual(fingerprintPart(text), fingerprintPart(other), "different text differs");

  const call: ToolCallPart = { kind: "tool_call", id: "c1", name: "write", argumentsRaw: '{"a":1}' };
  assert.notEqual(fingerprintPart(text), fingerprintPart(call), "different kinds differ");
  assert.match(fingerprintPart(text), /^t:[0-9a-f]{64}$/);
  assert.match(fingerprintPart(call), /^c:/);
});

test("fingerprintMessage is role-sensitive and order-sensitive", () => {
  const a: CanonicalMessage = { index: 0, role: "user", parts: [{ kind: "text", text: "x" }] };
  const b: CanonicalMessage = { index: 1, role: "user", parts: [{ kind: "text", text: "x" }] };
  const c: CanonicalMessage = { index: 2, role: "assistant", parts: [{ kind: "text", text: "x" }] };
  const d: CanonicalMessage = { index: 3, role: "user", parts: [{ kind: "text", text: "x" }, { kind: "text", text: "y" }] };
  assert.equal(fingerprintMessage(a), fingerprintMessage(b), "index does not affect the fingerprint");
  assert.notEqual(fingerprintMessage(a), fingerprintMessage(c), "role affects the fingerprint");
  assert.notEqual(fingerprintMessage(a), fingerprintMessage(d), "part order affects the fingerprint");
});

test("deriveSessionKey returns the sha256-prefix form", () => {
  const k = deriveSessionKey("You are a coding agent.", "abc123");
  assert.match(k, /^[0-9a-f]{32}$/);
  assert.equal(deriveSessionKey("You are a coding agent.", "abc123"), k, "deterministic");
  assert.notEqual(deriveSessionKey("You are a coding agent.", "other"), k, "first-user fingerprint matters");
  assert.notEqual(deriveSessionKey("", ""), k, "empty inputs still produce a key");
});

test("opaque bags survive a structural round-trip (DeepSeek reasoning_content, Gemini thoughtSignature, Anthropic cache_control)", () => {
  // A message carrying DeepSeek reasoning_content at the message level.
  const deepseek: CanonicalMessage = {
    index: 0,
    role: "assistant",
    parts: [{ kind: "text", text: "The answer is 42." }],
    opaque: { reasoning_content: "step 1 … step 2 …" },
  };

  // A Gemini functionCall part with a sibling thoughtSignature.
  const geminiCall: ToolCallPart = {
    kind: "tool_call",
    id: "read",
    name: "read",
    argumentsRaw: '{"file":"a.ts"}',
    opaque: { thoughtSignature: "signature-bytes" },
  };

  // An Anthropic thinking part (signature) + redacted thinking + cache_control.
  const thinking: ThinkingPart = {
    kind: "thinking",
    text: "let me reason…",
    signature: "sig-123",
    redacted: false,
    rawWire: { type: "thinking", thinking: "let me reason…", signature: "sig-123" },
  };
  const redacted: ThinkingPart = {
    kind: "thinking",
    redacted: true,
    rawWire: { type: "redacted_thinking", data: "==" },
  };
  const cachedText: TextPart = {
    kind: "text",
    text: "cache me",
    opaque: { cache_control: { type: "ephemeral" } },
  };

  const msg: CanonicalMessage = {
    index: 1,
    role: "user",
    parts: [cachedText, thinking, redacted, geminiCall],
  };

  const req: CanonicalRequest = {
    protocol: "anthropic-messages",
    provider: "anthropic",
    model: "claude-test",
    upstreamHost: "api.anthropic.com",
    stream: false,
    systemText: "sys",
    tools: [],
    messages: [deepseek, msg],
    receivedAtMs: 1,
  };

  // A structural copy must preserve every opaque field and rawWire verbatim.
  const copy: CanonicalRequest = JSON.parse(JSON.stringify(req)) as CanonicalRequest;
  assert.equal(copy.messages[0].opaque?.reasoning_content, "step 1 … step 2 …");
  const parts = copy.messages[1].parts as CanonicalPart[];
  const cached = parts[0] as TextPart;
  assert.deepEqual(cached.opaque?.cache_control, { type: "ephemeral" });
  const th = parts[1] as ThinkingPart;
  assert.equal(th.signature, "sig-123");
  assert.deepEqual(th.rawWire, { type: "thinking", thinking: "let me reason…", signature: "sig-123" });
  const red = parts[2] as ThinkingPart;
  assert.deepEqual(red.rawWire, { type: "redacted_thinking", data: "==" });
  const call = parts[3] as ToolCallPart;
  assert.equal(call.opaque?.thoughtSignature, "signature-bytes");
  assert.equal(call.argumentsRaw, '{"file":"a.ts"}');
});

test("fingerprints are stable across a JSON round-trip of the same message", () => {
  const msg: CanonicalMessage = {
    index: 0,
    role: "assistant",
    parts: [{ kind: "text", text: "hello" }, { kind: "text", text: "world", opaque: { k: 1 } }],
    opaque: { reasoning_content: "r" },
  };
  const copy = JSON.parse(JSON.stringify(msg)) as CanonicalMessage;
  assert.equal(fingerprintMessage(msg), fingerprintMessage(copy), "fingerprint survives serialization");
});
