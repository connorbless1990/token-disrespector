/**
 * Adapter registry + route dispatch.
 *
 * `selectAdapter(method, path)` returns the first adapter whose `match`
 * accepts the request, or null for non-matching routes (byte-transparent
 * passthrough upstream).
 */
import type { ProtocolAdapter, RouteMatch } from "./types.ts";
import { openaiAdapter } from "./openai.ts";
import { anthropicAdapter } from "./anthropic.ts";
import { geminiAdapter } from "./gemini.ts";

export { openaiAdapter } from "./openai.ts";
export { anthropicAdapter } from "./anthropic.ts";
export { geminiAdapter } from "./gemini.ts";
export { detectProvider } from "./openai.ts";
export { createUsageTee } from "./sse-usage.ts";
export * from "./types.ts";

export const ADAPTERS: readonly ProtocolAdapter[] = [
  openaiAdapter,
  anthropicAdapter,
  geminiAdapter,
];

export function selectAdapter(method: string, path: string): ProtocolAdapter | null {
  for (const adapter of ADAPTERS) {
    if (adapter.match(method, path)) return adapter;
  }
  return null;
}

export function selectRoute(method: string, path: string): { adapter: ProtocolAdapter; match: RouteMatch } | null {
  for (const adapter of ADAPTERS) {
    const match = adapter.match(method, path);
    if (match) return { adapter, match };
  }
  return null;
}
