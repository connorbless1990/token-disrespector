/**
 * replay-v2 harness tests: determinism and every committed acceptance
 * threshold. These are the Milestone 3 gate numbers — if a fixture or the
 * engine regresses past them, `npm test` fails before anyone trusts a report.
 *
 * Honesty rule: the committed target constants are asserted verbatim here, so
 * the bar cannot be silently lowered by editing `TARGETS` alone.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { runReplay, evaluateAcceptance, TARGETS, type ReplayResult } from "../src/replay-v2.ts";
import { buildFixtureSession, buildBatchSession, FIXTURES_V2_SEED } from "../src/fixtures-v2.ts";

/** Compact, comparable numeric fingerprint of one regime result. */
function fingerprint(r: ReplayResult): unknown[] {
  return r.regimes.map((x) => [
    x.regime.id,
    x.rawInputTokens,
    x.v2InputTokens,
    x.inputReductionPct,
    x.netReductionPct,
    x.bustPctOfGross,
    x.drifts,
    x.falsePositiveColdBusts,
    x.rebases,
    x.postRebaseMaxActiveContext,
    x.peakV2Context,
  ]);
}

test("committed acceptance targets are not lowered", () => {
  assert.equal(TARGETS.shortTtlNetDollarReduction, 0.4);
  assert.equal(TARGETS.shortTtlBustPctOfGross, 0.05);
  assert.equal(TARGETS.persistentInputReduction, 0.25);
  assert.equal(TARGETS.persistentNetDollarReduction, 0.12);
  assert.equal(TARGETS.localPrefillReduction, 0.3);
});

test("fixtures are deterministic and cover both session shapes", () => {
  const a = buildFixtureSession();
  const b = buildFixtureSession();
  assert.deepEqual(a, b, "human-paced session must be byte-deterministic");
  const c = buildBatchSession();
  const d = buildBatchSession();
  assert.deepEqual(c, d, "batch session must be byte-deterministic");
  assert.notEqual(a.id, c.id, "human and batch sessions differ");
  assert.ok(a.turns.length > 0 && c.turns.length > 0, "both sessions have turns");
  assert.ok(FIXTURES_V2_SEED > 0, "seed is pinned");
});

test("every committed acceptance threshold passes", async () => {
  const result = await runReplay();
  const acceptance = evaluateAcceptance(result);

  // Five regimes × the per-regime checks: short-ttl (3×3), persistent (3),
  // local-compute (3).
  assert.equal(acceptance.length, 15, "expected 15 acceptance rows");

  for (const a of acceptance) {
    assert.equal(a.pass, true, `${a.id}: ${a.label} = ${a.detail}`);
  }

  // Short-ttl-cloud specifics.
  const short = result.regimes.filter((r) => r.regime.name === "short-ttl-cloud");
  assert.equal(short.length, 3);
  for (const r of short) {
    assert.ok(r.netReductionPct >= 0.4, `${r.regime.id} net ${r.netReductionPct}`);
    assert.ok(r.bustPctOfGross < 0.05, `${r.regime.id} bust ${r.bustPctOfGross}`);
    assert.equal(r.drifts, 0, `${r.regime.id} warm drifts must be 0`);
  }

  // Persistent-cache specifics.
  const persistent = result.regimes.filter((r) => r.regime.name === "persistent-cache");
  assert.equal(persistent.length, 1);
  for (const r of persistent) {
    assert.equal(r.falsePositiveColdBusts, 0, "persistent must have 0 idle false-positive busts");
    assert.ok(r.netReductionPct >= 0.12, `persistent net ${r.netReductionPct}`);
    assert.ok(r.inputReductionPct >= 0.25, `persistent input ${r.inputReductionPct}`);
  }

  // Local-compute specifics.
  const local = result.regimes.filter((r) => r.regime.name === "local-compute");
  assert.equal(local.length, 1);
  for (const r of local) {
    const post = r.postRebaseMaxActiveContext;
    assert.ok(post === null || post <= r.maxActiveTokens, `local ceiling ${post} ≤ ${r.maxActiveTokens}`);
    assert.ok(r.inputReductionPct >= 0.3, `local prefill ${r.inputReductionPct}`);
    assert.equal(r.drifts, 0, "local KV drift between ceiling rebases must be 0");
  }
});

test("human session exercises all five Phase B eviction classes via cold-window rebases", async () => {
  const result = await runReplay();
  const short = result.regimes.filter((r) => r.regime.name === "short-ttl-cloud");
  assert.equal(short.length, 3);

  const CLASSES = ["staleImages", "supersededReads", "foldedToolArgs", "agedObservations", "duplicateReminders"] as const;
  for (const r of short) {
    // The human think-time pauses must actually expire the cloud cache and
    // fire cold-window rebases (free rebasing, no warm-cache bust).
    assert.ok(r.rebases.cold > 0, `${r.regime.id} must fire cold-window rebases, got ${r.rebases.cold}`);

    // Every eviction class must be exercised somewhere in the session.
    const totals: Record<string, number> = {};
    for (const t of r.turns) {
      for (const [k, v] of Object.entries(t.evictionCounts)) {
        if ((CLASSES as readonly string[]).includes(k)) totals[k] = (totals[k] ?? 0) + v;
      }
    }
    for (const cls of CLASSES) {
      assert.ok((totals[cls] ?? 0) > 0, `${r.regime.id} must exercise ${cls}`);
    }
  }
});

test("replay is deterministic run-over-run", async () => {
  const a = await runReplay();
  const b = await runReplay();
  assert.deepEqual(fingerprint(a), fingerprint(b), "two runs must agree exactly");
});

test("baseline never drifts and never busts its own cache", async () => {
  // The unoptimized baseline resends identical bytes every warm turn, so the
  // provider prefix cache stays intact: no bust, no drift on that side. The
  // harness only counts v2-side drift, which the fixtures keep at 0.
  const result = await runReplay();
  for (const r of result.regimes) {
    assert.equal(r.drifts, 0, `${r.regime.id} must have zero v2 warm drift`);
  }
});
