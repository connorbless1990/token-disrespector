/**
 * tds evals — CLI.
 *
 *   npm run eval                 fast deterministic set (no network, no model)
 *   npm run eval -- --live       fast set + live set (needs the local model)
 *   npm run eval -- e1 e3        only the named evals
 *   TDS_LIVE_EVAL=1 …        same gate as --live (for CI)
 *
 * The fast set must run on a stranger's machine with nothing but Node.
 * The live set is gated: without TDS_LIVE_EVAL it prints what would run
 * and skips — never a silent failure.
 */
import { execSync } from "node:child_process";
import { summarize, writeReport, pct } from "./report.ts";
import { runE1, e1ToReport } from "./e1.ts";
import { runE2, e2ToReport } from "./e2.ts";
import { runE3, e3ToReport } from "./e3.ts";
import { runE4 } from "./e4.ts";
import { runE5, e5ToReport } from "./e5.ts";
import { runE6, e6ToReport, E6_TARGET_P99_MS } from "./e6.ts";
import { runE7, e7ToReport } from "./e7.ts";
import { runE8 } from "./e8.ts";
import { DEFAULT_SEED } from "./corpus.ts";
import { applyLegacyEnv } from "@token-disrespector/core";

// Honor pre-rename CTXROOM_* environment variables for this process.
applyLegacyEnv();

const git = ((): string => {
  try {
    return execSync("git rev-parse --short HEAD", { cwd: process.cwd(), stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  } catch {
    return "unknown";
  }
})();

interface EvalDef {
  id: string;
  live: boolean;
  run: (live: boolean) => Promise<{ pass: boolean; text: string }>;
}

const E1: EvalDef = {
  id: "e1",
  live: false,
  async run() {
    const r = await runE1();
    writeReport(e1ToReport(r, DEFAULT_SEED, git));
    return {
      pass: r.pass,
      text: `E1 real-shape ratio ${pct(r.ratio)} (target ≥ ${pct(0.6)}): ${r.pass ? "PASS" : "FAIL"}\n   in ${r.inChars} chars → out ${r.outChars} chars · I1 ${r.i1Holds ? "ok" : "VIOLATED"} · I3 ${r.i3Holds ? "ok" : "VIOLATED"}`,
    };
  },
};

const E2: EvalDef = {
  id: "e2",
  live: false,
  async run() {
    const r = await runE2();
    writeReport(e2ToReport(r, DEFAULT_SEED, git));
    const miss = r.questions.filter((q) => !q.agree).length;
    return { pass: r.pass, text: `E2 answer A/B ${pct(r.agreement)} (target ≥ ${pct(0.95)}): ${r.pass ? "PASS" : "FAIL"}${miss ? ` · ${miss} mismatch` : ""}` };
  },
};

const E3: EvalDef = {
  id: "e3",
  live: false,
  async run() {
    const r = await runE3();
    writeReport(e3ToReport(r, git));
    return { pass: r.pass, text: `E3 KV-cache stability ${pct(r.stability)} (target 100%): ${r.pass ? "PASS" : "FAIL"} · ${r.stableMessages}/${r.totalMessages} messages` };
  },
};

// E4 (live): real copilot + local model through the proxy (B7 harness).
const E4: EvalDef = {
  id: "e4",
  live: true,
  async run(live: boolean) {
    if (!live) {
      return { pass: true, text: "E4 live compression+retrieve: SKIPPED (needs TDS_LIVE_EVAL=1)" };
    }
    const r = await runE4();
    return { pass: r.pass, text: r.text };
  },
};

const E5: EvalDef = {
  id: "e5",
  live: false,
  async run() {
    const r = await runE5();
    writeReport(e5ToReport(r, git));
    return { pass: r.pass, text: `E5 fuzz ${r.blocks} blocks ${pct(r.passRate)} (target 100%): ${r.pass ? "PASS" : "FAIL"}` };
  },
};

const E6: EvalDef = {
  id: "e6",
  live: false,
  async run() {
    const r = await runE6();
    writeReport(e6ToReport(r, git));
    return { pass: r.pass, text: `E6 overhead p99 ${r.p99Ms.toFixed(1)}ms (target ≤ ${E6_TARGET_P99_MS}ms): ${r.pass ? "PASS" : "FAIL"}` };
  },
};

const E7: EvalDef = {
  id: "e7",
  live: false,
  async run() {
    const r = await runE7();
    writeReport(e7ToReport(r, git));
    return { pass: r.pass, text: `E7 drift sentinel ${r.rows.filter((x) => x.stable).length}/${r.rows.length}: ${r.pass ? "PASS" : "FAIL"}` };
  },
};

// E8 (live): real DSH (headless) + local model through the proxy + tds MCP.
const E8: EvalDef = {
  id: "e8",
  live: true,
  async run(live: boolean) {
    if (!live) {
      return { pass: true, text: "E8 DSH live compression+retrieve: SKIPPED (needs TDS_LIVE_EVAL=1)" };
    }
    const r = await runE8();
    return { pass: r.pass, text: r.text };
  },
};

const ALL: EvalDef[] = [E1, E2, E3, E4, E5, E6, E7, E8];

async function main() {
  const args = process.argv.slice(2);
  const wantLive = args.includes("--live") || process.env.TDS_LIVE_EVAL === "1";
  const named = args.filter((a) => !a.startsWith("--"));
  const chosen = named.length > 0 ? ALL.filter((e) => named.includes(e.id)) : ALL;
  if (named.length > 0 && chosen.length === 0) {
    console.error(`unknown eval(s): ${named.join(", ")} — available: ${ALL.map((e) => e.id).join(", ")}`);
    process.exit(2);
  }

  console.log(`tds evals · git ${git} · live=${wantLive}`);
  let failed = 0;
  for (const e of chosen) {
    if (e.live && !wantLive) {
      console.log(summarize({ eval: e.id, version: "0.1.0", at: new Date().toISOString(), git, target: { name: "live gate", op: ">=", value: 0, actual: 0, pass: true }, detail: {}, pass: true }).replace("PASS", "SKIP (live-gated)"));
      continue;
    }
    const t0 = Date.now();
    const r = await e.run(wantLive);
    console.log(`${r.text}  [${((Date.now() - t0) / 1000).toFixed(1)}s]`);
    if (!r.pass) failed++;
  }
  console.log(failed === 0 ? "all evals passed" : `${failed} eval(s) failed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

void main();
