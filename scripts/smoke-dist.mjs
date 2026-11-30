#!/usr/bin/env node
/**
 * smoke-dist — prove the BUILT packages actually work on this Node version.
 *
 * The unit tests run the TypeScript source, which needs Node >= 23.6. This
 * script instead exercises the compiled `dist/` output of each package, which is
 * what gets published, so
 * it can run on any Node the packages claim to support (>= 20).
 *
 * It checks three things end to end:
 *   1. the CLI binary starts from dist
 *   2. the MCP server completes an initialize handshake from dist
 *   3. a real request compresses through the proxy from dist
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

async function run(cmd, args, opts = {}) {
  const p = spawn(cmd, args, { cwd: ROOT, ...opts });
  let out = "";
  p.stdout?.on("data", (d) => (out += d));
  p.stderr?.on("data", (d) => (out += d));
  return { proc: p, read: () => out };
}

// --- 1. CLI starts from dist -------------------------------------------------
{
  const r = await run(process.execPath, [CLI]);
  await new Promise((res) => r.proc.on("close", res));
  ok("CLI runs from dist", r.read().includes("Usage:"));
}

// --- 2. MCP handshake from dist ---------------------------------------------
{
  const r = await run(process.execPath, [MCP], { stdio: ["pipe", "pipe", "pipe"] });
  r.proc.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "smoke", version: "0" } },
    }) + "\n",
  );
  let handshake = "";
  for (let i = 0; i < 100 && !handshake.includes("serverInfo"); i++) {
    await wait(50);
    handshake = r.read();
  }
  r.proc.kill();
  ok("MCP handshake from dist", handshake.includes('"serverInfo"'),
     handshake.includes('"name":"tds"') ? "server name tds" : "");
}

// --- 3. compression through the proxy from dist ------------------------------
{
  const upPort = port(), pxPort = port();
  const home = mkdtempSync(join(tmpdir(), "tds-smoke-"));
  let received = null;

  const upstream = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => {
      received = b;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  const big = JSON.stringify({
    records: Array.from({ length: 400 }, (_, i) => ({
      id: i, name: `record-${i}`, status: "active", note: "x".repeat(40),
    })),
  });
  const body = JSON.stringify({
    model: "m",
    messages: [
      { role: "system", content: "sys" },
      { role: "user", content: "summarize" },
      { role: "tool", content: big },
    ],
  });

  const r = await run(process.execPath, [CLI, "proxy", "--port", String(pxPort)], {
    env: { ...process.env, TDS_COPILOT_API_URL: `http://127.0.0.1:${upPort}`, TDS_HOME: home },
  });

  try {
    await new Promise((res) => upstream.listen(upPort, "127.0.0.1", res));
    let ready = false;
    for (let i = 0; i < 80 && !ready; i++) {
      try {
        const h = await fetch(`http://127.0.0.1:${pxPort}/health`);
        ready = h.ok;
      } catch { /* not up yet */ }
      if (!ready) await wait(100);
    }
    if (!ready) throw new Error("proxy did not become healthy");

    const res = await fetch(`http://127.0.0.1:${pxPort}/v1/chat/completions`, {
      method: "POST", headers: { "content-type": "application/json" }, body,
    });
    await wait(200);

    const out = received ? received.length : 0;
    ok("proxy compresses from dist",
       res.status === 200 && out > 0 && out < body.length && received.includes("[tds:compressed"),
       `${body.length} -> ${out} chars`);
  } catch (err) {
    ok("proxy compresses from dist", false, err.message);
  } finally {
    r.proc.kill();
    upstream.close();
    rmSync(home, { recursive: true, force: true });
  }
}

console.log(`\nnode ${process.version} on ${process.platform}`);
if (failures.length) {
  console.error(`FAILED: ${failures.join(", ")}`);
  process.exit(1);
}
console.log("ALL DIST SMOKE CHECKS PASSED");
