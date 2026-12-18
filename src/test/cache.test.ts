import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { PARSE_CACHE_VERSION, ParseCache, defaultParseCachePath } from "../cache.js";
import { parseClaudeCode } from "../parsers/claude-code.js";
import { parseCodex } from "../parsers/codex.js";
import { parseAllHarnesses } from "../parsers/index.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tokledger-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function put(root: string, relPath: string, content: string): Promise<string> {
  const full = path.join(root, ...relPath.split("/"));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

async function putAt(root: string, relPath: string, content: string, mtime: Date): Promise<string> {
  const full = await put(root, relPath, content);
  await utimes(full, mtime, mtime);
  return full;
}

function claudeLine(messageId: string, inputTokens: number): string {
  return JSON.stringify({
    type: "assistant",
    requestId: `req_${messageId}`,
    uuid: `u_${messageId}`,
    sessionId: "sess-cache",
    timestamp: "2026-03-01T10:00:00.000Z",
    cwd: "D:\\proj",
    message: {
      id: messageId,
      model: "claude-sonnet-4-5",
      role: "assistant",
      usage: {
        input_tokens: inputTokens,
        output_tokens: 10,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

async function runClaude(dir: string, cachePath: string, options: { read?: boolean; write?: boolean } = {}) {
  const cache = await ParseCache.load({ cachePath, ...options });
  const result = await parseClaudeCode({ baseDirs: [dir], cache });
  await cache.save();
  return { result, cache };
}

type CacheDoc = { version: number; entries: Record<string, { mtimeMs: number; size: number; events: { id: string; inputTokens: number }[]; warnings: string[] }> };

async function readCacheDoc(cachePath: string): Promise<CacheDoc> {
  return JSON.parse(await readFile(cachePath, "utf8")) as CacheDoc;
}

// ---------------------------------------------------------------------------
// Cache hit
// ---------------------------------------------------------------------------

test("parse cache: a file whose mtime and size match is served from cache without re-reading", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "cache", "parse-cache-v1.json");
  const mtime = new Date(2026, 0, 1, 12, 0, 0);
  // 100 vs 200 keep the file byte-for-byte the same size.
  const file = await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 100), mtime);
  const firstStat = await stat(file);

  const cold = await runClaude(dir, cachePath);
  assert.equal(cold.result.events.length, 1);
  assert.equal(cold.result.events[0]!.inputTokens, 100);
  assert.deepEqual(cold.result.warnings, []);

  // Cache file is versioned and keyed by absolute file path.
  const doc = await readCacheDoc(cachePath);
  assert.equal(doc.version, PARSE_CACHE_VERSION);
  const keys = Object.keys(doc.entries);
  assert.equal(keys.length, 1);
  assert.equal(path.resolve(keys[0]!), path.resolve(file));
  const entry = doc.entries[keys[0]!]!;
  assert.equal(entry.mtimeMs, firstStat.mtimeMs);
  assert.equal(entry.size, firstStat.size);
  assert.equal(entry.events.length, 1);
  assert.deepEqual(entry.warnings, []);

  // Overwrite the content with a same-size, same-mtime change: a real read would see 200.
  await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 200), mtime);
  const rewrittenStat = await stat(file);
  assert.equal(rewrittenStat.size, firstStat.size);
  assert.equal(rewrittenStat.mtimeMs, firstStat.mtimeMs);

  const warm = await runClaude(dir, cachePath);
  assert.equal(warm.cache.size, 1);
  assert.equal(warm.result.events.length, 1);
  assert.equal(warm.result.events[0]!.inputTokens, 100, "warm run must reuse cached events, not re-read the file");
  assert.deepEqual(warm.result.warnings, []);
});

// ---------------------------------------------------------------------------
// Invalidation
// ---------------------------------------------------------------------------

test("parse cache: entries are invalidated when size or mtime changes and reused when both match", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "parse-cache.json");
  const t1 = new Date(2026, 0, 1, 12, 0, 0);
  const t2 = new Date(2026, 0, 2, 12, 0, 0);

  // Cold: 100 @ t1.
  const file = await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 100), t1);
  assert.equal((await runClaude(dir, cachePath)).result.events[0]!.inputTokens, 100);

  // Same mtime, different size (3 -> 4 digits): must re-read.
  await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 1000), t1);
  const afterSizeChange = await runClaude(dir, cachePath);
  assert.equal(afterSizeChange.result.events[0]!.inputTokens, 1000);
  const docAfterSize = await readCacheDoc(cachePath);
  assert.equal(docAfterSize.entries[path.resolve(file)]!.size, (await stat(file)).size);

  // Same size (4 digits), different mtime: must re-read.
  await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 2000), t2);
  const afterMtimeChange = await runClaude(dir, cachePath);
  assert.equal(afterMtimeChange.result.events[0]!.inputTokens, 2000);
  const docAfterMtime = await readCacheDoc(cachePath);
  assert.equal(docAfterMtime.entries[path.resolve(file)]!.mtimeMs, (await stat(file)).mtimeMs);

  // Same size and mtime as the cached entry, different content: served from cache.
  await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 3000), t2);
  const hit = await runClaude(dir, cachePath);
  assert.equal(hit.result.events[0]!.inputTokens, 2000);
});

