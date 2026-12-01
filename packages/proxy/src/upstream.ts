/**
 * Upstream base-URL resolution and local-host detection.
 *
 * Generic override first, then the Copilot-specific aliases, preserving
 * backward compatibility (`CTXROOM_*` → `TDS_*` aliasing applies first).
 *
 * Order (first set wins):
 *   TDS_UPSTREAM_URL               generic override (v2 — any provider)
 *   TDS_COPILOT_API_URL            Copilot-specific override (legacy)
 *   GITHUB_COPILOT_ENTERPRISE_URL      full GHE API URL
 *   GITHUB_COPILOT_ENTERPRISE_DOMAIN   GHE domain → https://api.<domain>
 *   GITHUB_COPILOT_ACCOUNT=enterprise → business cloud
 *   default                            github.com cloud
 */
import { aliasLegacyEnv } from "@token-disrespector/core";

export interface UpstreamEnv {
  [key: string]: string | undefined;
}

export const DEFAULT_UPSTREAM = "https://api.githubcopilot.com";
export const BUSINESS_UPSTREAM = "https://api.business.githubcopilot.com";

export function resolveUpstreamBase(env: UpstreamEnv = process.env): string {
  env = aliasLegacyEnv(env) as UpstreamEnv;

  const generic = env.TDS_UPSTREAM_URL;
  if (generic) return stripTrailingSlash(generic);

  const explicit = env.TDS_COPILOT_API_URL;
  if (explicit) return stripTrailingSlash(explicit);

  const gheUrl = env.GITHUB_COPILOT_ENTERPRISE_URL;
  if (gheUrl) return stripTrailingSlash(gheUrl);

  const gheDomain = env.GITHUB_COPILOT_ENTERPRISE_DOMAIN;
  if (gheDomain) return `https://api.${gheDomain.replace(/^https?:\/\//, "").replace(/\/+$/, "")}`;

  if ((env.GITHUB_COPILOT_ACCOUNT ?? "").toLowerCase() === "enterprise") {
    return BUSINESS_UPSTREAM;
  }
  return DEFAULT_UPSTREAM;
}

function stripTrailingSlash(u: string): string {
  return u.replace(/\/+$/, "");
}

/**
 * True when `host` is loopback, an RFC1918 LAN address, or a `.local` mDNS
 * name — the local-compute regime (vLLM, Ollama, llama.cpp, MLX).
 *
 * Handles full URLs, bare hostnames, `host:port`, bare IPv6 (`::1`), and
 * bracketed IPv6 (`[::1]`, `[::1]:8080`).
 */
export function isLocalHost(host: string): boolean {
  let h = (host ?? "").trim().toLowerCase();
  if (h === "") return false;
  // Strip protocol and any path/query.
  h = h.replace(/^https?:\/\//, "");
  const slash = h.indexOf("/");
  if (slash !== -1) h = h.slice(0, slash);
  if (h.startsWith("[")) {
    // Bracketed IPv6: [::1] or [::1]:8080.
    const close = h.indexOf("]");
    h = close !== -1 ? h.slice(1, close) : h.slice(1);
  } else {
    // Strip a :port suffix, but only when there is exactly one colon (a bare
    // IPv6 address has multiple colons and must be preserved verbatim).
    if ((h.match(/:/g) ?? []).length === 1) h = h.split(":")[0]!;
  }
  if (h === "localhost" || h === "::1" || h === "127.0.0.1" || h === "0.0.0.0" || h.endsWith(".local")) return true;
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  return false;
}
