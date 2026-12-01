/**
 * The tds proxy: a loopback reverse proxy that compresses LLM request
 * bodies on the way out and passes everything else through unmodified.
 *
 * v2 (Milestone 1): a multi-protocol proxy — OpenAI (/chat/completions,
 * /responses), Anthropic (/v1/messages), and Gemini (generateContent /
 * streamGenerateContent) are decoded into a CanonicalRequest, passed through
 * the birth-only engine, and encoded back. A zero-buffering SSE usage tee
 * taps upstream responses for usage telemetry without adding latency.
 *
 * Safety (I5): any parse/engine/encode/tee error forwards the exact original
 * request bytes; inbound bodies > maxBodyBytes stream through unbuffered.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { PassThrough, Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { Engine, resolveEngineConfig, type EngineConfig } from "@token-disrespector/core";
import type { UsageTelemetry } from "@token-disrespector/core";
import { selectRoute, type DecodeContext, type UsageTeeMeta } from "./adapters/index.ts";
import { resolveUpstreamBase, type UpstreamEnv } from "./upstream.ts";
import { StatsWriter, type RequestStats } from "./stats.ts";

export const PROXY_VERSION = "1.0.1";

export interface ProxyOptions {
  /** Port. Default 8788. */
  port?: number;
  /** Bind host. Default 127.0.0.1 — loopback-only: content never leaves the machine. */
  host?: string;
  /** Upstream base URL. Default: resolved from env (see upstream.ts). */
  upstreamBase?: string;
  /** Environment used for upstream resolution + engine config. Default process.env. */
  env?: UpstreamEnv;
  /** Engine config overrides (ccr/budget/…). */
  config?: Partial<EngineConfig>;
  /** Injected engine (tests use a temp CCR dir). One engine per proxy. */
  engine?: Engine;
  /** Injected stats writer (tests use a temp dir). */
  stats?: StatsWriter;
  /** Max request body size buffered for compression. Default 32 MiB; larger bodies pass through. */
  maxBodyBytes?: number;
  /** Optional upstream usage-telemetry sink (Milestone 2 feeds the cache model). */
  onUsage?: (usage: UsageTelemetry) => void;
}

export interface RunningProxy {
  port: number;
  host: string;
  upstreamBase: string;
  engine: Engine;
  stats: StatsWriter;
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
  const onUsage = options.onUsage ?? (() => {});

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
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          name: "tds-proxy",
          version: PROXY_VERSION,
          ok: true,
          upstreamBase,
          profileConfig: "auto",
          ccr: { enabled: engine.config.ccr.enabled, dir: engine.config.ccr.dir },
          budget: engine.config.budget.enabled,
          sessions: 0,
        })
      );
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
          const out = await engine.process(decoded);
          // Zero-mutation fast path: forward the EXACT original Buffer (no
          // re-serialization) when the engine made no change — and honor the
          // adapter's own `changed` flag when it did mutate.
          if (out.mutated) {
            const encoded = route.adapter.encode(decoded, parsed);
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
          };
        }
      } catch {
        // I5: unparseable / failing body ⇒ forward the original bytes untouched.
      }
    }

    // Record stats BEFORE forwarding so the row is on disk by the time the
    // client sees any response bytes (loopback append; sub-millisecond).
    await stats.record(
      statsRow ?? {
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
      }
    );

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
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `upstream unreachable: ${String(e)}` } }));
      return;
    }

    res.statusCode = upstream.status;
    for (const [k, v] of upstream.headers) {
      if (RESPONSE_HEADERS.has(k)) continue; // node:http re-frames: chunked, decoded
      res.setHeader(k, v);
    }

    if (upstream.body) {
      const contentType = upstream.headers.get("content-type") ?? "";
      let nodeStream = Readable.fromWeb(upstream.body as ReadableStream);
      // Attach an error listener to the RAW upstream stream BEFORE piping into
      // the tee, so upstream stream errors can never be unhandled (I5).
      nodeStream.on("error", () => {});
      // Attach the zero-buffering usage tee on LLM responses (SSE or JSON).
      if (adapter && teeMeta && (contentType.includes("text/event-stream") || contentType.includes("application/json"))) {
        const meta: UsageTeeMeta = { ...teeMeta, startedAtMs: dispatchAt, contentType };
        const tee = adapter.createUsageTee(meta, { onUsage });
        nodeStream = nodeStream.pipe(tee);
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
  }

  const bound = server.address();
  const boundPort = bound && typeof bound === "object" ? bound.port : port;

  return {
    port: boundPort,
    host,
    upstreamBase,
    engine,
    stats,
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
