/**
 * CacheModel tests — closed-loop TTL bracketing, auto-promotion, Equation 2
 * math, zero idle cold busts on persistent-cache, and the 3 auto-profiles.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CacheModel,
  eq2Gate,
  type RebasePlan,
  type TurnMeta,
  type UsageTelemetry,
} from "../src/index.ts";

function usage(partial: Partial<UsageTelemetry> = {}): UsageTelemetry {
  return {
    provider: "openai",
    model: "m",
    protocol: "openai-chat",
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    uncachedInputTokens: 0,
    outputTokens: 0,
    ttftMs: 500,
    latencyMs: 900,
    estimatedInputTokens: 0,
    timestampMs: 0,
    ...partial,
  };
}

function meta(partial: Partial<TurnMeta> = {}): TurnMeta {
  return {
    rebased: false,
    prefixUnchanged: true,
    idleSec: 0,
    profile: "short-ttl-cloud",
    provider: "openai",
    model: "m",
    modelChanged: false,
    clientCompacted: false,
    ...partial,
  };
}

function plan(partial: Partial<RebasePlan> = {}): RebasePlan {
  return {
    profile: "short-ttl-cloud",
    provider: "openai",
    model: "m",
    idleSec: 0,
    modelChanged: false,
    clientCompacted: false,
    reclaimableTokens: 0,
    activeTokensBefore: 0,
    activeTokensAfter: 0,
    maxActiveTokens: 28_000,
    localIdleRebaseSec: 60,
    minReclaimTokens: 3_000,
    evictionCounts: { staleImages: 0, supersededReads: 0, foldedToolArgs: 0, agedObservations: 0, duplicateReminders: 0 },
    ...partial,
  };
}

// ---------------------------------------------------------------------------
// 3 auto-profiles
// ---------------------------------------------------------------------------

test("resolveProfile: auto detects local-compute on loopback/LAN", () => {
  const cm = new CacheModel();
  assert.equal(cm.resolveProfile("openai", "m", "127.0.0.1"), "local-compute");
  assert.equal(cm.resolveProfile("anthropic", "m", "localhost:8080"), "local-compute");
  assert.equal(cm.resolveProfile("gemini", "m", "192.168.1.5"), "local-compute");
});

test("resolveProfile: auto detects persistent-cache for deepseek/kimi/glm", () => {
  const cm = new CacheModel();
  assert.equal(cm.resolveProfile("deepseek", "deepseek-reasoner", "api.deepseek.com"), "persistent-cache");
  assert.equal(cm.resolveProfile("kimi", "kimi-k2", "api.moonshot.cn"), "persistent-cache");
  assert.equal(cm.resolveProfile("glm", "glm-4", "open.bigmodel.cn"), "persistent-cache");
});

test("resolveProfile: auto defaults cloud providers to short-ttl-cloud", () => {
  const cm = new CacheModel();
  assert.equal(cm.resolveProfile("openai", "gpt-4o", "api.openai.com"), "short-ttl-cloud");
  assert.equal(cm.resolveProfile("anthropic", "claude-sonnet-4-6", "api.anthropic.com"), "short-ttl-cloud");
  assert.equal(cm.resolveProfile("gemini", "gemini-2.5-pro", "generativelanguage.googleapis.com"), "short-ttl-cloud");
});

test("resolveProfile: explicit override beats auto-detection", () => {
  const cm = new CacheModel("local-compute");
  assert.equal(cm.resolveProfile("deepseek", "deepseek-reasoner", "api.deepseek.com", "persistent-cache"), "persistent-cache");
  assert.equal(cm.resolveProfile("openai", "m", "127.0.0.1", "short-ttl-cloud"), "short-ttl-cloud");
});

// ---------------------------------------------------------------------------
// Closed-loop TTL bracketing
// ---------------------------------------------------------------------------

test("observe: EMA hit rate updates and TTL brackets between hit and miss", () => {
  const cm = new CacheModel();
  cm.observe(usage({ inputTokens: 10_000, cacheReadTokens: 9_000 }), meta({ idleSec: 300 }));
  assert.equal(cm.modelStates().get("openai:m")!.emaCacheHitRate, 0.9);
  // hit at 300s → maxHitIdleSec = 300
  assert.equal(cm.modelStates().get("openai:m")!.maxHitIdleSec, 300);

  cm.observe(usage({ inputTokens: 10_000, cacheReadTokens: 0 }), meta({ idleSec: 800 }));
  const st = cm.modelStates().get("openai:m")!;
  // miss at 800s → minMissIdleSec = 800; hit < miss ⇒ bracket midpoint
  assert.equal(st.minMissIdleSec, 800);
  assert.equal(st.learnedTtlSec, 550);
});

test("observe: confirmed hit at > 600s auto-promotes short-ttl-cloud twice", () => {
  const cm = new CacheModel();
  cm.observe(usage({ inputTokens: 10_000, cacheReadTokens: 8_000 }), meta({ idleSec: 700 }));
  assert.equal(cm.modelStates().get("openai:m")!.profile, "short-ttl-cloud");
  cm.observe(usage({ inputTokens: 10_000, cacheReadTokens: 8_000 }), meta({ idleSec: 700 }));
  const st = cm.modelStates().get("openai:m")!;
  assert.equal(st.profile, "persistent-cache", "two long-idle hits promote the model");
  assert.equal(st.learnedTtlSec, Infinity);
});

test("observe: rebased/compacted turns do not feed the TTL estimator", () => {
  const cm = new CacheModel();
  cm.observe(usage({ inputTokens: 10_000, cacheReadTokens: 0 }), meta({ idleSec: 999, rebased: true }));
  const st = cm.modelStates().get("openai:m")!;
  assert.equal(st.observations, 0, "rebased turns are not counted");
  assert.equal(st.minMissIdleSec, Infinity);
});

// ---------------------------------------------------------------------------
// Equation 2
// ---------------------------------------------------------------------------

test("eq2Gate: fires only when c·B·R exceeds safety·(w−c)·S_after", () => {
  // c=0.1, w=1.0, R=25, safety=1.5 → threshold = 1.35 * S_after.
  assert.equal(eq2Gate(0.1, 10_000, 25, 1.5, 1.0, 20_000), false, "0.25 < 0.54 ⇒ refuse");
  assert.equal(eq2Gate(0.1, 30_000, 25, 1.5, 1.0, 20_000), true, "0.75 > 0.54 ⇒ fire");
  assert.equal(eq2Gate(0.1, 0, 25, 1.5, 1.0, 20_000), false, "zero reclaim never fires");
});

// ---------------------------------------------------------------------------
// decideRebase per profile
// ---------------------------------------------------------------------------

test("short-ttl-cloud: cold window fires on idle >= learnedTtlSec + min reclaim", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({ idleSec: 300, reclaimableTokens: 5_000, activeTokensBefore: 50_000, activeTokensAfter: 45_000 }));
  assert.equal(d.shouldRebase, true);
  assert.equal(d.reason, "cold-window");
});

test("short-ttl-cloud: Eq.2 warm rebase fires below the cold window", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({ idleSec: 10, reclaimableTokens: 30_000, activeTokensBefore: 50_000, activeTokensAfter: 20_000 }));
  assert.equal(d.shouldRebase, true);
  assert.equal(d.reason, "eq2-warm");
});

test("short-ttl-cloud: unprofitable warm bust is refused", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({ idleSec: 10, reclaimableTokens: 4_000, activeTokensBefore: 50_000, activeTokensAfter: 46_000 }));
  assert.equal(d.shouldRebase, false);
});

test("persistent-cache: idle cold-window rebase is strictly disabled", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({
    profile: "persistent-cache",
    provider: "deepseek",
    model: "deepseek-reasoner",
    idleSec: 99_999,
    reclaimableTokens: 4_000,
    activeTokensBefore: 50_000,
    activeTokensAfter: 46_000,
  }));
  assert.equal(d.shouldRebase, false, "zero false-positive idle busts on persistent-cache");
  assert.equal(d.reason, "none");
});

test("persistent-cache: high-bar Eq.2 warm rebase still fires when profitable", () => {
  const cm = new CacheModel();
  // R=35, c=0.033 (DeepSeek), w=1.0 → threshold = 1.5 * 0.967 * S_after ≈ 1.45*S_after.
  const d = cm.decideRebase(plan({
    profile: "persistent-cache",
    provider: "deepseek",
    model: "deepseek-reasoner",
    idleSec: 10,
    reclaimableTokens: 60_000,
    activeTokensBefore: 80_000,
    activeTokensAfter: 20_000,
  }));
  assert.equal(d.shouldRebase, true);
  assert.equal(d.reason, "eq2-warm");
});

test("local-compute: context ceiling fires at maxActiveTokens", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({
    profile: "local-compute",
    provider: "local",
    model: "llama3",
    activeTokensBefore: 30_000,
    activeTokensAfter: 12_000,
    reclaimableTokens: 18_000,
    maxActiveTokens: 28_000,
  }));
  assert.equal(d.shouldRebase, true);
  assert.equal(d.reason, "local-context-ceiling");
});

test("local-compute: optional idle rebase fires when enabled", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({
    profile: "local-compute",
    provider: "local",
    model: "llama3",
    idleSec: 90,
    activeTokensBefore: 5_000,
    activeTokensAfter: 3_000,
    reclaimableTokens: 2_000,
    localIdleRebaseSec: 60,
    minReclaimTokens: 0,
  }));
  assert.equal(d.shouldRebase, true);
  assert.equal(d.reason, "local-idle");
  void cm;
});

test("min-reclaim gate is enforced before any rebase", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({ idleSec: 300, reclaimableTokens: 500, activeTokensBefore: 50_000, activeTokensAfter: 49_500 }));
  assert.equal(d.shouldRebase, false);
});

test("modelChanged resets rebase (gated by min reclaim)", () => {
  const cm = new CacheModel();
  const d = cm.decideRebase(plan({ modelChanged: true, reclaimableTokens: 5_000, activeTokensBefore: 50_000, activeTokensAfter: 45_000 }));
  assert.equal(d.shouldRebase, true);
  assert.equal(d.reason, "model-change");
  const d2 = cm.decideRebase(plan({ modelChanged: true, reclaimableTokens: 100, activeTokensBefore: 50_000, activeTokensAfter: 49_900 }));
  assert.equal(d2.shouldRebase, false);
});

// ---------------------------------------------------------------------------
// Warm-rebase cooldown (live Gemini 4 Neon back-to-back bust guard)
// ---------------------------------------------------------------------------

test("eq2-warm: implicit-cache provider suppressed within 6-turn cooldown and allowed once it expires", () => {
  const cm = new CacheModel();
  // openai (w = 1.0) → implicit cache → 6-turn cooldown.
  const warm = {
    provider: "openai",
    idleSec: 10,
    reclaimableTokens: 30_000,
    activeTokensBefore: 50_000,
    activeTokensAfter: 20_000,
  } as const;
  // Within cooldown (turns 0..5 since the last warm rebase) → suppressed.
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 0 })).shouldRebase, false);
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 1 })).shouldRebase, false);
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 5 })).shouldRebase, false);
  // At the cooldown boundary and beyond → allowed again.
  const at = cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 6 }));
  assert.equal(at.shouldRebase, true);
  assert.equal(at.reason, "eq2-warm");
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 10 })).reason, "eq2-warm");
  // Default (field omitted ⇒ Infinity) keeps the pre-existing behavior.
  assert.equal(cm.decideRebase(plan({ ...warm })).reason, "eq2-warm");
});

test("eq2-warm: write-surcharge provider suppressed within 12-turn cooldown and allowed once it expires", () => {
  const cm = new CacheModel();
  // anthropic (w = 1.25) → cache-write surcharge → 12-turn cooldown.
  const warm = {
    provider: "anthropic",
    idleSec: 10,
    reclaimableTokens: 30_000,
    activeTokensBefore: 50_000,
    activeTokensAfter: 20_000,
  } as const;
  // Within cooldown (turns 0..11 since the last warm rebase) → suppressed.
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 0 })).shouldRebase, false);
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 5 })).shouldRebase, false);
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 11 })).shouldRebase, false);
  // At the cooldown boundary and beyond → allowed again.
  const at = cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 12 }));
  assert.equal(at.shouldRebase, true);
  assert.equal(at.reason, "eq2-warm");
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 20 })).reason, "eq2-warm");
});

test("eq2-warm cooldown also gates the persistent-cache Eq.2 path", () => {
  const cm = new CacheModel();
  const warm = {
    profile: "persistent-cache",
    provider: "deepseek",
    model: "deepseek-reasoner",
    idleSec: 10,
    reclaimableTokens: 60_000,
    activeTokensBefore: 80_000,
    activeTokensAfter: 20_000,
  } as const;
  assert.equal(cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 5 })).shouldRebase, false);
  const at = cm.decideRebase(plan({ ...warm, turnsSinceLastWarmRebase: 6 }));
  assert.equal(at.shouldRebase, true);
  assert.equal(at.reason, "eq2-warm");
});

test("warm-rebase cooldown does not gate cold-window or context-ceiling rebases", () => {
  const cm = new CacheModel();
  // Cold-window still fires inside the cooldown.
  const cold = cm.decideRebase(plan({ idleSec: 300, reclaimableTokens: 5_000, activeTokensBefore: 50_000, activeTokensAfter: 45_000, turnsSinceLastWarmRebase: 0 }));
  assert.equal(cold.shouldRebase, true);
  assert.equal(cold.reason, "cold-window");
  // Context-ceiling (local-compute) still fires inside the cooldown.
  const ceil = cm.decideRebase(plan({
    profile: "local-compute",
    provider: "local",
    model: "llama3",
    activeTokensBefore: 30_000,
    activeTokensAfter: 12_000,
    reclaimableTokens: 18_000,
    maxActiveTokens: 28_000,
    turnsSinceLastWarmRebase: 0,
  }));
  assert.equal(ceil.shouldRebase, true);
  assert.equal(ceil.reason, "local-context-ceiling");
});
