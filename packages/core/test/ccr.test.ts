import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CcrStore, renderMarker } from "../src/ccr.ts";

function tempStore(): { store: CcrStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "tds-ccr-"));
  return { store: new CcrStore({ dir, ttlMs: 60_000 }), dir };
}

test("store is content-addressed and dedupes", async () => {
  const { store, dir } = tempStore();
  const a = await store.store("the same original content");
  const b = await store.store("the same original content");
  const c = await store.store("different content");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.match(a!, /^[0-9a-f]{12}$/);
  rmSync(dir, { recursive: true, force: true });
});

test("retrieve round-trips exact bytes, including unicode and newlines", async () => {
  const { store, dir } = tempStore();
  const original = "line one\nsecond 線 — émoji 🎉\ttabbed";
  const hash = await store.store(original);
  const got = await store.retrieve(hash!);
  assert.equal(got?.text, original);
  assert.equal(got?.truncated, false);
  assert.equal(got?.totalChars, original.length);
  rmSync(dir, { recursive: true, force: true });
});

test("retrieve windows with offset/continuation", async () => {
  const { store, dir } = tempStore();
  const original = "x".repeat(10_000);
  const hash = await store.store(original);
  const first = await store.retrieve(hash!, { maxChars: 4000 });
  assert.equal(first?.text, "x".repeat(4000));
  assert.equal(first?.truncated, true);
  const second = await store.retrieve(hash!, { maxChars: 6000, offset: 4000 });
  assert.equal(second?.text, "x".repeat(6000));
  assert.equal(second?.truncated, false);
  rmSync(dir, { recursive: true, force: true });
});

test("prefix resolution works after cold start", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tds-ccr2-"));
  const writer = new CcrStore({ dir });
  const hash = await writer.store("some longish deterministic content for prefix lookup tests");
  // fresh store instance: must cold-scan to resolve
  const reader = new CcrStore({ dir });
  const resolved = await reader.resolveHashPrefix(hash!.slice(0, 12));
  assert.ok(resolved?.startsWith(hash!), "resolved full hash must extend the stored prefix");
  const got = await reader.retrieve(hash!.slice(0, 12));
  assert.equal(got?.text, "some longish deterministic content for prefix lookup tests");
  rmSync(dir, { recursive: true, force: true });
});

test("oversized originals are refused (returns null)", async () => {
  const { store, dir } = tempStore();
  const res = await store.store("y".repeat(store.maxEntryBytes + 1));
  assert.equal(res, null);
  rmSync(dir, { recursive: true, force: true });
});

test("ttl eviction removes expired entries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tds-ccr3-"));
  const store = new CcrStore({ dir, ttlMs: -1 }); // negative ttl: everything is expired
  const hash = await store.store("old entry that must go");
  // A negative-ttl entry is expired the moment it exists. Wait a few ms so
  // the (float) mtime is unambiguously older than Date.now() for the
  // sub-millisecond boundary check, then the entry must be unretrievable.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await store.retrieve(hash!), null);
  // And a normal-ttl store evicts nothing fresh.
  const store2 = new CcrStore({ dir, ttlMs: 60_000 });
  await store2.store("fresh entry");
  assert.equal(await store2.evictExpired(Date.now() + 1_000), 0);
  rmSync(dir, { recursive: true, force: true });
});

test("stats reports entries and bytes", async () => {
  const { store, dir } = tempStore();
  await store.store("one");
  await store.store("two");
  await store.store("one"); // dedupe
  const s = await store.stats();
  assert.equal(s.entries, 2);
  assert.ok(s.bytes > 0);
  rmSync(dir, { recursive: true, force: true });
});

test("marker renders with 12-hex hash", () => {
  const m = renderMarker("abc123def456", 1200, 300);
  assert.match(m, /^\[tds:compressed [0-9a-f]{12} · \d+→\d+ tok · retrieve with tds_retrieve\("[0-9a-f]{12}"\) \]$/);
});

// ---------------------------------------------------------------------------
// CCR v2 — text / image / tool_args + sidecars
// ---------------------------------------------------------------------------

test("v2: text store with meta writes a sidecar and round-trips byte-exact", async () => {
  const { store, dir } = tempStore();
  const original = "superseded file read\nline two 線 🎉\n";
  const hash = await store.store(original, { kind: "text", filePath: "/src/a.ts", turnBorn: 3 });
  const got = await store.retrieve(hash!);
  assert.equal(got?.kind, "text");
  assert.equal(got?.text, original, "I7 byte-exact");
  assert.equal(got?.meta.filePath, "/src/a.ts");
  assert.equal(got?.meta.turnBorn, 3);
  assert.equal(got?.truncated, false);
  rmSync(dir, { recursive: true, force: true });
});

