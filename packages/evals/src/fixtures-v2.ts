/**
 * fixtures-v2 — deterministic synthetic coding-agent session fixtures for the
 * Milestone 3 replay regression suite.
 *
 * These are NOT captured from any external trace. Every byte is produced by a
 * seeded PRNG (`mulberry32`) or a fixed literal, so the same session rebuilds
 * byte-identically on any machine. The generator models the shapes a real
 * coding-agent session produces:
 *
 *   - repeated file reads (DSH XML `<path>/<type>/<content>`, plain path
 *     headers) followed by later edits / re-reads (superseded-read class),
 *   - large JSON API dumps, verbose build/test logs, multi-file unified diffs,
 *     and both flat + grouped ripgrep search output,
 *   - screenshots (ImagePart with deterministic base64 payloads) that age out,
 *   - bulky assistant `write`/`edit`/`bash` tool-call arguments with strict
 *     JSON Schemas (`required` + `additionalProperties: false`),
 *   - repeated `<system-reminder>` / `<available_skills>` injections,
 *   - realistic inter-turn idle gaps: rapid bursts (2–15 s) interleaved with
 *     human think-time pauses (> 5 minutes, 320–420 s).
 *
 * Two sessions model the two realistic pacing patterns:
 *   - `buildFixtureSession` — a "human-paced" session with a pause every few
 *     turns (cloud prompt caches go cold, giving free cold-window rebases).
 *   - `buildBatchSession` — a long uninterrupted "batch" session that grows
 *     well past the local-compute 28k-token ceiling.
 */
import type {
  CanonicalMessage,
  CanonicalPart,
  ImagePart,
  ToolCallPart,
  ToolDefinition,
  ToolResultPart,
} from "@token-disrespector/core";
import { int, mulberry32, pick, type Rng } from "./rng.ts";

export const FIXTURES_V2_SEED = 20261201;

export interface FixtureTurn {
  /** Seconds since the previous turn (0 for the first turn). */
  readonly idleSec: number;
  /** Messages the client appends this turn (the originals it will resend). */
  readonly appended: CanonicalMessage[];
}

export interface FixtureSession {
  readonly id: string;
  readonly name: string;
  /** Immutable system/developer instructions (I1). */
  readonly systemText: string;
  /** Tool definitions (used for schema-valid Class 3 arg folding). */
  readonly tools: ToolDefinition[];
  /** Turn-by-turn growth of the client-visible conversation. */
  readonly turns: FixtureTurn[];
}

// ---------------------------------------------------------------------------
// Deterministic payload helpers
// ---------------------------------------------------------------------------

function deterministicBytes(rng: Rng, n: number): Buffer {
  const b = Buffer.alloc(n);
  for (let i = 0; i < n; i++) b[i] = Math.floor(rng() * 256);
  return b;
}

function screenshot(rng: Rng, w: number, h: number): ImagePart {
  // ~48 KiB of base64 (~36 KiB of bytes) — the size class of a real screen
  // capture, so stale-image eviction reclaims a meaningful vision-token cost.
  const raw = deterministicBytes(rng, 36 * 1024);
  const b64 = raw.toString("base64");
  return {
    kind: "image",
    mimeType: "image/png",
    base64: b64,
    width: w,
    height: h,
    rawWire: { type: "image_url", image_url: { url: `data:image/png;base64,${b64}` } },
  };
}