// ---------------------------------------------------------------------------
// Corrupt cache recovery
// ---------------------------------------------------------------------------

test("parse cache: corrupt, outdated or malformed cache files are discarded and rebuilt", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "parse-cache.json");
  const mtime = new Date(2026, 0, 1, 12, 0, 0);
  const file = await putAt(dir, "projects/sess.jsonl", claudeLine("msg_1", 100), mtime);
  const info = await stat(file);
  await mkdir(path.dirname(cachePath), { recursive: true });

  // 1. Garbage text.
  await writeFile(cachePath, "{ this is not valid json", "utf8");
  const corrupt = await ParseCache.load({ cachePath });
  assert.equal(corrupt.size, 0);
  assert.equal(corrupt.warnings.length, 1);
  assert.match(corrupt.warnings[0]!, /corrupt/);

  const recovered = await runClaude(dir, cachePath);
  assert.equal(recovered.result.events.length, 1);
  assert.equal(recovered.result.events[0]!.inputTokens, 100);
  const rebuilt = await readCacheDoc(cachePath);
  assert.equal(rebuilt.version, PARSE_CACHE_VERSION);
  assert.ok(rebuilt.entries[path.resolve(file)]);

  const reloaded = await ParseCache.load({ cachePath });
  assert.equal(reloaded.size, 1);
  assert.deepEqual(reloaded.warnings, []);

  // 2. Wrong version: ignored and rebuilt with the current version.
  await writeFile(cachePath, JSON.stringify({ version: PARSE_CACHE_VERSION + 1, entries: { [file]: { mtimeMs: info.mtimeMs, size: info.size, events: [], warnings: [] } } }), "utf8");
  const outdated = await ParseCache.load({ cachePath });
  assert.equal(outdated.size, 0);
  assert.match(outdated.warnings[0]!, /outdated or corrupt/);
  const afterOutdated = await runClaude(dir, cachePath);
  assert.equal(afterOutdated.result.events[0]!.inputTokens, 100);
  assert.equal((await readCacheDoc(cachePath)).version, PARSE_CACHE_VERSION);

  // 3. Structurally invalid entry (bad event shape): dropped, then rebuilt by a fresh parse.
  await writeFile(
    cachePath,
    JSON.stringify({
      version: PARSE_CACHE_VERSION,
      entries: { [file]: { mtimeMs: info.mtimeMs, size: info.size, events: [{ id: 5 }], warnings: [] } },
    }),
    "utf8",
  );
  const invalidEntry = await ParseCache.load({ cachePath });
  assert.equal(invalidEntry.size, 0);
  const afterInvalid = await runClaude(dir, cachePath);
  assert.equal(afterInvalid.result.events[0]!.inputTokens, 100);
  assert.ok((await readCacheDoc(cachePath)).entries[path.resolve(file)]);
});

// ---------------------------------------------------------------------------
// Pruning
// ---------------------------------------------------------------------------

test("parse cache: entries for files that no longer exist are pruned on save", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "parse-cache.json");
  const mtime = new Date(2026, 0, 1, 12, 0, 0);
  const fileA = await putAt(dir, "projects/a.jsonl", claudeLine("msg_a", 100), mtime);
  const fileB = await putAt(dir, "projects/b.jsonl", claudeLine("msg_b", 200), mtime);

  const first = await runClaude(dir, cachePath);
  assert.equal(first.result.events.length, 2);
  assert.equal(Object.keys((await readCacheDoc(cachePath)).entries).length, 2);

  await unlink(fileB);
  const second = await runClaude(dir, cachePath);
  assert.equal(second.result.events.length, 1);
  assert.equal(second.result.events[0]!.id, "claude-code:msg_a:req_msg_a");

  const doc = await readCacheDoc(cachePath);
  const keys = Object.keys(doc.entries).map((key) => path.resolve(key));
  assert.deepEqual(keys, [path.resolve(fileA)]);
  assert.equal(doc.entries[path.resolve(fileA)]!.events[0]!.inputTokens, 100);
});

// ---------------------------------------------------------------------------
// End-to-end via parseAllHarnesses
// ---------------------------------------------------------------------------

function codexRollout(lines: unknown[]): string {
  return lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
}

