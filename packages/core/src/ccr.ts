/**
 * CCR — Compress, Cache, Retrieve (v2).
 *
 * Originals of compressed blocks are stored content-addressed (sha256) on
 * local disk under `<home>/cache/<2-hex>/<64-hex>`, with an optional
 * `<64-hex>.meta.json` sidecar describing the entry kind. v2 supports three
 * entry kinds:
 *
 *   - "text"      — UTF-8 text (default; backward-compatible with v1)
 *   - "image"     — raw binary image bytes + `{ mimeType, width?, height? }`
 *   - "tool_args" — exact original tool-call JSON arguments
 *
 * The compressed replacement carries a short marker with a hash prefix; the
 * model (or a human) can call `retrieve()` to get the exact original bytes
 * back. Nothing leaves the machine.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { defaultHome } from "./config.ts";

/** Marker prefix embedded in compressed output. */
export const CCR_MARKER = "[tds:";

export type CcrEntryKind = "text" | "image" | "tool_args";

export interface CcrEntryMeta {
  readonly kind: CcrEntryKind;
  readonly byteSize: number;
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly toolName?: string;
  readonly filePath?: string;
  readonly turnBorn?: number;
  readonly createdAt: string;
}

export interface StoreMetaInput {
  readonly kind?: CcrEntryKind;
  readonly mimeType?: string;
  readonly width?: number;
  readonly height?: number;
  readonly toolName?: string;
  readonly filePath?: string;
  readonly turnBorn?: number;
}

export interface CcrOptions {
  /** Store root. Defaults to `<home>/cache`. */
  dir?: string;
  /** TTL for originals. Default 7 days. */
  ttlMs?: number;
  /** Max single-entry size. Default 20 MiB. */
  maxEntryBytes?: number;
  /** Max number of stored originals. Default 10_000; `0` disables the cap. */
  maxEntries?: number;
  /** Resolve the home root; injectable for tests. */
  home?: string;
}

export interface RetrieveOptions {
  /** Max characters returned for text/tool_args (default 20_000). */
  maxChars?: number;
  /** Character offset for windowed continuations (default 0). */
  offset?: number;
  /** For kind="image": include raw base64 payload when true (default false). */
  includeData?: boolean;
}

export interface RetrieveResult {
  readonly fullHash: string;
  readonly kind: CcrEntryKind;
  readonly meta: CcrEntryMeta;
  /** UTF-8 text (original text, pretty-printed tool_args JSON, or image summary). */
  readonly text: string;
  /** Raw local disk path (useful for image inspection tools). */
  readonly filePathOnDisk: string;
  /** Base64 image data populated only when kind === "image" and includeData === true. */
  readonly imageBase64?: string;
  readonly totalChars: number;
  readonly offset: number;
  /** True when more content is available beyond this window. */
  readonly truncated: boolean;
}

export class CcrStore {
  readonly dir: string;
  readonly ttlMs: number;
  readonly maxEntryBytes: number;
  /** Entry-count cap; oldest (by mtime) evicted first. 0 = unlimited. */
  readonly maxEntries: number;
  /** prefix (>=12 hex) -> full hash, learned at runtime and at cold start. */
  private readonly prefixIndex = new Map<string, string>();
  /**
   * Cheap bookkeeping count of stored entries: -1 = unknown (cold), else the
   * last-known count (true value after any full scan; adjusted on writes and
   * evictions). Lets `enforceCap` skip the full directory scan while the
   * store is comfortably under its cap — O(1) per store instead of O(n²)
   * across a long session (the B4 10k scale finding).
   */
  private knownCount = -1;
  private evictionDue = 0;
  private capInFlight: Promise<void> | null = null;
  private capRecheck = false;
  private coldScanDone = false;

  constructor(options: CcrOptions = {}) {
    const home = options.home ?? defaultHome();
    this.dir = options.dir ? path.resolve(options.dir) : path.join(home, "cache");
    this.ttlMs = options.ttlMs ?? 7 * 24 * 60 * 60 * 1000;
    this.maxEntryBytes = options.maxEntryBytes ?? 20 * 1024 * 1024;
    this.maxEntries = options.maxEntries ?? 10_000;
  }