function jsonDump(rng: Rng, n: number): string {
  const services = ["auth", "billing", "search", "catalog", "checkout"] as const;
  const methods = ["GET", "POST", "PUT", "DELETE", "PATCH"] as const;
  const records = Array.from({ length: n }, (_, i) => ({
    id: `req_${200000 + i}`,
    service: pick(rng, services),
    method: pick(rng, methods),
    path: `/api/v3/${pick(rng, ["sessions", "orders", "items", "limits"])}/${int(rng, 1, 99999)}`,
    status: rng() < 0.93 ? 200 : pick(rng, [404, 429, 500, 502, 503]),
    duration_ms: int(rng, 8, 1800),
    bytes: int(rng, 256, 240000),
    cached: rng() < 0.35,
    ts: `2026-12-01T${String(int(rng, 0, 23)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}Z`,
    error: rng() < 0.94 ? null : pick(rng, ["upstream timeout", "connection reset", "rate limit exceeded", "bad gateway", "slow consumer"]),
  }));
  return JSON.stringify({ generated: "2026-12-01", query: "rate-limiter rollout", results: records }, null, 2);
}

function buildLog(rng: Rng, n: number): string {
  const files = [
    "packages/core/src/lifecycle.ts", "packages/core/src/cache-model.ts",
    "packages/proxy/src/server.ts", "packages/cli/src/commands.ts",
    "packages/core/src/ccr.ts", "packages/core/src/ir.ts",
  ];
  const lines: string[] = ["$ npm run build --workspaces"];
  let i = 0;
  while (i < n) {
    // Real build logs have long runs of the same operation on the same file.
    // Keep file+level constant over a run (only timestamp/ms vary) so the
    // LogCrusher collapses them into templates.
    const file = pick(rng, files);
    const lvl = pick(rng, ["INFO", "INFO", "INFO", "DEBUG", "WARN", "ERROR"] as const);
    const runLen = int(rng, 18, 36);
    for (let k = 0; k < runLen && i < n; k++, i++) {
      const t = `${String(int(rng, 0, 23)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}:${String(int(rng, 0, 59)).padStart(2, "0")}.${String(int(rng, 0, 999)).padStart(3, "0")}`;
      if (lvl === "ERROR") {
        lines.push(`2026-12-01T${t}Z ERROR [tsc] error TS2307: Cannot find module '${file}' or its corresponding type declarations.`);
      } else if (lvl === "WARN") {
        lines.push(`2026-12-01T${t}Z WARN  [vite] chunk ${file} is ${int(rng, 400, 9000)} kB — consider code-splitting`);
      } else {
        lines.push(`2026-12-01T${t}Z ${lvl} [vite] transforming ${file} (${int(rng, 2, 300)} ms)`);
      }
    }
  }
  lines.push(`built in ${(n / 90).toFixed(2)}s`);
  return lines.join("\n");
}

function flatSearch(rng: Rng, n: number): string {
  const files = [
    "packages/core/src/ccr.ts", "packages/core/src/lifecycle.ts",
    "packages/proxy/src/server.ts", "packages/cli/src/commands.ts",
  ];
  const snippets = [
    "const hash12 = await ccr.store(part);",
    "if (spec) return spec.inner;",
    "rebaseTriggered = res.applied;",
    "return this.lifecycle.process(request);",
    "statsRow = defaultRow;",
  ];
  const lines: string[] = [];
  for (let i = 0; i < n; i++) {
    lines.push(`${pick(rng, files)}:${int(rng, 1, 1600)}:  ${pick(rng, snippets)} // ${int(rng, 0, 99)}`);
  }
  return lines.join("\n");
}

function groupedSearch(rng: Rng): string {
  const files = ["packages/core/src/ir.ts", "packages/proxy/src/adapters/openai.ts", "packages/core/src/estimate.ts"];
  const out: string[] = ["Found 118 matches"];
  for (const f of files) {
    out.push(f);
    for (let i = 0; i < int(rng, 18, 40); i++) {
      out.push(`${int(rng, 1, 900)}:  ${pick(rng, ["export type", "readonly", "return", "const", "switch (part.kind)"] as const)} ${pick(rng, ["kind", "rawWire", "text", "argumentsRaw", "mimeType"] as const)};`);
    }
  }
  return out.join("\n");
}

