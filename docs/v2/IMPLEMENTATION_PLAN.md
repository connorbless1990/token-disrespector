# Token Disrespector v2 — Implementation Plan & DeepSeek V4 Pro Execution Runbook

This document is the step-by-step execution plan for building **token-disrespector v2** (`tds v2`) on top of the architecture defined in [ENGINEERING_SPEC.md](./ENGINEERING_SPEC.md).

It is written to be executed milestone-by-milestone by an autonomous coding worker (**DeepSeek V4 Pro**) under the supervision of a **Lead Orchestrator** ("Lead Boss"). Every command, file path, acceptance test, and safety check is spelled out explicitly so the worker does not have to guess.

---

## 0. Verified Repository Baseline (2026-12-01)

Before executing Phase 0, the workspace at `/Users/akshaysingh/Dev/token-disrespector` is on branch `main`, even with `origin/main` (`https://github.com/connorbless1990/token-disrespector`), with the following uncommitted state:

- **11 modified tracked v1 files** (belong on branch `v1-eval-updates`, NOT `v2`):
  1. `package.json`
  2. `packages/core/src/compress.ts`
  3. `packages/core/src/compressors/index.ts`
  4. `packages/core/src/config.ts`
  5. `packages/core/src/types.ts`
  6. `packages/evals/src/dsh/overlays/common.yml`
  7. `packages/evals/src/dsh/overlays/mcp-tds.yml`
  8. `packages/evals/src/dsh/run-ab.ts`
  9. `packages/evals/src/dsh/run-arm.ts`
  10. `packages/evals/src/e2.ts`
  11. `packages/evals/src/e8.ts`
- **Untracked v1 test file** (belongs on branch `v1-eval-updates`):
  - `packages/core/test/features.test.ts`
- **Untracked private research directory** (**NEVER commit to public `token-disrespector`**):
  - `paper/` (`paper.tex`, `paper.pdf`, `phase1-spec.md`, `phase2-prior-art.md`, `phase3-benchmark.md`, `v2-findings-and-trilogy-plan.md`, `refs.bib`, `bench/`, `README.md`)
  - Must remain on local disk and be pushed **only** to a new **private** GitHub repository: `https://github.com/connorbless1990/papers`.
- **Untracked v2 docs** (belong on branch `v2` of `token-disrespector`):
  - `docs/v2/ENGINEERING_SPEC.md`
  - `docs/v2/IMPLEMENTATION_PLAN.md`

### Existing Workspace Scripts & Runtime Constraints

- **Node.js**: `>= 20` for compiled `dist/` artifacts (verified by CI across Node 20/22/24); unit tests run TypeScript source directly via Node's native type stripping (`node --test`).
- **TypeScript**: `5.7.x`, ESM (`"type": "module"`), composite project references (`tsconfig.build.json`).
- **Erasable TypeScript only**: Because `npm test` runs `.ts` files directly under Node type stripping, **do not use** TypeScript `enum`, `namespace`, or constructor parameter properties (`constructor(readonly x: number)`). Use string literal union types, `as const` objects, and explicit class fields.
- **Zero third-party runtime dependencies**: `packages/core/package.json` must have **no** `dependencies`. Other workspace packages (`proxy`, `mcp`, `cli`) may only list internal `@token-disrespector/*` packages in `dependencies` — zero external npm runtime packages anywhere.
- **Existing `npm` scripts** (`package.json`):
  - `npm run build` — `tsc -b tsconfig.build.json`
  - `npm run check` — `tsc -p tsconfig.json --noEmit` (runs `precheck` -> `build`)
  - `npm test` — `node --test packages/*/test/*.test.ts --test-reporter=spec` (runs `pretest` -> `build`)
  - `npm run test:core` / `test:proxy` / `test:cli` / `test:mcp`
  - `npm run e2e` — `node e2e/run.ts`
  - `npm run smoke:dist` — `node scripts/smoke-dist.mjs`
  - `npm run bench` — `node benchmarks/run.ts`

---

## 1. Roles & Orchestration Protocol (Lead Boss + DeepSeek V4 Pro Worker)

### Roles

- **Lead Orchestrator ("Lead Boss")**: Owns branch strategy, architectural calls, milestone sign-off, private repo actions, and release decisions. Reviews every milestone gate before unlocking the next milestone.
- **Autonomous Worker (`deepseek-v4-pro`)**: Implements one milestone at a time on the `v2` branch, writes thorough tests, runs all required verification commands, and stops cleanly at each Milestone Gate.

### Worker Execution Loop (Per Milestone)

1. **Read before editing**: Read [ENGINEERING_SPEC.md](./ENGINEERING_SPEC.md) and the exact milestone section in this runbook. Inspect all files you plan to touch before writing code.
2. **Scope strictly to one milestone**: Do not start Milestone $N+1$ while Milestone $N$ is still under review.
3. **Keep diffs clean and reviewable**: Prefer focused modules over monolithic rewrites. Preserve existing public exports where still valid, and update `tsconfig` / `index.ts` exports cleanly when removing v1 modules.
4. **Verify every gate command**: Run every command listed in the milestone's Verification Gate and capture real, unedited pass/fail output.
5. **Stop at the Milestone Gate**: Do not auto-advance. Present the **Gate Report** below and wait for Lead Boss sign-off (or requested fixes).

### Non-Negotiable Worker Rules

1. **Zero external runtime dependencies.** Never add packages to `dependencies` in any `package.json` (only internal `@token-disrespector/*` workspace links are allowed in `proxy`/`mcp`/`cli`).
2. **Never touch, stage, or commit `paper/` in `token-disrespector`.** Before every `git add` / `git commit`, verify `git status --short` and `git diff --cached --name-only` contain zero `paper/` entries.
3. **Never push directly to `main`.** All v2 code commits live on branch `v2`. Do not push any branch unless the Lead Boss explicitly instructs you to.
4. **Never silently skip, `.skip()`, comment out, or weaken failing tests.** If a test breaks because v2 intentionally changed a v1 contract, document the exact contract change in your Gate Report and update or replace the test cleanly with explicit v2 assertions.
5. **Always report real measured numbers.** Every token count, dollar figure, cache-bust penalty, latency, and test count in reports or docs must come from an actual command output run in the current tree. Never extrapolate or fabricate metrics.
6. **Keep version constants in lockstep.** Remember that `packages/mcp/test/mcp.test.ts` asserts `SERVER_INFO.version` equals `packages/mcp/package.json` (`PROXY_VERSION` in `packages/proxy/src/server.ts` should match too when versions are bumped).
7. **Erasable TypeScript only.** Verify both `npm run check` and `npm test` pass after every task so native Node type stripping never breaks.

### Standard Milestone Gate Report Template

At the end of every phase/milestone, stop and report:

