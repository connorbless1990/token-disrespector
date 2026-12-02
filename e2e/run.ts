/**
 * e2e — multi-protocol loopback end-to-end run.
 *
 *   mock upstream (records exact bytes) ◀── proxy (engine + registry) ◀── client
 *
 * Covers, in order:
 *   1. /health
 *   2. OpenAI (/chat/completions) — birth compression + warm-turn byte-identity
 *      (the KV-cache-stability proof) + frozen-zone stability + CCR text round-trip
 *   3. OpenAI SSE — zero-buffering (the first chunk reaches the client before the
 *      delayed upstream tail) + usage telemetry lands in the stats row
 *   4. Anthropic (/v1/messages) loopback — big tool_result compressed at birth
 *   5. Gemini (:generateContent) loopback — big functionResponse compressed at birth
 *   6. local-compute ceiling rebase — stale image (Class 1) and bulky tool-call
 *      args (Class 3) evicted atomically to the CCR, retrieved back as
 *      kind="image" and kind="tool_args"
 *
 * `npm run e2e` → exit 0 only when every assertion PASSes.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CcrStore, type EngineMessage } from "@token-disrespector/core";
import { StatsWriter, startProxy } from "@token-disrespector/proxy";
import { applyLegacyEnv } from "@token-disrespector/core";

// Honor pre-rename CTXROOM_* environment variables for this process.
applyLegacyEnv();

// ---------------------------------------------------------------------------
// mock upstream: records every raw request
// ---------------------------------------------------------------------------
interface Captured {
  method: string;
  path: string;
  rawBody: Buffer;
}

interface MockUpstream {
  server: Server;
  port: number;
  captured: Captured[];
  close(): Promise<void>;
}

function startMockUpstream(options: { sseDelayMs?: number } = {}): Promise<MockUpstream> {
  const captured: Captured[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks);
      const path = req.url ?? "/";
      captured.push({ method: req.method ?? "", path, rawBody });

      let parsed: Record<string, unknown> | null = null;
      try {
        parsed = JSON.parse(rawBody.toString("utf8")) as Record<string, unknown>;
      } catch {
        /* not JSON */
      }
      const isStream = parsed?.stream === true || path.includes("streamGenerateContent");
      const isAnthropic = path.includes("/v1/messages") || path.endsWith("/messages");

      if (isStream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        if (isAnthropic) {
          res.write(
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "mock-1", usage: { input_tokens: 40, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n\n`
          );
          res.write(
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })}\n\n`
          );
          setTimeout(() => {
            res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 5 } })}\n\n`);
            res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`);
            res.end();
          }, options.sseDelayMs ?? 0);
        } else {
          res.write(`data: ${JSON.stringify({ id: "mock-1", object: "chat.completion.chunk", model: "mock-model", choices: [{ index: 0, delta: { content: "hi" } }] })}\n\n`);
          setTimeout(() => {
            res.write(
              `data: ${JSON.stringify({ id: "mock-1", object: "chat.completion.chunk", model: "mock-model", choices: [], usage: { prompt_tokens: 120, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } } })}\n\n`
            );
            res.write(`data: [DONE]\n\n`);
            res.end();
          }, options.sseDelayMs ?? 0);
        }
        return;
      }

      // Non-streaming JSON.
      if (isAnthropic) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock-1",
            type: "message",
            role: "assistant",
            model: "mock-model",
            content: [{ type: "text", text: "ok" }],
            stop_reason: "end_turn",
            usage: { input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
          })
        );
      } else if (path.includes("generateContent")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
            usageMetadata: { promptTokenCount: 100, cachedContentTokenCount: 0, candidatesTokenCount: 5, thoughtsTokenCount: 0 },
          })
        );
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock-1",
            object: "chat.completion",
            model: "mock-model",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0 } },
          })
        );
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const a = server.address();
      const port = a && typeof a === "object" ? a.port : 0;
      resolve({ server, port, captured, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

// ---------------------------------------------------------------------------

interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
const checks: Check[] = [];
function check(name: string, ok: boolean, detail = ""): void {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function contentOf(body: Buffer, index: number): string {
  const parsed = JSON.parse(body.toString("utf8")) as { messages: EngineMessage[] };
  const c = parsed.messages[index]?.content;
  return typeof c === "string" ? c : JSON.stringify(c);
}

/** First hash12 captured by a tds marker regex in a forwarded body, else null. */
function markerOf(body: Buffer, re: RegExp): string | null {
  const m = re.exec(body.toString("utf8"));
  return m ? m[1] : null;
}

function postJson(url: string, body: unknown): Promise<{ status: number; text: string }> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer e2e-token" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, text: await r.text() }));
}

/**
 * POST and consume the response as a live stream, reporting when the first
 * chunk arrived (proves the proxy streams SSE without buffering).
 */
async function postStream(url: string, body: unknown): Promise<{ status: number; firstChunkAtMs: number; endAtMs: number; text: string }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const reader = res.body?.getReader();
  const parts: string[] = [];
  let firstChunkAtMs = 0;
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!firstChunkAtMs) firstChunkAtMs = Date.now();
      parts.push(new TextDecoder().decode(value));
    }
  }
  if (!firstChunkAtMs) firstChunkAtMs = Date.now();
  return { status: res.status, firstChunkAtMs, endAtMs: Date.now(), text: parts.join("") };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Count JSONL rows under a stats dir (the proxy appends rows asynchronously). */