function gitDiff(rng: Rng): string {
  const files = ["packages/core/src/lifecycle.ts", "packages/proxy/src/stats.ts", "packages/core/src/cache-model.ts"];
  const parts: string[] = [];
  for (const f of files) {
    parts.push(`diff --git a/${f} b/${f}`);
    parts.push(`index ${Math.floor(rng() * 0xffffff).toString(16)}..${Math.floor(rng() * 0xffffff).toString(16)} 100644`);
    parts.push(`--- a/${f}`);
    parts.push(`+++ b/${f}`);
    parts.push(`@@ -${int(rng, 10, 90)},${int(rng, 4, 12)} +${int(rng, 10, 90)},${int(rng, 4, 14)} @@`);
    for (let i = 0; i < 9; i++) parts.push(`  ${pick(rng, ["const spec = detectWrapper(text);", "if (plan.reclaimableTokens >= min) {", "return { rebaseTriggered, rebaseReason };", "export function route(text) {", "// todo: tighten the keep budget", "void profile;"] as const)}`);
    for (let i = 0; i < int(rng, 1, 5); i++) parts.push(`-${pick(rng, ["const old = legacyRoute(text);", "return legacyPrefix;"] as const)}`);
    for (let i = 0; i < int(rng, 1, 6); i++) parts.push(`+${pick(rng, ["const spec = detectAnyWrapper(text);", "return frozenPrefix;", "// work package M3"] as const)}`);
  }
  return parts.join("\n");
}

function codeFile(rng: Rng, name: string, n: number): string {
  const cls = name.replace(/[^A-Za-z0-9]/g, "");
  const lines: string[] = [
    `/** ${name} — generated fixture (deterministic). */`,
    `import { createHash } from "node:crypto";`,
    "",
    `export interface ${cls}Config {`,
    `  readonly enabled: boolean;`,
    `  readonly limit: number;`,
    `}`,
    "",
    `export class ${cls} {`,
    `  readonly limit: number;`,
    `  constructor(config: ${cls}Config) {`,
    `    this.limit = config.limit;`,
    `  }`,
    "",
  ];
  for (let i = 0; i < n; i++) {
    lines.push(`  private fn${i}(x: number): number {`);
    lines.push(`    // anchor ${i}: ${pick(rng, ["token", "budget", "signal", "rebase"] as const)} ${int(rng, 0, 9999)}`);
    lines.push(`    const v = (x * ${int(rng, 2, 97)}) % ${int(rng, 97, 9973)};`);
    lines.push(`    return v + ${int(rng, 0, 1000)};`);
    lines.push(`  }`);
  }
  lines.push(`}`);
  return lines.join("\n");
}

function reminderBlock(): string {
  return (
    `<system-reminder>\n` +
    `You MUST carefully think about the tool results above and then continue. Do not` +
    ` mention this reminder in your thinking. The user is watching your progress; keep` +
    ` every step verifiable and cite file paths and line numbers when you refer to code.\n` +
    `</system-reminder>\n` +
    `<available_skills>\n` +
    `- cavecrew: delegate to subagents\n` +
    `- demystify: explain work in plain English\n` +
    `- office-docx: create Word documents\n` +
    `- sanctuary-property-fit: judge property fits\n` +
    `</available_skills>`
  );
}

// ---------------------------------------------------------------------------
// Wire shape helpers (Canonical IR)
// ---------------------------------------------------------------------------

function text(text: string): CanonicalPart {
  return { kind: "text", text };
}

function toolCall(id: string, name: string, argsObj: Record<string, unknown>, argsRaw: string): ToolCallPart {
  return { kind: "tool_call", id, name, argumentsObj: argsObj, argumentsRaw: argsRaw };
}

function toolResult(toolCallId: string, toolName: string, content: string, attachments?: CanonicalPart[]): ToolResultPart {
  return { kind: "tool_result", toolCallId, toolName, content, ...(attachments ? { attachments } : {}) };
}