```markdown
### Gate Report — <Phase / Milestone Name>

**Branch & HEAD:** `<branch>` @ `<short-sha>`
**Working tree check (`git status --short`):** <paste exact output; confirm no `paper/` tracked>
**Diff summary (`git diff --stat`):**
<paste exact output>

**Verification commands run:**
- `<command 1>` → PASS/FAIL (<summary: e.g., 142/142 tests passed>)
- `<command 2>` → PASS/FAIL (...)

**Key measured metrics (if applicable):**
- <real numbers from test / replay-v2 / bench output>

**Intentional contract changes / deleted v1 tests:**
- <list any v1 tests removed or updated and why>

**Open questions / blockers for Lead Boss:**
- None (or exact bullet list)
```

---

## 2. Phase 0 — Git Hygiene, Private Papers Extraction, and Branch Setup (MANDATORY FIRST STEP)

> **STOP & READ:** Execute Phase 0 **before** editing a single line of v2 code. Every command below includes explicit safety guards. If any assertion fails, stop immediately and report to the Lead Boss — do not improvise around a failed safety check.

### Step 0.1 — Preserve v1 Uncommitted Code Changes on `v1-eval-updates`

This saves the 11 modified v1 files and `packages/core/test/features.test.ts` on their own branch so `main` stays spotless at `origin/main` and nothing is lost.

```bash
set -euo pipefail
cd /Users/akshaysingh/Dev/token-disrespector

# 1. Confirm we start on main and are synced with origin/main
test "$(git branch --show-current)" = "main"
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"

# 2. Cut the v1 preservation branch (does not alter working tree)
git checkout -b v1-eval-updates

# 3. Stage ONLY the 11 modified tracked files + 1 untracked v1 test file
git add \
  package.json \
  packages/core/src/compress.ts \
  packages/core/src/compressors/index.ts \
  packages/core/src/config.ts \
  packages/core/src/types.ts \
  packages/evals/src/dsh/overlays/common.yml \
  packages/evals/src/dsh/overlays/mcp-tds.yml \
  packages/evals/src/dsh/run-ab.ts \
  packages/evals/src/dsh/run-arm.ts \
  packages/evals/src/e2.ts \
  packages/evals/src/e8.ts \
  packages/core/test/features.test.ts

# 4. SAFETY ASSERTION: paper/ and docs/v2/ MUST NOT be staged
if git diff --cached --name-only | grep -E '^(paper/|docs/v2/)'; then
  echo "ABORT: private paper/ or docs/v2/ was accidentally staged!" >&2
  exit 1
fi

# Inspect exact staged list (expect exactly 12 files)
echo "=== Staged files ==="
git diff --cached --name-only
test "$(git diff --cached --name-only | wc -l | tr -d ' ')" -eq 12
git status --short

# 5. Verify v1 builds and passes all tests before committing
npm run check && npm test

# 6. Commit cleanly on v1-eval-updates
git commit -m "chore(v1): preserve v1 eval harness and feature-flag updates"

# 7. Confirm main is still untouched at origin/main
test "$(git rev-parse main)" = "$(git rev-parse origin/main)"
echo "Step 0.1 complete. Do NOT push v1-eval-updates unless explicitly requested."
```

> **Note:** Do **not** push `v1-eval-updates` unless the Lead Boss explicitly asks for it.

---

### Step 0.2 — Mirror `paper/` to Local Sibling Repo & Push to Private `connorbless1990/papers`

This creates `/Users/akshaysingh/Dev/papers` structured for the 3-paper trilogy, verifies the GitHub remote is **strictly private**, pushes the papers there, and leaves the local copy intact.

```bash
set -euo pipefail

SRC_PAPER="/Users/akshaysingh/Dev/token-disrespector/paper"
PAPERS_DIR="/Users/akshaysingh/Dev/papers"
REPO_SLUG="connorbless1990/papers"

# 1. Verify source exists and GitHub CLI is authenticated
test -d "$SRC_PAPER"
gh auth status

# 2. Create local sibling repo directory structured for the 3-paper trilogy
mkdir -p "$PAPERS_DIR/tds-v1" "$PAPERS_DIR/tds-v2" "$PAPERS_DIR/tds-comparison"

# Copy current paper/ contents into tds-v1/ (preserving structure, excluding .DS_Store)
rsync -a --exclude='.DS_Store' "$SRC_PAPER/" "$PAPERS_DIR/tds-v1/"

# Seed tds-v2/ with v2-findings-and-trilogy-plan.md if present in paper/
if [ -f "$SRC_PAPER/v2-findings-and-trilogy-plan.md" ]; then
  cp "$SRC_PAPER/v2-findings-and-trilogy-plan.md" "$PAPERS_DIR/tds-v2/v2-findings-and-trilogy-plan.md"
fi

# Create stub READMEs and .gitignore if they don't already exist
cat <<'EOF' > "$PAPERS_DIR/.gitignore"
.DS_Store
*.aux
*.bbl
*.blg
*.fdb_latexmk
*.fls
*.log
*.out
*.synctex.gz
*.toc
EOF

cat <<'EOF' > "$PAPERS_DIR/README.md"
# Research Papers (Private)

Private workspace for the Token Disrespector 3-paper trilogy:

- `tds-v1/` — Paper 1: Token Disrespector v1 (content-routed compression, CCR, live-zone prefix stability, and benchmarks)
- `tds-v2/` — Paper 2: Token Disrespector v2 (two-phase lifecycle, atomic multi-class epoch rebase, closed-loop cache model, and multi-regime evaluation)
- `tds-comparison/` — Paper 3: Cross-regime comparison across cloud short-TTL, persistent-cache, and local-compute LLM serving
EOF

if [ ! -f "$PAPERS_DIR/tds-v2/README.md" ]; then
  cat <<'EOF' > "$PAPERS_DIR/tds-v2/README.md"
# Paper 2 — Token Disrespector v2

Draft workspace for the TDS v2 paper. Seeded with `v2-findings-and-trilogy-plan.md`.
EOF
fi

if [ ! -f "$PAPERS_DIR/tds-comparison/README.md" ]; then
  cat <<'EOF' > "$PAPERS_DIR/tds-comparison/README.md"
# Paper 3 — Cross-Regime Context Lifecycle Comparison

Stub workspace for Paper 3 of the TDS trilogy.
EOF
fi

# 3. Ensure GitHub repo exists and is PRIVATE
if ! gh repo view "$REPO_SLUG" >/dev/null 2>&1; then
  gh repo create "$REPO_SLUG" --private --description "Private research papers for the Token Disrespector trilogy"
fi

# 4. MANDATORY PRIVACY GATE — ABORT IF NOT PRIVATE
IS_PRIVATE="$(gh repo view "$REPO_SLUG" --json isPrivate --jq '.isPrivate')"
echo "GitHub repo $REPO_SLUG isPrivate=$IS_PRIVATE"
if [ "$IS_PRIVATE" != "true" ]; then
  echo "ABORT: $REPO_SLUG is NOT private (isPrivate=$IS_PRIVATE). Refusing to push!" >&2
  exit 1
fi

# 5. Initialize git repo in /Users/akshaysingh/Dev/papers, commit, and push
cd "$PAPERS_DIR"
if [ ! -d .git ]; then
  git init -b main
fi
git add .
if ! git diff --cached --quiet; then
  git commit -m "chore: import tds-v1 paper and scaffold trilogy structure"
fi

if git remote get-url origin >/dev/null 2>&1; then
  git remote set-url origin "https://github.com/${REPO_SLUG}.git"
else
  git remote add origin "https://github.com/${REPO_SLUG}.git"
fi

# Re-verify privacy immediately before push
test "$(gh repo view "$REPO_SLUG" --json isPrivate --jq '.isPrivate')" = "true"
git push -u origin main

# 6. Integrity check: compare file count & total bytes between source and tds-v1/
SRC_COUNT="$(find "$SRC_PAPER" -type f ! -name '.DS_Store' | wc -l | tr -d ' ')"
DST_COUNT="$(find "$PAPERS_DIR/tds-v1" -type f ! -name '.DS_Store' | wc -l | tr -d ' ')"
SRC_BYTES="$(find "$SRC_PAPER" -type f ! -name '.DS_Store' -exec stat -f%z {} + | awk '{s+=$1} END {print s+0}')"
DST_BYTES="$(find "$PAPERS_DIR/tds-v1" -type f ! -name '.DS_Store' -exec stat -f%z {} + | awk '{s+=$1} END {print s+0}')"
echo "Integrity check: src=${SRC_COUNT} files (${SRC_BYTES} bytes) vs dst=${DST_COUNT} files (${DST_BYTES} bytes)"
test "$SRC_COUNT" -eq "$DST_COUNT"
test "$SRC_BYTES" -eq "$DST_BYTES"
echo "Step 0.2 complete."
```

