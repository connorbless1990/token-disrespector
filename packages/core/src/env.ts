/**
 * Environment aliasing for the ctxroom → token-disrespector rename.
 *
 * The tool shipped as `ctxroom` and read `CTXROOM_*` variables. Those names are
 * now `TDS_*`, but an existing install (a shell profile, a launchd unit, a DSH
 * profile) still exports the old ones. Rather than break it, we map the legacy
 * names onto their successors and let the rest of the codebase read only the
 * new ones.
 *
 * A `TDS_*` value always wins, so setting the new name is an explicit override.
 */

const LEGACY_PREFIX = "CTXROOM_";
const CURRENT_PREFIX = "TDS_";

type EnvLike = Record<string, string | undefined>;

/** Return a copy of `env` with legacy names copied onto their current names. */
export function aliasLegacyEnv<E extends EnvLike>(env: E): E {
  const out: EnvLike = { ...env };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || !key.startsWith(LEGACY_PREFIX)) continue;
    const modern = CURRENT_PREFIX + key.slice(LEGACY_PREFIX.length);
    if (out[modern] === undefined) out[modern] = value;
  }
  return out as E;
}

/**
 * Apply the aliases to `process.env` in place. Entry points call this once,
 * before anything reads configuration; library code should use
 * `aliasLegacyEnv` instead of relying on it.
 */
export function applyLegacyEnv(): void {
  const aliased = aliasLegacyEnv(process.env);
  for (const [key, value] of Object.entries(aliased)) {
    if (value !== undefined && process.env[key] === undefined) process.env[key] = value;
  }
}
