/**
 * Unified live-verified pricing tests — rate card spot checks, override
 * precedence, cliff disable, and fail-open safety.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadPricingOverrides, PRICING_VERIFIED_AT, resolveModelPricing } from "../src/index.ts";

const perM = (dollars: number): number => dollars / 1_000_000;

test("PRICING_VERIFIED_AT is pinned to the verified date", () => {
  assert.equal(PRICING_VERIFIED_AT, "2026-12-02");
});

// ---------------------------------------------------------------------------
// Verified rate card spot checks
// ---------------------------------------------------------------------------

test("Anthropic Fable 5.2 / Mythos 5.2 are flat $8/M with c=0.025", () => {
  for (const model of ["claude-fable-5-2", "fable-5-2", "mythos-5-2", "claude-mythos_5_2"]) {
    const p = resolveModelPricing("anthropic", model);
    assert.equal(p.pricePerToken, perM(8), model);
    assert.equal(p.cacheReadRatio, 0.025, model);
    assert.equal(p.cacheWriteRatio, 1.25, model);
    assert.equal(p.longContextTokens, undefined, `${model} must be flat (no cliff)`);
  }
});

test("Anthropic Opus 5.5 and Sonnet 5.5 are flat with c=0.05", () => {
  assert.equal(resolveModelPricing("anthropic", "claude-opus-5-5").pricePerToken, perM(4));
  assert.equal(resolveModelPricing("anthropic", "claude-opus-5-5").cacheReadRatio, 0.05);
  assert.equal(resolveModelPricing("anthropic", "claude-sonnet-5-5").pricePerToken, perM(2));
  assert.equal(resolveModelPricing("anthropic", "claude-sonnet-5-5").cacheReadRatio, 0.05);
});

test("Anthropic Haiku 5.5 carries a 100k @ 5x cliff", () => {
  const p = resolveModelPricing("anthropic", "claude-haiku-5-5");
  assert.equal(p.pricePerToken, perM(0.10));
  assert.equal(p.cacheReadRatio, 0.10);
  assert.equal(p.cacheWriteRatio, 1.25);
  assert.equal(p.longContextTokens, 100_000);
  assert.equal(p.longContextMult, 5);
});

test("OpenAI GPT-6.2 Astra/Sol carry a 272k @ 2x cliff", () => {
  const astra = resolveModelPricing("openai", "gpt-6.2-astra");
  assert.equal(astra.pricePerToken, perM(8));
  assert.equal(astra.cacheReadRatio, 0.05);
  assert.equal(astra.cacheWriteRatio, 1.25);
  assert.equal(astra.longContextTokens, 272_000);
  assert.equal(astra.longContextMult, 2);

  const sol = resolveModelPricing("openai", "gpt-6.2-sol");
  assert.equal(sol.pricePerToken, perM(2));
  assert.equal(sol.longContextTokens, 272_000);
});

test("Gemini 4 Neon is flat while 3.1 Pro carries a 200k @ 2x cliff", () => {
  const neon = resolveModelPricing("gemini", "gemini-4-neon");
  assert.equal(neon.pricePerToken, perM(3));
  assert.equal(neon.cacheReadRatio, 0.05);
  assert.equal(neon.cacheWriteRatio, 1.0);
  assert.equal(neon.longContextTokens, undefined, "Neon is flat 1M");

  const pro = resolveModelPricing("gemini", "gemini-3.1-pro");
  assert.equal(pro.pricePerToken, perM(2));
  assert.equal(pro.cacheReadRatio, 0.10);
  assert.equal(pro.longContextTokens, 200_000);
  assert.equal(pro.longContextMult, 2);
});

test("DeepSeek flash is $0.15/M c=0.02 and v4-pro is $0.66/M c=1/30", () => {
  const flash = resolveModelPricing("deepseek", "deepseek-flash");
  assert.equal(flash.pricePerToken, perM(0.15));
  assert.equal(flash.cacheReadRatio, 0.02);
  assert.equal(flash.cacheWriteRatio, 1.0);

  const v4 = resolveModelPricing("deepseek", "deepseek-v4-pro");
  assert.equal(v4.pricePerToken, perM(0.66));
  assert.ok(Math.abs(v4.cacheReadRatio - 1 / 30) < 1e-12);

  const chat = resolveModelPricing("deepseek", "deepseek-chat");
  assert.equal(chat.pricePerToken, perM(0.28));
  assert.ok(Math.abs(chat.cacheReadRatio - 0.033) < 1e-9, "fallback preserves c=0.033");
});

test("Moonshot K3.1 Pro and GLM-5.3 resolve to their verified rates", () => {
  const kimi = resolveModelPricing("kimi", "k3.1-pro");
  assert.equal(kimi.pricePerToken, perM(2));
  assert.equal(kimi.cacheReadRatio, 0.10);
  assert.equal(kimi.cacheWriteRatio, 1.0);

  const glm = resolveModelPricing("glm", "glm-5.3");
  assert.equal(glm.pricePerToken, perM(1.40));
  assert.ok(Math.abs(glm.cacheReadRatio - 0.26 / 1.40) < 1e-12);
});

test("provider-family fallbacks are honored", () => {
  assert.equal(resolveModelPricing("anthropic", "claude-some-future-model").pricePerToken, perM(3));
  assert.equal(resolveModelPricing("gemini", "gemini-unknown").cacheReadRatio, 0.05);
  assert.equal(resolveModelPricing("local", "llama-anything").pricePerToken, 0);
  assert.equal(resolveModelPricing("unknown", "mystery").pricePerToken, perM(2.50));
  // Generic "m" (existing tests) keeps the OpenAI family fallback.
  const m = resolveModelPricing("openai", "m");
  assert.equal(m.pricePerToken, perM(2.50));
  assert.equal(m.cacheReadRatio, 0.10);
  assert.equal(m.cacheWriteRatio, 1.0);
});

// ---------------------------------------------------------------------------
// Override precedence
// ---------------------------------------------------------------------------

test("loadPricingOverrides: env beats <home>/pricing.json", () => {
  const home = mkdtempSync(join(tmpdir(), "tds-pricing-"));
  try {
    writeFileSync(join(home, "pricing.json"), JSON.stringify({ "fable-5-2": { pricePerToken: 1e-9 } }));
    const env = { TDS_MODEL_PRICING: JSON.stringify({ "fable-5-2": { pricePerToken: 2e-9 } }) };
    const overrides = loadPricingOverrides(env, home);
    assert.equal(overrides["fable-5-2"]?.pricePerToken, 2e-9, "env wins over file");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("resolveModelPricing override keys: provider:model > model > substring", () => {
  const overrides = {
    "fable": { pricePerToken: 1e-9 },                        // substring
    "claude-fable-5-2": { pricePerToken: 2e-9 },              // exact model
    "anthropic:claude-fable-5-2": { pricePerToken: 3e-9 },    // exact provider:model
  };
  assert.equal(resolveModelPricing("anthropic", "claude-fable-5-2", overrides).pricePerToken, 3e-9);
  assert.equal(resolveModelPricing("openai", "claude-fable-5-2", overrides).pricePerToken, 2e-9, "provider-prefixed key does not match a different provider");
});

test("programmatic overrides beat env which beats built-in", () => {
  const home = mkdtempSync(join(tmpdir(), "tds-pricing-"));
  try {
    writeFileSync(join(home, "pricing.json"), JSON.stringify({ "claude-fable-5-2": { pricePerToken: 1e-9 } }));
    const env = { TDS_MODEL_PRICING: JSON.stringify({ "claude-fable-5-2": { pricePerToken: 2e-9 } }) };
    const loaded = loadPricingOverrides(env, home);
    const merged = { ...loaded, "claude-fable-5-2": { pricePerToken: 3e-9 } };
    assert.equal(resolveModelPricing("anthropic", "claude-fable-5-2", merged).pricePerToken, 3e-9, "programmatic wins");
    assert.equal(resolveModelPricing("anthropic", "claude-fable-5-2", loaded).pricePerToken, 2e-9, "env wins over file");
    assert.equal(resolveModelPricing("anthropic", "claude-fable-5-2").pricePerToken, perM(8), "built-in when no override");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("longContextTokens: 0 (or negative/null) disables a built-in cliff", () => {
  const base = resolveModelPricing("anthropic", "claude-haiku-5-5");
  assert.equal(base.longContextTokens, 100_000);

  const disabled = resolveModelPricing("anthropic", "claude-haiku-5-5", { "claude-haiku-5-5": { longContextTokens: 0 } });
  assert.equal(disabled.longContextTokens, undefined, "0 disables the cliff");

  const negative = resolveModelPricing("anthropic", "claude-haiku-5-5", { "claude-haiku-5-5": { longContextTokens: -5 } });
  assert.equal(negative.longContextTokens, undefined, "negative disables the cliff");
});

test("invalid numeric override fields are ignored without throwing", () => {
  const p = resolveModelPricing("openai", "gpt-6.2-astra", {
    "gpt-6.2-astra": { pricePerToken: -1, cacheReadRatio: 2, cacheWriteRatio: 0, longContextMult: 0.5 },
  });
  // Every invalid field falls back to the built-in value.
  assert.equal(p.pricePerToken, perM(8));
  assert.equal(p.cacheReadRatio, 0.05);
  assert.equal(p.cacheWriteRatio, 1.25);
  assert.equal(p.longContextMult, 2);
});

test("fail-open: malformed env, pricing.json, and non-object entries are ignored", () => {
  const home = mkdtempSync(join(tmpdir(), "tds-pricing-"));
  try {
    writeFileSync(join(home, "pricing.json"), "{ not valid json ");
    const env = { TDS_MODEL_PRICING: "{ also not json" };
    assert.deepEqual(loadPricingOverrides(env, home), {}, "malformed sources yield an empty map");

    // Non-object JSON values (e.g. string/null/array) must never throw in load or resolve.
    const badEnv = { TDS_MODEL_PRICING: JSON.stringify({ "claude-fable-5-2": "bad", "gpt-5": null, "x": [1] }) };
    assert.deepEqual(loadPricingOverrides(badEnv), {}, "non-object entries dropped");
    const direct = resolveModelPricing("anthropic", "claude-fable-5-2", { "claude-fable-5-2": "bad" as unknown as Partial<ReturnType<typeof resolveModelPricing>> });
    assert.equal(direct.pricePerToken, perM(8), "direct non-object override fails open to built-in");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
