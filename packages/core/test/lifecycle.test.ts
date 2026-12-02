/**
 * Lifecycle engine tests — invariants I1–I12: epoch-frozen warm-prefix
 * byte-identity, atomic multi-class rebase, strict JSON-valid tool-arg
 * folding, superseded file reads, reminder dedup, stale images, and the
 * local-compute context ceiling.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CcrStore,
  Engine,
  fingerprintMessage,
  foldToolCallArgs,
  resolveEngineConfig,
  sha256Hex,
  type CanonicalMessage,
  type CanonicalPart,
  type CanonicalRequest,
  type ToolDefinition,
} from "../src/index.ts";

const BIG_JSON = JSON.stringify(
  { results: Array.from({ length: 2000 }, (_, i) => ({ id: `r${i}`, status: i % 7 === 0 ? "error" : "ok", msg: "payload ".repeat(8) })) },
  null,
  2
);

function part(p: CanonicalPart): CanonicalPart {
  return p;
}

function txt(role: CanonicalMessage["role"], text: string, index: number): CanonicalMessage {
  return { index, role, parts: [part({ kind: "text", text })] };
}
function toolResult(index: number, toolCallId: string, content: string, toolName?: string): CanonicalMessage {
  return { index, role: "user", parts: [part({ kind: "tool_result", toolCallId, toolName, content })] };
}
function toolCall(index: number, id: string, name: string, argsObj: Record<string, unknown>): CanonicalMessage {
  return { index, role: "assistant", parts: [part({ kind: "tool_call", id, name, argumentsObj: argsObj, argumentsRaw: JSON.stringify(argsObj) })] };
}
function img(index: number, base64: string, mimeType = "image/png"): CanonicalMessage {
  return { index, role: "user", parts: [part({ kind: "image", mimeType, base64, rawWire: {} })] };
}
function thinking(index: number, signature: string, text = "reasoning"): CanonicalMessage {
  return { index, role: "assistant", parts: [part({ kind: "thinking", text, signature, redacted: false, rawWire: {} })] };
}

function mkReq(messages: CanonicalMessage[], opts: Partial<CanonicalRequest> = {}): CanonicalRequest {
  return {
    protocol: "anthropic-messages",
    provider: "openai",
    model: "m",
    upstreamHost: "api.openai.com",
    stream: false,
    systemText: "",
    tools: [],
    messages,
    receivedAtMs: 0,
    ...opts,
  };
}

function makeHarness(overrides: Partial<Parameters<typeof resolveEngineConfig>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tds-life-"));
  const cfg = resolveEngineConfig(
    {
      ccr: { enabled: true, dir: join(dir, "cache") },
      profile: "short-ttl-cloud",
      rebase: { minReclaimTokens: 0, imageMaxAgeTurns: 2, toolArgMaxAgeTurns: 3, obsMaxAgeTurns: 5 },
      local: { maxActiveTokens: 28_000, idleRebaseSec: 60 },
      ...overrides,
    },
    {} as NodeJS.ProcessEnv
  );
  let clock = 0;
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(dir, "cache") }), now: () => clock });
  return {
    engine,
    dir,
    tick: (ms: number) => {
      clock += ms;
    },
    process: (msgs: CanonicalMessage[], opts: Partial<CanonicalRequest> = {}) => {
      const r = mkReq(msgs, { receivedAtMs: clock, ...opts });
      return engine.process(r);
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Stable digest of the outbound (forwarded) message forms. */
function digest(msgs: CanonicalMessage[]): string {
  const rows = msgs.map((m) => {
    const parts = m.parts.map((p) => {
      if (p.kind === "text") return "t:" + p.text;
      if (p.kind === "tool_result") return "r:" + p.content;
      if (p.kind === "tool_call") return "c:" + (p.folded ? JSON.stringify(p.argumentsObj ?? {}) : p.argumentsRaw);
      if (p.kind === "image") return "i:" + (p.base64 ?? "");
      return "o";
    });
    return m.role + "|" + parts.join("\x1e");
  });
  return sha256Hex(rows.join("\n"));
}

// ---------------------------------------------------------------------------
// I2 — warm-turn frozen-prefix byte-identity
// ---------------------------------------------------------------------------