> **Local duplicate cleanup policy:** Do **NOT** delete `/Users/akshaysingh/Dev/token-disrespector/paper/` automatically. Step 0.3 adds `paper/` to `token-disrespector/.gitignore` so it stays safely on local disk and can never be staged. Only remove the duplicate directory if the user or Lead Boss explicitly confirms after verifying `https://github.com/connorbless1990/papers`.

---

### Step 0.3 — Cut the Clean `v2` Branch

```bash
set -euo pipefail
cd /Users/akshaysingh/Dev/token-disrespector

# 1. Return to clean main (confirm it matches origin/main with no tracked diffs)
git checkout main
test "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)"
git diff --quiet
git diff --cached --quiet

# 2. Cut the v2 branch from clean main
git checkout -b v2

# 3. Ignore private paper/ and local trace captures in .gitignore
grep -qxF 'paper/' .gitignore || printf '\n# Private research drafts & local trace captures (never commit)\npaper/\n*.jsonl.zstd\n*.jsonl.zst\n' >> .gitignore

# 4. SAFETY ASSERTIONS: paper/ is ignored, docs/v2/ files exist
git check-ignore -v paper/
test -f docs/v2/ENGINEERING_SPEC.md
test -f docs/v2/IMPLEMENTATION_PLAN.md
if git status --short | grep -E '^\?\? paper/'; then
  echo "ABORT: paper/ still shows as untracked!" >&2
  exit 1
fi

# 5. Stage ONLY .gitignore and docs/v2/
git add .gitignore docs/v2/ENGINEERING_SPEC.md docs/v2/IMPLEMENTATION_PLAN.md

# Verify staged list contains zero paper/ entries
if git diff --cached --name-only | grep -E '^paper/'; then
  echo "ABORT: paper/ staged on v2!" >&2
  exit 1
fi

git diff --cached --name-only
git commit -m "docs(v2): add v2 engineering spec, implementation plan, and ignore private paper/"

# 6. Verify clean working tree on v2
git status --short
echo "Phase 0 complete. Ready for Lead Boss gate review."
```

### Phase 0 Verification Gate

Stop here and submit the Gate Report confirming:
- `v1-eval-updates` exists locally with 1 commit (12 files) and passing `npm run check && npm test`.
- `main` is clean and equal to `origin/main`.
- `https://github.com/connorbless1990/papers` has `isPrivate: true`, contains `tds-v1/`, `tds-v2/`, `tds-comparison/`, and passes file-count + byte-count verification.
- `v2` branch is checked out, `git check-ignore -v paper/` succeeds, and the anchor commit contains only `.gitignore` + `docs/v2/*`.

---

## 3. Milestone 1 — Demolition & Universal Protocol Foundation (`v2` branch)

**Goal:** Strip out ~1,610 LOC of v1 dead weight and replace the Copilot-only `normalize.ts` layer with a lossless Canonical IR and three protocol adapters (OpenAI, Anthropic, Gemini) plus zero-buffering SSE usage extraction. At the end of Milestone 1, the proxy transparently speaks all three major LLM wire protocols with strict fail-open safety (I5), ready for the Milestone 2 lifecycle engine.

### Task 1.1 — Delete v1 Dead Weight (~1,610 LOC) & Prune Dead Exports/Tests

Delete these exact 8 v1 source files:

| File to DELETE | Approx LOC | Reason |
|---|---:|---|
| `packages/core/src/compressors/fragment.ts` | 715 | Low-ROI v1 structural fragment heuristic; replaced by v2 lifecycle eviction |
| `packages/core/src/compressors/template.ts` | 223 | Drain template reformatter; superseded by lean `LogCrusher` + lifecycle eviction |
| `packages/core/src/livezone.ts` | 244 | v1 per-turn live-zone window; replaced by Milestone 2 epoch-frozen lifecycle engine |
| `packages/core/src/compressors/text.ts` | 103 | Extractive prose compressor; harmful on reasoning/prose and unneeded at birth |
| `packages/core/src/compressors/tabular.ts` | 74 | Marginal CSV/table wrapper; falls back cleanly to passthrough/lifecycle |
| `packages/core/src/compressors/config.ts` | 49 | Marginal YAML/INI stripper (**WARNING: do NOT delete `packages/core/src/config.ts`!**) |
| `packages/core/src/compressors/html.ts` | 39 | Minimal HTML regex stripper; rarely hit in coding agents |
| `packages/proxy/src/normalize.ts` | 123 | OpenAI-only body normalizer; replaced by protocol adapters in Task 1.3 |

> **CRITICAL PATH CHECK:** Delete `packages/core/src/compressors/config.ts` (49 LOC). Do **NOT** delete `packages/core/src/config.ts` (107 LOC, engine config resolver).

