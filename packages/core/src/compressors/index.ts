/**
 * Compressor registry and the ContentRouter.
 *
 * The router inspects a block (sampled, cheap) and returns an ordered list
 * of candidate compressors. The engine tries them in order and accepts the
 * first result that strictly shrinks the block; if none do, the block
 * passes through unchanged (fallback chain → passthrough, per the Headroom
 * contract).
 *
 * v2 keeps the five lean birth compressors: json, logs, diff, search, code.
 */
import type { BlockCompressor, ContentType } from "../types.ts";
import type { WrapperSpec } from "../unwrap.ts";
import { detectAnyWrapper } from "../unwrap.ts";
import { JsonCrusher } from "./json.ts";
import { LogCrusher } from "./logs.ts";
import { SearchCrusher } from "./search.ts";
import { DiffCrusher } from "./diff.ts";
import { CodeCompressor } from "./code.ts";

export { JsonCrusher, LogCrusher, SearchCrusher, DiffCrusher, CodeCompressor };

const SAMPLE_CHARS = 12_000;

const DIFF_HEADER_RE = /^(diff --git |--- |\+\+\+ |@@ |index [0-9a-f]{7,} )/;
const SEARCH_LINE_RE = new RegExp("^[^\\s:]{1,200}:\\d{1,7}(:|\\t)");
const LOG_LINE_RE = new RegExp(
  "^(\\s*)(\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(:\\d{2})?([.+-]\\d+)?Z?|\\[\\d{4}-\\d{2}-\\d{2}[^\\]]*\\]|(TRACE|DEBUG|INFO|WARN|ERROR|FATAL)\\b)",
  "i"
);
const CODE_KW_RE =
  /\b(function|def |class |interface |import |from .+ import|const |let |var |package |struct |impl |fn |public |private |export )\b/;

/** Grouped-by-file ripgrep: path headers + indented `N: snippet` match rows. */
function groupedSearchFraction(nonEmpty: string[]): number {
  if (nonEmpty.length < 10) return 0;
  let rows = 0;
  let headers = 0;
  for (const l of nonEmpty) {
    const t = l.trim();
    if (/^\d{1,7}:\s/.test(t)) {
      rows++;
      continue;
    }
    if (t.length > 0 && t.length <= 400 && !/^\d{1,7}[-:]/.test(t)) {
      if (/[\\/]/.test(t) || /^[A-Za-z0-9_.$@+-]+\.[A-Za-z0-9]{1,8}$/.test(t)) headers++;
    }
  }
  if (headers === 0 || rows < 10) return 0;
  return rows / nonEmpty.length;
}

export interface RouterResult {
  type: ContentType;
  /** Ordered candidates; the engine tries each until one shrinks. */
  candidates: BlockCompressor[];
  /** A detected tool-output wrapper; compressors run on `spec.inner`. */
  unwrap?: WrapperSpec;
}

export interface CompressorSet {
  json: BlockCompressor;
  logs: BlockCompressor;
  search: BlockCompressor;
  diff: BlockCompressor;
  code: BlockCompressor;
}

export class ContentRouter {
  public readonly compressors: CompressorSet;

  constructor(compressors: CompressorSet) {
    this.compressors = compressors;
  }

  static create(): ContentRouter {
    return new ContentRouter({
      json: new JsonCrusher(),
      logs: new LogCrusher(),
      search: new SearchCrusher(),
      diff: new DiffCrusher(),
      code: new CodeCompressor(),
    });
  }

  /**
   * Route one block. When the block is a wrapped tool output (leading path
   * header, trailing truncation notice, per-line prefixes) the *inner
   * document* is what gets routed; the wrapper spec rides along on the
   * result so the engine can re-attach it around the compressed body.
   */
  route(text: string): RouterResult {
    const unwrap = detectAnyWrapper(text);
    const doc = unwrap ? unwrap.inner : text;
    if (doc.length < 200) {
      return { type: "text", candidates: [], unwrap: unwrap ?? undefined };
    }
    const sample = doc.slice(0, SAMPLE_CHARS);
    const lines = sample.split("\n");
    const nonEmpty = lines.filter((l) => l.trim().length > 0);
    const frac = (re: RegExp) =>
      nonEmpty.length === 0 ? 0 : nonEmpty.filter((l) => re.test(l)).length / nonEmpty.length;

    const trimmed = sample.trimStart();
    const first = trimmed[0];
    const tag = (r: Omit<RouterResult, "unwrap">): RouterResult => ({ ...r, unwrap: unwrap ?? undefined });

    // 1. JSON (only if it actually parses — cheap at sample size). A wrapped
    //    block parses only after unwrapping, so this runs on the inner doc.
    if ((first === "{" || first === "[") && doc.length < 512 * 1024) {
      try {
        JSON.parse(doc);
        return tag({ type: "json", candidates: [this.compressors.json] });
      } catch {
        // not valid JSON; continue to other detectors
      }
    }

    // 2. Unified diff — `@@` hunks and `diff --git` headers are the signal.
    const gitHdr = nonEmpty.filter((l) => l.startsWith("diff --git ")).length;
    const aHdr = nonEmpty.filter((l) => /^--- a\//.test(l)).length;
    const bHdr = nonEmpty.filter((l) => /^\+\+\+ b\//.test(l)).length;
    const hunk = nonEmpty.filter((l) => l.startsWith("@@")).length;
    const diffish =
      (aHdr >= 1 && bHdr >= 1 && hunk >= 2) ||
      (gitHdr >= 2 && hunk >= 2 && (gitHdr + hunk) / nonEmpty.length > 0.05) ||
      frac(DIFF_HEADER_RE) > 0.3;
    if (diffish) {
      return tag({ type: "diff", candidates: [this.compressors.diff] });
    }

    // 3. Logs — checked BEFORE search: ISO-timestamped lines
    //    (`2026-09-21T10:00:01.123Z ...`) also match the search `path:line:`
    //    pattern, and a timestamp+level is the stronger signal.
    if (frac(LOG_LINE_RE) > 0.4) {
      return tag({ type: "log", candidates: [this.compressors.logs] });
    }

    // 4. Search results (file:line:content OR grouped-by-file ripgrep)
    if (frac(SEARCH_LINE_RE) > 0.6 || groupedSearchFraction(nonEmpty) > 0.5) {
      return tag({ type: "search", candidates: [this.compressors.search, this.compressors.logs] });
    }

    // 5. Code
    if (frac(CODE_KW_RE) > 0.04 && lines.some((l) => /^\s{2,}\S/.test(l))) {
      return tag({ type: "code", candidates: [this.compressors.code] });
    }

    // 6. Plain text / unrecognized — no compressor matches; passthrough.
    return tag({ type: "text", candidates: [] });
  }
}
