/**
 * Tool-output wrapper detection (work package A1).
 *
 * Agent tooling does not always deliver a document as a bare document:
 *
 *   - a leading path header line
 *       /abs/path/file.json
 *       /abs/path/file.json:42        (a line or range hint)
 *       /abs/path/file.json:          (trailing-colon form)
 *       file.json (lines 1-700 of 3605)
 *   - a trailing truncation notice / pointer
 *       [Output truncated… Full output saved to /var/folders/…/copilot-tool-output-x.txt]
 *       (output truncated, 41234 chars, saved to /tmp/x.txt)
 *   - per-line "path:line:content" or "path:content" prefixes (cat -n style)
 *
 * Design rule: **compress the document, keep the wrapper honest, store the
 * whole original.** The router routes on the *inner document*; the engine
 * re-assembles the wrapper around the shrunk body; CCR stores the entire
 * original block, so retrieve() reconstructs every byte.
 *
 * Detection is conservative: a wrapper is accepted only when it is a thin
 * edge of the block (the inner document is ≥ ~90% of the bytes), so a file
 * whose *content* merely contains path-like or "truncated"-like lines is
 * never silently re-shaped.
 */

export type WrapperKind = "span" | "lines" | "dshts-read" | "dsh-grep" | "claude-numbered" | "codex-shell";

/** A normalized file path plus an optional line window, for lifecycle.ts. */
export interface LineRange {
  /** First line shown (1-based). */
  start?: number;
  /** Last line shown (1-based), when the footer reports one. */
  end?: number;
  /** Total lines in the file (when the footer reports one). */
  total?: number;
}

export interface WrapperSpec {
  kind: WrapperKind;
  /**
   * Text to emit *before* the compressed inner document. For "span": the
   * leading header line (as it appeared, including its trailing newline).
   * For "lines": the header line rendered from the detected path.
   */
  prefix: string;
  /** Text to emit *after* the compressed inner document (trailing notice). */
  suffix: string;
  /** [start, end) span of the inner document in the original (kind "span"). */
  innerStart: number;
  innerEnd: number;
  /** True when the wrapper says the tool cut the inner document. */
  truncated: boolean;
  /** The file path from the header / line prefix, when recognized. */
  path?: string;
  /** Normalized file path (absolute form preserved; used by lifecycle). */
  filePath?: string;
  /** Line window reported by the wrapper (used by lifecycle). */
  lineRange?: LineRange;
  /** Kind "lines": whether prefixes carried a line number (path:line:content). */
  numbered?: boolean;
  /** Kind "lines": the number of content lines in the original. */
  lineCount?: number;
  /** A short honest note for the replacement (kind "lines"). */
  note?: string;
  /** Kind "dshts-read": the original line numbers, for lossless renumbering. */
  lineNumbers?: number[];
  /** Kind "dshts-read": footer text between the numbered body and `</content>`. */
  bodyFooter?: string;
  /** The inner document ready for routing (span slice, or de-prefixed lines). */
  inner: string;
}

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

/** A path token: absolute (any segment depth), relative-with-slash, or a filename with an extension. */
const PATH_TOKEN = String.raw`(?:/[A-Za-z0-9_.$@+-]+(?:/[A-Za-z0-9_.$@+-]+)*|[A-Za-z0-9_.$@+-]+(?:/[A-Za-z0-9_.$@+-]+)+|[A-Za-z0-9_.$-]+\.[A-Za-z0-9]{1,8})`;

/**
 * A header line: a path token, optionally followed by a line/range hint or a
 * "lines N-M of T" annotation. Nothing else.
 */
const HEADER_RE = new RegExp(
  `^(${PATH_TOKEN})` +
    `(?:` +
    `:\\d{1,7}(?:-\\d{1,7})?` + // :42 or :42-700
    `|[\\s(][\\s(]?[A-Za-z0-9_.$@+/\\ -]*\\d[A-Za-z0-9_.$@+/\\ -]*[).]?` + // (lines 1-700 of 3605) etc.
    `|:` + // bare trailing colon ("path:" form)
    `)?$`
);

/** A trailing truncation / pointer notice line. */
function isNoticeLine(line: string): boolean {
  const t = line.trim();
  if (t.length === 0 || t.length > 400) return false;
  if (/copilot-tool-output/i.test(t)) return true;
  if (/\btruncat\w*\b/i.test(t) && /output|…|\.{3}|chars?|lines?|bytes?/i.test(t)) return true;
  if (/\b(full|complete|entire)\s+output\b/i.test(t)) return true;
  if (/\bsaved\s+(to|in)\s+\S/i.test(t)) return true;
  return false;
}