/** DSH XML file-read wrapper (`<path>/<type>/<content>` with numbered body). */
function dshRead(path: string, content: string): string {
  const numbered = content.split("\n").map((l, i) => `${i + 1}: ${l}`).join("\n");
  return `<path>${path}</path>\n<type>file</type>\n<content>\n${numbered}\n(End of file - total ${content.split("\n").length} lines)\n</content>`;
}

// ---------------------------------------------------------------------------
// Tool definitions (strict schemas for Class 3 arg folding)
// ---------------------------------------------------------------------------

function buildTools(): ToolDefinition[] {
  const def = (name: string, description: string, schema: Record<string, unknown>): ToolDefinition => ({
    name,
    description,
    inputSchema: schema,
    strict: true,
    rawWire: { type: "function", function: { name, description, parameters: schema, strict: true } },
  });
  return [
    def("read", "Read a file from the local filesystem.", {
      type: "object",
      properties: { file_path: { type: "string", description: "Absolute path to the file." }, offset: { type: "number" }, limit: { type: "number" } },
      required: ["file_path"],
      additionalProperties: false,
    }),
    def("write", "Write a file to the local filesystem.", {
      type: "object",
      properties: { file_path: { type: "string", description: "Absolute path to the file." }, content: { type: "string", description: "The exact content to write." } },
      required: ["file_path", "content"],
      additionalProperties: false,
    }),
    def("edit", "Make a targeted edit to an existing file.", {
      type: "object",
      properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } },
      required: ["file_path", "old_string", "new_string"],
      additionalProperties: false,
    }),
    def("bash", "Run a shell command.", {
      type: "object",
      properties: { command: { type: "string", description: "The shell command to run." } },
      required: ["command"],
      additionalProperties: false,
    }),
    def("grep", "Search files with ripgrep.", {
      type: "object",
      properties: { pattern: { type: "string" }, path: { type: "string" } },
      required: ["pattern"],
      additionalProperties: false,
    }),
    def("todo_write", "Update the todo list.", {
      type: "object",
      properties: { todos: { type: "array", items: { type: "object", properties: { content: { type: "string" }, status: { type: "string" } }, required: ["content", "status"], additionalProperties: false } } },
      required: ["todos"],
      additionalProperties: false,
    }),
  ];
}

// ---------------------------------------------------------------------------
// Session assembly
// ---------------------------------------------------------------------------

const SYSTEM_TEXT =
  "You are an expert coding agent. You help the user build, debug, and refactor " +
  "software. Always verify your assumptions and cite file paths and line numbers. " +
  "You operate through a local compression proxy: long tool outputs may be " +
  "compressed before reaching you, and a [tds: ...] marker tells you how to " +
  "retrieve the exact original with tds_retrieve. Prefer the compressed view for " +
  "orientation; retrieve for precision. Never fabricate file contents. Be " +
  "concise, take small verifiable steps, and report measurements rather than " +
  "adjectives. The user's explicit instructions override all other guidance.";

interface Emitter {
  readonly rng: Rng;
  readonly turns: FixtureTurn[];
  user(content: string): void;
  prose(content: string): void;
  bash(command: string): string;
  write(filePath: string, content: string): string;
  edit(filePath: string, oldS: string, newS: string): string;
  read(filePath: string): string;
  result(callId: string, toolName: string, content: string, attachments?: CanonicalPart[]): void;
  screenshotResult(callId: string): void;
  turn(idleSec: number): void;
}

