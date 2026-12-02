/**
 * The tds proxy: a loopback reverse proxy that compresses LLM request
 * bodies on the way out and passes everything else through unmodified.
 *
 * v2: a multi-protocol proxy — OpenAI (/chat/completions, /responses),
 * Anthropic (/v1/messages), and Gemini (generateContent / streamGenerateContent)
 * are decoded into a CanonicalRequest, passed through the two-phase lifecycle
 * engine, and encoded back. A zero-buffering SSE usage tee taps upstream
 * responses for usage telemetry (I12), feeds it back into the engine's closed
 * loop cache model, and enriches the local JSONL stats row.
 *
 * Safety (I5): any parse/engine/encode/tee error forwards the exact original
 * request bytes; inbound bodies > maxBodyBytes stream through unbuffered.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { Engine, resolveEngineConfig, aliasLegacyEnv, deriveSessionKey, resolveModelPricing, type EngineConfig, type PricingOverrides, type UsageTelemetry } from "@token-disrespector/core";
import type { TurnMeta } from "@token-disrespector/core";
import { selectRoute, type DecodeContext, type UsageTeeMeta } from "./adapters/index.ts";
import { resolveUpstreamBase, type UpstreamEnv } from "./upstream.ts";
import { StatsWriter, type RequestStats } from "./stats.ts";
import { ToolRegistry, DEFAULT_HOT_TOOLS, isDeferToolsOn, parseHotTools } from "./tool-registry.ts";

export const PROXY_VERSION = "1.0.1";

/** Nominal blended input-token price used for ESTIMATED dollar accounting. */
export const ESTIMATED_USD_PER_INPUT_TOKEN = 3e-6; // ~$3 / 1M input tokens

/** Per-provider input-token pricing for honest dollar accounting. */
export interface ProviderPricing {
  /** Uncached input price, USD/token. */
  pricePerToken: number;
  /** Cached-read price as a fraction of uncached (`c`). */
  cacheReadRatio: number;
  /** Cache-write price as a fraction of uncached (`w`). */
  cacheWriteRatio: number;
  /** Long-context price-cliff threshold (tokens), when the model has one. */
  longContextTokens?: number;
  /** Billing multiplier above `longContextTokens` (e.g. 2x or 5x). */
  longContextMult?: number;
}

/**
 * Live per-model pricing from the unified verified rate card. Returns
 * `resolveModelPricing` directly so proxy dollar accounting and the engine's
 * Eq. 2 gate share one source of truth.
 */
export function estimateProviderPricing(provider: string, model: string, overrides: PricingOverrides = {}): ProviderPricing {
  return resolveModelPricing(provider, model, overrides);
}

export interface ProxyOptions {
  /** Port. Default 8788. */
  port?: number;
  /** Bind host. Default 127.0.0.1 — loopback-only: content never leaves the machine. */
  host?: string;
  /** Upstream base URL. Default: resolved from env (see upstream.ts). */
  upstreamBase?: string;
  /** Environment used for upstream resolution + engine config. Default process.env. */
  env?: UpstreamEnv;
  /** Engine config overrides (ccr/budget/profile/…). */
  config?: Partial<EngineConfig>;
  /** Injected engine (tests use a temp CCR dir). One engine per proxy. */
  engine?: Engine;
  /** Injected stats writer (tests use a temp dir). */
  stats?: StatsWriter;
  /** Max request body size buffered for compression. Default 32 MiB; larger bodies pass through. */
  maxBodyBytes?: number;
  /** Optional upstream usage-telemetry sink (fires alongside the closed loop). */
  onUsage?: (usage: UsageTelemetry) => void;
  /** Enable the opt-in deferred tool registry (v2.1). Default: `TDS_DEFER_TOOLS`. */
  deferTools?: boolean;
  /** Hot-tool allowlist override (v2.1). Default: `TDS_HOT_TOOLS` or built-in. */
  hotTools?: readonly string[];
  /** Injected tool registry (tests use this to drive activation directly). */
  toolRegistry?: ToolRegistry;
}

export interface RunningProxy {
  port: number;
  host: string;
  upstreamBase: string;
  engine: Engine;
  stats: StatsWriter;
  deferTools: boolean;
  toolRegistry: ToolRegistry;
  close(): Promise<void>;
}