/** True when a path token looks like a path (has a slash or an extension). */
function isPathLike(token: string): boolean {
  if (token.includes("/")) return true;
  const dot = token.lastIndexOf(".");
  return dot > 0 && dot < token.length - 1 && /^[A-Za-z0-9_.$@-]+$/.test(token);
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

const MIN_INNER_FRACTION = 0.9;
const MAX_NOTICE_LINES = 40;

/**
 * Detect a tool-output wrapper. Returns null when the block does not look
 * wrapped (or the wrapper would swallow too much of the block).
 */
/** Start offset of line `i` in `text` (0 for the first line). */
function lineStart(text: string, lines: string[], i: number): number {
  if (i <= 0) return 0;
  let pos = 0;
  for (let k = 0; k < i; k++) pos += lines[k].length + 1;
  return pos;
}

export function detectWrapper(text: string): WrapperSpec | null {
  if (text.length < 200) return null;
  const lines = text.split("\n");
  if (lines.length < 2) return null;

  // --- trailing notice run (walk from the bottom up) -------------------------
  let end = text.length;
  let suffix = "";
  let sawNotice = false;
  {
    let pos = text.length;
    let seen = 0;
    for (let i = lines.length - 1; i >= 0; i--) {
      const t = lines[i].trim();
      if (t === "") {
        if (seen > 0) {
          pos = lineStart(text, lines, i); // trailing blanks ride the suffix
          continue;
        }
        break;
      }
      if (isNoticeLine(lines[i])) {
        pos = lineStart(text, lines, i);
        seen++;
        if (seen > MAX_NOTICE_LINES) break;
        continue;
      }
      break;
    }
    if (seen > 0) {
      // The separating newline belongs to the SUFFIX: compressor output may
      // not end in a newline, but the notice must never glue onto the last
      // content line. Inner ends just before the separator.
      const sep = pos > 0 ? pos - 1 : 0;
      end = sep;
      suffix = text.slice(sep);
      sawNotice = true;
    }
  }

  // --- leading header line -----------------------------------------------------
  let start = 0;
  let headerPath: string | undefined;
  let hasHeader = false;
  if (lines[0].trim() !== "" && text.length > Math.max(400, lines[0].length + 200)) {
    const hm = HEADER_RE.exec(lines[0].trim());
    if (hm && isPathLike(hm[1])) {
      const nl = text.indexOf("\n");
      if (nl !== -1) {
        start = nl + 1;
        hasHeader = true;
        headerPath = hm[1];
      }
    }
  }

  if (!hasHeader && !sawNotice) return null; // not wrapped at all

  const inner = text.slice(start, end);
  if (inner.length < text.length * MIN_INNER_FRACTION) return null; // wrapper too fat

  return {
    kind: "span",
    prefix: text.slice(0, start),
    suffix,
    innerStart: start,
    innerEnd: end,
    truncated: sawNotice,
    path: headerPath,
    filePath: headerPath,
    inner,
  };
}

// ---------------------------------------------------------------------------
// Per-line prefixes (cat -n / single-file "path:content")
// ---------------------------------------------------------------------------

const NUMBERED_PREFIX_RE = /^(\S+?):(\d{1,7}):(.*)$/;
const PLAIN_PREFIX_RE = /^(\S+?):(.+)$/;

/**
 * Detect per-line path prefixes (cat -n / single-file "path:content" form).
 * Requires the SAME path on ≥ 90% of non-blank lines (a ripgrep-style dump
 * has a different path per match — that is the search shape, not a wrapper).
 * Returns a spec whose `inner` is the de-prefixed document, ready for routing.
 */
export function detectLinePrefixes(text: string): WrapperSpec | null {
  if (text.length < 200) return null;
  const lines = text.split("\n");
  if (lines.length < 20) return null;
  const nonBlank = lines.filter((l) => l.trim().length > 0);
  if (nonBlank.length < 20) return null;

  // Pass 1: classify the dominant prefix form (numbered beats plain when both
  // occur, because a numbered match also satisfies the plain shape).
  let numberedHits = 0;
  let plainHits = 0;
  for (const l of nonBlank) {
    if (NUMBERED_PREFIX_RE.test(l)) numberedHits++;
    else if (PLAIN_PREFIX_RE.test(l)) plainHits++;
  }
  const numbered = numberedHits >= plainHits && numberedHits > 0;
  if (numberedHits + plainHits < nonBlank.length * 0.9) return null;

  // Pass 2: collect the path and de-prefix.
  const paths = new Map<string, number>();
  const deprefixed: string[] = [];
  let matched = 0;
  for (const l of lines) {
    if (l.trim() === "") {
      deprefixed.push(l);
      continue;
    }
    const m = (numbered ? NUMBERED_PREFIX_RE : PLAIN_PREFIX_RE).exec(l);
    if (!m) {
      deprefixed.push(l); // will fail the 90% rule
      continue;
    }
    const p = m[1];
    if (!isPathLike(p)) {
      deprefixed.push(l);
      continue;
    }
    paths.set(p, (paths.get(p) ?? 0) + 1);
    matched++;
    deprefixed.push(m[3] ?? m[2] ?? "");
  }

  if (matched < nonBlank.length * 0.9) return null; // not a single-file prefixing
  let dominant: string | null = null;
  let dominantCount = 0;
  for (const [p, c] of paths) {
    if (c > dominantCount) {
      dominant = p;
      dominantCount = c;
    }
  }
  if (!dominant || dominantCount < matched * 0.95) return null; // multi-file → search shape

  const inner = deprefixed.join("\n");
  if (inner.length < text.length * 0.5) return null; // the prefixes WERE the document

  // The engine emits: header line + compressed document + honest note. CCR
  // keeps the exact original (with prefixes), so retrieve is byte-exact.
  return {
    kind: "lines",
    prefix: `${dominant}\n`,
    suffix: "",
    innerStart: 0,
    innerEnd: 0,
    truncated: false,
    path: dominant,
    filePath: dominant,
    numbered,
    lineCount: lines.length,
    note: `[tds:stripped ${numbered ? "path:line:" : "path:"} prefixes (${lines.length} lines in the original); original is retrievable]`,
    inner,
  };
}

// ---------------------------------------------------------------------------
// DSH XML file-read wrapper (<path>/<type>/<content> with N: numbered body)
// ---------------------------------------------------------------------------

const DSH_PATH_RE = /^<path>([\s\S]*?)<\/path>/;
const DSH_TYPE_RE = /<type>([\s\S]*?)<\/type>/;
const NUMBERED_BODY_LINE_RE = /^\s*(\d{1,7}):\s?(.*)$/;
const SHOWING_LINES_RE = /\(Showing lines (\d+)-(\d+) of (\d+)/i;
const END_OF_FILE_RE = /\(End of file - total (\d+) lines\)/i;

/**
 * Detect a DeepSeek Harness `<path>…</path>\n<type>file</type>\n<content>…`
 * file read, with `N: ` numbered lines and optional `(Showing lines X-Y of
 * Z…)` / `(End of file - total N lines)` footers. `filePath` + `lineRange`
 * are extracted so `lifecycle.ts` can track the read. Lossless when the inner
 * document passes through unchanged (line numbers are re-attached exactly).
 */
export function detectDshRead(text: string): WrapperSpec | null {
  const pathM = DSH_PATH_RE.exec(text);
  if (!pathM) return null;
  const contentOpen = text.indexOf("<content>");
  const contentClose = contentOpen < 0 ? -1 : text.indexOf("</content>", contentOpen + "<content>".length);
  if (contentOpen < 0 || contentClose < 0) return null;
  const typeM = DSH_TYPE_RE.exec(text);
  const type = typeM ? typeM[1].trim() : "";
  if (type && type !== "file") return null; // "search"/"grep" handled separately
  const path = pathM[1].trim();
  if (!path) return null;

  const afterTag = contentOpen + "<content>".length;
  // `<content>` is normally followed by a newline; fold it into the prefix so
  // the round-trip is byte-exact.
  const lead = text[afterTag] === "\n" ? 1 : 0;
  const prefix = text.slice(0, afterTag + lead);
  const suffix = text.slice(contentClose);
  const rawContent = text.slice(afterTag + lead, contentClose);

  const rawLines = rawContent.split("\n");
  const lineNumbers: number[] = [];
  const bodies: string[] = [];
  let i = 0;
  // Skip any blank leading line(s) left after the `<content>` tag.
  while (i < rawLines.length && rawLines[i].trim() === "") i++;
  for (; i < rawLines.length; i++) {
    const m = NUMBERED_BODY_LINE_RE.exec(rawLines[i]);
    if (!m) break;
    lineNumbers.push(Number(m[1]));
    bodies.push(m[2]);
  }

  if (lineNumbers.length === 0) return null;
  const inner = bodies.join("\n");
  // The de-numbered body is legitimately smaller than the whole block (line
  // numbers are stripped for routing), so use a looser fraction than span.
  if (inner.length < text.length * 0.5) return null;

  // Everything after the numbered lines — including the separating newline and
  // the trailing newline before `</content>` — rides the bodyFooter.
  const rest = rawLines.slice(i);
  const bodyFooter = rest.length ? `\n${rest.join("\n")}` : "";
  const footer = rest.join("\n");

  let lineRange: LineRange | undefined;
  const showing = SHOWING_LINES_RE.exec(footer);
  const eof = END_OF_FILE_RE.exec(footer);
  if (showing) {
    lineRange = { start: Number(showing[1]), end: Number(showing[2]), total: Number(showing[3]) };
  } else if (eof) {
    lineRange = { start: lineNumbers[0], end: lineNumbers[lineNumbers.length - 1], total: Number(eof[1]) };
  } else if (lineNumbers.length > 0) {
    lineRange = { start: lineNumbers[0], end: lineNumbers[lineNumbers.length - 1] };
  }

  return {
    kind: "dshts-read",
    prefix,
    suffix,
    innerStart: afterTag + lead,
    innerEnd: contentClose,
    truncated: Boolean(showing && Number(showing[2]) < Number(showing[3])),
    path,
    filePath: path,
    lineRange,
    numbered: true,
    lineCount: lineNumbers.length,
    lineNumbers,
    bodyFooter,
    note: `[tds:stripped ${lineNumbers.length} line-number prefix(es); original is retrievable]`,
    inner,
  };
}

// ---------------------------------------------------------------------------
// DSH / ripgrep "Found N matches" summary header
// ---------------------------------------------------------------------------

const FOUND_MATCHES_RE = /^Found (\d+) matches?\b/i;

/** Detect a `Found N matches` summary header over a search-result body. */
export function detectDshGrep(text: string): WrapperSpec | null {
  if (text.length < 200) return null;
  const lines = text.split("\n");
  const first = lines[0].trim();
  const m = FOUND_MATCHES_RE.exec(first);
  if (!m) return null;
  // A plausible grep dump: match lines (`path:line:…` or grouped) follow.
  const body = lines.slice(1).join("\n");
  if (body.length < text.length * MIN_INNER_FRACTION) return null;
  const count = Number(m[1]);
  return {
    kind: "dsh-grep",
    prefix: lines[0] + "\n",
    suffix: "",
    innerStart: lines[0].length + 1,
    innerEnd: text.length,
    truncated: false,
    note: `[tds:kept summary header (Found ${count} matches); original is retrievable]`,
    inner: body,
  };
}

// ---------------------------------------------------------------------------
// Claude Code `cat -n` arrow prefixes (`^\s*\d+→`)
// ---------------------------------------------------------------------------

const CLAUDE_ARROW_RE = /^(\s*)(\d{1,7})→\s?(.*)$/;

/** Detect Claude Code numbered-file-read arrow prefixes (`  12→content`). */
export function detectClaudeNumbered(text: string): WrapperSpec | null {
  if (text.length < 200) return null;
  const lines = text.split("\n");
  if (lines.length < 20) return null;
  const nonBlank = lines.filter((l) => l.trim().length > 0);
  if (nonBlank.length < 20) return null;
  let hits = 0;
  for (const l of nonBlank) if (CLAUDE_ARROW_RE.test(l)) hits++;
  if (hits < nonBlank.length * 0.9) return null;

  const deprefixed: string[] = [];
  const lineNumbers: number[] = [];
  for (const l of lines) {
    const m = CLAUDE_ARROW_RE.exec(l);
    if (m) {
      lineNumbers.push(Number(m[2]));
      deprefixed.push(m[3]);
    } else {
      deprefixed.push(l);
    }
  }
  const inner = deprefixed.join("\n");
  if (inner.length < text.length * 0.5) return null;
  return {
    kind: "claude-numbered",
    prefix: "",
    suffix: "",
    innerStart: 0,
    innerEnd: 0,
    truncated: false,
    numbered: true,
    lineCount: lines.length,
    lineNumbers,
    lineRange: lineNumbers.length ? { start: lineNumbers[0], end: lineNumbers[lineNumbers.length - 1] } : undefined,
    note: `[tds:stripped ${lineNumbers.length} cat -n arrow prefix(es); original is retrievable]`,
    inner,
  };
}

// ---------------------------------------------------------------------------
// Codex CLI shell wrapper (Chunk ID / Command exited / Wall time / Output)
// ---------------------------------------------------------------------------

const CODEX_MARKER_RE = /^(Chunk ID:|Command exited with code|Wall time:|Output:)/;

/** Detect a Codex CLI shell-output wrapper; `inner` is the post-`Output:` body. */
export function detectCodexShell(text: string): WrapperSpec | null {
  if (text.length < 200) return null;
  const lines = text.split("\n");
  if (lines.length < 3) return null;
  // A codex shell wrapper leads with one of the marker lines and contains an
  // explicit `Output:` boundary.
  let outputIdx = -1;
  let sawMarker = false;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (CODEX_MARKER_RE.test(t)) sawMarker = true;
    if (/^Output:$/.test(t)) outputIdx = i;
  }
  if (!sawMarker || outputIdx < 0) return null;

  const prefix = lines.slice(0, outputIdx + 1).join("\n") + "\n";
  // Trailing notice (e.g. "Chunk ID: …" after the output) rides the suffix.
  const bodyLines = lines.slice(outputIdx + 1);
  let end = bodyLines.length;
  while (end > 0 && bodyLines[end - 1].trim() === "") end--; // trailing blanks → suffix
  if (end > 0 && CODEX_MARKER_RE.test(bodyLines[end - 1].trim())) end--; // trailing marker → suffix
  const inner = bodyLines.slice(0, end).join("\n");
  const suffix = (end < bodyLines.length ? "\n" : "") + bodyLines.slice(end).join("\n");
  if (inner.length < text.length * MIN_INNER_FRACTION) return null;
  return {
    kind: "codex-shell",
    prefix,
    suffix,
    innerStart: prefix.length,
    innerEnd: text.length - suffix.length,
    truncated: false,
    note: `[tds:stripped codex shell wrapper; original is retrievable]`,
    inner,
  };
}

/**
 * Full wrapper detection: the thin span wrapper first (read-tool form), then
 * DSH XML reads/greps, Claude Code arrow numbering, Codex shell wrappers, and
 * finally per-line prefixes (cat -n form). The span form wins when present
 * (a header line is the outermost wrapper).
 */
export function detectAnyWrapper(text: string): WrapperSpec | null {
  const span = detectWrapper(text);
  if (span) return span;
  const dshts = detectDshRead(text);
  if (dshts) return dshts;
  const dshgrep = detectDshGrep(text);
  if (dshgrep) return dshgrep;
  const claude = detectClaudeNumbered(text);
  if (claude) return claude;
  const codex = detectCodexShell(text);
  if (codex) return codex;
  return detectLinePrefixes(text);
}

/**
 * Re-attach the wrapper around a compressed inner document:
 *   span           → header + body + trailing notice (exactly the original)
 *   lines          → header line + body + honest "prefixes stripped" note
 *   dshts-read     → `<content>` body re-numbered when unchanged, else stripped
 *   dsh-grep       → header + body (search crusher output)
 *   claude-numbered→ header + body + honest "arrow prefixes stripped" note
 *   codex-shell    → header + body + trailing notice
 */
export function reassembleWrapper(spec: WrapperSpec, body: string): string {
  if (spec.kind === "span") {
    return spec.prefix + body + spec.suffix;
  }
  if (spec.kind === "dshts-read") {
    if (body === spec.inner && spec.lineNumbers && spec.lineNumbers.length > 0) {
      const numbered = body.split("\n").map((l, i) => `${spec.lineNumbers![i] ?? i + 1}: ${l}`).join("\n");
      return spec.prefix + numbered + (spec.bodyFooter ?? "") + spec.suffix;
    }
    const note = spec.note ?? `[tds:line numbers stripped; original is retrievable]`;
    return spec.prefix + body + `\n${note}` + (spec.bodyFooter ?? "") + spec.suffix;
  }
  if (spec.kind === "dsh-grep" || spec.kind === "codex-shell") {
    return spec.prefix + body + spec.suffix;
  }
  return spec.prefix + body + (spec.note ? `\n${spec.note}` : "");
}