Cleanup steps in Task 1.1:
1. Update `packages/core/src/compressors/index.ts` so `CompressorSet` and `ContentRouter` keep only the 5 lean birth compressors: `json`, `logs`, `diff`, `search`, `code` (plus clean passthrough when nothing matches or shrinks). Remove `shapeStats`/`FragmentCrusher`/`TemplateReformatter`/`HtmlExtractor`/`TabularCrusher`/`ConfigCrusher`/`TextCompressor` imports and exports.
2. Update `packages/core/src/index.ts` to remove `export * from "./livezone.ts"`.
3. Update `packages/core/src/types.ts` to prune deleted `ContentType` variants (`"html" | "tabular" | "config" | "fragment"`) if unused, and keep `Engine` compiling cleanly with a minimal birth-only pass in `packages/core/src/compress.ts` during Milestone 1 (Milestone 2 replaces the live-zone/history mechanics with `lifecycle.ts`).
4. Update `packages/proxy/src/index.ts` to remove the `normalize.ts` re-export and export the new adapter interfaces instead.
5. Delete `packages/core/test/template.test.ts` and prune test cases for deleted compressors in `packages/core/test/compressors.test.ts`. Update any `livezone`-specific assertions in `packages/core/test/engine.test.ts` and `engine-properties.test.ts` to match the transitional Milestone 1 behavior (full I1–I12 lifecycle tests land in Milestone 2).

### Task 1.2 — Implement Canonical IR (`packages/core/src/ir.ts`)

Create `packages/core/src/ir.ts` and export it from `packages/core/src/index.ts`.

Requirements (align field names with [ENGINEERING_SPEC.md](./ENGINEERING_SPEC.md)):
- **Canonical request representation**: `CanonicalRequest` containing `protocol` (`"openai-chat" | "openai-responses" | "anthropic" | "gemini"`), `model`, `system` blocks, `tools` definitions, `messages` (ordered array of `CanonicalMessage`), `stream` flag, and a lossless `opaque` bag holding every top-level provider field (`temperature`, `top_p`, `reasoning_effort`, `thinking`, `generationConfig`, `safetySettings`, `metadata`, `cache_control`, etc.).
- **Canonical content parts**: typed discriminated union covering:
  - `text` (`text: string`, optional `opaque`)
  - `tool_use` / `tool_call` (`id`, `name`, `argsRaw` or `args`, `strict?: boolean`, optional `opaque`)
  - `tool_result` (`toolCallId`, `toolName?`, `content: CanonicalPart[] | string`, `isError?`, optional `opaque`)
  - `image` (`mimeType`, `data` / `url`, optional `opaque`)
  - `thinking` / `reasoning` (strictly opaque pass-through — **never compressed or mutated**)
  - `opaque` (catch-all for any unknown provider block type)
- **Lossless opaque field preservation (hard requirement):**
  - DeepSeek `reasoning_content` on assistant messages survives parse → serialize byte-for-byte untouched.
  - Gemini `thoughtSignature` (and `thought: true` parts) survives parse → serialize untouched.
  - Anthropic `thinking` and `redacted_thinking` blocks (including `signature` and `data`) and `cache_control` markers survive parse → serialize untouched.
  - Unknown extra properties on messages, parts, tools, and top-level payloads survive round-trip untouched.
- **Stable canonical hashing helper**: provide deterministic canonical serialization / SHA-256 helpers for prefix matching and byte-identity verification in Milestone 2.

### Task 1.3 — Implement Protocol Adapters & Zero-Buffering SSE Usage Tee (`packages/proxy/src/adapters/`)

Create `packages/proxy/src/adapters/`:
- `packages/proxy/src/adapters/types.ts` — `ProtocolAdapter` interface:
  - `readonly name: ProtocolName`
  - `match(method: string, path: string, body?: unknown): boolean`
  - `parseRequest(rawBody: Buffer, path: string): CanonicalRequest | null` (returns `null` to fail-open on unsupported/unparseable payloads)
  - `serializeRequest(req: CanonicalRequest, originalBody: Buffer): Buffer` (returns `originalBody` untouched when `mutated === false`!)
  - `parseResponseUsage(rawJson: unknown): UsageTelemetry | null`
  - `parseSseEvent(eventName: string | null, dataLine: string): UsageTelemetry | null`
- `packages/proxy/src/adapters/openai.ts` — handles:
  - `POST /chat/completions`, `/v1/chat/completions` (including DeepSeek `reasoning_content` and `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`, OpenAI `prompt_tokens_details.cached_tokens`, tool calls, multi-part content, images).
  - `POST /responses`, `/v1/responses` (OpenAI Responses API `input` items, `function_call`, `function_call_output`, `instructions`, `input_tokens_details.cached_tokens`).