/** Request headers that must not be re-sent verbatim (undici recomputes them). */
const CLIENT_HEADERS = new Set(["host", "content-length", "connection", "expect"]);
/** Response headers that must not be re-sent (the body stream is re-framed by node:http). */
const RESPONSE_HEADERS = new Set(["transfer-encoding", "connection", "content-encoding", "content-length"]);

export async function startProxy(options: ProxyOptions = {}): Promise<RunningProxy> {
  const env = options.env ?? process.env;
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8788;
  const upstreamBase = options.upstreamBase ?? resolveUpstreamBase(env);
  const engine = options.engine ?? new Engine(resolveEngineConfig(options.config ?? {}, env));
  const stats = options.stats ?? new StatsWriter(undefined, env.TDS_HOME);
  const maxBodyBytes = options.maxBodyBytes ?? 32 * 1024 * 1024;
  const userOnUsage = options.onUsage ?? (() => {});
  const aliasedEnv = aliasLegacyEnv(env);
  const hotTools = options.hotTools ?? parseHotTools(aliasedEnv) ?? DEFAULT_HOT_TOOLS;
  const toolRegistry = options.toolRegistry ?? new ToolRegistry({ deferTools: options.deferTools ?? isDeferToolsOn(aliasedEnv), hotTools });
  // When a ToolRegistry is injected, its own `deferTools` is authoritative
  // (so /health and /_tds/activate-tools agree with the registry's behavior).
  const deferTools = toolRegistry.deferTools;

  const server = createServer(async (req, res) => {
    try {
      await handle(req, res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
      }
      res.end(JSON.stringify({ error: { message: `tds proxy error: ${String(e)}` } }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    const url = new URL(req.url ?? "/", `http://${host}:${port}`);
    let project = "default";
    let path = url.pathname;

    // /p/<project>/<rest> — project attribution rides the path. Strip the
    // first segment; the rest is what the upstream expects to see.
    const pMatch = /^\/p\/([^/]+)(\/.*)?$/.exec(path);
    if (pMatch) {
      project = decodeURIComponent(pMatch[1]);
      path = pMatch[2] ?? "/";
    }

    if (req.method === "GET" && path === "/health") {
      const models: Record<string, unknown> = {};
      for (const [key, m] of engine.modelStates.entries()) {
        models[key] = {
          profile: m.profile,
          learnedTtlSec: m.learnedTtlSec === Infinity ? null : m.learnedTtlSec,
          emaCacheHitRate: m.emaCacheHitRate,
          emaTtftMs: m.emaTtftMs,
          observations: m.observations,
        };
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "tds-proxy",
          version: PROXY_VERSION,
          ok: true,
          upstreamBase,
          profileConfig: engine.config.profile,
          ccr: { enabled: engine.config.ccr.enabled, dir: engine.config.ccr.dir },
          deferTools,
          sessions: engine.sessionsCount,
          rebasesTotal: engine.rebasesTotal,
          models,
        })
      );
      return;
    }

    // v2.1 control endpoint — activate deferred tools for a session. Only
    // exposed when `deferTools` is active; otherwise a hard 404.
    if (req.method === "POST" && path === "/_tds/activate-tools") {
      if (!deferTools) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "defer-tools is disabled" } }));
        return;
      }
      if (!isLoopbackAddress(req.socket.remoteAddress)) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "loopback only" } }));
        return;
      }
      try {
        const raw = await readBody(req, 1024 * 1024);
        const payload = raw.kind === "buffer" ? (JSON.parse(raw.buf.toString("utf8")) as Record<string, unknown>) : {};
        const names = Array.isArray(payload.names) ? payload.names.filter((n): n is string => typeof n === "string") : [];
        const sessionKey = typeof payload.sessionKey === "string" ? payload.sessionKey : undefined;
        const activated = sessionKey ? toolRegistry.activate(sessionKey, names) : toolRegistry.activateAll(names);
        const schemas = toolRegistry.lookupSchemas(names);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, activated, schemas }));
      } catch (e) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: String(e) }));
      }
      return;
    }

    const inbound = await readBody(req, maxBodyBytes);
    const body = inbound.kind === "buffer" ? inbound.buf : null;
    const search = url.search;

    // --- Adapter dispatch + compression (only matched LLM routes)
    const route = req.method === "POST" ? selectRoute(req.method, path) : null;
    let forwardBody: Buffer | null = body;
    let statsRow: RequestStats | null = null;
    let adapter = route?.adapter ?? null;
    let teeMeta: UsageTeeMeta | null = null;
    let turnMeta: TurnMeta | null = null;
    let birthSavedTokens = 0;

    // A body over maxBodyBytes is not parsed at all — it streams through
    // verbatim (I5). Otherwise parse + decode + process + encode.
    if (route && body !== null && body.length > 0) {
      try {
        const parsed = JSON.parse(body.toString("utf8")) as Record<string, unknown>;
        const ctx: DecodeContext = {
          path,
          upstreamHost: upstreamHostOf(upstreamBase),
          match: route.match,
          receivedAtMs: started,
        };
        const decoded = route.adapter.decode(parsed, ctx);
        if (decoded) {
          // v2.1 deferred tool registry: filter tools BEFORE the engine so the
          // engine sees the (smaller) outbound tool set for schema-valid arg
          // folding, and before encode so `toolsMutated` triggers a rebuild.
          const sessionKey = deriveSessionKey(decoded);
          const toolFilter = toolRegistry.filterTools(decoded, sessionKey, parsed);
          let toolsMutated = false;
          if (toolFilter.mutated) {
            decoded.tools = toolFilter.tools;
            toolsMutated = true;
          }
          const out = await engine.process(decoded);
          turnMeta = out.turnMeta;
          // Phase A (birth) savings on this turn only — fresh blocks that were
          // just compressed, as opposed to Phase B prefix evictions. Used to
          // price the counterfactual raw cost at `w` (write) vs `c` (read).
          birthSavedTokens = out.transforms.reduce((s, t) => s + Math.max(0, t.tokensBefore - t.tokensAfter), 0);
          // Zero-mutation fast path: forward the EXACT original Buffer (no
          // re-serialization) when the engine made no change — and honor the
          // adapter's own `changed` flag when it did mutate. Anthropic requests
          // additionally go through encode when the engine computed a cache
          // breakpoint index (cache_control placement is a mutation even when
          // no compression/rebase happened). Deferred-tool rewrites always
          // rebuild the wire `tools` array.
          const needsBreakpoints = decoded.protocol === "anthropic-messages" && decoded.cacheBreakpointMessageIndex !== undefined;
          if (out.mutated || needsBreakpoints || toolsMutated) {
            const encoded = route.adapter.encode(decoded, parsed, { toolsMutated });
            forwardBody = encoded.changed ? Buffer.from(JSON.stringify(encoded.body), "utf8") : body;
          } else {
            forwardBody = body;
          }
          teeMeta = {
            provider: decoded.provider,
            model: decoded.model,
            protocol: decoded.protocol,
            estimatedInputTokens: out.tokensAfter,
            startedAtMs: started,
            contentType: "",
          };
          statsRow = {
            ts: new Date().toISOString(),
            project,
            model: decoded.model,
            path,
            tokensBefore: out.tokensBefore,
            tokensAfter: out.tokensAfter,
            tokensSaved: out.tokensSaved,
            transforms: out.transforms.map((t) => `${t.transform}:${t.type}`),
            ccrStored: out.ccrStored,
            ms: Date.now() - started,
            provider: decoded.provider,
            protocol: decoded.protocol,
            profile: out.profile,
            epochId: out.epochId,
            rebaseTriggered: out.rebaseTriggered,
            rebaseReason: out.rebaseReason,
            rebaseReclaimed: out.rebaseReclaimed,
            evictionCounts: out.evictionCounts as unknown as Record<string, number>,
            activeContextTokens: out.activeContextTokens,
          };
        }
      } catch {
        // I5: unparseable / failing body ⇒ forward the original bytes untouched.
      }
    }

    const defaultRow: RequestStats = {
      ts: new Date().toISOString(),
      project,
      model: "",
      path,
      tokensBefore: 0,
      tokensAfter: 0,
      tokensSaved: 0,
      transforms: [],
      ccrStored: 0,
      ms: Date.now() - started,
    };
    if (!statsRow) statsRow = defaultRow;

    // Closed-loop usage: feed the engine + enrich the stats row (I12).
    let usage: UsageTelemetry | null = null;
    let finalized = false;
    const writeRow = async (withUsage: boolean): Promise<void> => {
      if (finalized) return;
      finalized = true;
      const row = statsRow!;
      if (withUsage && usage) {
        row.usage = {
          inputTokens: usage.inputTokens,
          uncachedInputTokens: usage.uncachedInputTokens,
          cacheReadTokens: usage.cacheReadTokens,
          cacheWriteTokens: usage.cacheWriteTokens,
          outputTokens: usage.outputTokens,
          ttftMs: usage.ttftMs,
          latencyMs: usage.latencyMs,
        };
        row.ttftMs = usage.ttftMs;
        if (row.profile === "local-compute") {
          // Local compute has $0 marginal dollar cost.
          row.estimatedCostRawUsd = 0;
          row.estimatedCostBilledUsd = 0;
          row.cacheBustPenaltyUsd = 0;
          row.estNetUsdSaved = 0;
        } else {
          const pricing = estimateProviderPricing(row.provider ?? "unknown", row.model, engine.config.pricingOverrides);
          const p = pricing.pricePerToken;
          const c = pricing.cacheReadRatio;
          const w = pricing.cacheWriteRatio;

          // Long-context price cliff: above `longContextTokens` the provider
          // bills a 2x/5x multiplier. `actualMult` applies to what was actually
          // billed; `rawMult` applies to the counterfactual (no-compression)
          // estimate. When both are 1 the math is identical to the flat model.
          const actualMult = pricing.longContextTokens && usage.inputTokens > pricing.longContextTokens ? (pricing.longContextMult ?? 1) : 1;
          const rawInputEst = usage.inputTokens + row.tokensSaved;
          const rawMult = pricing.longContextTokens && rawInputEst > pricing.longContextTokens ? (pricing.longContextMult ?? 1) : 1;

          // Actual billed: real usage split by cache tier. Falls back to the
          // nominal uncached price only when the upstream reported no input
          // tokens at all.
          const baseActual = usage.inputTokens === 0
            ? row.tokensAfter * p
            : (usage.uncachedInputTokens * 1.0 + usage.cacheReadTokens * c + usage.cacheWriteTokens * w) * p;
          const actualBilled = baseActual * actualMult;
          row.estimatedCostBilledUsd = actualBilled;

          const coldTurn = usage.cacheReadTokens === 0;
          // A warm (Eq. 2) or context-cliff rebase busts cache the client
          // already paid for; cold-window / model-change / client-compaction
          // rebases carry no extra bust penalty.
          const warmBust = row.rebaseTriggered === true && (row.rebaseReason === "eq2-warm" || row.rebaseReason === "context-cliff");

          let baseRaw: number;
          if (warmBust) {
            // The re-prefilled surviving tokens are already inside baseActual
            // at `w`; without the rebase they would have stayed cached at `c`.
            const baseBust = (row.activeContextTokens ?? 0) * (w - c) * p;
            baseRaw = Math.max(0, baseActual - baseBust + row.tokensSaved * c * p);
            row.cacheBustPenaltyUsd = baseBust * actualMult;
          } else {
            row.cacheBustPenaltyUsd = 0;
            if (coldTurn) {
              // Cold turn: everything the client would have sent was uncached
              // (a cache write), including the tokens we removed.
              baseRaw = baseActual + row.tokensSaved * w * p;
            } else {
              // Warm turn: previously-saved prefix tokens would have been
              // cached reads (`c`); this turn's fresh birth savings would have
              // been uncached writes (`w`).
              baseRaw = baseActual + row.tokensSaved * c * p + birthSavedTokens * (w - c) * p;
            }
          }
          row.estimatedCostRawUsd = baseRaw * rawMult;
          row.estNetUsdSaved = row.estimatedCostRawUsd - row.estimatedCostBilledUsd;
        }
      }
      await stats.record(row);
    };

    const teeOnUsage = (u: UsageTelemetry): void => {
      usage = u;
      try {
        userOnUsage(u);
      } catch {
        /* user callback must never break the stream */
      }
      try {
        engine.observeUsage(u, turnMeta ?? undefined);
      } catch {
        /* closed-loop must never break the stream */
      }
    };

    // --- Forward to upstream
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      if (CLIENT_HEADERS.has(k)) continue;
      headers[k] = Array.isArray(v) ? v.join(", ") : v;
    }

    // Oversized inbound: stream the live PassThrough to upstream (I5).
    let streamBody: ReadableStream | undefined;
    if (inbound.kind === "oversized" && (req.method === "POST" || req.method === "PUT")) {
      streamBody = Readable.toWeb(inbound.pass) as ReadableStream;
    }

    const upstreamUrl = `${upstreamBase}${path === "/" ? "" : path}${search}`;
    const dispatchAt = Date.now();
    let upstream: Response;
    try {
      upstream = await fetch(upstreamUrl, {
        method: req.method ?? "GET",
        headers,
        body:
          req.method === "POST" || req.method === "PUT"
            ? streamBody ?? forwardBody ?? undefined
            : undefined,
        ...(streamBody ? { duplex: "half" } : {}),
        redirect: "manual",
      });
    } catch (e) {
      await writeRow(false);
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `upstream unreachable: ${String(e)}` } }));
      return;
    }

    res.statusCode = upstream.status;
    for (const [k, v] of upstream.headers) {
      if (RESPONSE_HEADERS.has(k)) continue; // node:http re-frames: chunked, decoded
      res.setHeader(k, v);
    }

    // Flush request-side metrics on early abort; full (usage-enriched) rows are
    // written after normal completion below (I12).
    let finishedNormally = false;
    res.on("finish", () => {
      finishedNormally = true;
    });
    res.on("close", () => {
      if (!finishedNormally) void writeRow(false);
    });

    if (upstream.body) {
      const contentType = upstream.headers.get("content-type") ?? "";
      let nodeStream = Readable.fromWeb(upstream.body as ReadableStream);
      // Attach an error listener to the RAW upstream stream BEFORE piping into
      // the tee, so upstream stream errors can never be unhandled (I5).
      nodeStream.on("error", () => {});
      // Attach the zero-buffering usage tee on LLM responses (SSE or JSON).
      if (adapter && teeMeta && (contentType.includes("text/event-stream") || contentType.includes("application/json"))) {
        const meta: UsageTeeMeta = { ...teeMeta, startedAtMs: dispatchAt, contentType };
        const tee = adapter.createUsageTee(meta, { onUsage: teeOnUsage });
        nodeStream = nodeStream.pipe(tee);
      }
      // SSE: send response headers immediately so the client does not wait for
      // the first data chunk before it can process the stream.
      if (contentType.includes("text/event-stream")) {
        res.flushHeaders();
      }
      await new Promise<void>((resolve) => {
        nodeStream.on("error", () => resolve());
        res.on("finish", resolve);
        res.on("close", resolve);
        nodeStream.pipe(res);
      });
    } else {
      res.end();
    }
    await writeRow(true);
  }

  const bound = server.address();
  const boundPort = bound && typeof bound === "object" ? bound.port : port;

  return {
    port: boundPort,
    host,
    upstreamBase,
    engine,
    stats,
    deferTools,
    toolRegistry,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((e) => (e ? reject(e) : resolve()));
        server.closeAllConnections?.();
      }),
  };
}