test("v2: image store (Buffer) retrieves metadata + base64 with includeData", async () => {
  const { store, dir } = tempStore();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
  const hash = await store.store(png, { kind: "image", mimeType: "image/png", width: 1024, height: 768 });
  assert.ok(hash);

  const metaOnly = await store.retrieve(hash!);
  assert.equal(metaOnly?.kind, "image");
  assert.equal(metaOnly?.meta.mimeType, "image/png");
  assert.equal(metaOnly?.meta.width, 1024);
  assert.equal(metaOnly?.meta.height, 768);
  assert.equal(metaOnly?.imageBase64, undefined, "no base64 without includeData");
  assert.match(metaOnly?.text ?? "", /image\/png/);

  const withData = await store.retrieve(hash!, { includeData: true });
  assert.equal(withData?.imageBase64, png.toString("base64"), "I9 byte-exact image payload");
  rmSync(dir, { recursive: true, force: true });
});

test("v2: tool_args store pretty-prints JSON and preserves non-JSON raw", async () => {
  const { store, dir } = tempStore();
  const args = JSON.stringify({ file_path: "/src/a.ts", content: "x".repeat(500), line: 42 });
  const hash = await store.store(args, { kind: "tool_args", toolName: "write" });
  assert.ok(hash);
  const got = await store.retrieve(hash!);
  assert.equal(got?.kind, "tool_args");
  assert.equal(got?.meta.toolName, "write");
  const parsed = JSON.parse(got!.text);
  assert.equal(parsed.file_path, "/src/a.ts");
  assert.equal(parsed.line, 42);
  assert.equal(parsed.content, "x".repeat(500));

  const rawHash = await store.store("not json at all", { kind: "tool_args" });
  const raw = await store.retrieve(rawHash!);
  assert.equal(raw?.text, "not json at all");
  rmSync(dir, { recursive: true, force: true });
});

test("v2: stats reports a per-kind breakdown", async () => {
  const { store, dir } = tempStore();
  await store.store("text entry");
  await store.store(Buffer.from("binary-image"), { kind: "image", mimeType: "image/png" });
  await store.store('{"a":1}', { kind: "tool_args", toolName: "write" });
  const s = await store.stats();
  assert.equal(s.entries, 3);
  assert.equal(s.byKind.text, 1);
  assert.equal(s.byKind.image, 1);
  assert.equal(s.byKind.tool_args, 1);
  rmSync(dir, { recursive: true, force: true });
});

test("v2: sidecars are unlinked alongside blobs on TTL and cap eviction", async () => {
  const { readdir } = await import("node:fs/promises");
  const dir = mkdtempSync(join(tmpdir(), "tds-ccr-sidecar-"));
  // TTL eviction path.
  const store = new CcrStore({ dir, ttlMs: -1 });
  const hash = await store.store("expiring", { kind: "text", filePath: "/x" });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(await store.retrieve(hash!), null);
  for (const sh of await readdir(dir).catch(() => [] as string[])) {
    const names = await readdir(join(dir, sh)).catch(() => [] as string[]);
    for (const n of names) assert.ok(!n.endsWith(".meta.json"), "TTL eviction must remove sidecars");
  }
  rmSync(dir, { recursive: true, force: true });

  // Cap eviction path.
  const dir2 = mkdtempSync(join(tmpdir(), "tds-ccr-sidecar2-"));
  const store2 = new CcrStore({ dir: dir2, maxEntries: 2 });
  for (let i = 0; i < 5; i++) {
    await store2.store(`entry ${i}`, { kind: "text", filePath: `/f${i}` });
    await new Promise((r) => setTimeout(r, 2));
  }
  await store2.evictExpired(Date.now() + 1); // no-op (fresh); cap evicts oldest
  let blobs = 0;
  let sidecars = 0;
  for (const sh of await readdir(dir2).catch(() => [] as string[])) {
    for (const n of await readdir(join(dir2, sh)).catch(() => [] as string[])) {
      if (/^[0-9a-f]{64}$/.test(n)) blobs++;
      if (/\.meta\.json$/.test(n)) sidecars++;
    }
  }
  assert.equal(blobs, 2, "cap evicts down to the 2-entry limit");
  assert.equal(sidecars, blobs, "sidecars must match surviving blobs");
  rmSync(dir2, { recursive: true, force: true });
});