function newEmitter(seed: number): Emitter {
  const rng = mulberry32(seed);
  const turns: FixtureTurn[] = [];
  const history: CanonicalMessage[] = [];
  let idx = 0;
  let callSeq = 0;
  let turnStart = 0;

  const mk = (role: CanonicalMessage["role"], parts: CanonicalPart[]): CanonicalMessage => {
    const m: CanonicalMessage = { index: idx++, role, parts };
    history.push(m);
    return m;
  };
  const turn = (idleSec: number): void => {
    turns.push({ idleSec, appended: history.slice(turnStart) });
    turnStart = history.length;
  };
  const user = (content: string): void => { mk("user", [text(content)]); };
  const prose = (content: string): void => { mk("assistant", [text(content)]); };
  const bash = (command: string): string => {
    const args = { command };
    const id = `call_${callSeq++}_b`;
    mk("assistant", [toolCall(id, "bash", args, JSON.stringify(args))]);
    return id;
  };
  const write = (filePath: string, content: string): string => {
    const args = { file_path: filePath, content };
    const id = `call_${callSeq++}_w`;
    mk("assistant", [toolCall(id, "write", args, JSON.stringify(args))]);
    return id;
  };
  const edit = (filePath: string, oldS: string, newS: string): string => {
    const args = { file_path: filePath, old_string: oldS, new_string: newS };
    const id = `call_${callSeq++}_e`;
    mk("assistant", [toolCall(id, "edit", args, JSON.stringify(args))]);
    return id;
  };
  const read = (filePath: string): string => {
    const args = { file_path: filePath };
    const id = `call_${callSeq++}_r`;
    mk("assistant", [toolCall(id, "read", args, JSON.stringify(args))]);
    return id;
  };
  const result = (callId: string, toolName: string, content: string, attachments?: CanonicalPart[]): void => {
    mk("tool", [toolResult(callId, toolName, content, attachments)]);
  };
  const screenshotResult = (callId: string): void => {
    mk("tool", [toolResult(callId, "browser_screenshot", "Screenshot captured.", [screenshot(rng, 1920, 1080)])]);
  };

  return { rng, turns, user, prose, bash, write, edit, read, result, screenshotResult, turn };
}

const F = {
  limiter: "packages/core/src/rate-limiter.ts",
  test: "packages/core/test/rate-limiter.test.ts",
  config: "packages/core/src/limits-config.ts",
  docs: "docs/rate-limiter.md",
} as const;

/** Distinct project files the agent reads once each (no immediate superseding). */
const DISTINCT_FILES = [
  "packages/core/src/rate-limiter.ts",
  "packages/core/src/limits-config.ts",
  "packages/core/src/limiter-store.ts",
  "packages/core/src/limiter-window.ts",
  "packages/core/src/limiter-token-bucket.ts",
  "packages/core/test/rate-limiter.test.ts",
  "packages/core/test/limits-config.test.ts",
  "packages/proxy/src/rate-headers.ts",
] as const;

/** Realistic multi-sentence assistant prose (I10: never compressed/evicted). */
const LONG_PROSE = [
  "I've reviewed the current structure and the tests pass in isolation, but the " +
  "window boundary is still ambiguous when a burst straddles two windows. I'll " +
  "split the limiter into a pure window function and a thin store so the boundary " +
  "logic is independently testable and the config stays declarative.",
  "The build is green but the metrics show a slow-consumer tail that the current " +
  "implementation does not bound. I'll add an explicit per-key cap and a short " +
  "eviction sweep, then re-run the integration matrix to confirm the p99 latency " +
  "stays under the budget while the cache-hit ratio remains unchanged.",
  "Type errors are cleared. The remaining risk is the interaction between the " +
  "token-bucket refill and the sliding-window expiration, so I'll pull the two " +
  "clocks into one interface and assert the boundary cases directly in a focused " +
  "unit test before touching the store.",
  "The diff is small and mechanical: the store now delegates expiry to the window " +
  "clock, and the header middleware reads the resolved limits instead of the raw " +
  "config. I'll verify the contract with a round-trip test that writes, expires, " +
  "and re-reads a key, then fold the results back into the README.",
] as const;

