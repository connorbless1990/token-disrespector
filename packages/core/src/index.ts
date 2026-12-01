/**
 * @token-disrespector/core — local-first context compression engine.
 *
 * Zero runtime dependencies. Content-routed compression with reversible
 * retrieval (CCR) and a wire-neutral Canonical IR for the multi-protocol
 * proxy layer.
 */
export * from "./types.ts";
export * from "./ir.ts";
export * from "./estimate.ts";
export * from "./env.ts";
export * from "./main.ts";
export * from "./config.ts";
export * from "./ccr.ts";
export * from "./compress.ts";
export * from "./unwrap.ts";
export * from "./compressors/index.ts";