function upstreamHostOf(upstreamBase: string): string {
  try {
    return new URL(upstreamBase).host;
  } catch {
    return upstreamBase;
  }
}

/** True for the loopback socket addresses node:http can report. */
function isLoopbackAddress(addr: string | undefined): boolean {
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1" || addr === "::ffff:7f00:1";
}

/**
 * Read the request body up to `maxBytes`.
 *
 * A body LARGER than the limit is not an error (I5 — the proxy must never
 * fail a request because of its own size budget). The moment the running
 * size crosses the limit the reader switches to streaming mode and resolves
 * EARLY with a live PassThrough.
 */
export type InboundBody =
  | { kind: "buffer"; buf: Buffer }
  | { kind: "oversized"; pass: PassThrough };

function readBody(req: IncomingMessage, maxBytes: number): Promise<InboundBody> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let pass: PassThrough | null = null;
    req.on("data", (c: Buffer) => {
      if (pass) {
        if (!pass.write(c)) {
          req.pause();
          pass.once("drain", () => req.resume());
        }
        return;
      }
      size += c.length;
      if (size > maxBytes) {
        pass = new PassThrough();
        for (const ch of chunks) pass.write(ch);
        pass.write(c);
        resolve({ kind: "oversized", pass });
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (pass) pass.end();
      else resolve({ kind: "buffer", buf: Buffer.concat(chunks) });
    });
    req.on("error", reject);
  });
}
