#!/usr/bin/env node
/**
 * smoke-dist — prove the BUILT packages actually work on this Node version.
 *
 * The unit tests run the TypeScript source, which needs Node >= 23.6. This
 * script instead exercises the compiled `dist/` output of each package, which
 * is what gets published, so it can run on any Node the packages claim to
 * support (>= 20).
 *
 * It checks, end to end, that:
 *   1. the CLI binary starts from dist
 *   2. the proxy serves /health and compresses through all three wire
 *      protocols (OpenAI, Anthropic, Gemini) from dist
 *   3. the MCP server completes an initialize handshake and answers
 *      tools/list + tds_stats + tds_retrieve (round-tripping an original the
 *      proxy just stored) from dist
 *
 * Exit 0 = all good, exit 1 = something in the published artifact is broken.
 */
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "packages/cli/dist/index.js");
const MCP = join(ROOT, "packages/mcp/dist/index.js");

const failures = [];
const ok = (label, cond, detail = "") => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) failures.push(label);
};

const port = () => 20000 + Math.floor(Math.random() * 20000);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: ROOT, ...opts });
  let out = "";
  p.stdout?.on("data", (d) => (out += d));
  p.stderr?.on("data", (d) => (out += d));
  return { proc: p, read: () => out };
}

const big = JSON.stringify({
  records: Array.from({ length: 400 }, (_, i) => ({
    id: i, name: `record-${i}`, status: "active", note: "x".repeat(40),
  })),
});

// --- 1. CLI starts from dist -------------------------------------------------
{
  const r = run(process.execPath, [CLI]);
  await new Promise((res) => r.proc.on("close", res));
  ok("CLI runs from dist", r.read().includes("Usage:"));
}

// --- 2. proxy: /health + compression on all three protocols -------------------
const home = mkdtempSync(join(tmpdir(), "tds-smoke-"));
{
  const upPort = port(), pxPort = port();
  const received = [];

  const upstream = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      received.push(b);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const r = run(process.execPath, [CLI, "proxy", "--port", String(pxPort)], {
    env: { ...process.env, TDS_COPILOT_API_URL: `http://127.0.0.1:${upPort}`, TDS_HOME: home },
  });

  try {
    await new Promise((res) => upstream.listen(upPort, "127.0.0.1", res));
    let health = null;
    for (let i = 0; i < 80 && !health; i++) {
      try {
        const h = await fetch(`http://127.0.0.1:${pxPort}/health`);
        if (h.ok) health = await h.json();
      } catch { /* not up yet */ }
      if (!health) await wait(100);
    }
    if (!health) throw new Error("proxy did not become healthy");
    ok("proxy /health from dist", health.ok === true && health.version === "2.0.1", `v${health.version}`);

    // OpenAI
    const oai = await fetch(`http://127.0.0.1:${pxPort}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "m", messages: [{ role: "system", content: "sys" }, { role: "user", content: "summarize" }, { role: "tool", content: big }] }),
    });
    // Anthropic
    const ant = await fetch(`http://127.0.0.1:${pxPort}/v1/messages`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "claude", max_tokens: 32, messages: [{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: [{ type: "text", text: big }] }] }] }),
    });
    // Gemini
    const gem = await fetch(`http://127.0.0.1:${pxPort}/v1beta/models/gemini:generateContent`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ role: "model", parts: [{ functionResponse: { name: "bash", response: JSON.parse(big) } }] }] }),
    });
    await wait(300);

    const [oaiBody, antBody, gemBody] = [received[0] ?? "", received[1] ?? "", received[2] ?? ""];
    ok("proxy compresses OpenAI from dist", oai.status === 200 && oaiBody.includes("[tds:compressed") && oaiBody.length < big.length, `${big.length} -> ${oaiBody.length} chars`);
    ok("proxy compresses Anthropic from dist", ant.status === 200 && antBody.includes("[tds:compressed") && antBody.length < big.length, `${big.length} -> ${antBody.length} chars`);
    ok("proxy compresses Gemini from dist", gem.status === 200 && gemBody.includes("[tds:compressed") && gemBody.length < big.length, `${big.length} -> ${gemBody.length} chars`);

    const m = /\[tds:compressed ([0-9a-f]{12})/.exec(oaiBody);
    ok("proxy wrote a retrievable CCR hash", m !== null, m?.[1] ?? "?");

    // --- 3. MCP: handshake + tds_retrieve / tds_stats --------------------------
    const hash = m?.[1] ?? "";
    const mcp = run(process.execPath, [MCP], { env: { ...process.env, TDS_HOME: home }, stdio: ["pipe", "pipe", "pipe"] });
    const send = (id, method, params) =>
      mcp.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");

    send(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } });
    send(2, "tools/list", {});
    send(3, "tools/call", { name: "tds_stats", arguments: {} });
    send(4, "tools/call", { name: "tds_retrieve", arguments: { hash, maxChars: 1_000_000 } });

    const responses = {};
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && Object.keys(responses).length < 4) {
      await wait(50);
      for (const line of mcp.read().split("\n")) {
        const t = line.trim();
        if (!t) continue;
        let p;
        try { p = JSON.parse(t); } catch { continue; }
        if (p && p.id !== undefined && p.result !== undefined) responses[p.id] = p;
      }
    }
    mcp.proc.kill();

    ok("MCP handshake from dist", responses[1]?.result?.serverInfo?.name === "tds", responses[1]?.result?.serverInfo?.version ?? "");
    ok("MCP tools/list exposes tds_retrieve + tds_stats",
      (responses[2]?.result?.tools ?? []).some((t) => t.name === "tds_retrieve") &&
      (responses[2]?.result?.tools ?? []).some((t) => t.name === "tds_stats"));
    ok("MCP tds_stats returns a summary", (responses[3]?.result?.content?.[0]?.text ?? "").includes("tds stats"));
    ok("MCP tds_retrieve round-trips the original", responses[4]?.result?.content?.[0]?.text === big,
      `${responses[4]?.result?.content?.[0]?.text?.length ?? 0} chars`);
  } catch (err) {
    ok("proxy/mcp scene", false, err.message);
  } finally {
    try { r.proc?.kill(); } catch { /* ignore */ }
    try { upstream.close(); } catch { /* ignore */ }
  }
}

rmSync(home, { recursive: true, force: true });

console.log(`\nnode ${process.version} on ${process.platform}`);
if (failures.length) {
  console.error(`FAILED: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("ALL DIST SMOKE CHECKS PASSED");
