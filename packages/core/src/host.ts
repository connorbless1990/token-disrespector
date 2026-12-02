/**
 * Host classification helpers shared across the tds packages.
 *
 * `isLocalHost` is the single source of truth for the local-compute regime
 * (vLLM, Ollama, llama.cpp, MLX on `localhost` / LAN). The proxy re-exports it
 * for its own adapter/upstream logic.
 */

/**
 * True when `host` is loopback, an RFC1918 LAN address, or a `.local` mDNS
 * name — the local-compute regime.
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