async function countStatsRows(dir: string): Promise<number> {
  const { readdir, readFile } = await import("node:fs/promises");
  const files = await readdir(dir).catch(() => [] as string[]);
  let rows = 0;
  for (const f of files) {
    rows += (await readFile(join(dir, f), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  }
  return rows;
}

/** Poll until at least `expected` rows are flushed (the proxy's appendFile is async). */
async function waitForStatsRows(dir: string, expected: number, timeoutMs = 2_000): Promise<number> {
  const start = Date.now();
  let rows = 0;
  while (Date.now() - start < timeoutMs) {
    rows = await countStatsRows(dir);
    if (rows >= expected) return rows;
    await sleep(20);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Anthropic / Gemini wire bodies
// ---------------------------------------------------------------------------

const IMG_B64 = "A".repeat(20_000); // ~15 KiB of null bytes, base64-decoded on the CCR side
const LONG_CONTENT = "lorem ipsum dolor sit amet consectetur adipiscing elit. ".repeat(40); // ~2.3k chars

interface AnthropicBlock {
  type: string;
  [k: string]: unknown;
}
function anthropicBody(messages: { role: string; content: AnthropicBlock[] }[], tools: unknown[] = []): Record<string, unknown> {
  return { model: "claude-sonnet-4-6", max_tokens: 256, system: "You are a coding agent.", tools, messages };
}
function geminiBody(contents: { role: string; parts: unknown[] }[]): Record<string, unknown> {
  return { contents, systemInstruction: { parts: [{ text: "You are a coding agent." }] } };
}

async function main(): Promise<number> {
  const home = mkdtempSync(join(tmpdir(), "tds-e2e-"));
  const session = JSON.parse(
    readFileSync(fileURLToPath(new URL("../benchmarks/corpus/session.json", import.meta.url)), "utf8")
  ) as { messages: EngineMessage[] };

  return (await run({ home, session: session.messages })).code;
}

async function run(args: { home: string; session: EngineMessage[] }): Promise<{ code: number }> {
  const { home, session } = args;
  const upstream = await startMockUpstream({ sseDelayMs: 400 });
  const proxy = await startProxy({
    port: 0,
    env: {},
    upstreamBase: `http://127.0.0.1:${upstream.port}`,
    config: {
      ccr: { enabled: true, dir: join(home, "cache") },
      budget: { enabled: true, tokenBudget: 5_000 },
    },
    stats: new StatsWriter(join(home, "stats"), home),
  });

  try {
    const clientUrl = (path: string) => `http://127.0.0.1:${proxy.port}${path}`;
    const client = async (messages: EngineMessage[]) =>
      fetch(clientUrl("/chat/completions"), {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer e2e-token" },
        body: JSON.stringify({ model: "mock-model", messages }),
      });

    const originalJson = session[3].content as string; // the big JSON tool result

    // ---- /health
    console.log("/health");
    const health = await fetch(clientUrl("/health"));
    const healthBody = (await health.json()) as { ok: boolean; version: string; name: string };
    check("/health: ok + version", health.status === 200 && healthBody.ok === true && healthBody.version === "2.0.1" && healthBody.name === "tds-proxy", `v${healthBody.version}`);

    // ---- request 1: system + user + assistant + big JSON tool result
    console.log("request 1: tool result arrives (live zone)");
    await (await client(session.slice(0, 4))).text(); // drain the response body (keeps the upstream keep-alive socket clean)
    const r1Body = upstream.captured[0].rawBody;
    const r1Json = contentOf(r1Body, 3);
    check("R1: big JSON tool result compressed at birth", r1Json.includes("[tds:compressed") && r1Json.length < originalJson.length, `${originalJson.length} → ${r1Json.length} chars`);
    check("R1: system prompt untouched (I1)", contentOf(r1Body, 0) === session[0].content);
    check("R1: small user turn untouched (I4)", contentOf(r1Body, 1) === session[1].content);

    // ---- request 2: the CLIENT resends the ORIGINALS + one new assistant turn
    console.log("request 2: client resends originals (its own copy has the original tool output)");
    const clientR2Messages = [...session.slice(0, 5)];
    const r2ClientSentOriginal = (clientR2Messages[3].content as string) === originalJson;
    const r2 = await client(clientR2Messages);
    if (r2.status !== 200) throw new Error(`request 2 returned ${r2.status}`);
    await r2.text();
    const r2Body = upstream.captured[1].rawBody;
    const r2Json = contentOf(r2Body, 3);

    // THE KV-CACHE-STABILITY PROOF
    check("R2: client actually sent the original bytes to the proxy", r2ClientSentOriginal);
    check(
      "R2: upstream receives the SAME replacement bytes as request 1 (KV-cache stable)",
      r2Json === r1Json,
      `${r1Json.length} chars re-forwarded, byte-identical`
    );
    check("R2: re-forwarded bytes differ from the original (it is the compressed form)", r2Json !== originalJson);

    // ---- request 3: full session under the token budget
    console.log("request 3: full session under the token budget");
    await (await client(session.slice(0, 8))).text(); // drain the response body
    const r3Body = upstream.captured[2].rawBody;
    const r3Json = contentOf(r3Body, 3);
    const r3Logs = contentOf(r3Body, 5);
    const r3Search = contentOf(r3Body, 7);
    const originalLogs = session[5].content as string;
    const originalSearch = session[7].content as string;

    check("R3: the request-1 compressed message stays byte-identical (frozen under budget)", r3Json === r1Json);
    check("R3: newly-arrived log tool result compressed", r3Logs.includes("[tds:compressed") && r3Logs.length < originalLogs.length, `${originalLogs.length} → ${r3Logs.length} chars`);
    check("R3: newly-arrived search tool result compressed", r3Search.includes("[tds:compressed") && r3Search.length < originalSearch.length, `${originalSearch.length} → ${r3Search.length} chars`);

    // ---- CCR retrieval (I9) against the real cache dir — kind "text"
    const marker = /\[tds:compressed ([0-9a-f]{12})/.exec(r1Json);
    const store = new CcrStore({ dir: join(home, "cache") });
    const retrieved = marker ? await store.retrieve(marker[1], { maxChars: 1_000_000 }) : null;
    check("CCR: text retrieve returns the exact original bytes (I9)", retrieved?.kind === "text" && retrieved?.text === originalJson && retrieved?.truncated === false, `${originalJson.length} chars round-trip`);

    // ---- OpenAI SSE: zero-buffering + usage telemetry
    console.log("request 4: OpenAI SSE stream (zero-buffering)");
    const sseRes = await postStream(clientUrl("/chat/completions"), { model: "mock-model", stream: true, stream_options: { include_usage: true }, messages: session.slice(0, 2) });
    check("SSE: status 200", sseRes.status === 200);
    check("SSE: zero-buffering (first chunk before delayed tail)", sseRes.endAtMs - sseRes.firstChunkAtMs > 250, `${sseRes.endAtMs - sseRes.firstChunkAtMs}ms spread`);
    check("SSE: streamed content passed through", sseRes.text.includes("data:") && sseRes.text.includes("[DONE]"), `${sseRes.text.length} bytes`);

    // ---- Anthropic loopback
    console.log("request 5: Anthropic /v1/messages loopback");
    const anthropicRes = await postJson(clientUrl("/v1/messages"), anthropicBody([
      { role: "user", content: [{ type: "text", text: "run the metrics query" }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_m", content: [{ type: "text", text: originalJson }] }] },
    ]));
    const aBody = upstream.captured[4].rawBody;
    const aRaw = aBody.toString("utf8");
    check("Anthropic: loopback status 200", anthropicRes.status === 200);
    check("Anthropic: big tool_result compressed", aRaw.includes("[tds:compressed") && aRaw.length < originalJson.length, `${aRaw.length} bytes forwarded`);

    // ---- Gemini loopback
    console.log("request 6: Gemini generateContent loopback");
    const geminiRes = await postJson(clientUrl("/v1beta/models/gemini-2.5-pro:generateContent"), geminiBody([
      { role: "user", parts: [{ text: "summarize the metrics" }] },
      { role: "model", parts: [{ functionResponse: { name: "bash", response: JSON.parse(originalJson) } }] },
    ]));
    const gBody = upstream.captured[5].rawBody;
    const gRaw = gBody.toString("utf8");
    check("Gemini: loopback status 200", geminiRes.status === 200);
    check("Gemini: big functionResponse compressed", gRaw.includes("[tds:compressed") && gRaw.length < originalJson.length, `${gRaw.length} bytes forwarded`);

    // ---- stats rows (one JSONL row per LLM request; /health writes none)
    const rows = await waitForStatsRows(join(home, "stats"), 6);
    check("stats: one JSONL row per LLM request", rows === 6, `${rows} rows`);

    await upstream.close();
    await proxy.close();

    // ---- local-compute ceiling rebase: image (Class 1) + tool args (Class 3)
    console.log("request 7-10: local-compute ceiling rebase (image + tool_args)");
    await runRebaseScene(home);
  } finally {
    await rm(home, { recursive: true, force: true }).catch(() => {});
  }

  console.log("");
  const failed = checks.filter((c) => !c.ok);
  console.log(failed.length === 0 ? `ALL ${checks.length} CHECKS PASSED` : `${failed.length}/${checks.length} CHECKS FAILED`);
  return { code: failed.length === 0 ? 0 : 1 };
}

/**
 * Drive a local-compute Anthropic session until a ceiling rebase evicts a stale
 * image (Class 1) and folds bulky tool-call args (Class 3). Both originals must
 * land atomically in the CCR and round-trip as kind="image" / kind="tool_args".
 */
async function runRebaseScene(home: string): Promise<void> {
  const upstream = await startMockUpstream();
  const ccrDir = join(home, "cache-local");
  const proxy = await startProxy({
    port: 0,
    env: {},
    upstreamBase: `http://127.0.0.1:${upstream.port}`,
    config: {
      profile: "local-compute",
      ccr: { enabled: true, dir: ccrDir },
      local: { maxActiveTokens: 300, idleRebaseSec: 0 },
      rebase: { minReclaimTokens: 0, imageMaxAgeTurns: 2, toolArgMaxAgeTurns: 3, obsMaxAgeTurns: 5 },
    },
    stats: new StatsWriter(join(home, "stats-local"), home),
  });

  try {
    const url = `http://127.0.0.1:${proxy.port}/v1/messages`;
    const write = {
      role: "assistant",
      content: [{ type: "tool_use", id: "call_w", name: "write", input: { file_path: "/tmp/a.ts", content: LONG_CONTENT } }],
    };
    const turn1 = [
      { role: "user", content: [{ type: "text", text: "attach the screenshot and write the file" }, { type: "image", source: { type: "base64", media_type: "image/png", data: IMG_B64 } }] },
      write,
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_w", content: [{ type: "text", text: "written" }] }] },
    ];
    let messages = turn1;

    const send = async (text: string): Promise<void> => {
      const res = await postJson(url, anthropicBody(messages));
      if (res.status !== 200) throw new Error(`anthropic turn returned ${res.status}`);
    };

    await send(""); // turn 1
    messages = [...turn1, { role: "user", content: [{ type: "text", text: "step 2" }] }];
    await send(""); // turn 2 (image age 1)
    messages = [...messages, { role: "user", content: [{ type: "text", text: "step 3" }] }];
    await send(""); // turn 3 (image age 2 → Class 1 evicts)
    messages = [...messages, { role: "user", content: [{ type: "text", text: "step 4" }] }];
    await send(""); // turn 4 (tool_call age 3 → Class 3 folds)

    // The rebase stubs must be visible in the forwarded (captured) bodies.
    const imgHash = upstream.captured.map((c) => markerOf(c.rawBody, /\[tds:img ([0-9a-f]{12})/)).find((h) => h !== null);
    const argsHash = upstream.captured.map((c) => markerOf(c.rawBody, /\[tds:args ([0-9a-f]{12})/)).find((h) => h !== null);
    check("rebase: stale image evicted to a [tds:img] stub", imgHash !== null, `hash ${imgHash ?? "?"}`);
    check("rebase: bulky tool-call args folded to a [tds:args] marker", argsHash !== null, `hash ${argsHash ?? "?"}`);

    const store = new CcrStore({ dir: ccrDir });
    if (imgHash) {
      const img = await store.retrieve(imgHash, { includeData: true });
      check("CCR: image retrieve is kind=image and byte-exact", img?.kind === "image" && img.imageBase64 === IMG_B64, `${img?.kind ?? "?"} ${img?.imageBase64?.length ?? 0} b64 chars`);
    }
    if (argsHash) {
      const args = await store.retrieve(argsHash, { maxChars: 1_000_000 });
      let content = "";
      try {
        const parsed = JSON.parse(args?.text ?? "") as { content?: string };
        content = typeof parsed.content === "string" ? parsed.content : "";
      } catch {
        /* not JSON */
      }
      check("CCR: tool_args retrieve is kind=tool_args with the original content", args?.kind === "tool_args" && content === LONG_CONTENT, `${args?.kind ?? "?"} ${content.length} chars`);
    }

    // Stats: 4 rows (one per turn). The hysteresis deep sweep now handles every
    // eviction class (stale image + bulky tool args) in ONE atomic ceiling
    // rebase (turn 2), and the ceiling cooldown keeps turns 3-4 quiet — so
    // exactly one rebased row, not two staggered single-class rebases.
    const statsDir = join(home, "stats-local");
    const rows = await waitForStatsRows(statsDir, 4);
    const { readdir, readFile } = await import("node:fs/promises");
    const files = await readdir(statsDir).catch(() => [] as string[]);
    let rebasedRows = 0;
    for (const f of files) {
      for (const line of (await readFile(join(statsDir, f), "utf8").catch(() => "")).split("\n").filter(Boolean)) {
        try {
          if ((JSON.parse(line) as { rebaseTriggered?: boolean }).rebaseTriggered === true) rebasedRows++;
        } catch {
          /* ignore */
        }
      }
    }
    check("stats: one JSONL row per rebase-scene turn", rows === 4, `${rows} rows`);
    check("stats: rebaseTriggered recorded on the single ceiling sweep", rebasedRows === 1, `${rebasedRows} rebased rows`);

    await upstream.close();
    await proxy.close();
  } finally {
    /* home is cleaned by the caller */
  }
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(String((e as Error)?.stack ?? e));
    process.exit(1);
  }
);