  /** Resolve a short hash prefix (>= 6 chars) to a full sha256. */
  async resolveHashPrefix(prefix: string): Promise<string | null> {
    const p = prefix.toLowerCase().replace(/[^0-9a-f]/g, "");
    if (p.length < 6) return null;
    if (this.prefixIndex.has(p)) return this.prefixIndex.get(p)!;
    await this.coldScan();
    if (this.prefixIndex.has(p)) return this.prefixIndex.get(p)!;
    // prefix may be longer than the 12 we index: index is keyed by 12-char prefix
    const key12 = p.slice(0, 12);
    return this.prefixIndex.get(key12) ?? null;
  }

  /**
   * Store one original. Returns the short (12-hex) hash to embed in the
   * marker, or `null` when it must not be stored (too large / failed).
   * Deterministic: identical content returns the same hash, never re-stores.
   *
   * `payload` may be a UTF-8 string (text / tool_args) or a raw `Buffer`
   * (image bytes). `meta` supplies the v2 kind + optional metadata sidecar.
   */
  async store(payload: string | Buffer, meta?: StoreMetaInput): Promise<string | null> {
    const bytes = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
    if (bytes.byteLength > this.maxEntryBytes) return null;
    const hash = createHash("sha256").update(bytes).digest("hex");
    const short = hash.slice(0, 12);
    this.prefixIndex.set(short, hash);
    const file = this.fileFor(hash);
    const existed = await pathExists(file);
    if (!existed) {
      try {
        await mkdir(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
        await writeFile(tmp, bytes);
        await rename(tmp, file);
        if (this.knownCount >= 0) this.knownCount++;
      } catch {
        return null;
      }
    }
    // Write the metadata sidecar whenever meta is supplied (and always for
    // non-text entries). If only the sidecar is missing on an existing blob,
    // this back-fills it without rewriting the blob.
    const kind = meta?.kind ?? "text";
    if (meta !== undefined || kind !== "text") {
      await this.writeSidecar(file, kind, bytes.byteLength, meta).catch(() => {});
    }
    if (!existed) {
      this.maybeEvict();
      void this.enforceCap().catch(() => {});
    }
    return short;
  }

  /** Typed alias: store a text entry (byte-exact UTF-8). */
  storeEntry(payload: string | Buffer, meta?: StoreMetaInput): Promise<string | null> {
    return this.store(payload, meta);
  }

  /** Retrieve an original (or a window of it) by hash or short prefix. */
  async retrieve(ref: string, options: RetrieveOptions = {}): Promise<RetrieveResult | null> {
    return this.retrieveEntry(ref, options);
  }

  async retrieveEntry(ref: string, options: RetrieveOptions = {}): Promise<RetrieveResult | null> {
    const fullHash = await this.resolveHashPrefix(ref);
    if (!fullHash) return null;
    const file = this.fileFor(fullHash);
    let raw: Buffer;
    try {
      raw = await readFile(file);
    } catch {
      return null;
    }
    // Freshness is enforced here (not only by the periodic evictor): the
    // fire-and-forget evict can race with retrieve(), so an expired entry
    // must never be returned, whatever the directory state. A missing stat
    // means the file was evicted between the read and the stat — same
    // conclusion: it no longer exists, so it cannot be returned.
    const st = await stat(file).catch(() => null);
    if (!st) return null;
    if (Date.now() - st.mtimeMs > this.ttlMs) {
      await unlink(file).catch(() => {});
      await unlink(this.sidecarFor(file)).catch(() => {});
      return null;
    }

    const meta = await this.readSidecar(file, st.size);
    const maxChars = options.maxChars ?? 20_000;
    const offset = options.offset ?? 0;
    const kind = meta.kind;

    if (kind === "image") {
      const summary = renderImageSummary(meta, file);
      const imageBase64 = options.includeData === true && raw.byteLength <= 4 * 1024 * 1024 ? raw.toString("base64") : undefined;
      return {
        fullHash,
        kind,
        meta,
        text: summary,
        filePathOnDisk: file,
        totalChars: summary.length,
        offset: 0,
        truncated: false,
        ...(imageBase64 !== undefined ? { imageBase64 } : {}),
      };
    }

    // text / tool_args: byte-exact UTF-8 (tool_args pretty-printed when JSON).
    const rawText = raw.toString("utf8");
    let text = rawText;
    if (kind === "tool_args") {
      text = prettyToolArgs(rawText);
    }
    const window = text.slice(offset, offset + maxChars);
    return {
      fullHash,
      kind,
      meta,
      text: window,
      filePathOnDisk: file,
      totalChars: text.length,
      offset,
      truncated: offset + maxChars < text.length,
    };
  }

  /**
   * Remove expired originals. An explicit call always runs; only the
   * opportunistic `maybeEvict` is throttled (at most hourly).
   */
  async evictExpired(now = Date.now()): Promise<number> {
    return this.runEvict(now);
  }

  private async runEvict(now: number): Promise<number> {
    this.evictionDue = now + 60 * 60 * 1000; // at most hourly between opportunistic runs
    let removed = 0;
    const entries = await this.allEntries();
    for (const e of entries) {
      if (now - e.mtimeMs > this.ttlMs) {
        await unlink(e.file).catch(() => {});
        await unlink(this.sidecarFor(e.file)).catch(() => {});
        removed++;
      }
    }
    if (removed > 0 && this.knownCount >= 0) this.knownCount = Math.max(0, this.knownCount - removed);
    return removed;
  }

  /** Store statistics (for /health and tds_stats), with a per-kind breakdown. */
  async stats(): Promise<{ entries: number; bytes: number; byKind: Record<CcrEntryKind, number> }> {
    const entries = await this.allEntries();
    this.knownCount = entries.length;
    let bytes = 0;
    const byKind: Record<CcrEntryKind, number> = { text: 0, image: 0, tool_args: 0 };
    for (const e of entries) {
      bytes += e.size;
      const meta = await this.readSidecar(e.file, e.size);
      byKind[meta.kind] = (byKind[meta.kind] ?? 0) + 1;
    }
    return { entries: entries.length, bytes, byKind };
  }

  private fileFor(hash: string): string {
    return path.join(this.dir, hash.slice(0, 2), hash);
  }

  private sidecarFor(file: string): string {
    return `${file}.meta.json`;
  }

  private async writeSidecar(file: string, kind: CcrEntryKind, byteSize: number, meta?: StoreMetaInput): Promise<void> {
    const payload: CcrEntryMeta = {
      kind,
      byteSize,
      ...(meta?.mimeType !== undefined ? { mimeType: meta.mimeType } : {}),
      ...(meta?.width !== undefined ? { width: meta.width } : {}),
      ...(meta?.height !== undefined ? { height: meta.height } : {}),
      ...(meta?.toolName !== undefined ? { toolName: meta.toolName } : {}),
      ...(meta?.filePath !== undefined ? { filePath: meta.filePath } : {}),
      ...(meta?.turnBorn !== undefined ? { turnBorn: meta.turnBorn } : {}),
      createdAt: new Date().toISOString(),
    };
    const sc = this.sidecarFor(file);
    const tmp = `${sc}.tmp-${process.pid}-${Date.now()}`;
    await writeFile(tmp, JSON.stringify(payload), "utf8");
    await rename(tmp, sc);
  }

  private async readSidecar(file: string, byteSize: number): Promise<CcrEntryMeta> {
    try {
      const raw = await readFile(this.sidecarFor(file), "utf8");
      const parsed = JSON.parse(raw) as Partial<CcrEntryMeta>;
      const kind: CcrEntryKind = parsed.kind === "image" || parsed.kind === "tool_args" ? parsed.kind : "text";
      return {
        kind,
        byteSize: typeof parsed.byteSize === "number" ? parsed.byteSize : byteSize,
        ...(parsed.mimeType !== undefined ? { mimeType: parsed.mimeType } : {}),
        ...(parsed.width !== undefined ? { width: parsed.width } : {}),
        ...(parsed.height !== undefined ? { height: parsed.height } : {}),
        ...(parsed.toolName !== undefined ? { toolName: parsed.toolName } : {}),
        ...(parsed.filePath !== undefined ? { filePath: parsed.filePath } : {}),
        ...(parsed.turnBorn !== undefined ? { turnBorn: parsed.turnBorn } : {}),
        createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
      };
    } catch {
      return { kind: "text", byteSize, createdAt: "" };
    }
  }

  private async allEntries(): Promise<{ file: string; mtimeMs: number; size: number }[]> {
    const out: { file: string; mtimeMs: number; size: number }[] = [];
    const shards = await readdir(this.dir, { withFileTypes: true }).catch(() => [] as import("node:fs").Dirent[]);
    for (const shard of shards) {
      if (!shard.isDirectory()) continue;
      const names = await readdir(path.join(this.dir, shard.name)).catch(() => [] as string[]);
      for (const n of names) {
        if (!/^[0-9a-f]{64}$/.test(n)) continue; // ignores *.meta.json sidecars
        const file = path.join(this.dir, shard.name, n);
        const st = await stat(file).catch(() => null);
        if (st) out.push({ file, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
    return out;
  }

  /**
   * Keep the store within `maxEntries` by evicting the oldest entries first.
   * The cheap `knownCount` ledger gates the expensive full scan: while the
   * store is at or under its cap the call is O(1); a scan runs only when the
   * ledger says the cap was crossed (or the count is unknown after a cold
   * start), and the scan re-baselines the ledger.
   */
  private enforceCap(): Promise<void> {
    if (this.maxEntries <= 0) return Promise.resolve();
    if (this.capInFlight) {
      this.capRecheck = true;
      return this.capInFlight;
    }
    if (this.knownCount >= 0 && this.knownCount <= this.maxEntries) return Promise.resolve();
    this.capInFlight = this.runEnforceCap().finally(() => {
      this.capInFlight = null;
    });
    return this.capInFlight;
  }

  private async runEnforceCap(): Promise<void> {
    do {
      this.capRecheck = false;
      const entries = await this.allEntries();
      this.knownCount = entries.length;
      if (entries.length <= this.maxEntries) continue;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      const excess = entries.length - this.maxEntries;
      let removed = 0;
      for (let i = 0; i < excess; i++) {
        const e = entries[i];
        if (e) {
          const ok = await unlink(e.file).then(
            () => true,
            () => false
          );
          if (ok) removed++;
          await unlink(this.sidecarFor(e.file)).catch(() => {});
        }
      }
      this.knownCount = Math.max(0, this.knownCount - removed);
    } while (this.capRecheck || this.knownCount > this.maxEntries);
  }

  private async coldScan(): Promise<void> {
    if (this.coldScanDone) return;
    this.coldScanDone = true;
    const entries = await this.allEntries();
    this.knownCount = entries.length;
    for (const e of entries) {
      const base = path.basename(e.file);
      this.prefixIndex.set(base.slice(0, 12), base);
    }
    void this.runEvict(Date.now()).catch(() => 0);
  }

  private maybeEvict(): void {
    if (Date.now() >= this.evictionDue) {
      void this.runEvict(Date.now()).catch(() => 0);
    }
  }
}

export function pathExists(p: string): Promise<boolean> {
  return stat(p).then(
    () => true,
    () => false
  );
}

/**
 * Render the marker appended to a compressed block.
 * `hash12` is the short CCR hash; sizes are estimated tokens.
 */
export function renderMarker(hash12: string, tokensBefore: number, tokensAfter: number): string {
  return `${CCR_MARKER}compressed ${hash12} · ${tokensBefore}→${tokensAfter} tok · retrieve with tds_retrieve("${hash12}") ]`;
}

/** Pretty-print stored tool-call JSON (or return raw when non-JSON). */
function prettyToolArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}

/** One-line image metadata summary for retrieve()/tds_retrieve default output. */
function renderImageSummary(meta: CcrEntryMeta, file: string): string {
  const dims = meta.width && meta.height ? `${meta.width}×${meta.height}` : `${Math.ceil(meta.byteSize / 1024)} KiB`;
  return `[tds:image ${meta.mimeType ?? "image/unknown"} ${dims} · ${meta.byteSize} bytes · on disk at ${file} · retrieve with includeData to re-view]`;
}
