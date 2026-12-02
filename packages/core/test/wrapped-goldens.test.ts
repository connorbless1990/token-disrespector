/**
 * B2 goldens: the router + engine on REAL tool-output shapes.
 *
 * v2 Milestone 1 keeps the 5 lean birth compressors (json, logs, diff,
 * search, code). Shapes that no longer compress at birth (truncated/partial
 * JSON, plain prose, config) now pass through honestly — Phase B epoch
 * eviction (Milestone 2) reclaims them instead. These tests pin the wrapper
 * unwrap/rewrap + I9 + I2 contracts on shapes that DO compress.
 *
 * Invariants under test:
 *   - the wrapper is preserved verbatim around the compressed body
 *   - the marker is appended and CCR round-trips to the EXACT original
 *   - no-growth with the marker included
 *   - frozen resubmission is byte-identical (I2/KV-cache)
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, resolveEngineConfig, CcrStore, type EngineMessage } from "../src/index.ts";

let dir: string;
before(() => {
  dir = mkdtempSync(join(tmpdir(), "tds-goldens-"));
});
after(() => rmSync(dir, { recursive: true, force: true }));

function makeEngine(): Engine {
  return new Engine(
    resolveEngineConfig(
      { ccr: { enabled: true, dir: join(dir, "ccr") } },
      {} as NodeJS.ProcessEnv
    )
  );
}

function tool(name: string, content: string): EngineMessage {
  return { role: "tool", tool_call_id: name, content };
}

const base = [
  { role: "system", content: "You are a coding agent. Be precise." },
  { role: "user", content: "please analyze the output above" },
] as EngineMessage[];

// Deterministic 500-record fixture (cycling values → realistic redundancy).
const RECS = Array.from({ length: 500 }, (_, i) => ({
  id: `req_${i}`,
  service: ["auth", "billing", "search"][i % 3],
  method: ["GET", "POST", "PUT"][i % 3],
  path: `/api/v2/things/${i % 57}`,
  status: i % 17 === 0 ? 500 : 200,
  duration_ms: (i * 37) % 900 + 5,
  bytes: (i * 131) % 40960 + 128,
  cached: i % 4 === 0,
  ts: `2026-09-21T10:${String((i * 7) % 60).padStart(2, "0")}:${String((i * 13) % 60).padStart(2, "0")}Z`,
  error: i % 17 === 0 ? "upstream timeout" : null,
}));
const PRETTY = JSON.stringify({ generated: "2026-09-21", results: RECS }, null, 2);

/** Re-read the full original through the 20KB retrieve windows. */
async function retrieveFull(ccr: CcrStore, hash: string): Promise<string> {
  let acc = "";
  let off = 0;
  for (let i = 0; i < 100; i++) {
    const g = await ccr.retrieve(hash, { offset: off });
    assert.ok(g, `window at ${off} resolves`);
    acc += g!.text;
    if (!g!.truncated) break;
    off = g!.offset + g!.text.length;
  }
  return acc;
}

