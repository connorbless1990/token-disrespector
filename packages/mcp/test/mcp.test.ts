/**
 * MCP server tests: spawn the real stdio server, drive the JSON-RPC
 * handshake, and verify retrieve returns byte-exact originals (I9) plus
 * the cross-process freshness fallback (entries stored by another process
 * after our cold scan).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { CcrStore, Engine, resolveEngineConfig } from "@token-disrespector/core";
import { startProxy, StatsWriter } from "@token-disrespector/proxy";
import { dispatch, TOOLS, SERVER_INFO, listTools, TDS_LOAD_TOOLS } from "../src/index.ts";

const MCP_SRC = fileURLToPath(new URL("../src/index.ts", import.meta.url));

const ORIGINAL = "The exact original bytes.\nLine two with unicode 線 émoji 🎉\nLine three.\n" + "filler ".repeat(500);

// ---------------------------------------------------------------------------
// Spawned-server harness
// ---------------------------------------------------------------------------
class Client {
  proc: ChildProcess;
  private buffer = "";
  private waiters: ((line: string | null) => void)[] = [];
  exited: Promise<{ code: number | null }>;

  constructor(env: Record<string, string | undefined>) {
    this.proc = spawn(process.execPath, [MCP_SRC], { env: { ...process.env, ...env } as NodeJS.ProcessEnv, stdio: ["pipe", "pipe", "pipe"] });
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stdout!.on("data", (chunk: string) => {
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl);
        this.buffer = this.buffer.slice(nl + 1);
        const w = this.waiters.shift();
        if (w) w(line);
        else this.buffer = line + "\n" + this.buffer; // keep last line if no waiter (should not happen)
      }
    });
    this.exited = new Promise((resolve) => {
      this.proc.on("exit", (code) => resolve({ code }));
      this.proc.on("error", () => resolve({ code: null }));
    });
  }

  send(line: string): void {
    this.proc.stdin!.write(line + "\n");
  }

  async nextLine(timeoutMs = 5000): Promise<string> {
    if (this.buffer) {
      const nl = this.buffer.indexOf("\n");
      return nl >= 0 ? this.buffer.slice(0, nl) : (await this.nextLine()) ;
    }
    return await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("mcp client: timed out waiting for a line")), timeoutMs);
      this.waiters.push((line) => {
        clearTimeout(t);
        resolve(line as string);
      });
    });
  }

  async rpc<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    this.send(JSON.stringify({ jsonrpc: "2.0", id: Date.now() + Math.random(), method, params }));
    const line = await this.nextLine();
    const msg = JSON.parse(line) as { id?: unknown; result?: T; error?: { code: number; message: string } };
    if (msg.error) throw new Error(`rpc ${method} error ${msg.error.code}: ${msg.error.message}`);
    return msg.result as T;
  }

  async notify(method: string, params?: Record<string, unknown>): Promise<void> {
    this.send(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  async close(): Promise<number> {
    this.proc.stdin!.end();
    const { code } = await this.exited;
    return code ?? -1;
  }
}

async function makeHome(): Promise<{ home: string; store: CcrStore }> {
  const home = mkdtempSync(join(tmpdir(), "tds-mcp-"));
  await mkdir(join(home, "cache"), { recursive: true });
  await mkdir(join(home, "stats"), { recursive: true });
  return { home, store: new CcrStore({ dir: join(home, "cache") }) };
}

// ---------------------------------------------------------------------------

test("handshake: initialize → initialized → tools/list", async () => {
  const { home, store } = await makeHome();
  const client = new Client({ TDS_HOME: home });
  try {
    const init = (await client.rpc("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test" } })) as {
      protocolVersion: string;
      capabilities: { tools?: unknown };
      serverInfo: { name: string };
    };
    assert.equal(init.protocolVersion, "2024-11-05");
    assert.ok(init.capabilities.tools, "must advertise tools capability");
    assert.equal(init.serverInfo.name, "tds");

    await client.notify("notifications/initialized");

    const list = (await client.rpc("tools/list")) as {
      tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
    };
    const names = list.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ["tds_retrieve", "tds_stats"]);
    const retrieve = list.tools.find((t) => t.name === "tds_retrieve")!;
    assert.deepEqual((retrieve.inputSchema as { required?: string[] }).required, ["hash"]);
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("retrieve returns the exact original bytes (I9)", async () => {
  const { home, store } = await makeHome();
  const client = new Client({ TDS_HOME: home });
  try {
    const hash = await store.store(ORIGINAL);
    const res = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: hash! } })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    assert.equal(res.isError, undefined, "must not be an error");
    assert.equal(res.content.length, 1, "no truncation note for small originals");
    assert.equal(res.content[0].text, ORIGINAL, "I9: byte-exact round trip");
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("retrieve windows with truncation note and offset continuation", async () => {
  const { home, store } = await makeHome();
  const client = new Client({ TDS_HOME: home });
  try {
    const big = "B".repeat(50_000);
    const hash = await store.store(big);
    const first = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: hash!, maxChars: 10_000 } })) as {
      content: { type: string; text: string }[];
    };
    assert.equal(first.content[0].text, "B".repeat(10_000));
    assert.equal(first.content.length, 2, "truncation note present");
    assert.match(first.content[1].text, /offset 10000/);

    const rest = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: hash!, offset: 10_000, maxChars: 50_000 } })) as {
      content: { type: string; text: string }[];
    };
    assert.equal(rest.content.length, 1, "final window is not truncated");
    assert.equal(first.content[0].text + rest.content[0].text, big, "continuation must complete the original");
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("retrieve of an unknown hash is a tool error, not a crash", async () => {
  const { home } = await makeHome();
  const client = new Client({ TDS_HOME: home });
  try {
    const res = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: "deadbeef0000" } })) as { isError?: boolean; content: { text: string }[] };
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /no original found/);
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("B6: full session over one real pipe — initialize → tools/list → tools/call(retrieve) found + not-found", async () => {
  const { home, store } = await makeHome();
  const found = await store.store(ORIGINAL);
  assert.ok(found);
  const client = new Client({ TDS_HOME: home });
  try {
    // 1 — handshake
    const init = (await client.rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "b6-session" },
    })) as { protocolVersion: string; serverInfo: { name: string } };
    assert.equal(init.serverInfo.name, "tds");
    await client.notify("notifications/initialized");

    // 2 — tools/list
    const list = (await client.rpc("tools/list")) as { tools: { name: string }[] };
    assert.deepEqual(list.tools.map((t) => t.name).sort(), ["tds_retrieve", "tds_stats"]);

    // 3 — tools/call: retrieve the found handle (I9, byte-exact)
    const hit = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: found! } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    assert.equal(hit.isError, undefined);
    assert.equal(hit.content[0].text, ORIGINAL);

    // 4 — tools/call: retrieve a not-found handle ⇒ tool error, session survives
    const miss = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: "000000000000" } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    assert.equal(miss.isError, true, "not-found must be a tool error");
    assert.match(miss.content[0].text, /no original found/);

    // 5 — the server must still serve after the error (same pipe, same session)
    const again = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: found! } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    assert.equal(again.isError, undefined);
    assert.equal(again.content[0].text, ORIGINAL, "session survives the error and still resolves");
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("tds_stats reports cache size and per-day totals", async () => {
  const { home } = await makeHome();
  await new CcrStore({ dir: join(home, "cache") }).store("one");
  await new CcrStore({ dir: join(home, "cache") }).store("two");
  const day = new Date().toISOString().slice(0, 10);
  await writeFile(
    join(home, "stats", `${day}.jsonl`),
    JSON.stringify({ ts: `${day}T10:00:00.000Z`, project: "p", model: "m", path: "/chat/completions", tokensBefore: 1000, tokensAfter: 400, tokensSaved: 600, transforms: [], ccrStored: 1, ms: 5 }) +
      "\n" +
      JSON.stringify({ ts: `${day}T11:00:00.000Z`, project: "p", model: "m", path: "/chat/completions", tokensBefore: 2000, tokensAfter: 1500, tokensSaved: 500, transforms: [], ccrStored: 0, ms: 5 }) +
      "\n",
    "utf8"
  );
  const client = new Client({ TDS_HOME: home });
  try {
    const res = (await client.rpc("tools/call", { name: "tds_stats", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /2 entries/);
    assert.match(res.content[0].text, /Proxied requests: 2/);
    assert.match(res.content[0].text, /3000 → 1900/);
    assert.match(res.content[0].text, /saved 1100/);
    assert.match(res.content[0].text, new RegExp(day));
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("protocol errors: parse error, invalid request, unknown method, unknown tool", async () => {
  const { home } = await makeHome();
  const client = new Client({ TDS_HOME: home });
  try {
    await client.notify("initialize", {}); // prime the handshake so the server is "ready"
    client.send("not json at all");
    const parseErr = JSON.parse(await client.nextLine()) as { error: { code: number } };
    assert.equal(parseErr.error.code, -32700);

    client.send(JSON.stringify({ jsonrpc: "2.0", id: 1 })); // no method
    const invalid = JSON.parse(await client.nextLine()) as { error: { code: number } };
    assert.equal(invalid.error.code, -32600);

    client.send(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "no/such/method" }));
    const notFound = JSON.parse(await client.nextLine()) as { error: { code: number } };
    assert.equal(notFound.error.code, -32601);

    client.send(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "nope" } }));
    const badTool = JSON.parse(await client.nextLine()) as { error: { code: number } };
    assert.equal(badTool.error.code, -32602);
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("stdin EOF exits cleanly with code 0", async () => {
  const { home } = await makeHome();
  const client = new Client({ TDS_HOME: home });
  const code = await client.close();
  assert.equal(code, 0);
  await rmSync(home, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// In-process dispatch: cross-process freshness fallback
// ---------------------------------------------------------------------------

test("dispatch: entries stored after the shared store's cold scan still resolve", async () => {
  const { home, store } = await makeHome();
  const prevHome = process.env.TDS_HOME;
  process.env.TDS_HOME = home;
  try {
    // 1. Prime the shared store (cold scan happens on first lookup).
    const early = await store.store("early entry, stored before the server would cold-scan");
    await dispatch({ method: "tools/call", params: { name: "tds_retrieve", arguments: { hash: early } } });

    // 2. A NEW entry stored afterwards (what the proxy does all session).
    const late = await store.store("late entry, stored after the cold scan");

    const res = (await dispatch({ method: "tools/call", params: { name: "tds_retrieve", arguments: { hash: late } } })) as { content: { text: string }[]; isError?: boolean };
    assert.equal(res.isError, undefined);
    assert.equal(res.content[0].text, "late entry, stored after the cold scan");
  } finally {
    process.env.TDS_HOME = prevHome;
    await rmSync(home, { recursive: true, force: true });
  }
});

test("dispatch: tool specs match the wire contract", () => {
  const retrieve = TOOLS.find((t) => t.name === "tds_retrieve")!;
  const stats = TOOLS.find((t) => t.name === "tds_stats")!;
  assert.ok(retrieve.description.length > 0);
  assert.ok(stats.description.length > 0);
  assert.equal((retrieve.inputSchema as { type: string }).type, "object");
});

test("listTools: tds_load_tools only appears when TDS_DEFER_TOOLS is on", () => {
  assert.deepEqual(listTools({}).map((t) => t.name), ["tds_retrieve", "tds_stats"]);
  assert.deepEqual(listTools({ TDS_DEFER_TOOLS: "on" }).map((t) => t.name), ["tds_retrieve", "tds_stats", "tds_load_tools"]);
  assert.deepEqual(listTools({ TDS_DEFER_TOOLS: "1" }).map((t) => t.name), ["tds_retrieve", "tds_stats", "tds_load_tools"]);
  assert.equal(TDS_LOAD_TOOLS.name, "tds_load_tools");
  assert.deepEqual((TDS_LOAD_TOOLS.inputSchema as { required?: string[] }).required, ["names"]);
});

test("tds_load_tools: opt-in round-trip against a live proxy (tools/list + activate-tools + schemas)", async () => {
  const home = mkdtempSync(join(tmpdir(), "tds-mcp-defer-"));
  // Tiny mock upstream (the proxy just needs something reachable to forward to).
  const upstream = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", () => r()));
  const upPort = (upstream.address() as { port: number }).port;

  const cfg = resolveEngineConfig({ ccr: { enabled: true, dir: join(home, "cache") } }, {} as NodeJS.ProcessEnv);
  const engine = new Engine(cfg, { ccr: new CcrStore({ dir: join(home, "cache") }) });
  const proxy = await startProxy({
    port: 0,
    env: {},
    upstreamBase: `http://127.0.0.1:${upPort}`,
    engine,
    stats: new StatsWriter(join(home, "stats"), home),
    deferTools: true,
  });

  const prevUrl = process.env.TDS_PROXY_URL;
  const prevDefer = process.env.TDS_DEFER_TOOLS;
  try {
    // Register a deferred tool by proxying one chat request through the registry.
    await fetch(`http://127.0.0.1:${proxy.port}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "m",
        messages: [{ role: "user", content: "hi" }],
        tools: [
          { type: "function", function: { name: "read", description: "Read", parameters: { type: "object" } } },
          { type: "function", function: { name: "github_create_pr", description: "Create a PR", parameters: { type: "object" } } },
        ],
      }),
    });

    process.env.TDS_DEFER_TOOLS = "on";
    process.env.TDS_PROXY_URL = `http://127.0.0.1:${proxy.port}`;

    // tools/list exposes the meta-tool when opted in.
    const list = (await dispatch({ method: "tools/list" })) as { tools: { name: string }[] };
    assert.ok(list.tools.some((t) => t.name === "tds_load_tools"), "tools/list includes tds_load_tools when opted in");

    // Calling tds_load_tools hits /_tds/activate-tools and returns the schema.
    const res = (await dispatch({ method: "tools/call", params: { name: "tds_load_tools", arguments: { names: ["github_create_pr"] } } })) as {
      content: { text: string }[];
      isError?: boolean;
    };
    assert.equal(res.isError, undefined);
    assert.match(res.content[0].text, /github_create_pr/);
    assert.match(res.content[0].text, /Activated deferred tools: github_create_pr/);
  } finally {
    if (prevUrl === undefined) delete process.env.TDS_PROXY_URL;
    else process.env.TDS_PROXY_URL = prevUrl;
    if (prevDefer === undefined) delete process.env.TDS_DEFER_TOOLS;
    else process.env.TDS_DEFER_TOOLS = prevDefer;
    await proxy.close();
    await new Promise<void>((r) => upstream.close(() => r()));
    rmSync(home, { recursive: true, force: true });
  }
});

test("SERVER_INFO.version matches package.json", () => {
  // The MCP handshake is what directory reviewers and MCP clients display.
  // A release bump that leaves it stale makes the package look broken.
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as { name: string; version: string };
  assert.equal(SERVER_INFO.name, "tds");
  assert.equal(SERVER_INFO.version, pkg.version);
});

test("registry manifest agrees with the published package", () => {
  // The official MCP Registry verifies npm ownership by comparing `mcpName`
  // in the published package.json against the name in server.json. If these
  // ever diverge, publishing the server to the registry fails *after* the
  // package is already live on npm — so guard them here instead.
  type Pkg = { name: string; version: string; mcpName?: string };
  type Server = { name: string; version: string; packages: { identifier: string; version: string }[] };
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  ) as Pkg;
  const server = JSON.parse(
    readFileSync(new URL("../../../server.json", import.meta.url), "utf8"),
  ) as Server;

  assert.ok(pkg.mcpName, "packages/mcp/package.json must declare mcpName");
  assert.equal(pkg.mcpName, server.name);
  assert.equal(server.version, pkg.version);
  assert.equal(server.packages[0]?.identifier, pkg.name);
  assert.equal(server.packages[0]?.version, pkg.version);
});

// ---------------------------------------------------------------------------
// v2 kinds: tool_args / image retrieval + enriched tds_stats
// ---------------------------------------------------------------------------

test("tds_retrieve: tool_args returns pretty-printed JSON", async () => {
  const { home, store } = await makeHome();
  const args = JSON.stringify({ file_path: "/src/a.ts", content: "line1\nline2", line: 42 });
  const hash = await store.store(args, { kind: "tool_args", toolName: "write" });
  const client = new Client({ TDS_HOME: home });
  try {
    const res = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: hash! } })) as {
      content: { type: string; text: string }[];
      isError?: boolean;
    };
    assert.equal(res.isError, undefined);
    assert.equal(res.content[0].text, JSON.stringify(JSON.parse(args), null, 2));
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("tds_retrieve: image returns a text summary plus an image block when includeData", async () => {
  const { home, store } = await makeHome();
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const hash = await store.store(bytes, { kind: "image", mimeType: "image/png", width: 2, height: 2 });
  const client = new Client({ TDS_HOME: home });
  try {
    const noData = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: hash! } })) as {
      content: { type: string; text?: string }[];
    };
    assert.equal(noData.content.length, 1, "no image block without includeData");
    assert.match(noData.content[0].text ?? "", /\[tds:image image\/png 2×2/);

    const withData = (await client.rpc("tools/call", { name: "tds_retrieve", arguments: { hash: hash!, includeData: true } })) as {
      content: { type: string; text?: string; data?: string; mimeType?: string }[];
    };
    assert.equal(withData.content.length, 2);
    assert.equal(withData.content[0].type, "text");
    assert.equal(withData.content[1].type, "image");
    assert.equal(withData.content[1].mimeType, "image/png");
    assert.equal(withData.content[1].data, bytes.toString("base64"));
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});

test("tds_stats: reports byKind breakdown plus dollar and rebase/peak summary", async () => {
  const { home, store } = await makeHome();
  await store.store("text blob", { kind: "text" });
  await store.store("text blob 2", { kind: "text" });
  await store.store(Buffer.from([1, 2, 3]), { kind: "image", mimeType: "image/png" });
  await store.store('{"a":1}', { kind: "tool_args", toolName: "read" });

  const day = new Date().toISOString().slice(0, 10);
  await writeFile(
    join(home, "stats", `${day}.jsonl`),
    JSON.stringify({
      ts: `${day}T10:00:00.000Z`, project: "p", model: "m", path: "/chat/completions",
      tokensBefore: 1000, tokensAfter: 400, tokensSaved: 600,
      estimatedCostRawUsd: 0.003, estimatedCostBilledUsd: 0.0012,
      cacheBustPenaltyUsd: 0.00036, estNetUsdSaved: 0.00144,
      rebaseTriggered: true, activeContextTokens: 4200, transforms: [], ccrStored: 1, ms: 5,
    }) + "\n",
    "utf8"
  );
  const client = new Client({ TDS_HOME: home });
  try {
    const res = (await client.rpc("tools/call", { name: "tds_stats", arguments: {} })) as { content: { text: string }[]; isError?: boolean };
    assert.equal(res.isError, undefined);
    const out = res.content[0].text;
    assert.match(out, /4 entries/);
    assert.match(out, /breakdown: text 2, image 1, tool_args 1/);
    assert.match(out, /Estimated \$: raw \$0\.00 → billed \$0\.00/);
    assert.match(out, /Rebases: 1; peak active context: 4200 tok/);
  } finally {
    await client.close();
    await rmSync(home, { recursive: true, force: true });
  }
});
