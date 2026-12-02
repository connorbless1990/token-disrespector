/**
 * SearchCrusher — grep/ripgrep-style result dumps.
 *
 * Parses BOTH flat `path:line:content` output and grouped-by-file ripgrep
 * output (`path/to/file.ts` header followed by `12: match` rows), then emits a
 * compact **grouped-by-file** form: each file path appears once as a header,
 * followed by indented `line: snippet` rows, capped per file with an explicit
 * `... (+N more matches)` marker. Every `path` reference survives; files named
 * in the latest user turn (`ctx.referencedPaths`) are exempt from the per-file
 * cap entirely.
 */
import type { BlockCompressor, CompressContext } from "../types.ts";

const MATCH_RE = /^(\S+?):(\d{1,7})(?::|\t)(.*)$/; // path:line:content / path:line\tcontent
const GROUP_MATCH_RE = /^(\d{1,7})[-:]\s?(.*)$/; // grouped row: "12: content" / "12-content"
const MAX_MATCH_CONTENT = 120;
const MAX_MATCHES_PER_FILE = 15;
const MIN_MATCHES = 10;

interface Match {
  path: string;
  line: number;
  content: string;
  referenced: boolean;
}

/** A grouped-by-file header looks like a path (slash or extension), not a match. */
function isGroupHeader(line: string): boolean {
  const t = line.trim();
  if (t.length === 0 || t.length > 400) return false;
  if (/^\d{1,7}[-:]/.test(t)) return false; // a match row, not a header
  if (MATCH_RE.test(line)) return false;
  return /[\\/]/.test(t) || /^[A-Za-z0-9_.$@+-]+\.[A-Za-z0-9]{1,8}$/.test(t);
}

export class SearchCrusher implements BlockCompressor {
  readonly name = "search-crusher";

  compress(text: string, ctx: CompressContext): string | null {
    const lines = text.split(/\r?\n/);
    const matches: Match[] = [];
    let nonMatchLines = 0;
    let currentFile: string | null = null;

    for (const l of lines) {
      const flat = MATCH_RE.exec(l);
      if (flat) {
        const referenced = ctx.referencedPaths.some((p) => p && flat[1].includes(p));
        matches.push({ path: flat[1], line: Number(flat[2]), content: flat[3] ?? "", referenced });
        continue;
      }
      const t = l.trim();
      if (t.length === 0) continue;
      if (currentFile === null && isGroupHeader(l)) {
        currentFile = l.trim();
        continue;
      }
      const grouped = currentFile !== null ? GROUP_MATCH_RE.exec(t) : null;
      if (grouped) {
        const referenced = ctx.referencedPaths.some((p) => p && currentFile!.includes(p));
        matches.push({ path: currentFile!, line: Number(grouped[1]), content: grouped[2] ?? "", referenced });
        continue;
      }
      if (currentFile !== null && isGroupHeader(l)) {
        currentFile = l.trim();
        continue;
      }
      nonMatchLines++;
    }

    // Must be predominantly match lines to qualify.
    if (matches.length < MIN_MATCHES || nonMatchLines > matches.length * 0.25) return null;

    const byFile = new Map<string, Match[]>();
    for (const m of matches) {
      const arr = byFile.get(m.path);
      if (arr) arr.push(m);
      else byFile.set(m.path, [m]);
    }
    // Deterministic order: original file first-appearance order.
    const files: string[] = [];
    for (const m of matches) if (!files.includes(m.path)) files.push(m.path);

    const out: string[] = [];
    let droppedTotal = 0;
    for (const file of files) {
      const ms = byFile.get(file)!;
      // Dedupe identical content within a file (common: same import line hit many places).
      const seen = new Set<string>();
      const unique = ms.filter((m) => {
        const k = m.content.trim();
        if (!k) return true;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      const dups = ms.length - unique.length;

      const keep: Match[] = [];
      for (const m of unique) {
        if (m.referenced || keep.length < MAX_MATCHES_PER_FILE) keep.push(m);
        else droppedTotal++;
      }

      out.push(file); // header once
      for (const m of keep) {
        const c = m.content.length > MAX_MATCH_CONTENT ? m.content.slice(0, MAX_MATCH_CONTENT) + "…" : m.content;
        out.push(`  ${m.line}: ${c}`);
      }
      const extras = dups + Math.max(0, unique.length - keep.length);
      if (extras > 0) out.push(`  ... (+${extras} more match(es) omitted)`);
    }

    let result = out.join("\n");
    if (droppedTotal > 0) {
      result += `\n[tds:kept all matches in ${files.filter((f) => byFile.get(f)!.some((m) => m.referenced)).length} referenced file(s); ${droppedTotal} match line(s) trimmed/dropped]`;
    }

    if (result.length >= text.length) return null;
    return result;
  }
}