test("parseAllHarnesses: warm cache reproduces events and merged warnings across claude, codex and gemini", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "cache", "parse-cache-v1.json");
  const mtime = new Date(2026, 0, 1, 12, 0, 0);

  const claudeFile = await putAt(
    dir,
    "claude/proj/sess.jsonl",
    [claudeLine("msg_1", 100), '{"type":"user","usage": broken'].join("\n") + "\n",
    mtime,
  );
  const codexFile = await putAt(
    dir,
    "codex/rollout-a.jsonl",
    codexRollout([
      { timestamp: "2026-03-02T10:00:00.000Z", type: "session_meta", payload: { id: "codex-cache", cwd: "D:\\proj" } },
      { timestamp: "2026-03-02T10:00:01.000Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } },
      {
        timestamp: "2026-03-02T10:00:05.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 100, reasoning_output_tokens: 20 },
          },
        },
      },
      '{"type":"event_msg","payload":{"type":"token_count", broken',
    ]),
    mtime,
  );
  const geminiFile = await putAt(
    dir,
    "gemini/proj/chats/session-1.json",
    JSON.stringify({
      sessionId: "gem-sess",
      startTime: "2026-03-04T10:00:00.000Z",
      model: "gemini-2.5-pro",
      messages: [{ id: "g1", timestamp: "2026-03-04T10:00:05.000Z", type: "gemini", tokens: { input: 50, output: 5, cached: 0, thoughts: 0 } }],
    }),
    mtime,
  );

  const cold = await parseAllHarnesses({ baseDirs: [dir], baseDirsByHarness: { "qwen-cli": [] }, cachePath });
  assert.equal(cold.events.length, 3);
  assert.deepEqual(cold.warnings, ["claude-code: skipped 1 malformed line(s)", "codex: skipped 1 malformed line(s)"]);

  const codexEvent = cold.events.find((e) => e.harness === "codex")!;
  assert.equal(codexEvent.outputTokens, 80);
  assert.equal(codexEvent.reasoningTokens, 20);
  assert.equal(codexEvent.cacheReadTokens, 50);
  assert.equal(codexEvent.inputTokens, 150);

  const doc = await readCacheDoc(cachePath);
  assert.deepEqual(Object.keys(doc.entries).map((key) => path.resolve(key)).sort(), [claudeFile, codexFile, geminiFile].map((p) => path.resolve(p)).sort());

  // Second run: every file is a cache hit, yet events and aggregate warnings are identical.
  const warm = await parseAllHarnesses({ baseDirs: [dir], baseDirsByHarness: { "qwen-cli": [] }, cachePath });
  assert.deepEqual(warm, cold);

  // Touch one file's mtime: only its warning counts must still fold correctly with the cached ones.
  await putAt(dir, "claude/proj/sess.jsonl", [claudeLine("msg_1", 100), '{"type":"user","usage": broken'].join("\n") + "\n", new Date(2026, 0, 3, 12, 0, 0));
  const mixed = await parseAllHarnesses({ baseDirs: [dir], baseDirsByHarness: { "qwen-cli": [] }, cachePath });
  assert.deepEqual(mixed, cold);
});

test("parseAllHarnesses: noCache bypasses reading the cache and refreshes it with fresh results", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "parse-cache.json");
  const mtime = new Date(2026, 0, 1, 12, 0, 0);
  const file = await putAt(dir, "claude/sess.jsonl", claudeLine("msg_1", 100), mtime);

  const cold = await parseAllHarnesses({ baseDirs: [dir], cachePath });
  assert.equal(cold.events[0]!.inputTokens, 100);

  // Same size and mtime, different content: normal warm run serves the cached value...
  await putAt(dir, "claude/sess.jsonl", claudeLine("msg_1", 700), mtime);
  const warm = await parseAllHarnesses({ baseDirs: [dir], cachePath });
  assert.equal(warm.events[0]!.inputTokens, 100);

  // ...while noCache re-reads the file and writes the fresh result back into the cache.
  const fresh = await parseAllHarnesses({ baseDirs: [dir], cachePath, noCache: true });
  assert.equal(fresh.events.length, 1);
  assert.equal(fresh.events[0]!.inputTokens, 700);

  const doc = await readCacheDoc(cachePath);
  assert.equal(doc.entries[path.resolve(file)]!.events[0]!.inputTokens, 700);

  const afterFresh = await parseAllHarnesses({ baseDirs: [dir], cachePath });
  assert.equal(afterFresh.events[0]!.inputTokens, 700);
});

test("parse cache: default cache path is ~/.cache/tokledger/parse-cache-v1.json", () => {
  assert.equal(defaultParseCachePath(), path.join(os.homedir(), ".cache", "tokledger", "parse-cache-v1.json"));
});

test("parse cache: a read-failure warning is cached and restored on the next run", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "parse-cache.json");
  // A codex rollout with only a truncated token_count line still yields a warning, which is cached.
  const file = await putAt(
    dir,
    "codex/session.jsonl",
    codexRollout(['{"type":"event_msg","payload":{"type":"token_count", broken']),
    new Date(2026, 0, 1, 12, 0, 0),
  );
  const cache = await ParseCache.load({ cachePath });
  const cold = await parseCodex({ baseDirs: [dir], cache });
  await cache.save();
  assert.deepEqual(cold.events, []);
  assert.deepEqual(cold.warnings, ["codex: skipped 1 malformed line(s)"]);
  assert.ok((await readCacheDoc(cachePath)).entries[path.resolve(file)]);

  const warmCache = await ParseCache.load({ cachePath });
  const warm = await parseCodex({ baseDirs: [dir], cache: warmCache });
  assert.deepEqual(warm, cold);
});
