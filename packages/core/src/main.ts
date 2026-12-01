/**
 * Entry-point detection.
 *
 * A module that is both a program and an importable library needs to know
 * whether it was executed or imported. The obvious test — comparing
 * `import.meta.url` to `pathToFileURL(process.argv[1])` — is wrong for an
 * installed CLI: npm and npx launch a `bin` through a symlink in
 * `node_modules/.bin`, so `process.argv[1]` is the link path while
 * `import.meta.url` has already been resolved to the real file. The strings
 * never match, the guard is false, and the program exits 0 having done
 * nothing — which looks like a hang or a silent failure to the user.
 *
 * Resolving the link before comparing fixes it.
 */
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * @param moduleUrl pass the caller's `import.meta.url`
 * @param argv1 defaults to `process.argv[1]`
 */
export function isDirectEntry(
  moduleUrl: string,
  argv1: string | undefined = process.argv[1],
): boolean {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === fileURLToPath(moduleUrl);
  } catch {
    // argv[1] may not exist (deleted bin, odd embedding); treat as imported.
    return false;
  }
}
