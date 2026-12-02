/**
 * @token-disrespector/proxy — loopback multi-protocol compression proxy.
 *
 * Zero runtime dependencies (node:http + global fetch). Bind 127.0.0.1 only,
 * no telemetry: all stats are local JSONL under the tds home dir.
 */
export { startProxy, PROXY_VERSION, type ProxyOptions, type RunningProxy } from "./server.ts";
export { resolveUpstreamBase, DEFAULT_UPSTREAM, BUSINESS_UPSTREAM, isLocalHost, type UpstreamEnv } from "./upstream.ts";
export {
  StatsWriter,
  type RequestStats,
  type StatsAgg,
  type StatsSummary,
} from "./stats.ts";
export {
  ToolRegistry,
  DEFAULT_HOT_TOOLS,
  DEFER_TOOLS_META_NAME,
  isDeferToolsOn,
  parseHotTools,
  type EnvLike,
  type ToolRegistryOptions,
  type ToolFilterResult,
} from "./tool-registry.ts";
export * from "./adapters/index.ts";