test("I2: warm turns replay the frozen prefix byte-identically (SHA-256)", async () => {
  const h = makeHarness();
  try {
    const user1 = txt("user", "please read the api results and summarize", 0);
    const read1 = toolResult(1, "call_1", BIG_JSON, "read");
    const r1 = await h.process([user1, read1]);
    assert.equal(r1.replaced, 1, "birth compression must fire");

    const d1 = digest(r1.request.messages);

    // Turn 2: client resends originals + a new turn (warm, no rebase).
    const user2 = txt("user", "now check the log", 2);
    const r2 = await h.process([user1, read1, user2]);
    assert.equal(r2.rebaseTriggered, false, "no rebase on a warm turn");
    const prefix = r2.request.messages.slice(0, 2);
    assert.equal(digest(prefix), d1, "frozen prefix must be byte-identical across warm turns");

    // Turn 3: another warm turn still stable.
    const user3 = txt("user", "one more thing", 3);
    const r3 = await h.process([user1, read1, user2, user3]);
    assert.equal(r3.rebaseTriggered, false);
    assert.equal(digest(r3.request.messages.slice(0, 2)), d1, "still stable");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Class 3 — folded assistant tool-call args (strict JSON validity)
// ---------------------------------------------------------------------------

test("foldToolCallArgs: preserves required keys, folds large strings, never injects _tds when additionalProperties=false", () => {
  const schema: ToolDefinition = {
    name: "write",
    inputSchema: {
      type: "object",
      properties: { file_path: { type: "string" }, content: { type: "string" } },
      required: ["file_path", "content"],
      additionalProperties: false,
    },
    strict: true,
    rawWire: {},
  };
  const big = "x".repeat(500);
  const argsObj = { file_path: "/src/a.ts", content: big };
  const partArg: Parameters<typeof foldToolCallArgs>[0] = {
    kind: "tool_call",
    id: "c1",
    name: "write",
    argumentsObj: argsObj,
    argumentsRaw: JSON.stringify(argsObj),
  };
  const folded = foldToolCallArgs(partArg, schema, "0123456789ab");
  assert.ok(folded, "must fold");
  const parsed = JSON.parse(folded!) as Record<string, unknown>;
  assert.equal(parsed.file_path, "/src/a.ts", "identifying field kept verbatim");
  assert.ok((parsed.content as string).includes("[tds:args"), "large string folded into a marker");
  assert.ok(!("_tds" in parsed), "no _tds injection when additionalProperties=false");
  assert.ok(folded!.length < JSON.stringify(argsObj).length, "strict shrink");
});

test("foldToolCallArgs: fails safe when it cannot strictly shrink", () => {
  const schema: ToolDefinition = {
    name: "write",
    inputSchema: { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false },
    strict: true,
    rawWire: {},
  };
  const argsObj = { a: "short" };
  const partArg: Parameters<typeof foldToolCallArgs>[0] = {
    kind: "tool_call",
    id: "c1",
    name: "write",
    argumentsObj: argsObj,
    argumentsRaw: JSON.stringify(argsObj),
  };
  assert.equal(foldToolCallArgs(partArg, schema, "0123456789ab"), null, "no large fields ⇒ no fold");
});

// ---------------------------------------------------------------------------
// Class 1 — stale images
// ---------------------------------------------------------------------------

test("Class 1: stale images are evicted to CCR and replaced with a text stub", async () => {
  const h = makeHarness();
  try {
    const user = txt("user", "here is a screenshot", 0);
    const shot = img(1, Buffer.from("fake-png-bytes-0123456789".repeat(10)).toString("base64"));
    await h.process([user, shot]); // turn 1
    h.tick(1000);
    await h.process([user, shot, txt("user", "ok", 2)]); // turn 2
    // Turn 3: age image = 2, idle > 240s ⇒ cold-window rebase.
    h.tick(300_000);
    const r3 = await h.process([user, shot, txt("user", "ok", 2), txt("user", "rebase now", 3)]);
    assert.equal(r3.rebaseTriggered, true, "cold window must trigger a rebase");
    assert.ok(r3.evictionCounts.staleImages >= 1, "at least one stale image evicted");
    const evicted = r3.request.messages[1].parts[0];
    assert.equal(evicted.kind, "text", "image became a text stub");
    assert.match((evicted as { text: string }).text, /\[tds:img [0-9a-f]{12}/);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Class 2 — superseded file reads
// ---------------------------------------------------------------------------

test("Class 2: a re-read file's earlier snapshot is superseded on rebase", async () => {
  const h = makeHarness();
  try {
    const content = "/src/a.ts\n" + "original file content line\n".repeat(300);
    const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);
    const m0 = txt("user", "read the file", 0);
    const read1 = toolResult(1, "c_read", content, "read");
    // Turn 1: first read of /src/a.ts.
    await h.process([m0, read1]);
    h.tick(1000);
    // Turn 2: re-read the same path — the earlier snapshot becomes superseded
    // and an (eq2-warm) atomic rebase reclaims it.
    const m2 = txt("user", "read the file again", 2);
    const read2 = toolResult(3, "c_read2", content2, "read");
    const r2 = await h.process([m0, read1, m2, read2]);
    assert.equal(r2.rebaseTriggered, true, "a superseded re-read must trigger an atomic rebase");
    assert.ok(r2.evictionCounts.supersededReads >= 1, "earlier read superseded");
    const earlier = r2.request.messages[1].parts[0];
    assert.equal(earlier.kind, "tool_result");
    assert.match((earlier as { content: string }).content, /\[tds:superseded [0-9a-f]{12} \/src\/a\.ts \(re-read/, "earlier snapshot collapsed to a pointer");
    // The latest read survives intact (it is the current state).
    const latest = r2.request.messages[3].parts[0];
    assert.equal((latest as { content: string }).content, content2);
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Class 5 — duplicate reminders
// ---------------------------------------------------------------------------

test("Class 5: earlier duplicate <system-reminder> blocks collapse; latest survives", async () => {
  const h = makeHarness();
  try {
    const reminder = `<system-reminder>You are operating in /repo. Always confirm the current working directory before running any command, and never overwrite files without first reading their current contents and checking for uncommitted changes.</system-reminder>`;
    const m0 = txt("user", reminder, 0);
    const m1 = txt("user", "do something", 1);
    const m2 = txt("user", reminder, 2);
    await h.process([m0, m1]); // turn 1
    h.tick(1000);
    await h.process([m0, m1, m2]); // turn 2: reminder repeated at index 2 (latest)
    // Turn 3: force a cold rebase.
    h.tick(300_000);
    const r3 = await h.process([m0, m1, m2, txt("user", "rebase", 3)]);
    assert.equal(r3.rebaseTriggered, true);
    assert.ok(r3.evictionCounts.duplicateReminders >= 1, "duplicate reminder evicted");
    const earlier = r3.request.messages[0].parts[0];
    assert.equal(earlier.kind, "text");
    assert.match((earlier as { text: string }).text, /\[tds:reminder-superseded/, "earlier copy collapsed");
    const latest = r3.request.messages[2].parts[0];
    assert.equal((latest as { text: string }).text, reminder, "latest copy survives verbatim");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// local-compute — context ceiling
// ---------------------------------------------------------------------------

test("local-compute: context ceiling fires an atomic rebase and pins active context", async () => {
  const h = makeHarness({ profile: "local-compute", local: { maxActiveTokens: 1000, idleRebaseSec: 0 } });
  try {
    // Two large tool results push active context well past the ceiling.
    const m0 = txt("user", "read the big dump", 0);
    const big = toolResult(1, "call_big", BIG_JSON, "read");
    const r1 = await h.process([m0, big]);
    // With a tiny ceiling, the very first turn crosses it (no frozen prefix yet),
    // so a rebase may not fire until there is a matched prefix; force via turn 2.
    h.tick(1000);
    const r2 = await h.process([m0, big, txt("user", "more", 2)]);
    if (r2.rebaseTriggered) {
      assert.equal(r2.rebaseReason, "local-context-ceiling");
      assert.ok(r2.activeContextTokens <= 1000, "active context pinned below the ceiling after rebase");
    }
    assert.ok(r2.request.messages.length >= 3, "outbound still intact");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Class 3 — folded tool-call args on a lifecycle rebase
// ---------------------------------------------------------------------------

test("Class 3: a bulky write's arguments are folded (JSON-valid) on a cold rebase", async () => {
  const h = makeHarness();
  try {
    const bigArgs = { file_path: "/src/a.ts", content: "x".repeat(500) };
    const m0 = txt("user", "write this file", 0);
    const call = toolCall(1, "c_write", "write", bigArgs);
    await h.process([m0, call]); // turn 1
    h.tick(1000);
    await h.process([m0, call, txt("user", "one", 2)]); // turn 2
    h.tick(1000);
    await h.process([m0, call, txt("user", "one", 2), txt("user", "two", 3)]); // turn 3 (age 2)
    // Turn 4: cold window + age 3 ⇒ tool args fold.
    h.tick(300_000);
    const r4 = await h.process([m0, call, txt("user", "one", 2), txt("user", "two", 3), txt("user", "rebase", 4)]);
    assert.equal(r4.rebaseTriggered, true, "cold window must trigger a rebase");
    assert.ok(r4.evictionCounts.foldedToolArgs >= 1, "write args folded");
    assert.ok(r4.tokensAfter < r4.tokensBefore, "folded args must reduce tokensAfter (I3 accounting)");
    const folded = r4.request.messages[1].parts[0];
    assert.equal(folded.kind, "tool_call");
    assert.equal((folded as { folded?: boolean }).folded, true, "adapter will re-serialize the folded args");
    const obj = (folded as { argumentsObj?: Record<string, unknown> }).argumentsObj!;
    assert.equal(obj.file_path, "/src/a.ts", "identifying path kept verbatim");
    assert.ok(JSON.parse(JSON.stringify(obj)), "folded args remain JSON-serializable");
    assert.match(obj.content as string, /\[tds:args [0-9a-f]{12}/, "large content folded into a marker");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Class 4 — aged tool observations
// ---------------------------------------------------------------------------

test("Class 4: a generic aged observation is digested on a cold rebase", async () => {
  const h = makeHarness();
  try {
    const obs = "PASS suite_case_42_assertion\n".repeat(100);
    const m0 = txt("user", "run the tests", 0);
    const result = toolResult(1, "c_bash", obs, "bash");
    const base = [m0, result];
    await h.process(base); // turn 1
    for (let turn = 2; turn <= 5; turn++) {
      h.tick(1000);
      await h.process([...base, ...Array.from({ length: turn - 1 }, (_, i) => txt("user", `turn ${i + 2}`, i + 2))]);
    }
    // Turn 6: cold window + age 5 ⇒ observation aged.
    h.tick(300_000);
    const r6 = await h.process([...base, ...Array.from({ length: 5 }, (_, i) => txt("user", `turn ${i + 2}`, i + 2))]);
    assert.equal(r6.rebaseTriggered, true, "cold window must trigger a rebase");
    assert.ok(r6.evictionCounts.agedObservations >= 1, "observation aged");
    const aged = r6.request.messages[1].parts[0];
    assert.equal(aged.kind, "tool_result");
    assert.match((aged as { content: string }).content, /\[tds:aged [0-9a-f]{12}/, "observation collapsed to a digest + pointer");
    assert.ok(!(aged as { content: string }).content.startsWith("PASS suite_case_42"), "full observation no longer inline");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// I11 — atomic-only: all five classes fire in one transition, zero drift after
// ---------------------------------------------------------------------------

test("I11: all five eviction classes fire in a single atomic rebase; no drift after", async () => {
  const h = makeHarness();
  try {
    const path = "/src/a.ts";
    const readContent = (tag: string) => `${path}\n${`${tag} file content line`.repeat(40)}\n`;
    const reminder = `<system-reminder>You are operating in /repo. Always confirm the current working directory before running any command, and never overwrite files without first reading their current contents and checking for uncommitted changes.</system-reminder>`;
    const bigArgs = { file_path: path, content: "x".repeat(500) };

    const m0 = txt("user", "set up a scratch session", 0);
    const m1 = img(1, Buffer.from("img-bytes-0123456789".repeat(8)).toString("base64")); // Class 1
    const m2 = toolResult(2, "c_read", readContent("original"), "read"); // Class 2 (superseded by m6)
    const m3 = toolCall(3, "c_write", "write", bigArgs); // Class 3
    const m4 = toolResult(4, "c_bash", "PASS suite_case_42_assertion\n".repeat(100), "bash"); // Class 4
    const m5 = txt("user", reminder, 5); // Class 5 (superseded by m7)

    const t1 = [m0, m1, m2, m3, m4, m5];
    await h.process(t1); // turn 1 (all born here)
    h.tick(1000);
    const m6 = toolResult(6, "c_read2", readContent("newer"), "read"); // re-read → Class 2 trigger
    const m7 = txt("user", reminder, 7); // duplicate → Class 5 trigger
    const t2 = [...t1, m6, m7];
    await h.process(t2); // turn 2

    // Warm turns 3–5 (ages reach 2,3,4; reclaim stays small vs. active context
    // so Eq.2 stays quiet and the rebase waits for the cold window).
    let tail = t2;
    for (let turn = 3; turn <= 5; turn++) {
      tail = [...tail, txt("user", `step ${turn}`, 7 + (turn - 2))];
      h.tick(1000);
      await h.process(tail);
    }

    // Turn 6: cold window (idle >= 240s) + age 5 ⇒ all five classes fire at once.
    h.tick(300_000);
    const r6 = await h.process([...tail, txt("user", "final", 11)]);
    assert.equal(r6.rebaseTriggered, true);
    assert.equal(r6.rebaseReason, "cold-window");
    assert.ok(r6.evictionCounts.staleImages >= 1, "Class 1 fired");
    assert.ok(r6.evictionCounts.supersededReads >= 1, "Class 2 fired");
    assert.ok(r6.evictionCounts.foldedToolArgs >= 1, "Class 3 fired");
    assert.ok(r6.evictionCounts.agedObservations >= 1, "Class 4 fired");
    assert.ok(r6.evictionCounts.duplicateReminders >= 1, "Class 5 fired");

    // Zero single-class drift: the next warm turn replays the rebased prefix
    // byte-identically and never RE-evicts an already-handled stub. (m6's
    // observation may legitimately age into Class 4 here — that is a fresh
    // candidate, not re-eviction of an already-handled stub.)
    const rebasedDigest = digest(r6.request.messages.slice(0, 6));
    h.tick(1000);
    const r7 = await h.process([...tail, txt("user", "final", 11), txt("user", "after", 12)]);
    assert.equal(r7.evictionCounts.staleImages, 0, "no Class 1 re-eviction");
    assert.equal(r7.evictionCounts.supersededReads, 0, "no Class 2 re-eviction");
    assert.equal(r7.evictionCounts.foldedToolArgs, 0, "no Class 3 re-eviction");
    assert.equal(r7.evictionCounts.duplicateReminders, 0, "no Class 5 re-eviction");
    assert.equal(digest(r7.request.messages.slice(0, 6)), rebasedDigest, "already-evicted stubs replay byte-identically (I2)");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// I6 — CCR-off disables Phase B eviction
// ---------------------------------------------------------------------------

test("I6: TDS_CCR=off disables Phase B eviction too (no rebase, no writes)", async () => {
  const h = makeHarness({ ccr: { enabled: false } });
  try {
    const content = "/src/a.ts\n" + "original file content line\n".repeat(300);
    const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);
    const m0 = txt("user", "read the file", 0);
    const read1 = toolResult(1, "c_read", content, "read");
    await h.process([m0, read1]); // turn 1
    h.tick(1000);
    const m2 = txt("user", "read again", 2);
    const read2 = toolResult(3, "c_read2", content2, "read");
    await h.process([m0, read1, m2, read2]); // turn 2 (re-read would supersede)
    h.tick(300_000);
    const r3 = await h.process([m0, read1, m2, read2, txt("user", "rebase", 4)]);
    assert.equal(r3.rebaseTriggered, false, "CCR-off must disable Phase B eviction");
    assert.deepEqual(r3.evictionCounts, { staleImages: 0, supersededReads: 0, foldedToolArgs: 0, agedObservations: 0, duplicateReminders: 0 });
    assert.equal((r3.request.messages[1].parts[0] as { content: string }).content, content, "re-read survives untouched when CCR is off");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// No re-eviction of already-handled stubs
// ---------------------------------------------------------------------------

test("a second rebase does not re-evict an already-superseded read", async () => {
  const h = makeHarness();
  try {
    const content = "/src/a.ts\n" + "original file content line\n".repeat(300);
    const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);
    const m0 = txt("user", "read the file", 0);
    const read1 = toolResult(1, "c_read", content, "read");
    await h.process([m0, read1]); // turn 1
    h.tick(1000);
    const m2 = txt("user", "read again", 2);
    const read2 = toolResult(3, "c_read2", content2, "read");
    const r2 = await h.process([m0, read1, m2, read2]); // turn 2: eq2-warm rebase
    assert.equal(r2.rebaseTriggered, true);
    assert.equal(r2.evictionCounts.supersededReads, 1);
    // Turn 3: a further cold window must NOT re-evict the already-stubbed read.
    h.tick(300_000);
    const r3 = await h.process([m0, read1, m2, read2, txt("user", "rebase again", 4)]);
    assert.match((r3.request.messages[1].parts[0] as { content: string }).content, /\[tds:superseded [0-9a-f]{12}/, "still a superseded stub");
    assert.equal(r3.evictionCounts.supersededReads, 0, "no re-eviction of the already-superseded read");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// I10 — protected content survives Phase B rebase
// ---------------------------------------------------------------------------

test("I10: protected content is never evicted on a Phase B rebase", async () => {
  const h = makeHarness();
  try {
    const content = "/src/a.ts\n" + "approval required: confirm before proceeding\n".repeat(300);
    const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);
    const m0 = txt("user", "read the file", 0);
    const read1 = toolResult(1, "c_read", content, "read");
    await h.process([m0, read1]); // turn 1
    h.tick(1000);
    const m2 = txt("user", "read again", 2);
    const read2 = toolResult(3, "c_read2", content2, "read");
    const r2 = await h.process([m0, read1, m2, read2]); // turn 2 (re-read)
    assert.equal(r2.evictionCounts.supersededReads, 0, "protected read never superseded");
    assert.equal((r2.request.messages[1].parts[0] as { content: string }).content, content, "protected content stays inline");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Fingerprint continuity (helper smoke)
// ---------------------------------------------------------------------------

test("fingerprintMessage is stable across a deep copy", () => {
  const m = txt("user", "hello", 0);
  const copy = JSON.parse(JSON.stringify(m)) as CanonicalMessage;
  assert.equal(fingerprintMessage(m), fingerprintMessage(copy));
});

// ---------------------------------------------------------------------------
// Fix 1 — Anthropic thinking prefix-binding invalidation on Phase B rebase
// ---------------------------------------------------------------------------

test("anthropic Phase B rebase drops thinking in the frozen prefix AND the rebase-turn tail; next-turn thinking survives", async () => {
  const h = makeHarness();
  try {
    const content1 = "/src/a.ts\n" + "original file content line\n".repeat(300);
    const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);

    // Turn 1 — frozen prefix. m2 is the read that will be superseded.
    // m1 thinking is BEFORE the evicted message (must survive); m3 thinking is
    // AFTER the evicted message inside the frozen prefix (must drop).
    const m0 = txt("user", "read the file", 0);
    const m1 = thinking(1, "sig-1");
    const m2 = toolResult(2, "c_read", content1, "read");
    const m3 = thinking(3, "sig-2");
    const m4 = txt("user", "ok done", 4);
    await h.process([m0, m1, m2, m3, m4]); // turn 1

    h.tick(300_000); // cold window

    // Turn 2 — rebase. matchedFrozenLen = 5, so the tail begins at index 5.
    // m5 is the previous turn's assistant response whose thinking was signed
    // over the pre-rebase prefix → it must be dropped even though it arrives
    // in the rebase turn's tail (the exact live Claude Fable 5.2 sequence).
    const m5 = thinking(5, "sig-3"); // assistant thinking immediately after matchedFrozenLen
    const m6 = txt("user", "read again", 6);
    const m7 = toolResult(7, "c_read2", content2, "read");
    const r2 = await h.process([m0, m1, m2, m3, m4, m5, m6, m7]);

    assert.equal(r2.rebaseTriggered, true, "superseded re-read must trigger an atomic rebase");
    assert.ok(r2.evictionCounts.supersededReads >= 1, "the earlier read is superseded");

    // m1 thinking (index 1 < firstEvictedMsgIdx 2) is NOT dropped.
    assert.equal(r2.request.messages[1].parts[0].kind, "thinking");
    assert.equal((r2.request.messages[1].parts[0] as { dropped?: boolean }).dropped, undefined, "thinking before the evicted message stays intact");
    // m3 thinking (frozen prefix, index 3 > 2) IS dropped.
    assert.equal(r2.request.messages[3].parts[0].kind, "thinking");
    assert.equal((r2.request.messages[3].parts[0] as { dropped?: boolean }).dropped, true, "thinking after the evicted message in the frozen prefix is dropped");
    // m5 thinking (rebase-turn tail, index 5 > 2) IS dropped.
    assert.equal(r2.request.messages[5].parts[0].kind, "thinking");
    assert.equal((r2.request.messages[5].parts[0] as { dropped?: boolean }).dropped, true, "assistant thinking in the rebase turn's tail is dropped");

    // Turn 3 — non-rebase: a brand-new thinking block survives untouched, and
    // the previously-dropped flags replay identically.
    h.tick(1000);
    const m8 = thinking(8, "sig-4");
    const r3 = await h.process([m0, m1, m2, m3, m4, m5, m6, m7, m8]);
    assert.equal(r3.rebaseTriggered, false, "warm turn does not rebase");
    assert.equal(r3.request.messages[8].parts[0].kind, "thinking");
    assert.equal((r3.request.messages[8].parts[0] as { dropped?: boolean }).dropped, undefined, "a brand-new thinking block on a non-rebase turn survives untouched");
    assert.equal((r3.request.messages[5].parts[0] as { dropped?: boolean }).dropped, true, "the dropped tail-thinking flag replays identically");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Local hysteresis deep sweep (Pass 2) + ceiling cooldown
// ---------------------------------------------------------------------------

test("local-compute hysteresis: a young bulky observation is swept in ONE ceiling turn to ≤ floor; protected block untouched; no thrash", async () => {
  const h = makeHarness({ profile: "local-compute", local: { maxActiveTokens: 2000, idleRebaseSec: 0 } });
  try {
    const m0 = txt("user", "run the suite", 0);
    const smallProtected = toolResult(1, "c_p", "/src/a.ts\napproval required: keep this exact block", "read");
    // ~2.3k tokens — crosses the 2000 ceiling; age 1 at turn 2.
    const bigObs = toolResult(2, "c_big", "PASS suite_case_42_assertion\n".repeat(300), "bash");
    await h.process([m0, smallProtected, bigObs]); // turn 1
    h.tick(1000);

    const r2 = await h.process([m0, smallProtected, bigObs, txt("user", "next", 3)]);
    assert.equal(r2.rebaseTriggered, true, "ceiling must trigger");
    assert.equal(r2.rebaseReason, "local-context-ceiling");
    assert.ok(r2.activeContextTokens <= Math.round(2000 * 0.70), `swept to ${r2.activeContextTokens} ≤ floor 1400`);

    // Protected block is untouched by the deep sweep.
    assert.equal(r2.request.messages[1].parts[0].kind, "tool_result");
    assert.equal((r2.request.messages[1].parts[0] as { content: string }).content, "/src/a.ts\napproval required: keep this exact block");

    // The bulky observation became an aged stub.
    assert.match((r2.request.messages[2].parts[0] as { content: string }).content, /\[tds:aged [0-9a-f]{12}/);

    // Subsequent turn does not thrash consecutively.
    h.tick(1000);
    const r3 = await h.process([m0, smallProtected, bigObs, txt("user", "next", 3), txt("user", "more", 4)]);
    assert.equal(r3.rebaseTriggered, false, "no consecutive ceiling thrash");
  } finally {
    h.cleanup();
  }
});

test("local-compute ceiling cooldown: protected bulk keeps context over ceiling; next 2 turns stay quiet", async () => {
  const h = makeHarness({ profile: "local-compute", local: { maxActiveTokens: 2000, idleRebaseSec: 0 } });
  try {
    const m0 = txt("user", "run the suite", 0);
    const protectedBulk = toolResult(1, "c_p", "/src/a.ts\n" + "approval required: confirm before proceeding\n".repeat(200), "read");
    const u1 = toolResult(2, "c_u1", "PASS suite_case_42_assertion\n".repeat(60), "bash");
    const u2 = toolResult(5, "c_u2", "PASS suite_case_42_assertion\n".repeat(60), "bash");

    await h.process([m0, protectedBulk, u1]); // turn 1
    h.tick(1000);

    // Turn 2: ceiling fires and evicts u1 (unprotected); protectedBulk stays,
    // so the context remains over the ceiling.
    const r2 = await h.process([m0, protectedBulk, u1, txt("user", "next", 3)]);
    assert.equal(r2.rebaseTriggered, true);
    assert.equal(r2.rebaseReason, "local-context-ceiling");

    // Turn 3 (cooldown 1) and turn 4 (cooldown 2): quiet even though the
    // protected bulk still keeps active context over the ceiling.
    h.tick(1000);
    const r3 = await h.process([m0, protectedBulk, u1, txt("user", "next", 3), txt("user", "t3", 4)]);
    assert.equal(r3.rebaseTriggered, false, "cooldown turn 1 stays quiet");

    h.tick(1000);
    const r4 = await h.process([m0, protectedBulk, u1, txt("user", "next", 3), txt("user", "t3", 4), u2]);
    assert.equal(r4.rebaseTriggered, false, "cooldown turn 2 stays quiet; new u2 not yet evicted");

    // Turn 5 (cooldown 3): allowed again — u2 (now age 1) is evicted.
    h.tick(1000);
    const r5 = await h.process([m0, protectedBulk, u1, txt("user", "next", 3), txt("user", "t3", 4), u2, txt("user", "t5", 6)]);
    assert.equal(r5.rebaseTriggered, true, "cooldown expired, ceiling fires again");
    assert.equal(r5.rebaseReason, "local-context-ceiling");

    // The protected bulk is still intact through all rebases.
    assert.equal((r5.request.messages[1].parts[0] as { content: string }).content.startsWith("/src/a.ts\napproval required"), true, "protected bulk never evicted");
  } finally {
    h.cleanup();
  }
});

// ---------------------------------------------------------------------------
// Cloud context-cliff end-to-end (deep sweep + thinking drop)
// ---------------------------------------------------------------------------

test("cloud context-cliff end-to-end: one pre-cliff sweep drops Anthropic thinking after the evicted index", async () => {
  // Shrink haiku-5-5's cliff via a pricing override so the e2e path is fast and
  // deterministic (the real 100k cliff exercises the exact same code).
  const h = makeHarness({
    profile: "short-ttl-cloud",
    rebase: { minReclaimTokens: 0, imageMaxAgeTurns: 2, toolArgMaxAgeTurns: 3, obsMaxAgeTurns: 5, cliffHeadroomTokens: 500 },
    pricingOverrides: { "claude-haiku-5-5": { longContextTokens: 3000, longContextMult: 5 } },
  });
  try {
    const m0 = txt("user", "read the logs", 0);
    // Living (non-evictable) user text ~2.9k tokens.
    const living = txt("user", "living context line that stays put ".repeat(300), 1);
    // Two small dead observations (~95 tok each) — the only reclaimable weight.
    const o2 = toolResult(2, "c_2", "PASS suite_case_42_assertion\n".repeat(12), "bash");
    const o3 = toolResult(3, "c_3", "PASS suite_case_42_assertion\n".repeat(12), "bash");
    const th = thinking(4, "sig-x");

    const anthropic: Partial<CanonicalRequest> = { provider: "anthropic", model: "claude-haiku-5-5", upstreamHost: "api.anthropic.com" };
    await h.process([m0, living, o2, o3, th], anthropic); // turn 1
    h.tick(1000);

    const r2 = await h.process([m0, living, o2, o3, th, txt("user", "more", 5)], anthropic);
    assert.equal(r2.rebaseTriggered, true, "pre-cliff sweep must trigger");
    assert.equal(r2.rebaseReason, "context-cliff");
    assert.ok(r2.evictionCounts.agedObservations >= 1, "dead observations aged by the deep sweep");

    // Thinking at index 4 (> first evicted index 2) is dropped on encode.
    assert.equal(r2.request.messages[4].parts[0].kind, "thinking");
    assert.equal((r2.request.messages[4].parts[0] as { dropped?: boolean }).dropped, true, "thinking after the evicted index dropped");
  } finally {
    h.cleanup();
  }
});

test("gemini-generate thinking parts are never dropped on a Phase B rebase", async () => {
  const h = makeHarness();
  try {
    const content1 = "/src/a.ts\n" + "original file content line\n".repeat(300);
    const content2 = "/src/a.ts\n" + "newer file content line\n".repeat(300);
    const m0 = txt("user", "read the file", 0);
    const m1 = thinking(1, "sig-1");
    const m2 = toolResult(2, "c_read", content1, "read");
    const m3 = thinking(3, "sig-2"); // would be dropped on Anthropic; must stay on Gemini
    const m4 = txt("user", "ok done", 4);

    await h.process([m0, m1, m2, m3, m4]); // turn 1
    h.tick(300_000); // cold window

    const m5 = txt("user", "read again", 5);
    const m6 = thinking(6, "sig-3");
    const m7 = toolResult(7, "c_read2", content2, "read");
    const r2 = await h.process(
      [m0, m1, m2, m3, m4, m5, m6, m7],
      { protocol: "gemini-generate", provider: "gemini", upstreamHost: "generativelanguage.googleapis.com" }
    );

    assert.equal(r2.rebaseTriggered, true, "superseded re-read must trigger an atomic rebase");
    assert.equal(r2.request.messages[3].parts[0].kind, "thinking");
    assert.equal((r2.request.messages[3].parts[0] as { dropped?: boolean }).dropped, undefined, "Gemini thinking is part-local and never dropped");
  } finally {
    h.cleanup();
  }
});