/**
 * The "human-paced" coding session: the user reviews each step, so a >5-minute
 * pause arrives every few turns. Cloud prompt caches expire during the pauses,
 * so Phase B rebasing rides free cold windows rather than busting a warm cache.
 *
 * The session exercises ALL FIVE Phase B eviction classes:
 *   - Class 1 stale screenshots (age ≥ 2),
 *   - Class 2 superseded file reads (re-read + write/edit mutation),
 *   - Class 3 folded bulky write/edit tool-call args (age ≥ 3),
 *   - Class 4 aged bash/test observations (age ≥ 5),
 *   - Class 5 duplicate `<system-reminder>`/`<available_skills>` blocks.
 * Realistic JSON/logs/diffs/search outputs are interleaved with rapid bursts
 * (2–15 s) and human think-time pauses (320–420 s).
 */
export function buildFixtureSession(seed: number = FIXTURES_V2_SEED): FixtureSession {
  const e = newEmitter(seed);
  const pause = (i: number): number => 320 + ((i * 47) % 100);

  e.user("Implement a sliding-window request rate limiter in packages/core/src/rate-limiter.ts, " +
    "with a clean config module, a persistent store, and unit tests. Follow the existing " +
    "project conventions and keep every step verifiable.");
  e.turn(0);

  for (let i = 1; i <= 4; i++) {
    e.prose(LONG_PROSE[(i - 1) % LONG_PROSE.length]);
    e.turn(int(e.rng, 2, 15));

    // 1. Read a work file — re-reading a file across iterations (and mutating it
    //    right after) supersedes the earlier read (Class 2).
    const path = DISTINCT_FILES[(i - 1) % DISTINCT_FILES.length];
    const ra = e.read(path);
    e.turn(int(e.rng, 2, 15));
    e.result(ra, "read", dshRead(path, codeFile(e.rng, path.split("/").pop() ?? "f", 44)));
    e.turn(int(e.rng, 2, 15));

    // 2. Bash observation — a realistic mix of build logs, JSON dumps, flat +
    //    grouped search and diffs that ages out later (Class 4).
    const kind = i % 5;
    let bid: string;
    if (kind === 0) {
      bid = e.bash(`npm run build 2>&1`);
      e.turn(int(e.rng, 2, 15));
      e.result(bid, "bash", buildLog(e.rng, 700));
    } else if (kind === 1) {
      bid = e.bash(`curl -s http://localhost:9000/metrics/requests`);
      e.turn(int(e.rng, 2, 15));
      e.result(bid, "bash", jsonDump(e.rng, 260));
    } else if (kind === 2) {
      bid = e.bash(`rg -n "RateLimiter|limits" packages`);
      e.turn(int(e.rng, 2, 15));
      e.result(bid, "bash", flatSearch(e.rng, 110));
    } else if (kind === 3) {
      bid = e.bash(`git diff --stat HEAD`);
      e.turn(int(e.rng, 2, 15));
      e.result(bid, "bash", gitDiff(e.rng));
    } else {
      bid = e.bash(`rg -n -C2 "RateLimiter|limits|window" packages`);
      e.turn(int(e.rng, 2, 15));
      e.result(bid, "bash", groupedSearch(e.rng));
    }
    e.turn(int(e.rng, 2, 15));

    // 3. Bulky write/edit tool-call args (Class 3) that ALSO mutate the file
    //    read in step 1 (feeding Class 2).
    const big = LONG_PROSE[(i - 1) % LONG_PROSE.length] + "\n\n" + codeFile(e.rng, "patch", 40);
    const wid = i % 2 === 0
      ? e.write(path, big)
      : e.edit(path, "const legacy = legacyRoute(text);", big);
    e.turn(int(e.rng, 2, 15));
    e.result(wid, i % 2 === 0 ? "write" : "edit", `${i % 2 === 0 ? "Wrote" : "Edited"} ${path} successfully.`);
    e.turn(int(e.rng, 2, 15));

    // 4. Screenshot (Class 1 stale image, age ≥ 2).
    const shot = `call_${Math.floor(e.rng() * 1e6)}_shot`;
    e.screenshotResult(shot);
    e.turn(int(e.rng, 2, 15));

    // 5. User reminder (Class 5 duplicate across iterations).
    e.user(`${reminderBlock()}\n\n${i < 4 ? "Continue to the next step." : "Now write the final integration test and a README section."}`);
    e.turn(pause(i));
  }

  // Final verification.
  e.prose("Final verification complete. Here is the summary.");
  e.turn(int(e.rng, 2, 15));
  const b = e.bash(`npm run build && npm test 2>&1 | tail -n 200`);
  e.turn(int(e.rng, 2, 15));
  e.result(b, "bash", buildLog(e.rng, 600));
  e.turn(int(e.rng, 2, 15));
  e.user(`${reminderBlock()}\n\nLooks good — that's everything.`);
  e.turn(int(e.rng, 2, 15));

  return { id: "coding-agent-session", name: "rate-limiter coding session (human-paced)", systemText: SYSTEM_TEXT, tools: buildTools(), turns: e.turns };
}