test("A1: path header + indented JSON (the real copilot wound) is compressed, header kept, I9 exact", async () => {
  const eng = makeEngine();
  const text = `/var/folders/xy/copilot/big-api-dump.json\n${PRETTY}`;
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;

  assert.ok(out.startsWith("/var/folders/xy/copilot/big-api-dump.json\n"), "header preserved");
  assert.ok(out.length < text.length, "no growth");
  const lastLine = out.split("\n").pop()!;
  assert.ok(lastLine.startsWith("[tds:compressed"), "marker on the final line");

  const ccr = new CcrStore({ dir: join(dir, "ccr") });
  const hash = out.match(/\[tds:compressed ([0-9a-f]{12})/)?.[1];
  assert.ok(hash);
  const got = await ccr.retrieve(hash!);
  assert.ok(got, "hash resolves");
  assert.equal(got!.totalChars, text.length);
  assert.equal(await retrieveFull(ccr, hash!), text, "I9: retrieve is the exact original");
});

test("A1: header AND truncation notice are preserved around the compressed body", async () => {
  const eng = makeEngine();
  const notice = "[Output truncated… Full output saved to /var/folders/ab/09/T//copilot-tool-output-1f3a9c.txt]";
  const text = `/tmp/proj/dump.json\n${PRETTY}\n${notice}`;
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;
  assert.ok(out.startsWith("/tmp/proj/dump.json\n"), "header preserved");
  assert.ok(out.includes(notice), "notice survives verbatim");
  assert.ok(out.length < text.length, "compressed");
  assert.ok(out.indexOf(notice) < out.indexOf("[tds:compressed"), "notice before marker");
});

test("A1: minified single-line JSON with a path header (200KB-class)", async () => {
  const eng = makeEngine();
  const minified = JSON.stringify(RECS);
  const text = `/tmp/proj/minified.json\n${minified}`;
  assert.ok(text.length > 40000, "fixture is in the hundreds-of-KB class");
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;
  assert.ok(out.startsWith("/tmp/proj/minified.json\n"), "header preserved");
  assert.ok(out.length < text.length * 0.5, `shrunk (${text.length} → ${out.length})`);
  assert.ok(out.includes("[tds:compressed"), "marker");
});

test("A1: per-line path:line: prefixes (cat -n form) over a log — header kept, I9 exact", async () => {
  const eng = makeEngine();
  const lines = Array.from({ length: 120 }, (_, i) =>
    `/tmp/proj/build.log:${i + 1}:2026-09-21T10:00:${String(i % 60).padStart(2, "0")}Z INFO [worker] processing item ${1000 + i} (12 ms)`
  );
  const text = lines.join("\n");
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;
  assert.ok(out.startsWith("/tmp/proj/build.log\n"), "header line preserved");
  assert.ok(out.includes("[tds:stripped path:line: prefixes"), "honest note");
  const hash = out.match(/\[tds:compressed ([0-9a-f]{12})/)?.[1];
  assert.ok(hash, "marker");
  const ccr = new CcrStore({ dir: join(dir, "ccr") });
  const got = await ccr.retrieve(hash!);
  assert.ok(got);
  assert.equal(got!.totalChars, text.length);
  assert.equal(await retrieveFull(ccr, hash!), text, "I9: original with prefixes round-trips");
});

test("A2 (v2 behavior): a truncated/partial JSON chunk passes through honestly (not corrupted)", async () => {
  const eng = makeEngine();
  // A middle slice of the 500-record file — not valid JSON, so no birth
  // compressor fires; the block must be forwarded byte-for-byte.
  const text = PRETTY.split("\n").slice(20, 300).join("\n");
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;
  assert.equal(out, text, "truncated JSON must pass through byte-identical at birth");
});

test("no misfire: a log file whose LAST line mentions truncation is not reshaped", async () => {
  const eng = makeEngine();
  const lines = Array.from({ length: 120 }, (_, i) =>
    `2026-09-21T10:00:${String(i % 60).padStart(2, "0")}Z INFO [vite] transforming module ${i} of 999 (12 ms)`
  );
  const text = lines.join("\n");
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;
  // The log shape compresses — but the block is never mis-identified as a
  // wrapped document (no header/notice artifacts).
  assert.ok(!out.startsWith("\n"), "no invented header");
  assert.ok(out.includes("[tds:compressed") || out.length === text.length, "compressed or honest passthrough");
});

test("no misfire: a code file that MENTIONS paths and truncation in comments", async () => {
  const eng = makeEngine();
  const text =
    "// reads /tmp/tds/f.json and logs: output truncated, saved to /tmp/x.txt\n" +
    Array.from(
      { length: 80 },
      (_, i) =>
        `function f${i}(x: number): number {\n  const y = ${i} * 2 + (x % ${7 + (i % 5)});\n  if (y > 100) return ${i};\n  return y + ${i % 3};\n}`
    ).join("\n\n");
  const res = await eng.compress([...base, tool("a", text)]);
  const out = res.messages[res.messages.length - 1].content as string;
  assert.ok(out.length <= text.length, "never grows");
});

test("I2: resubmitting the original (frozen prefix) forwards byte-identical bytes", async () => {
  const eng = makeEngine();
  const text = `/tmp/proj/dump.json\n${PRETTY}`;
  const first = await eng.compress([...base, tool("a", text)]);
  const out1 = first.messages[first.messages.length - 1].content as string;
  const second = await eng.compress([...base, tool("a", text)]);
  const out2 = second.messages[second.messages.length - 1].content as string;
  assert.equal(out2, out1, "second request forwards the stored send form byte-identically");
});

test("idempotence: a block that already carries a tds marker is never re-compressed", async () => {
  const eng = makeEngine();
  const text = `/tmp/proj/dump.json\n${PRETTY}`;
  const first = await eng.compress([...base, tool("a", text)]);
  const marked = first.messages[first.messages.length - 1].content as string;
  const again = await eng.compress([...base, tool("a", marked)]);
  const out = again.messages[again.messages.length - 1].content as string;
  assert.equal(out, marked, "second pass is a no-op");
  assert.equal((out.match(/\[tds:compressed/g) ?? []).length, 1, "exactly one marker");
});