- `packages/proxy/src/adapters/anthropic.ts` — handles:
  - `POST /v1/messages`, `/messages` (`system` string or array, `messages` with `text` / `tool_use` / `tool_result` / `image` / `thinking` / `redacted_thinking`, `cache_control` preservation, SSE `message_start` + `message_delta` usage including `input_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `output_tokens`).
- `packages/proxy/src/adapters/gemini.ts` — handles:
  - `POST /v1beta/models/<model>:generateContent`, `:streamGenerateContent`, and `/v1/models/<model>:*` (`systemInstruction`, `contents` with `parts` including `text`, `functionCall`, `functionResponse`, `inlineData`, `thought`, `thoughtSignature`, `tools.functionDeclarations`, response `usageMetadata.promptTokenCount` + `cachedContentTokenCount` + `candidatesTokenCount`).
- `packages/proxy/src/adapters/sse-usage.ts` (or `index.ts`) — **Zero-buffering SSE usage tee**:
  - Implemented as a lightweight `Transform` / observer hooked onto the upstream response stream.
  - **Every chunk is pushed downstream immediately** (`callback(null, chunk)` — never holds chunks waiting for full SSE frames or response completion).
  - Maintains only a small rolling line buffer (capped, e.g. 64 KiB max line scratch) to extract `event:` / `data:` lines and feed `adapter.parseSseEvent(...)`.
  - On stream end, emits merged `UsageTelemetry` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `outputTokens`, `ttftMs` measured at first downstream chunk).
  - Never throws into the response pipeline; malformed SSE frames are silently ignored so streaming never breaks (I5).
- `packages/proxy/src/adapters/index.ts` — adapter registry and `selectAdapter(method, path)`.

### Task 1.4 — Rewire `packages/proxy/src/server.ts`

Refactor `packages/proxy/src/server.ts`:
1. Keep existing routing guarantees:
   - `/p/<project>/<rest>` prefix stripping and project attribution.
   - `GET /health` returning proxy version, upstream base, active profile/config summary, and session count.
   - `maxBodyBytes` ceiling (default 32 MiB) passing oversized bodies straight through.
   - Non-matching routes (e.g., `/models`, `/embeddings`, unknown endpoints) forwarded byte-transparently.
2. Dispatch compressible requests via `selectAdapter(req.method, path)`:
   - Parse raw body into `CanonicalRequest`.
   - Pass through `engine` (using Milestone 1 birth-only adapter bridge until Milestone 2 lands).
   - Serialize back via `adapter.serializeRequest(...)`. If no mutation occurred, forward the **exact original `rawBody` Buffer**.
3. Attach the zero-buffering SSE usage tee on `text/event-stream` responses (and lightweight JSON usage parse on small non-streaming JSON responses without delaying headers/status). Record `UsageTelemetry` into `stats` and (in Milestone 2) feed it back into the engine's closed-loop cache model.
4. **Fail-open (I5):** Wrap body parse, engine invocation, and serialization in `try/catch`; on *any* error, forward original `rawBody` unmodified and log a compact warning without failing the client request.
5. Update `packages/proxy/src/upstream.ts` if needed so upstream URL resolution cleanly supports generic `TDS_UPSTREAM_URL` alongside existing `TDS_COPILOT_API_URL` / `GITHUB_COPILOT_*` env vars (preserving backward compatibility and `CTXROOM_*` aliases).

### Milestone 1 Verification Gate

Add/update tests:
- `packages/core/test/ir.test.ts` — Canonical IR round-trip and opaque-field preservation (DeepSeek `reasoning_content`, Gemini `thoughtSignature`, Anthropic `thinking` + `redacted_thinking` + `cache_control`).
- `packages/proxy/test/adapters.test.ts` — For OpenAI (Chat + Responses), Anthropic, and Gemini:
  - Unmodified round-trip identity (exact field preservation, no dropped keys).
  - Non-streaming JSON usage extraction and chunked/split-boundary SSE usage extraction (verify zero-buffering: first chunk arrives before stream finishes).
  - Malformed JSON and malformed SSE fail-open without throwing or dropping data.
- `packages/proxy/test/proxy.test.ts` — Proxy routes OpenAI, Anthropic, and Gemini endpoints, preserves `/p/<project>/...` and `/health`, and fails open on malformed JSON.

Run and include exact output in your Gate Report:
```bash
npm run check
npm test
```
Stop at Milestone 1 Gate and await Lead Boss review.

---

## 4. Milestone 2 — Two-Phase Lifecycle Engine, Atomic Rebase, CCR v2 & 3 Auto-Profiles

**Goal:** Build the core v2 innovation — an epoch-frozen, two-phase context lifecycle engine with atomic multi-class rebasing, multimodal/tool-args CCR v2 storage, closed-loop cache TTL estimation, and three automatic cost/compute profiles (`short-ttl-cloud`, `persistent-cache`, `local-compute`).

### Task 2.1 — Upgrade `unwrap.ts` & Tighten the 5 Lean Birth Compressors

1. **`packages/core/src/unwrap.ts`**:
   - Add / harden wrapper detectors for:
     - **DeepSeek Harness (DSH)**: `<path>...</path>\n<type>...</type>\n<content>...</content>` file reads (with `N: ` line-numbered content), `Found N matches` grep outputs, and `(Showing lines X-Y of Z...)` footers.
     - **Claude Code**: `<system-reminder>` boundaries (tagged for reminder dedup, never mangled), numbered file read wrappers (`cat -n` / `→` tabs), and tool truncation notices.
     - **Codex CLI**: shell output headers (`Command exited with code ...`, `Wall time: ...`, `Output:`) and file chunk wrappers.
   - Ensure unwrap/rewrap is strictly lossless when the inner block passes through unchanged.
2. **5 lean birth compressors (`packages/core/src/compressors/`)**:
   - `json.ts` (`JsonCrusher`) — schema-preserving array/object crushing; never corrupts small JSON (< threshold).
   - `logs.ts` (`LogCrusher`) — error/warning retention + volatile-normalized deduplication/RLE.
   - `diff.ts` (`DiffCrusher`) — preserve file headers, hunks, and `+`/`-` changes while trimming verbose unchanged context.
   - `search.ts` (`SearchCrusher`) — upgrade to compact **grouped-by-file format** (emit each file path once as a header, then indented `line: snippet` rows, capping repetitive per-file matches with explicit `... (+N more matches)` markers).
   - `code.ts` (`CodeCompressor`) — keep imports/signatures/structural landmarks while collapsing large repetitive implementation bodies only when CCR is enabled and the block exceeds the birth threshold.
   - Verify every compressor strictly shrinks output (`tokensAfter < tokensBefore`, I3/I4) or returns unchanged passthrough.

### Task 2.2 — Upgrade CCR v2 (`packages/core/src/ccr.ts`) & MCP Server (`packages/mcp/src/index.ts`)

1. **`packages/core/src/ccr.ts`**:
   - Support three entry kinds:
     - `"text"` (default — backward-compatible with existing 12-hex handles)
     - `"image"` (stores base64/binary payload + metadata sidecar `{ kind: "image", mimeType, bytes, width?, height?, createdAt }`)
     - `"tool_args"` (stores exact original tool-call JSON arguments + metadata sidecar `{ kind: "tool_args", toolName, toolCallId, bytes, createdAt }`)
   - Write metadata sidecar cleanly alongside content-addressed blob (atomic tmp+rename writes, same `maxEntries` cap and TTL cleanup so sidecars are evicted together with blobs).
   - Preserve `store(text)` signature for compatibility and add typed `storeEntry(entry)` / `retrieveEntry(hash, opts)` APIs.
   - Guarantee byte-exact round-trip (I9) for all three kinds.
2. **`packages/mcp/src/index.ts`**:
   - Update `tds_retrieve` to handle `text`, `image`, and `tool_args` entries cleanly:
     - `text` and `tool_args`: return exact original UTF-8 text (with `offset` / `maxChars` windowing).
     - `image`: return MCP image content block (`{ type: "image", data, mimeType }`) or descriptive metadata + retrieval details per MCP spec.
   - Update `tds_stats` to expose v2 breakdown (entry counts by kind, total bytes, plus v2 local stats summary including token savings, billed dollars, cache-bust penalties, and peak-context metrics).
   - Keep `SERVER_INFO.version` in lockstep with `packages/mcp/package.json`.

### Task 2.3 — Implement Two-Phase Lifecycle Engine (`packages/core/src/lifecycle.ts`)

Create `packages/core/src/lifecycle.ts` and integrate it into `Engine` (`packages/core/src/compress.ts`, `packages/core/src/config.ts`, `packages/core/src/types.ts`).

Core state & mechanics (follow exact formulas and invariants I1–I12 in [ENGINEERING_SPEC.md](./ENGINEERING_SPEC.md)):
1. **Session Registry & Prefix Matching**:
   - Match incoming `CanonicalRequest` to an existing session by longest matching canonical message prefix (handling retries, branching/forking, and multi-session concurrency cleanly).
   - Track the current **epoch** (`epochId`, `frozenPrefixHash`, `frozenMessages`, `turnCount`, `lastTurnTs`, `lastRebaseTurn`).
2. **Structural Context Indexes** (maintained incrementally per session):
   - **File Read/Write/Edit Graph**: parse tool calls & tool results (`read`, `write`, `edit`, `apply_patch`, DSH `<path>` tags, etc.) to track which file paths were read, written, or edited at which message indices. Any earlier read of path $P$ superseded by a newer read/write/edit of $P$ is marked evictable.
   - **Reminder Dedup Index**: detect repeated `<system-reminder>` blocks or identical harness boilerplate injected across turns; mark older duplicate occurrences evictable while preserving the latest copy.
3. **Phase 1 — Birth Pass ($S = 0$, every turn)**:
   - Inspect **only** newly arrived suffix messages beyond the frozen prefix (so mutated prefix length $S = 0$ — zero KV-cache impact!).
   - Run the 5 lean birth compressors on eligible new tool results (never touch system prompts, user prompts, assistant text, or opaque `thinking`/`reasoning` blocks).
   - Store originals in CCR v2 before replacing with `[tds:compressed <hash> · ...]` markers.
   - Append the birth-processed suffix into the session's frozen send-form.
   - **Warm-turn guarantee (I2):** When no rebase fires on turn $t$, every message in the frozen prefix `[0 .. frozenLen - 1]` is emitted **byte-for-byte identically** to turn $t - 1$.
4. **Phase 2 — Atomic Multi-Class Epoch Rebase (I11)**:
   - Fires **only** when authorized by the Cache Model (`cache-model.ts`): natural cold cache boundary, profitable Equation-2 warm rebase, or `local-compute` context-ceiling crossing.
   - **All 5 eviction classes execute together in one single atomic pass** (never staggered across consecutive turns, which would pay repeated prefix bust penalties):
     1. **Superseded file reads** → replace with compact pointer stub referencing latest read/edit turn + CCR handle.
     2. **Duplicate system reminders / boilerplate** → drop older duplicate reminder blocks, keeping latest copy intact.
     3. **Aged image payloads** (outside protected recent tail) → offload to CCR v2 (`kind: "image"`) and replace with compact text stub carrying CCR handle + MIME/byte metadata.
     4. **Bulky historical tool-call arguments** (outside protected recent tail, e.g., large `write` file contents or giant patch strings) → offload original args to CCR v2 (`kind: "tool_args"`) and fold into **strict-mode-safe valid JSON** (preserving required keys and types per tool schema, e.g., shortening string values to compact `[tds:tool_args <hash> · N chars]` markers rather than breaking JSON structure or dropping required fields!).
     5. **Aged bulky tool outputs** (beyond active tail window, e.g., old logs/diffs/search outputs/code dumps) → collapse to compact 1–2 line summary + CCR handle.
   - Protect the recent active tail (last $K$ turns / current working tool-call pair) so active reasoning never loses immediate context.
   - Freeze the entire rebased history as the new epoch (`epochId++`), recording exact `mutatedPrefixTokens` ($S$) and `reclaimedTokens` ($\Delta$).

### Task 2.4 — Closed-Loop Cache Model & 3 Auto-Profiles (`packages/core/src/cache-model.ts`)

Create `packages/core/src/cache-model.ts` and export it from `packages/core/src/index.ts`.

1. **Closed-Loop Per-`(provider, model)` TTL Estimator**:
   - Ingests real `UsageTelemetry` (`inputTokens`, `cachedInputTokens`, `cacheWriteTokens`, `turnGapMs`) after each response.
   - Tracks observed cache hits vs. cold misses as a function of inter-turn idle time $\Delta t$, updating a conservative per-`(provider, model)` TTL estimate without requiring hard-coded brittle assumptions alone.
   - Distinguishes genuine cold boundaries from active warm cache hits (critical for DeepSeek's persistent cache).
2. **Equation-2 Warm Rebase Gate**:
   - Given current frozen prefix size $P$, earliest mutation offset (producing mutated prefix tail $S$), reclaimable tokens $\Delta$, provider cache read discount $c$ (where cached reads cost $c \times \text{uncached}$, so a warm bust costs $(1 - c) \cdot S$ equivalent uncached tokens, plus cache write surcharge if applicable e.g. Anthropic), and conservative remaining-turns horizon $H$:
   - Trigger warm rebase **only** when expected net savings over $H$ strictly exceeds the bust penalty by a safety margin (per exact Equation 2 in [ENGINEERING_SPEC.md](./ENGINEERING_SPEC.md)).
   - Never trigger an idle-based cold rebase if the provider profile is `persistent-cache` and telemetry has not observed a cold miss!
3. **3 Auto-Profiles** (auto-selected from `(provider, model, upstreamBase)` unless explicitly overridden by `TDS_PROFILE`):
   - **`short-ttl-cloud`** (default for Gemini, Anthropic Claude, OpenAI, GitHub Copilot):
     - ~5-minute TTL prior (refined closed-loop).
     - Piggybacks atomic rebase onto natural cold boundaries (zero extra bust cost!) and allows Equation-2 warm rebase only when ROI clearly beats `(1 - c) * S`.
   - **`persistent-cache`** (default for DeepSeek models / DeepSeek API):
     - Persistent prefix cache prior — **zero idle-based false-positive cold busts**.
     - Relies on birth compression ($S = 0$) plus high-bar Equation-2 warm rebase only when reclaimable bloat $\Delta$ unambiguously outweighs bust cost.
   - **`local-compute`** (default for `127.0.0.1` / `localhost` / Ollama / llama.cpp / vLLM / MLX upstreams or `TDS_PROFILE=local-compute`):
     - **Context-Ceiling mode** with configurable `maxActiveTokens` (default `28_000`, env `TDS_LOCAL_MAX_TOKENS`).
     - Preserves KV cache byte-identically on every turn while active context $\le$ `maxActiveTokens`.
     - When active context exceeds `maxActiveTokens`, fires a single Atomic Multi-Class Epoch Rebase targeting a safe hysteresis headroom below `maxActiveTokens` (so it does not thrash on the very next turn).

### Task 2.5 — Upgrade Stats (`packages/proxy/src/stats.ts`) & CLI (`packages/cli/`)

1. **`packages/proxy/src/stats.ts`**:
   - Extend `RequestStats` JSONL schema (backward-compatible with v1 lines) to record:
     - `protocol`, `profile`, `epochId`, `rebaseTriggered`, `rebaseReason` (`"none" | "cold" | "warm-eq2" | "local-ceiling"`)
     - `tokensBefore`, `tokensAfter`, `tokensSaved`, `activeContextTokens`
     - Provider-reported telemetry when available: `upstreamInputTokens`, `upstreamCachedTokens`, `upstreamCacheWriteTokens`, `upstreamOutputTokens`
     - Separate accounting fields: `estimatedCostRawUsd`, `estimatedCostBilledUsd`, `cacheBustPenaltyUsd`, `ttftMs`
   - Update `StatsSummary` to aggregate **tokens**, **real provider-billed dollars**, **cache-bust penalties**, and **peak active context / median TTFT** separately — never mixing token % with dollar %.
2. **`packages/cli/`**:
   - Support environment variables `TDS_PROFILE` (`auto | short-ttl-cloud | persistent-cache | local-compute`) and `TDS_LOCAL_MAX_TOKENS` (default `28000`), plus matching CLI flags on `tds proxy` (`--profile`, `--max-tokens`).
   - Update `tds stats` output in `packages/cli/src/commands.ts` to clearly print separate sections/columns for:
     - Input tokens (`before → after`, `% saved`)
     - Estimated provider-billed dollars (`raw → billed`, `net saved $`, `bust penalties $`)
     - Context & latency (`peak context tok`, `median TTFT ms`, `rebases: cold / warm / ceiling`)
   - Update `tds doctor` and help text to reflect v2 multi-protocol and profile support.

### Milestone 2 Verification Gate

Add comprehensive unit + property tests:
- `packages/core/test/unwrap.test.ts` — DSH `<path>/<content>`, `Found N matches`, Claude Code, Codex wrappers.
- `packages/core/test/compressors.test.ts` — all 5 lean compressors including `SearchCrusher` grouped-by-file output and strict shrink guarantee.
- `packages/core/test/ccr.test.ts` — CCR v2 round-trip for `text`, `image`, and `tool_args` with sidecars, cap eviction, and byte-exact I9 retrieval.
- `packages/core/test/lifecycle.test.ts` & `packages/core/test/engine-properties.test.ts` — explicitly test invariants **I1–I12**:
  - **I2**: Byte-identical frozen prefix on warm turns across multi-turn sessions (SHA-256 equality check).
  - **I11**: Atomic-only rebase (all 5 eviction classes fire in a single epoch transition; zero single-class drift on subsequent warm turns).
  - **Strict-mode tool-call JSON validity**: folded `tool_args` always parse as valid JSON preserving required keys and schema types.
  - **File read/write/edit graph**: superseded reads evicted on rebase while unread/latest files stay intact.
  - **Reminder dedup**: older duplicate `<system-reminder>` blocks removed while latest copy survives.
  - **Local context ceiling**: `local-compute` pins active context $\le$ `maxActiveTokens` after rebase and maintains warm KV stability between rebases.
- `packages/core/test/cache-model.test.ts` — closed-loop TTL updates, Equation-2 gate math (refuses unprofitable warm busts; triggers profitable ones), zero idle cold busts under `persistent-cache`.
- `packages/mcp/test/mcp.test.ts` — `tds_retrieve` for `text`/`image`/`tool_args` and updated `tds_stats`.
- `packages/cli/test/cli.test.ts` — `TDS_PROFILE`, `TDS_LOCAL_MAX_TOKENS`, and updated `tds stats` formatting.

Run and include exact output in your Gate Report:
```bash
npm run check
npm test
```
Stop at Milestone 2 Gate and await Lead Boss review.

---

## 5. Milestone 3 — Deterministic Replay Regression Suite & E2E Proof

**Goal:** Prove v2's real-world economics across all three regimes with a zero-oracle deterministic replay harness that explicitly charges `(1 - c) * S` on every warm cache bust, then verify full end-to-end and built-dist behavior.

### Task 3.1 — Build Multi-Regime Replay Harness (`packages/evals/src/replay-v2.ts`)

Create `packages/evals/src/replay-v2.ts` (and expose an npm script `"eval:v2"` in `package.json`):

- **Zero-oracle rule:** The replay harness feeds requests turn-by-turn into the real v2 `Engine` + `CacheModel` using only information available at request time (timestamps, request payloads, simulated provider cache state from prior turns). No future-turn lookahead!
- **Dual input sources:**
  1. **Committed deterministic synthetic fixtures** (e.g., `packages/evals/src/fixtures-v2.ts` or JSON under `packages/evals/fixtures/`): realistic multi-turn coding sessions containing repeated file reads/edits, `<system-reminder>` injections, search results, large diffs, screenshots/images, bulky `write` tool-call args, and realistic inter-turn idle gaps (short bursts + >5-minute pauses).
  2. **Optional local real traces** via CLI flag `--trace <path>` (supporting `.jsonl` and `.jsonl.zstd` / `.jsonl.zst` DSH session traces via Node's `node:zlib` or `zstd -dc` subprocess fallback; trace files stay external/gitignored and are NEVER committed to the repo).
- **Exact cache-bust accounting:**
  - Simulate each provider's actual KV prefix cache: compare the serialized prompt prefix against the previous turn's cached prefix to compute exact longest-common-prefix (LCP) hit length vs. uncached suffix length.
  - On any warm turn where a mutation occurs inside the cached prefix of length $S$, explicitly charge the full cache-bust penalty $(1 - c) \cdot S$ (plus cache-write premium where applicable, e.g., Anthropic's 1.25× write cost).
  - Track and print separately per regime:
    - Raw vs. compressed input tokens (`% reduction`)
    - Gross dollar savings vs. cache-bust penalties (`bust % of gross`) vs. **net dollar reduction %**
    - Count of warm-turn prefix drifts (must be `0` outside authorized rebases!)
    - Count of idle-based false-positive cold busts (must be `0` for `persistent-cache`!)
    - Peak active context tokens (before vs. after rebase) and KV preservation rate between ceiling rebases (`local-compute`).
- Add a deterministic regression test (`packages/evals/test/replay-v2.test.ts` or integrate into `evals.test.ts`) that runs `replay-v2` on the committed synthetic suite and asserts every acceptance target below.

### Task 3.2 — Target Acceptance Benchmarks

Verify these exact thresholds on the committed synthetic suite (and also run against available local DSH traces if present on disk, reporting both separately in your Gate Report):

| Regime / Profile | Target Acceptance Criteria |
|---|---|
| **`short-ttl-cloud`** (Gemini / Claude / OpenAI) | • **$\ge 40\%$ net dollar reduction** (after all bust penalties)<br>• **Bust penalty $< 5\%$** of gross savings<br>• **0** unintended warm-turn prefix drifts |
| **`persistent-cache`** (DeepSeek) | • **0** idle-based false-positive cold busts<br>• **$\ge 12\%$ net dollar reduction** (v2 core)<br>• **$\ge 25\%$ input token reduction** |
| **`local-compute`** (Ollama / llama.cpp / vLLM / MLX) | • Active context pinned **$\le$ `maxActiveTokens`** after every rebase<br>• **$\ge 30\%$ total prefill token reduction**<br>• KV cache preserved byte-identically between ceiling rebases |

If any metric misses a target, diagnose and fix the engine/profile tuning — **never lower the acceptance bar or massage the accounting**.

### Task 3.3 — Update `e2e/run.ts`, `scripts/smoke-dist.mjs`, and Docs

1. **`e2e/run.ts`**:
   - Exercise the live proxy over loopback across OpenAI, Anthropic, and Gemini wire formats.
   - Assert warm-turn frozen prefix byte-identity across consecutive turns.
   - Assert atomic multi-class rebase on a cold/ceiling transition + CCR v2 retrieval (`text`, `image`, `tool_args`) through the real `CcrStore`.
   - Assert SSE streaming zero-buffering and usage stats recording.
2. **`scripts/smoke-dist.mjs`**:
   - Keep verifying compiled `dist/` works cleanly on Node `>= 20` (CLI startup, MCP handshake + `tds_retrieve`/`tds_stats`, proxy compression on OpenAI + Anthropic/Gemini request).
   - Also run the tarball sanity check (`npm pack --dry-run --workspace packages/<pkg>` for `core`, `proxy`, `mcp`, `cli`) to confirm `dist/index.js`, `.d.ts`, `LICENSE` are included and no `src/` or `*.tsbuildinfo` leaks in (matching `.github/workflows/ci.yml`).
3. **`README.md` & Package READMEs**:
   - Update `README.md`, `packages/cli/README.md`, `packages/proxy/README.md`, `packages/core/README.md`, and `packages/mcp/README.md` to accurately document v2: universal OpenAI/Anthropic/Gemini proxy, two-phase lifecycle + atomic rebase, CCR v2 (`text`/`image`/`tool_args`), 3 auto-profiles (`TDS_PROFILE`, `TDS_LOCAL_MAX_TOKENS`), and updated `tds stats` output.
   - Include only real measured numbers from Task 3.2.

### Milestone 3 Verification Gate

Run every command and include exact output + the `replay-v2` summary table in your Gate Report:

```bash
npm run build
npm run check
npm test
npm run e2e
npm run smoke:dist
npm run eval:v2
for pkg in core proxy mcp cli; do
  npm pack --dry-run --workspace "packages/$pkg"
done
```

Stop at Milestone 3 Gate and await Lead Boss review.

---

## 6. Milestone 4 (v2.1) — Opt-In Deferred Tool Registry (`--defer-tools`)

**Goal:** Cut static tool-schema token bloat on agents with dozens of MCP/built-in tools without breaking prompt cache stability, as an opt-in v2.1 feature (`--defer-tools` / `TDS_DEFER_TOOLS=1`).

### Task 4.1 — Implement Deferred Tool Registry (`packages/proxy/src/tool-registry.ts`)

Create `packages/proxy/src/tool-registry.ts` and wire it cleanly into `packages/proxy/src/server.ts` and `packages/cli/`:

- **Opt-in only**: Disabled by default (`TDS_DEFER_TOOLS=1` or `tds proxy --defer-tools`). When disabled, tool arrays pass through untouched.
- **Hot core allowlist**: Keep essential high-frequency tools (configurable allowlist + built-in defaults such as file read/edit/write, shell/bash, search/grep/glob, `tds_retrieve`, `tds_stats`) pinned in deterministic sorted order at the front of the `tools` array.
- **Deferred catalog & `tds_load_tools` meta-tool**:
  - Strip full JSON schemas of non-core tools from the initial request and inject a compact `tds_load_tools` tool definition listing deferred tool names (plus short 1-line descriptions in a stable catalog order).
  - Pin the core + `tds_load_tools` header identically on every turn so the tool-definition prefix **never drifts** until a deferred tool is explicitly activated.
- **Clean proxy/MCP round-trip handling**:
  - When the model invokes `tds_load_tools({ names: [...] })`, handle the load cleanly (either via proxy-side synthetic tool activation / session registry update or cooperating MCP handler) so newly requested tool schemas are **appended after** the frozen core block in deterministic activation order — preserving the entire core prefix cache.
  - Fail-open: if a provider request uses unsupported tool formats or `tool_choice` forces a deferred tool by name, automatically promote that tool into the active list before forwarding so no request ever fails upstream.

### Task 4.2 — Regression Tests for Deferred Tool Registry

Add `packages/proxy/test/tool-registry.test.ts`:
- **Core tool header stability (zero cache bust)**: across repeated warm turns with no new tool loads, the serialized `tools` array is byte-for-byte identical.
- **Dynamic activation**: requesting a deferred tool via `tds_load_tools` appends its exact original schema without mutating or reordering the pinned core tools, and subsequent calls to that tool succeed end-to-end across OpenAI, Anthropic, and Gemini adapters.
- **Forced `tool_choice` fail-open**: if the client explicitly sets `tool_choice` to a deferred tool name, the tool is auto-promoted so upstream validation passes.
- **Opt-in isolation**: when `--defer-tools` is off, tool arrays are untouched byte-for-byte.

### Milestone 4 Verification Gate

Run and include exact output in your Gate Report:
```bash
npm run build
npm run check
npm test
npm run e2e
npm run smoke:dist
```
Stop at Milestone 4 Gate and await final Lead Boss sign-off.

---

## 7. Quick-Reference File & Invariant Cheat Sheet

### Planned `v2` File Map

```text
packages/core/src/
  ir.ts                  # Milestone 1: Canonical IR + lossless opaque field bags
  lifecycle.ts           # Milestone 2: Session prefix match, file/reminder graphs, Birth + Atomic Rebase
  cache-model.ts         # Milestone 2: Closed-loop TTL estimator, Eq-2 gate, 3 auto-profiles
  ccr.ts                 # Milestone 2: CCR v2 (text, image, tool_args + metadata sidecars)
  unwrap.ts              # Milestone 2: DSH, Claude Code, Codex wrapper unwrap/rewrap
  compress.ts            # Engine orchestrator wiring IR + lifecycle + cache-model + CCR
  config.ts              # Engine config & profile resolution (DO NOT DELETE!)
  compressors/
    index.ts             # ContentRouter (5 lean birth compressors only)
    json.ts              # JsonCrusher
    logs.ts              # LogCrusher
    diff.ts              # DiffCrusher
    search.ts            # SearchCrusher (grouped-by-file format)
    code.ts              # CodeCompressor

packages/proxy/src/
  adapters/
    types.ts             # Milestone 1: ProtocolAdapter + UsageTelemetry interfaces
    openai.ts            # Milestone 1: OpenAI Chat Completions + Responses + DeepSeek fields
    anthropic.ts         # Milestone 1: Anthropic Messages + thinking/cache_control
    gemini.ts            # Milestone 1: Gemini generateContent / streamGenerateContent + thoughtSignature
    sse-usage.ts         # Milestone 1: Zero-buffering SSE chunk tee + usage parser
    index.ts             # Milestone 1: Adapter dispatch
  server.ts              # Milestone 1/2: Multi-protocol proxy, /p/<project>, /health, fail-open I5
  stats.ts               # Milestone 2: Separate tokens, real billed $, bust penalties, peak ctx, TTFT
  tool-registry.ts       # Milestone 4: Opt-in --defer-tools + tds_load_tools

packages/mcp/src/
  index.ts               # Milestone 2: tds_retrieve (text/image/tool_args) + v2 tds_stats

packages/cli/src/
  commands.ts, index.ts  # Milestone 2/4: TDS_PROFILE, TDS_LOCAL_MAX_TOKENS, --defer-tools, v2 stats output

packages/evals/src/
  replay-v2.ts           # Milestone 3: Zero-oracle multi-regime replay harness with (1-c)*S bust accounting
```

### Critical Safety Checklist Before Any Commit

- [ ] `git branch --show-current` is `v2` (never committing v2 work to `main`).
- [ ] `git status --short` and `git diff --cached --name-only` contain **zero** `paper/` files and **zero** `.jsonl.zstd` trace files.
- [ ] Zero third-party runtime dependencies added to any `package.json`.
- [ ] No non-erasable TypeScript syntax (`enum`, `namespace`, constructor parameter properties).
- [ ] Every milestone gate command passes with real, unedited output reported to the Lead Boss.