/**
 * The "batch" coding session: a long, mostly-uninterrupted run that grows the
 * active context well past the local-compute 28k-token ceiling, exercising
 * the Context-Ceiling atomic rebase.
 */
export function buildBatchSession(seed: number = FIXTURES_V2_SEED): FixtureSession {
  const e = newEmitter(seed + 1013);

  e.user("Implement a sliding-window request rate limiter plus an exhaustive integration test matrix. " +
    "Keep iterating until every test is green; only pause when I say so.");
  e.turn(0);

  for (let i = 1; i <= 8; i++) {
    e.prose(`Iteration ${i}: implementing and verifying the limiter.`);
    e.turn(int(e.rng, 2, 15));

    const readA = e.read(F.limiter);
    e.turn(int(e.rng, 2, 15));
    e.result(readA, "read", dshRead(F.limiter, codeFile(e.rng, "rate-limiter", 64)));
    e.turn(int(e.rng, 2, 15));

    const buildA = e.bash(`npm run build 2>&1`);
    e.turn(int(e.rng, 2, 15));
    e.result(buildA, "bash", buildLog(e.rng, 500));
    e.turn(int(e.rng, 2, 15));

    e.write(F.limiter, codeFile(e.rng, "rate-limiter", 80));
    e.write(F.test, codeFile(e.rng, "rate-limiter-test", 70));
    e.turn(int(e.rng, 2, 15));

    const curl = e.bash(`curl -s http://localhost:9000/metrics/requests`);
    e.turn(int(e.rng, 2, 15));
    e.result(curl, "bash", jsonDump(e.rng, 240));
    e.turn(int(e.rng, 2, 15));

    const test = e.bash(`npm test -- --coverage 2>&1 | tail -n 300`);
    e.turn(int(e.rng, 2, 15));
    e.result(test, "bash", buildLog(e.rng, 420));
    e.turn(int(e.rng, 2, 15));

    const s = `call_${Math.floor(e.rng() * 1e6)}_shot`;
    e.screenshotResult(s);
    e.turn(int(e.rng, 2, 15));

    e.user(`${reminderBlock()}\n\nContinue iterating until green.`);
    // Only two long pauses across the whole batch: after iterations 3 and 6.
    e.turn(i === 3 || i === 6 ? 380 : int(e.rng, 2, 15));
  }

  e.prose("All tests green. Final summary.");
  e.turn(int(e.rng, 2, 15));
  const b = e.bash(`npm test 2>&1 | tail -n 100`);
  e.turn(int(e.rng, 2, 15));
  e.result(b, "bash", buildLog(e.rng, 300));
  e.turn(int(e.rng, 2, 15));
  e.user(`${reminderBlock()}\n\nDone — the matrix is green.`);
  e.turn(int(e.rng, 2, 15));

  return { id: "batch-coding-session", name: "rate-limiter batch session (local-compute)", systemText: SYSTEM_TEXT, tools: buildTools(), turns: e.turns };
}
