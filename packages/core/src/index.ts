/**
 * @token-disrespector/core — local-first context compression engine.
 *
 * Zero runtime dependencies. Content-routed compression with reversible
 * retrieval (CCR v2), a wire-neutral Canonical IR, a two-phase lifecycle
 * engine with atomic multi-class rebase, and a closed-loop cache model with
 * three auto-profiles.
 */
export * from "./types.ts";
export * from "./ir.ts";
export * from "./estimate.ts";
export * from "./env.ts";
export * from "./main.ts";
export * from "./host.ts";
export * from "./config.ts";
export * from "./ccr.ts";
export * from "./unwrap.ts";
export * from "./compressors/index.ts";
export * from "./birth.ts";
export * from "./pricing.ts";
export * from "./cache-model.ts";
export * from "./lifecycle.ts";
export * from "./compress.ts";
