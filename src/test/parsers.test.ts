import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import zlib from "node:zlib";
import { parseAntigravity } from "../parsers/antigravity.js";
import { parseClaudeCode } from "../parsers/claude-code.js";
import { parseCline } from "../parsers/cline.js";
import { parseCodex } from "../parsers/codex.js";
import { parseCopilotCli } from "../parsers/copilot-cli.js";
import { parseCursor } from "../parsers/cursor.js";
import { parseGeminiCli } from "../parsers/gemini-cli.js";
import { parseAllHarnesses } from "../parsers/index.js";
import { parseKiloCode } from "../parsers/kilo-code.js";
import { parseOpencode } from "../parsers/opencode.js";
import { parsePi } from "../parsers/pi.js";
import { parseQwenCli } from "../parsers/qwen-cli.js";
import { parseRooCode } from "../parsers/roo-code.js";
import { parseWindsurf } from "../parsers/windsurf.js";
import { hasZstdDecompress } from "../parsers/util.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tokledger-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function put(root: string, relPath: string, content: string): Promise<string> {
  const full = path.join(root, ...relPath.split("/"));
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, "utf8");
  return full;
}

function jsonl(items: unknown[]): string {
  return items.map((item) => (typeof item === "string" ? item : JSON.stringify(item))).join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Claude Code
// ---------------------------------------------------------------------------

function claudeUsage(input: number, output: number, cacheRead: number, cacheWrite: number) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  };
}

function claudeAssistant(opts: {
  messageId: string;
  requestId?: string;
  uuid: string;
  timestamp: string;
  usage: ReturnType<typeof claudeUsage>;
  model?: string;
  sessionId?: string;
  cwd?: string;
}) {
  return {
    type: "assistant",
    requestId: opts.requestId,
    uuid: opts.uuid,
    sessionId: opts.sessionId ?? "sess-1",
    timestamp: opts.timestamp,
    cwd: opts.cwd ?? "D:\\projects\\demo",
    message: {
      id: opts.messageId,
      model: opts.model ?? "claude-sonnet-4-5",
      role: "assistant",
      usage: opts.usage,
    },
  };
}

test("claude-code: parses assistant usage, dedupes streaming entries keeping highest tokens", async (t) => {
  const dir = await tempDir(t);
  const lines = [
    { type: "user", uuid: "u1", sessionId: "sess-1", timestamp: "2026-03-01T10:00:00.000Z", message: { role: "user", content: "hello" } },
    // First streaming write (lower token count).
    claudeAssistant({
      messageId: "msg_1",
      requestId: "req_1",
      uuid: "a1",
      timestamp: "2026-03-01T10:00:05.000Z",
      usage: claudeUsage(10, 5, 100, 20),
    }),
    // Completed write of the same message (highest total).
    claudeAssistant({
      messageId: "msg_1",
      requestId: "req_1",
      uuid: "a2",
      timestamp: "2026-03-01T10:00:06.000Z",
      usage: claudeUsage(12, 50, 100, 20),
    }),
    // Later stray entry with fewer tokens must not replace the completed one.
    claudeAssistant({
      messageId: "msg_1",
      requestId: "req_1",
      uuid: "a3",
      timestamp: "2026-03-01T10:00:07.000Z",
      usage: claudeUsage(1, 1, 0, 0),
    }),
    // Distinct request id => distinct event; no cwd so projectPath is omitted.
    {
      type: "assistant",
      requestId: "req_2",
      uuid: "a4",
      sessionId: "sess-1",
      timestamp: "2026-03-01T10:01:00.000Z",
      message: { id: "msg_2", model: "claude-opus-5-5", role: "assistant", usage: claudeUsage(7, 3, 0, 0) },
    },
    // Zero-token entry is ignored.
    claudeAssistant({
      messageId: "msg_3",
      requestId: "req_3",
      uuid: "a5",
      timestamp: "2026-03-01T10:02:00.000Z",
      usage: claudeUsage(0, 0, 0, 0),
    }),
    // Invalid timestamp is skipped with a warning.
    claudeAssistant({
      messageId: "msg_4",
      requestId: "req_4",
      uuid: "a6",
      timestamp: "not-a-date",
      usage: claudeUsage(5, 5, 0, 0),
    }),
    '{"type":"user","usage": nope',
  ];
  await put(dir, "project-a/sess-1.jsonl", jsonl(lines));
  // Second project nested deeper, with a truncated JSON line.
  await put(
    dir,
    "project-b/sub/sess-2.jsonl",
    jsonl([
      claudeAssistant({
        messageId: "msg_9",
        requestId: "req_9",
        uuid: "b1",
        timestamp: "2026-03-02T08:00:00.000Z",
        usage: claudeUsage(100, 20, 0, 0),
        sessionId: "sess-2",
      }),
      '{"type":"assistant","message":{"usage": broken',
    ]),
  );

  const result = await parseClaudeCode({ baseDirs: [dir] });

  assert.equal(result.events.length, 3);
  const first = result.events.find((e) => e.id === "claude-code:msg_1:req_1");
  assert.ok(first, "deduped msg_1 event exists");
  assert.deepEqual(
    {
      harness: first.harness,
      sessionId: first.sessionId,
      timestamp: first.timestamp,
      model: first.model,
      inputTokens: first.inputTokens,
      outputTokens: first.outputTokens,
      cacheReadTokens: first.cacheReadTokens,
      cacheWriteTokens: first.cacheWriteTokens,
      reasoningTokens: first.reasoningTokens,
      projectPath: first.projectPath,
    },
    {
      harness: "claude-code",
      sessionId: "sess-1",
      timestamp: "2026-03-01T10:00:06.000Z",
      model: "claude-sonnet-4-5",
      inputTokens: 12,
      outputTokens: 50,
      cacheReadTokens: 100,
      cacheWriteTokens: 20,
      reasoningTokens: 0,
      projectPath: "D:\\projects\\demo",
    },
  );

  const second = result.events.find((e) => e.id === "claude-code:msg_2:req_2");
  assert.ok(second);
  assert.equal(second.model, "claude-opus-5-5");
  assert.equal(second.projectPath, undefined);
  assert.equal(second.inputTokens + second.outputTokens, 10);

  const third = result.events.find((e) => e.id === "claude-code:msg_9:req_9");
  assert.ok(third);
  assert.equal(third.sessionId, "sess-2");
  assert.equal(third.inputTokens, 100);

  assert.ok(result.warnings.some((w) => w === "claude-code: skipped 2 malformed line(s)"), `expected malformed warning, got ${JSON.stringify(result.warnings)}`);
  assert.ok(result.warnings.some((w) => w.includes("invalid timestamp")), `expected timestamp warning, got ${JSON.stringify(result.warnings)}`);
});

test("claude-code: missing directory returns empty result with found=false and no warning", async (t) => {
  const dir = await tempDir(t);
  const result = await parseClaudeCode({ baseDirs: [path.join(dir, "does-not-exist")] });
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.found, false);
});

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

type CodexUsage = {
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_input_tokens?: number;
  output_tokens: number;
  reasoning_output_tokens: number;
  total_tokens?: number;
};

function codexTokenCount(timestamp: string, info: { last?: CodexUsage; total?: CodexUsage }) {
  const payloadInfo: Record<string, unknown> = { model_context_window: 128000 };
  if (info.last) payloadInfo.last_token_usage = info.last;
  if (info.total) payloadInfo.total_token_usage = info.total;
  return { timestamp, type: "event_msg", payload: { type: "token_count", info: payloadInfo } };
}

test("codex: prefers last_token_usage, maps cached input to cacheRead and keeps non-cached input", async (t) => {
  const dir = await tempDir(t);
  const lines = [
    { timestamp: "2026-03-02T10:00:00.000Z", type: "session_meta", payload: { id: "codex-sess-1", cwd: "D:\\projects\\codex-demo" } },
    { timestamp: "2026-03-02T10:00:01.000Z", type: "turn_context", payload: { model: "gpt-5.6-sol" } },
    codexTokenCount("2026-03-02T10:00:05.000Z", {
      last: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 },
      total: { input_tokens: 1000, cached_input_tokens: 400, cache_write_input_tokens: 0, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 },
    }),
    codexTokenCount("2026-03-02T10:01:00.000Z", {
      last: { input_tokens: 600, cached_input_tokens: 100, cache_write_input_tokens: 0, output_tokens: 50, reasoning_output_tokens: 5, total_tokens: 650 },
      total: { input_tokens: 1600, cached_input_tokens: 500, cache_write_input_tokens: 0, output_tokens: 150, reasoning_output_tokens: 25, total_tokens: 1750 },
    }),
    // Cumulative-only line: diffed against the previous cumulative snapshot (1600/500/150/25).
    codexTokenCount("2026-03-02T10:02:00.000Z", {
      total: { input_tokens: 2000, cached_input_tokens: 600, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 30, total_tokens: 2200 },
    }),
    // Missing info => ignored.
    { timestamp: "2026-03-02T10:03:00.000Z", type: "event_msg", payload: { type: "token_count", info: null } },
    "not json at all",
    '{"type":"event_msg","payload":{"type":"token_count","info":',
  ];
  await put(dir, "2026/03/02/rollout-2026-03-02T10-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl", jsonl(lines));

  const result = await parseCodex({ baseDirs: [dir] });
  assert.equal(result.events.length, 3);
  const [e0, e1, e2] = result.events;
  assert.ok(e0 && e1 && e2);

  assert.equal(e0.id, "codex:codex-sess-1:2026-03-02T10:00:05.000Z:0");
  assert.equal(e0.harness, "codex");
  assert.equal(e0.sessionId, "codex-sess-1");
  assert.equal(e0.model, "gpt-5.6-sol");
  assert.equal(e0.projectPath, "D:\\projects\\codex-demo");
  assert.equal(e0.timestamp, "2026-03-02T10:00:05.000Z");
  // 1000 input includes 400 cached => 600 non-cached input, 400 cacheRead.
  // output_tokens (100) includes reasoning (20) => outputTokens 80, reasoningTokens 20.
  assert.deepEqual([e0.inputTokens, e0.outputTokens, e0.cacheReadTokens, e0.cacheWriteTokens, e0.reasoningTokens], [600, 80, 400, 0, 20]);
  assert.equal(e0.outputTokens + e0.reasoningTokens, 100, "outputTokens + reasoningTokens equals raw output_tokens");
  assert.equal(e0.inputTokens + e0.outputTokens + e0.cacheReadTokens + e0.cacheWriteTokens + e0.reasoningTokens, 1100);

  assert.equal(e1.timestamp, "2026-03-02T10:01:00.000Z");
  assert.deepEqual([e1.inputTokens, e1.outputTokens, e1.cacheReadTokens, e1.cacheWriteTokens, e1.reasoningTokens], [500, 45, 100, 0, 5]);
  assert.equal(e1.outputTokens + e1.reasoningTokens, 50);

  // Delta: input 400, cached 100, output 50, reasoning 5 => non-cached input 300, output 45, reasoning 5.
  assert.equal(e2.timestamp, "2026-03-02T10:02:00.000Z");
  assert.deepEqual([e2.inputTokens, e2.outputTokens, e2.cacheReadTokens, e2.cacheWriteTokens, e2.reasoningTokens], [300, 45, 100, 0, 5]);
  assert.equal(e2.outputTokens + e2.reasoningTokens, 50);
  for (const event of result.events) {
    assert.ok(event.outputTokens >= 0 && event.reasoningTokens >= 0);
  }

  assert.ok(result.warnings.some((w) => w === "codex: skipped 2 malformed line(s)"), `expected malformed warning, got ${JSON.stringify(result.warnings)}`);
});

test("codex: cumulative-only logs are diffed between snapshots and handle counter resets", async (t) => {
  const dir = await tempDir(t);
  const lines = [
    { timestamp: "2026-03-02T10:00:00.000Z", type: "session_meta", payload: { session_id: "codex-cum" } },
    codexTokenCount("2026-03-02T10:00:05.000Z", {
      total: { input_tokens: 500, cached_input_tokens: 100, output_tokens: 50, reasoning_output_tokens: 10 },
    }),
    codexTokenCount("2026-03-02T10:00:10.000Z", {
      total: { input_tokens: 900, cached_input_tokens: 300, output_tokens: 80, reasoning_output_tokens: 15 },
    }),
    // Cumulative counter reset (e.g. log compaction): counts in full.
    codexTokenCount("2026-03-02T10:00:15.000Z", {
      total: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 },
    }),
    codexTokenCount("2026-03-02T10:00:20.000Z", {
      total: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 20, reasoning_output_tokens: 0 },
    }),
  ];
  await put(dir, "rollout-cum.jsonl", jsonl(lines));

  const result = await parseCodex({ baseDirs: [dir] });
  assert.equal(result.events.length, 4);
  const tuples = result.events.map((e) => [e.inputTokens, e.outputTokens, e.cacheReadTokens, e.cacheWriteTokens, e.reasoningTokens]);
  // Raw output deltas are 50/30/10/10; reasoning deltas 10/5/0/0 are carved out of output.
  assert.deepEqual(tuples, [
    [400, 40, 100, 0, 10],
    [200, 25, 200, 0, 5],
    [100, 10, 0, 0, 0],
    [0, 10, 50, 0, 0],
  ]);
  // Every event keeps outputTokens + reasoningTokens equal to its raw output_tokens.
  assert.deepEqual(
    result.events.map((e) => e.outputTokens + e.reasoningTokens),
    [50, 30, 10, 10],
  );
  // No turn_context in this file => model falls back to "unknown".
  assert.ok(result.events.every((e) => e.model === "unknown"));
  assert.ok(result.events.every((e) => e.sessionId === "codex-cum"));
  assert.ok(result.events.every((e) => e.projectPath === undefined));
  // Without the reset, the diffs sum to the final snapshot (150 raw input = 100 non-cached + 50 cached, 20 raw output).
  // The reset re-counts its own session in full: overall = pre-reset snapshot (900 raw input, 80 raw output)
  // + the reset session's final snapshot (150 raw input, 20 raw output).
  const sum = (pick: (e: (typeof result.events)[number]) => number) => result.events.reduce((acc, e) => acc + pick(e), 0);
  assert.equal(sum((e) => e.inputTokens), 700); // non-cached input across all events
  assert.equal(sum((e) => e.cacheReadTokens), 350);
  assert.equal(sum((e) => e.inputTokens + e.cacheReadTokens), 1050);
  // Output is split into non-reasoning output (85) and reasoning (15); together they equal raw output (100).
  assert.equal(sum((e) => e.outputTokens), 85);
  assert.equal(sum((e) => e.reasoningTokens), 15);
  assert.equal(sum((e) => e.outputTokens + e.reasoningTokens), 100);

  assert.deepEqual(result.warnings, []);
});

test("codex: falls back to the rollout UUID for the session and tolerates cached > input", async (t) => {
  const dir = await tempDir(t);
  const lines = [
    codexTokenCount("2026-03-02T10:00:05.000Z", {
      last: { input_tokens: 50, cached_input_tokens: 80, output_tokens: 10, reasoning_output_tokens: 0 },
    }),
  ];
  await put(dir, "2026/03/02/rollout-2026-03-02T10-00-00-11111111-2222-3333-4444-555555555555.jsonl", jsonl(lines));

  const result = await parseCodex({ baseDirs: [dir] });
  assert.equal(result.events.length, 1);
  const event = result.events[0]!;
  assert.equal(event.sessionId, "11111111-2222-3333-4444-555555555555");
  assert.equal(event.id, "codex:11111111-2222-3333-4444-555555555555:2026-03-02T10:00:05.000Z:0");
  // cached_input_tokens (80) exceeds input_tokens (50): input is left untouched, never negative.
  assert.equal(event.inputTokens, 50);
  assert.equal(event.cacheReadTokens, 80);
  assert.equal(event.outputTokens, 10);
  assert.equal(event.reasoningTokens, 0);
  assert.equal(event.outputTokens + event.reasoningTokens, 10); // raw output_tokens
});

test("codex: a session resumed across multiple rollout files keeps distinct event ids", async (t) => {
  const dir = await tempDir(t);
  const meta = { timestamp: "2026-03-02T10:00:00.000Z", type: "session_meta", payload: { id: "codex-resumed", cwd: "D:\\proj" } };
  await put(
    dir,
    "2026/03/02/rollout-part-1.jsonl",
    jsonl([
      meta,
      codexTokenCount("2026-03-02T10:00:05.000Z", { last: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10, reasoning_output_tokens: 0 } }),
    ]),
  );
  await put(
    dir,
    "2026/03/02/rollout-part-2.jsonl",
    jsonl([
      meta,
      codexTokenCount("2026-03-02T11:00:05.000Z", { last: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 20, reasoning_output_tokens: 0 } }),
      codexTokenCount("2026-03-02T11:00:10.000Z", { last: { input_tokens: 300, cached_input_tokens: 0, output_tokens: 30, reasoning_output_tokens: 0 } }),
    ]),
  );

  const result = await parseCodex({ baseDirs: [dir] });
  assert.equal(result.events.length, 3);
  const ids = result.events.map((e) => e.id);
  assert.equal(new Set(ids).size, 3, `ids must be unique across rollout files: ${JSON.stringify(ids)}`);
  assert.deepEqual(ids, [
    "codex:codex-resumed:2026-03-02T10:00:05.000Z:0",
    "codex:codex-resumed:2026-03-02T11:00:05.000Z:0",
    "codex:codex-resumed:2026-03-02T11:00:10.000Z:1",
  ]);
  assert.ok(result.events.every((e) => e.sessionId === "codex-resumed"));
  // The second file keeps its own cumulative baseline (it does not diff against the first file).
  assert.deepEqual(
    result.events.map((e) => [e.inputTokens, e.cacheReadTokens, e.outputTokens]),
    [
      [100, 0, 10],
      [150, 50, 20],
      [300, 0, 30],
    ],
  );
  // Raw outputs were 10, 20, 30 with zero reasoning.
  assert.deepEqual(
    result.events.map((e) => e.outputTokens + e.reasoningTokens),
    [10, 20, 30],
  );
});

test("codex: reads zstd-compressed rollouts when the runtime supports zstd", async (t) => {
  if (!hasZstdDecompress()) {
    t.skip("zstd decompression is not available in this Node.js runtime");
    return;
  }
  const compress = (zlib as unknown as { zstdCompressSync: (input: Buffer) => Buffer }).zstdCompressSync;
  const dir = await tempDir(t);
  const lines = jsonl([
    { timestamp: "2026-03-02T10:00:00.000Z", type: "session_meta", payload: { id: "codex-zst" } },
    { timestamp: "2026-03-02T10:00:01.000Z", type: "turn_context", payload: { model: "gpt-4o" } },
    codexTokenCount("2026-03-02T10:00:05.000Z", {
      last: { input_tokens: 200, cached_input_tokens: 50, output_tokens: 20, reasoning_output_tokens: 0 },
    }),
  ]);
  await put(dir, "rollout-zst.jsonl.zst", "");
  await writeFile(path.join(dir, "rollout-zst.jsonl.zst"), compress(Buffer.from(lines, "utf8")));
  await writeFile(path.join(dir, "rollout-broken.jsonl.zst"), Buffer.from("not a zstd frame"));

  const result = await parseCodex({ baseDirs: [dir] });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.sessionId, "codex-zst");
  assert.equal(result.events[0]!.model, "gpt-4o");
  assert.deepEqual(
    [result.events[0]!.inputTokens, result.events[0]!.outputTokens, result.events[0]!.cacheReadTokens, result.events[0]!.reasoningTokens],
    [150, 20, 50, 0],
  );
  assert.equal(result.events[0]!.outputTokens + result.events[0]!.reasoningTokens, 20); // raw output_tokens
  assert.ok(result.warnings.some((w) => w.includes("could not decompress 1 .zst")), `expected zst warning, got ${JSON.stringify(result.warnings)}`);
});

test("codex: missing directory returns empty result with found=false", async (t) => {
  const dir = await tempDir(t);
  const result = await parseCodex({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.found, false);
});

// ---------------------------------------------------------------------------
// OpenCode
// ---------------------------------------------------------------------------

test("opencode: reads JSON message storage in both shapes, skips non-assistant and reports corrupt files", async (t) => {
  const dir = await tempDir(t);
  const created = Date.UTC(2026, 2, 3, 10, 0, 0);
  await put(
    dir,
    "storage/message/sess-json/msg_a.json",
    JSON.stringify({
      id: "msg_a",
      sessionID: "sess-json",
      role: "assistant",
      modelID: "claude-sonnet-4-5",
      time: { created, completed: created + 5000 },
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 30, write: 10 } },
    }),
  );
  // Wrapped { info, parts } shape used by newer JSON exports.
  await put(
    dir,
    "storage/message/sess-json/msg_b.json",
    JSON.stringify({
      info: {
        id: "msg_b",
        sessionID: "sess-json",
        role: "assistant",
        modelID: "gpt-5.6-sol",
        time: { created },
        tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [],
    }),
  );
  await put(
    dir,
    "storage/message/sess-json/msg_user.json",
    JSON.stringify({ id: "msg_user", sessionID: "sess-json", role: "user", time: { created }, text: "hi" }),
  );
  await put(
    dir,
    "storage/message/sess-json/msg_zero.json",
    JSON.stringify({
      id: "msg_zero",
      sessionID: "sess-json",
      role: "assistant",
      modelID: "claude-sonnet-4-5",
      time: { created },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  );
  await put(dir, "storage/message/sess-json/msg_broken.json", "{ not json");
  // No sessionID => derived from the directory name; model given as an object id.
  await put(
    dir,
    "storage/message/sess-path/msg_c.json",
    JSON.stringify({
      role: "assistant",
      model: { id: "gemini-2.5-pro" },
      time: { created },
      tokens: { input: 7, output: 3, reasoning: 1, cache: { read: 2, write: 0 } },
    }),
  );

  const result = await parseOpencode({ baseDirs: [dir] });
  const ids = result.events.map((e) => e.id).sort();
  assert.deepEqual(ids, ["opencode:msg_a", "opencode:msg_b", "opencode:msg_c"]);

  const a = result.events.find((e) => e.id === "opencode:msg_a")!;
  assert.equal(a.harness, "opencode");
  assert.equal(a.sessionId, "sess-json");
  assert.equal(a.model, "claude-sonnet-4-5");
  assert.equal(a.timestamp, "2026-03-03T10:00:00.000Z");
  assert.deepEqual([a.inputTokens, a.outputTokens, a.cacheReadTokens, a.cacheWriteTokens, a.reasoningTokens], [100, 20, 30, 10, 5]);

  const b = result.events.find((e) => e.id === "opencode:msg_b")!;
  assert.equal(b.model, "gpt-5.6-sol");
  assert.deepEqual([b.inputTokens, b.outputTokens, b.cacheReadTokens, b.cacheWriteTokens, b.reasoningTokens], [1, 2, 0, 0, 0]);

  const c = result.events.find((e) => e.id === "opencode:msg_c")!;
  assert.equal(c.sessionId, "sess-path");
  assert.equal(c.model, "gemini-2.5-pro");
  assert.deepEqual([c.inputTokens, c.outputTokens, c.cacheReadTokens, c.cacheWriteTokens, c.reasoningTokens], [7, 3, 2, 0, 1]);

  assert.ok(result.warnings.some((w) => w.includes("1 unreadable or malformed JSON file")), `expected malformed warning, got ${JSON.stringify(result.warnings)}`);
});

test("opencode: reads SQLite legacy message table and new session_message table, deduping against JSON storage", async (t) => {
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    t.skip("node:sqlite is not available in this Node.js runtime");
    return;
  }
  const created = Date.UTC(2026, 2, 4, 9, 0, 0);

  // Legacy schema: message table holding the assistant message JSON in `data`.
  {
    const dir = await tempDir(t);
    const db = new sqlite.DatabaseSync(path.join(dir, "opencode.db"));
    db.exec("CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)");
    const insert = db.prepare("INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)");
    insert.run(
      "m1",
      "sess-db",
      created,
      created,
      JSON.stringify({
        id: "m1",
        sessionID: "sess-db",
        role: "assistant",
        modelID: "claude-sonnet-4-5",
        time: { created },
        tokens: { input: 400, output: 40, reasoning: 4, cache: { read: 100, write: 20 } },
      }),
    );
    insert.run("m2", "sess-db", created, created, JSON.stringify({ id: "m2", sessionID: "sess-db", role: "user", time: { created }, text: "hi" }));
    db.close();

    const result = await parseOpencode({ baseDirs: [dir] });
    assert.equal(result.events.length, 1);
    const event = result.events[0]!;
    assert.equal(event.id, "opencode:m1");
    assert.equal(event.sessionId, "sess-db");
    assert.equal(event.model, "claude-sonnet-4-5");
    assert.equal(event.timestamp, "2026-03-04T09:00:00.000Z");
    assert.deepEqual(
      [event.inputTokens, event.outputTokens, event.cacheReadTokens, event.cacheWriteTokens, event.reasoningTokens],
      [400, 40, 100, 20, 4],
    );
    assert.deepEqual(result.warnings, []);
  }

  // Newer schema: session_message table with a `type` column; model stored as an object.
  {
    const dir = await tempDir(t);
    const db = new sqlite.DatabaseSync(path.join(dir, "opencode.db"));
    db.exec(
      "CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL)",
    );
    const insert = db.prepare("INSERT INTO session_message (id, session_id, type, seq, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?)");
    insert.run(
      "s1",
      "sess-v2",
      "assistant",
      1,
      created,
      created,
      JSON.stringify({
        time: { created },
        agent: "build",
        model: { id: "deepseek-v4-pro", providerID: "deepseek" },
        tokens: { input: 900, output: 90, reasoning: 9, cache: { read: 300, write: 0 } },
      }),
    );
    insert.run("s2", "sess-v2", "user", 2, created, created, JSON.stringify({ time: { created }, text: "hi" }));
    insert.run(
      "s3",
      "sess-v2",
      "assistant",
      3,
      created,
      created,
      JSON.stringify({ time: { created }, model: { id: "deepseek-v4-pro" }, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } }),
    );
    db.close();
    // Same message id also present in JSON storage must be counted once.
    await put(
      dir,
      "storage/message/sess-v2/s1.json",
      JSON.stringify({
        id: "s1",
        sessionID: "sess-v2",
        role: "assistant",
        modelID: "deepseek-v4-pro",
        time: { created },
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      }),
    );

    const result = await parseOpencode({ baseDirs: [dir] });
    assert.equal(result.events.length, 1);
    const event = result.events[0]!;
    assert.equal(event.id, "opencode:s1");
    assert.equal(event.sessionId, "sess-v2");
    assert.equal(event.model, "deepseek-v4-pro");
    assert.deepEqual(
      [event.inputTokens, event.outputTokens, event.cacheReadTokens, event.cacheWriteTokens, event.reasoningTokens],
      [900, 90, 300, 0, 9],
    );
    assert.deepEqual(result.warnings, []);
  }

  // Unknown schema produces a clear warning instead of crashing.
  {
    const dir = await tempDir(t);
    const db = new sqlite.DatabaseSync(path.join(dir, "opencode.db"));
    db.exec("CREATE TABLE something_else (id TEXT)");
    db.close();
    const result = await parseOpencode({ baseDirs: [dir] });
    assert.deepEqual(result.events, []);
    assert.ok(result.warnings.some((w) => w.includes("unsupported schema")), `expected schema warning, got ${JSON.stringify(result.warnings)}`);
  }
});

test("opencode: missing directory returns empty result with found=false", async (t) => {
  const dir = await tempDir(t);
  const result = await parseOpencode({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.found, false);
});

// ---------------------------------------------------------------------------
// Gemini CLI
// ---------------------------------------------------------------------------

test("gemini-cli: parses gemini messages with tokens under chats/session-*.json", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "project-a/chats/session-2026-03-04T10-00-abc.json",
    JSON.stringify({
      sessionId: "gem-sess-1",
      projectHash: "abc",
      startTime: "2026-03-04T10:00:00.000Z",
      lastUpdated: "2026-03-04T10:05:00.000Z",
      messages: [
        { id: "u1", timestamp: "2026-03-04T10:00:00.000Z", type: "user", content: "secret prompt" },
        {
          id: "g1",
          timestamp: "2026-03-04T10:00:05.000Z",
          type: "gemini",
          content: "secret answer",
          model: "gemini-2.5-pro",
          tokens: { input: 1000, output: 200, cached: 300, thoughts: 50, tool: 0, total: 1550 },
        },
        {
          id: "g2",
          timestamp: "2026-03-04T10:00:10.000Z",
          type: "gemini",
          model: "gemini-2.5-flash",
          tokens: { input: 100, output: 50, cached: 0, thoughts: 10, tool: 0, total: 160 },
        },
        { id: "info1", timestamp: "2026-03-04T10:00:11.000Z", type: "info", content: "info" },
        { id: "g3", timestamp: "2026-03-04T10:00:12.000Z", type: "gemini", model: "gemini-2.5-flash", content: "no usage here" },
      ],
    }),
  );
  // File directly under chats/ with no explicit sessionId/model/message timestamps.
  await put(
    dir,
    "chats/session-root.json",
    JSON.stringify({
      startTime: "2026-03-05T08:00:00.000Z",
      model: "gemini-2.5-flash",
      messages: [{ type: "gemini", tokens: { input: 10, output: 5, cached: 0, thoughts: 0 } }],
    }),
  );
  // Ignored: wrong file name, wrong folder, and a malformed session file.
  await put(dir, "project-a/chats/notes.json", JSON.stringify({ messages: [] }));
  await put(dir, "project-a/other/session-ignored.json", JSON.stringify({ sessionId: "nope", messages: [] }));
  await put(dir, "project-b/chats/session-broken.json", "{ broken");

  const result = await parseGeminiCli({ baseDirs: [dir] });
  assert.equal(result.events.length, 3);

  const g1 = result.events.find((e) => e.id === "gemini-cli:gem-sess-1:g1")!;
  assert.ok(g1);
  assert.equal(g1.harness, "gemini-cli");
  assert.equal(g1.sessionId, "gem-sess-1");
  assert.equal(g1.model, "gemini-2.5-pro");
  assert.equal(g1.timestamp, "2026-03-04T10:00:05.000Z");
  assert.deepEqual([g1.inputTokens, g1.outputTokens, g1.cacheReadTokens, g1.cacheWriteTokens, g1.reasoningTokens], [1000, 200, 300, 0, 50]);

  const g2 = result.events.find((e) => e.id === "gemini-cli:gem-sess-1:g2")!;
  assert.equal(g2.model, "gemini-2.5-flash");
  assert.deepEqual([g2.inputTokens, g2.outputTokens, g2.cacheReadTokens, g2.cacheWriteTokens, g2.reasoningTokens], [100, 50, 0, 0, 10]);

  const root = result.events.find((e) => e.id === "gemini-cli:session-root:0")!;
  assert.ok(root);
  assert.equal(root.timestamp, "2026-03-05T08:00:00.000Z");
  assert.equal(root.model, "gemini-2.5-flash");
  assert.deepEqual([root.inputTokens, root.outputTokens], [10, 5]);

  assert.ok(result.warnings.some((w) => w.includes("1 malformed session file")), `expected malformed doc warning, got ${JSON.stringify(result.warnings)}`);
});

test("gemini-cli: missing directory returns empty result with found=false", async (t) => {
  const dir = await tempDir(t);
  const result = await parseGeminiCli({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.found, false);
});

// ---------------------------------------------------------------------------
// Copilot CLI
// ---------------------------------------------------------------------------

test("copilot-cli: parses session.shutdown per-model metrics and workspace cwd", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "session-state/sess-1/workspace.yaml",
    "id: sess-1\ncwd: D:\\Projects\\demo\nsummary_count: 1\n",
  );
  await put(
    dir,
    "session-state/sess-1/events.jsonl",
    jsonl([
      { type: "session.start", timestamp: "2026-03-01T10:00:00.000Z", data: { sessionId: "sess-1", selectedModel: "gpt-5" } },
      { type: "assistant.message", timestamp: "2026-03-01T10:00:05.000Z", data: { messageId: "m1", outputTokens: 20 } },
      {
        type: "session.shutdown",
        timestamp: "2026-03-01T10:05:00.000Z",
        data: {
          modelMetrics: {
            "claude-sonnet-4-5": {
              usage: {
                inputTokens: 100,
                outputTokens: 40,
                cacheReadTokens: 1000,
                cacheWriteTokens: 50,
                reasoningTokens: 10,
              },
            },
          },
        },
      },
    ]),
  );
  const result = await parseCopilotCli({ baseDirs: [dir] });
  assert.equal(result.found, true);
  // Shutdown totals replace per-message counts so nothing is double counted.
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0]!, {
    id: "copilot-cli:sess-1:shutdown:0:claude-sonnet-4-5",
    harness: "copilot-cli",
    sessionId: "sess-1",
    timestamp: "2026-03-01T10:05:00.000Z",
    model: "claude-sonnet-4-5",
    inputTokens: 100,
    outputTokens: 40,
    cacheReadTokens: 1000,
    cacheWriteTokens: 50,
    reasoningTokens: 10,
    projectPath: "D:\\Projects\\demo",
  });
  assert.deepEqual(result.warnings, []);
});

test("copilot-cli: falls back to assistant.message output tokens for live sessions without shutdown", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "session-state/live-sess/events.jsonl",
    jsonl([
      { type: "session.start", timestamp: "2026-03-02T09:00:00.000Z", data: { sessionId: "live-sess", selectedModel: "claude-sonnet-4-5" } },
      { type: "assistant.message", timestamp: "2026-03-02T09:00:30.000Z", data: { messageId: "m0", outputTokens: 5 } },
      { type: "session.model_change", timestamp: "2026-03-02T09:01:00.000Z", data: { newModel: "gpt-5" } },
      { type: "assistant.message", timestamp: "2026-03-02T09:02:00.000Z", data: { messageId: "m1", outputTokens: 15 } },
      { type: "assistant.message", timestamp: "2026-03-02T09:03:00.000Z", data: { messageId: "m2", outputTokens: 25 } },
      '{"type":"assistant.message", broken',
    ]),
  );
  const result = await parseCopilotCli({ baseDirs: [dir] });
  assert.equal(result.events.length, 3);
  const byId = new Map(result.events.map((event) => [event.id, event]));
  assert.equal(byId.get("copilot-cli:live-sess:m0")!.model, "claude-sonnet-4-5");
  assert.equal(byId.get("copilot-cli:live-sess:m0")!.outputTokens, 5);
  assert.equal(byId.get("copilot-cli:live-sess:m1")!.model, "gpt-5");
  assert.equal(byId.get("copilot-cli:live-sess:m1")!.outputTokens, 15);
  assert.equal(byId.get("copilot-cli:live-sess:m1")!.inputTokens, 0);
  assert.equal(byId.get("copilot-cli:live-sess:m2")!.model, "gpt-5");
  assert.equal(byId.get("copilot-cli:live-sess:m2")!.outputTokens, 25);
  assert.ok(result.warnings.some((warning) => /skipped 1 malformed line/.test(warning)));
});

test("copilot-cli: session-store.db assistant_usage_events wins over event files for that session", async (t) => {
  const dir = await tempDir(t);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(path.join(dir, "session-store.db"));
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT);
    CREATE TABLE assistant_usage_events (
      id TEXT PRIMARY KEY, session_id TEXT, model TEXT, created_at TEXT,
      input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER,
      cache_write_tokens INTEGER, reasoning_tokens INTEGER
    );
  `);
  db.prepare("INSERT INTO sessions (id, cwd) VALUES (?, ?)").run("db-sess", "/work/db-project");
  db.prepare("INSERT INTO assistant_usage_events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    "evt-1",
    "db-sess",
    "claude-sonnet-4-5",
    "2026-03-03T12:00:00.000Z",
    200,
    50,
    400,
    0,
    5,
  );
  db.close();

  await put(
    dir,
    "session-state/db-sess/events.jsonl",
    jsonl([
      { type: "session.start", timestamp: "2026-03-03T11:59:00.000Z", data: { sessionId: "db-sess" } },
      { type: "assistant.message", timestamp: "2026-03-03T12:00:01.000Z", data: { messageId: "m1", outputTokens: 50 } },
    ]),
  );

  const result = await parseCopilotCli({ baseDirs: [dir] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.id, "copilot-cli:db:evt-1");
  assert.equal(result.events[0]!.sessionId, "db-sess");
  assert.equal(result.events[0]!.projectPath, "/work/db-project");
  assert.equal(result.events[0]!.inputTokens, 200);
  assert.equal(result.events[0]!.cacheReadTokens, 400);
});

test("copilot-cli: missing directory reports found=false and no warnings", async (t) => {
  const dir = await tempDir(t);
  const result = await parseCopilotCli({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(result, { events: [], warnings: [], found: false });
});

// ---------------------------------------------------------------------------
// Cline / Roo Code task logs
// ---------------------------------------------------------------------------

function taskRoot(dir: string, taskId: string, file: string): string {
  return `${dir}/${taskId}/${file}`;
}

test("cline: prefers task_metadata model_usage and maps token fields", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    taskRoot("cline-root", "task-a", "task_metadata.json"),
    JSON.stringify({
      cwdOnTaskInitialization: "/work/cline-app",
      model_usage: [
        {
          model_id: "claude-sonnet-4-5",
          model_provider_id: "anthropic",
          tokens_in: 1200,
          tokens_out: 300,
          cache_reads: 800,
          cache_writes: 100,
          timestamp: 1772460000000,
        },
      ],
    }),
  );
  // ui_messages and history also contain usage; must be ignored when metadata has events.
  await put(
    dir,
    taskRoot("cline-root", "task-a", "ui_messages.json"),
    JSON.stringify([
      {
        ts: 1772460000000,
        type: "say",
        say: "api_req_started",
        text: JSON.stringify({ tokensIn: 9999, tokensOut: 9999 }),
      },
    ]),
  );
  const result = await parseCline({ baseDirs: [path.join(dir, "cline-root")] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0]!, {
    id: "cline:task-a:metadata:0",
    harness: "cline",
    sessionId: "task-a",
    timestamp: new Date(1772460000000).toISOString(),
    model: "claude-sonnet-4-5",
    inputTokens: 1200,
    outputTokens: 300,
    cacheReadTokens: 800,
    cacheWriteTokens: 100,
    reasoningTokens: 0,
    projectPath: "/work/cline-app",
  });
});

test("cline: falls back to ui_messages api_req_started and then api_conversation_history", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    taskRoot("cline-root", "task-ui", "ui_messages.json"),
    JSON.stringify([
      { ts: 1772460000000, type: "say", say: "text", text: "hello" },
      {
        ts: 1772460005000,
        type: "say",
        say: "api_req_started",
        text: JSON.stringify({ tokensIn: 500, tokensOut: 60, cacheReads: 50, cacheWrites: 10 }),
      },
    ]),
  );
  await put(
    dir,
    taskRoot("cline-root", "task-ui", "api_conversation_history.json"),
    JSON.stringify([{ role: "assistant", ts: 1772460005000, usage: { inputTokens: 9999, outputTokens: 9999 } }]),
  );
  await put(
    dir,
    taskRoot("cline-root", "task-history", "api_conversation_history.json"),
    JSON.stringify([
      { role: "user", ts: 1772460100000, content: "hi" },
      {
        role: "assistant",
        ts: 1772460110000,
        modelInfo: { id: "gpt-5" },
        usage: { inputTokens: 400, outputTokens: 80, cacheReadInputTokens: 20, cacheWriteInputTokens: 5 },
      },
    ]),
  );
  await put(dir, taskRoot("cline-root", "task-empty", "task_metadata.json"), JSON.stringify({ model_usage: [] }));

  const result = await parseCline({ baseDirs: [path.join(dir, "cline-root")] });
  assert.equal(result.events.length, 2);
  const byId = new Map(result.events.map((event) => [event.id, event]));
  const ui = byId.get("cline:task-ui:ui:api_req_started:1")!;
  assert.equal(ui.inputTokens, 500);
  assert.equal(ui.outputTokens, 60);
  assert.equal(ui.cacheReadTokens, 50);
  assert.equal(ui.cacheWriteTokens, 10);
  const history = byId.get("cline:task-history:history:1")!;
  assert.equal(history.model, "gpt-5");
  assert.equal(history.inputTokens, 400);
  assert.equal(history.outputTokens, 80);
  assert.equal(history.cacheReadTokens, 20);
  assert.equal(history.cacheWriteTokens, 5);
});

test("roo-code: parses Roo task metadata and tolerates malformed files", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    taskRoot("roo-root", "roo-task-1", "task_metadata.json"),
    JSON.stringify({
      workspace: "/work/roo",
      model_usage: [
        { model_id: "gpt-5", tokens_in: 700, tokens_out: 90, cache_reads: 0, cache_writes: 0, timestamp: "2026-03-04T08:00:00.000Z" },
        { model_id: "broken", tokens_in: 5, tokens_out: 5, timestamp: "not-a-date" },
      ],
    }),
  );
  await put(dir, taskRoot("roo-root", "roo-task-2", "task_metadata.json"), "{not json");
  const result = await parseRooCode({ baseDirs: [path.join(dir, "roo-root")] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.harness, "roo-code");
  assert.equal(result.events[0]!.sessionId, "roo-task-1");
  assert.equal(result.events[0]!.model, "gpt-5");
  assert.equal(result.events[0]!.projectPath, "/work/roo");
  assert.ok(result.warnings.some((warning) => /roo-code: skipped 1 malformed task file/.test(warning)));
  assert.ok(result.warnings.some((warning) => /roo-code: skipped 1 usage entry with an invalid timestamp/.test(warning)));

  const missing = await parseRooCode({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});

// ---------------------------------------------------------------------------
// parseAllHarnesses
// ---------------------------------------------------------------------------

test("parseAllHarnesses: runs every parser and reports a status for each harness", async (t) => {
  const dir = await tempDir(t);
  // Nested dirs let claude/codex/opencode/gemini/copilot/cline/roo each be "not found" or "empty"
  // without cross-contaminating each other's base directories.
  const result = await parseAllHarnesses({ baseDirs: [path.join(dir, "empty-root")], cachePath: path.join(dir, "cache", "parse-cache.json") });
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(
    result.harnessStatuses.map((status) => [status.harness, status.status, status.eventCount, status.sessionCount]),
    [
      ["claude-code", "not-found", 0, 0],
      ["codex", "not-found", 0, 0],
      ["opencode", "not-found", 0, 0],
      ["gemini-cli", "not-found", 0, 0],
      ["copilot-cli", "not-found", 0, 0],
      ["cline", "not-found", 0, 0],
      ["roo-code", "not-found", 0, 0],
      ["kilo-code", "not-found", 0, 0],
      ["qwen-cli", "not-found", 0, 0],
      ["pi", "not-found", 0, 0],
      ["antigravity", "not-found", 0, 0],
      ["cursor", "not-found", 0, 0],
      ["windsurf", "not-found", 0, 0],
    ],
  );
  assert.equal(result.harnessStatuses[0]!.label, "Claude Code");
  assert.equal(result.harnessStatuses[4]!.label, "Copilot CLI");
});

// ---------------------------------------------------------------------------
// Kilo Code
// ---------------------------------------------------------------------------

test("kilo-code: parses task metadata under kilocode.kilo-code and ignores fallback files", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "kilo-root/kilo-task-1/task_metadata.json",
    JSON.stringify({
      workspace: "/work/kilo-app",
      model_usage: [
        {
          model_id: "claude-sonnet-4-5",
          tokens_in: 900,
          tokens_out: 120,
          cache_reads: 300,
          cache_writes: 40,
          timestamp: "2026-04-01T10:00:00.000Z",
        },
      ],
    }),
  );
  await put(
    dir,
    "kilo-root/kilo-task-1/ui_messages.json",
    JSON.stringify([
      {
        ts: "2026-04-01T10:00:05.000Z",
        type: "say",
        say: "api_req_started",
        text: JSON.stringify({ tokensIn: 9999, tokensOut: 9999 }),
      },
    ]),
  );

  const result = await parseKiloCode({ baseDirs: [path.join(dir, "kilo-root")] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0]!, {
    id: "kilo-code:kilo-task-1:metadata:0",
    harness: "kilo-code",
    sessionId: "kilo-task-1",
    timestamp: "2026-04-01T10:00:00.000Z",
    model: "claude-sonnet-4-5",
    inputTokens: 900,
    outputTokens: 120,
    cacheReadTokens: 300,
    cacheWriteTokens: 40,
    reasoningTokens: 0,
    projectPath: "/work/kilo-app",
  });

  const missing = await parseKiloCode({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});

// ---------------------------------------------------------------------------
// Qwen Code
// ---------------------------------------------------------------------------

test("qwen-cli: parses gemini-shaped chats/session-*.json under qwen tmp dirs", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "project-a/chats/session-2026-04-02T10-00-q.json",
    JSON.stringify({
      sessionId: "qwen-sess-1",
      startTime: "2026-04-02T10:00:00.000Z",
      lastUpdated: "2026-04-02T10:05:00.000Z",
      model: "qwen3-coder-plus",
      messages: [
        { id: "u1", timestamp: "2026-04-02T10:00:00.000Z", type: "user", content: "secret prompt" },
        {
          id: "q1",
          timestamp: "2026-04-02T10:00:05.000Z",
          type: "gemini",
          content: "secret answer",
          model: "qwen3-coder-plus",
          tokens: { input: 800, output: 150, cached: 120, thoughts: 30, tool: 0, total: 1100 },
        },
        { id: "info1", timestamp: "2026-04-02T10:00:06.000Z", type: "info", content: "info" },
      ],
    }),
  );
  // Ignored: wrong file name and wrong folder.
  await put(dir, "project-a/chats/notes.json", JSON.stringify({ messages: [] }));
  await put(dir, "project-a/other/session-ignored.json", JSON.stringify({ messages: [] }));
  // Malformed session document is skipped with a warning.
  await put(dir, "project-b/chats/session-broken.json", "{ broken");

  const result = await parseQwenCli({ baseDirs: [dir] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 1);
  assert.deepEqual(result.events[0]!, {
    id: "qwen-cli:qwen-sess-1:q1",
    harness: "qwen-cli",
    sessionId: "qwen-sess-1",
    timestamp: "2026-04-02T10:00:05.000Z",
    model: "qwen3-coder-plus",
    inputTokens: 800,
    outputTokens: 150,
    cacheReadTokens: 120,
    cacheWriteTokens: 0,
    reasoningTokens: 30,
  });
  assert.ok(
    result.warnings.some((warning) => /qwen-cli: skipped 1 malformed session file/.test(warning)),
    `expected malformed session warning, got ${JSON.stringify(result.warnings)}`,
  );

  const missing = await parseQwenCli({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});

// ---------------------------------------------------------------------------
// Pi
// ---------------------------------------------------------------------------

test("pi: parses session header, assistant messages, standalone usage entries and carves reasoning out of output", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "encoded-project/2026-04-03T09-00-00_pi-sess-1.jsonl",
    jsonl([
      { type: "session", id: "pi-sess-1", version: 3, timestamp: "2026-04-03T09:00:00.000Z", cwd: "/work/pi-project" },
      { type: "message", id: "u1", parentId: null, timestamp: "2026-04-03T09:00:01.000Z", message: { role: "user", content: "secret prompt" } },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-04-03T09:00:05.000Z",
        message: {
          role: "assistant",
          model: "pi-model-1",
          usage: {
            input: 100,
            output: 50,
            cacheRead: 20,
            cacheWrite: 10,
            reasoning: 10,
            totalTokens: 190,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          timestamp: Date.parse("2026-04-03T09:00:05.000Z"),
        },
      },
      {
        type: "usage",
        id: "use-1",
        timestamp: "2026-04-03T09:00:10.000Z",
        kind: "assistant",
        model: "pi-model-2",
        usage: { input: 30, output: 5, cacheRead: 0, cacheWrite: 0, reasoning: 1, totalTokens: 35, cost: { total: 0 } },
      },
      {
        type: "message",
        id: "a-bad-time",
        parentId: "a1",
        timestamp: "not-a-time",
        message: {
          role: "assistant",
          model: "pi-model-1",
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0 } },
        },
      },
      '{"type":"message","usage": broken',
    ]),
  );
  // A second session with no header must not be treated as a Pi log.
  await put(
    dir,
    "other/2026-04-04_plain.jsonl",
    jsonl([{ type: "usage", id: "x", timestamp: "2026-04-04T09:00:00.000Z", model: "m", usage: { input: 5, output: 2 } }]),
  );

  const result = await parsePi({ baseDirs: [dir] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 2);

  const assistant = result.events.find((event) => event.id === "pi:pi-sess-1:a1")!;
  assert.ok(assistant);
  assert.equal(assistant.harness, "pi");
  assert.equal(assistant.sessionId, "pi-sess-1");
  assert.equal(assistant.timestamp, "2026-04-03T09:00:05.000Z");
  assert.equal(assistant.model, "pi-model-1");
  assert.equal(assistant.projectPath, "/work/pi-project");
  // reasoning (10) is carved out of output (50) so it is not counted twice.
  assert.deepEqual(
    [assistant.inputTokens, assistant.outputTokens, assistant.cacheReadTokens, assistant.cacheWriteTokens, assistant.reasoningTokens],
    [100, 40, 20, 10, 10],
  );

  const standalone = result.events.find((event) => event.id === "pi:pi-sess-1:use-1")!;
  assert.ok(standalone);
  assert.equal(standalone.model, "pi-model-2");
  assert.deepEqual(
    [standalone.inputTokens, standalone.outputTokens, standalone.cacheReadTokens, standalone.cacheWriteTokens, standalone.reasoningTokens],
    [30, 4, 0, 0, 1],
  );

  assert.ok(result.warnings.some((warning) => /pi: skipped 1 malformed line/.test(warning)), JSON.stringify(result.warnings));
  assert.ok(result.warnings.some((warning) => /pi: skipped 1 usage entry with an invalid timestamp/.test(warning)), JSON.stringify(result.warnings));

  const missing = await parsePi({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});

test("pi: falls back to the session id in the file name when the header has no id", async (t) => {
  const dir = await tempDir(t);
  await put(
    dir,
    "encoded/2026-04-05T09-00-00_fallback-id.jsonl",
    jsonl([
      { type: "session", version: 3, timestamp: "2026-04-05T09:00:00.000Z" },
      {
        type: "message",
        id: "a1",
        timestamp: "2026-04-05T09:00:03.000Z",
        message: { role: "assistant", model: "pi-model", usage: { input: 12, output: 4, cacheRead: 0, cacheWrite: 0 } },
      },
    ]),
  );
  const result = await parsePi({ baseDirs: [dir] });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0]!.id, "pi:fallback-id:a1");
  assert.equal(result.events[0]!.sessionId, "fallback-id");
});

// ---------------------------------------------------------------------------
// Antigravity
// ---------------------------------------------------------------------------

test("antigravity: reads only brain transcript.jsonl, dedupes step rows keeping highest total", async (t) => {
  const dir = await tempDir(t);
  const sessionId = "11111111-2222-3333-4444-555555555555";
  const transcript = [
    { type: "USER_INPUT", step_index: 0, source: "USER", created_at: "2026-04-05T10:00:00.000Z", content: "secret prompt" },
    {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      source: "MODEL",
      status: "DONE",
      created_at: "2026-04-05T10:00:05.000Z",
      model: "gemini-4-hydrogen-high",
      input_tokens: 100,
      output_tokens: 50,
      cache_read_tokens: 200,
    },
    // Duplicate streaming/rewrite row for the same step: lower total must not replace the first.
    {
      type: "PLANNER_RESPONSE",
      step_index: 1,
      source: "MODEL",
      status: "RUNNING",
      created_at: "2026-04-05T10:00:06.000Z",
      model: "gemini-4-hydrogen-high",
      input_tokens: 40,
      output_tokens: 10,
      cache_read_tokens: 0,
    },
    {
      type: "PLANNER_RESPONSE",
      step_index: 2,
      source: "MODEL",
      status: "DONE",
      created_at: "2026-04-05T10:00:10.000Z",
      model: "gemini-4-hydrogen-xhigh",
      input_tokens: 10,
      output_tokens: 5,
      cache_read_tokens: 0,
    },
    {
      type: "CHECKPOINT",
      step_index: 3,
      created_at: "not-a-date",
      input_tokens: 7,
      output_tokens: 3,
      cache_read_tokens: 0,
    },
    '{"type":"PLANNER_RESPONSE","input_tokens": broken',
  ];
  await put(dir, `ag-root/brain/${sessionId}/.system_generated/logs/transcript.jsonl`, jsonl(transcript));
  // Sibling files are intentionally ignored.
  await put(
    dir,
    `ag-root/brain/${sessionId}/.system_generated/logs/transcript_full.jsonl`,
    jsonl([
      {
        type: "PLANNER_RESPONSE",
        step_index: 99,
        created_at: "2026-04-05T11:00:00.000Z",
        model: "gemini-4-hydrogen-high",
        input_tokens: 99999,
        output_tokens: 99999,
        cache_read_tokens: 99999,
      },
    ]),
  );
  await put(
    dir,
    `ag-root/brain/${sessionId}/.system_generated/steps/step-1.json`,
    JSON.stringify({ input_tokens: 99999, output_tokens: 99999 }),
  );

  const result = await parseAntigravity({ baseDirs: [path.join(dir, "ag-root")] });
  assert.equal(result.found, true);
  assert.equal(result.events.length, 2);

  const step1 = result.events.find((event) => event.id === `antigravity:${sessionId}:1:PLANNER_RESPONSE`)!;
  assert.ok(step1);
  assert.equal(step1.harness, "antigravity");
  assert.equal(step1.sessionId, sessionId);
  assert.equal(step1.timestamp, "2026-04-05T10:00:05.000Z");
  // Antigravity effort/tier suffixes map to the base model that models.dev prices.
  assert.equal(step1.model, "gemini-4-hydrogen");
  assert.deepEqual([step1.inputTokens, step1.outputTokens, step1.cacheReadTokens, step1.cacheWriteTokens, step1.reasoningTokens], [100, 50, 200, 0, 0]);
  assert.equal(step1.projectPath, undefined);

  const step2 = result.events.find((event) => event.id === `antigravity:${sessionId}:2:PLANNER_RESPONSE`)!;
  assert.ok(step2);
  assert.equal(step2.model, "gemini-4-hydrogen");
  assert.deepEqual([step2.inputTokens, step2.outputTokens], [10, 5]);

  assert.ok(result.warnings.some((warning) => /antigravity: skipped 1 malformed line/.test(warning)), JSON.stringify(result.warnings));
  assert.ok(
    result.warnings.some((warning) => /antigravity: skipped 1 usage entry with an invalid timestamp/.test(warning)),
    JSON.stringify(result.warnings),
  );

  const missing = await parseAntigravity({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});

test("antigravity: normalizes hydrogen tier suffixes and keeps missing model as unknown", async (t) => {
  const dir = await tempDir(t);
  const sessionId = "22222222-3333-4444-5555-666666666666";
  await put(
    dir,
    `ag-root/brain/${sessionId}/.system_generated/logs/transcript.jsonl`,
    jsonl([
      {
        type: "PLANNER_RESPONSE",
        step_index: 1,
        created_at: "2026-04-06T10:00:00.000Z",
        model: "gemini-4-hydrogen-tiered-high",
        input_tokens: 10,
        output_tokens: 1,
        cache_read_tokens: 0,
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 2,
        created_at: "2026-04-06T10:00:01.000Z",
        model: "gemini-4-hydrogen-xhigh",
        input_tokens: 10,
        output_tokens: 1,
        cache_read_tokens: 0,
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 3,
        created_at: "2026-04-06T10:00:02.000Z",
        model: "gemini-4-hydrogen-high",
        input_tokens: 10,
        output_tokens: 1,
        cache_read_tokens: 0,
      },
      {
        type: "PLANNER_RESPONSE",
        step_index: 4,
        created_at: "2026-04-06T10:00:03.000Z",
        model: "gemini-4-hydrogen",
        input_tokens: 10,
        output_tokens: 1,
        cache_read_tokens: 0,
      },
      {
        type: "CHECKPOINT",
        step_index: 5,
        created_at: "2026-04-06T10:00:04.000Z",
        input_tokens: 5,
        output_tokens: 1,
        cache_read_tokens: 0,
      },
    ]),
  );

  const result = await parseAntigravity({ baseDirs: [path.join(dir, "ag-root")] });
  assert.equal(result.found, true);
  assert.deepEqual(
    result.events
      .slice()
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((event) => event.model),
    ["gemini-4-hydrogen", "gemini-4-hydrogen", "gemini-4-hydrogen", "gemini-4-hydrogen", "unknown"],
  );
});

test("antigravity: install without readable transcripts reports unsupported with a note", async (t) => {
  const dir = await tempDir(t);
  const opaqueOnly = path.join(dir, "ag-opaque");
  await mkdir(opaqueOnly, { recursive: true });
  const opaque = await parseAntigravity({ baseDirs: [opaqueOnly] });
  assert.deepEqual(opaque, {
    events: [],
    warnings: [],
    found: true,
    unsupported: true,
    note: "Detected locally; protobuf logs do not expose readable token counts",
  });

  const emptyBrain = path.join(dir, "ag-empty-brain");
  await mkdir(path.join(emptyBrain, "brain"), { recursive: true });
  const noLogs = await parseAntigravity({ baseDirs: [emptyBrain] });
  assert.equal(noLogs.unsupported, true);
  assert.equal(noLogs.found, true);
  assert.match(noLogs.note ?? "", /no readable token logs found yet/);
});

// ---------------------------------------------------------------------------
// Cursor / Windsurf: honest unsupported detection
// ---------------------------------------------------------------------------

test("cursor: detected install is unsupported; missing dir is not-found", async (t) => {
  const dir = await tempDir(t);
  await put(dir, "cursor-root/User/globalStorage/state.json", "{}");
  const result = await parseCursor({ baseDirs: [path.join(dir, "cursor-root")] });
  assert.deepEqual(result, {
    events: [],
    warnings: [],
    found: true,
    unsupported: true,
    note: "Detected locally; Cursor chat stores do not expose readable token usage",
  });
  const missing = await parseCursor({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});

test("windsurf: detected install is unsupported; missing dir is not-found", async (t) => {
  const dir = await tempDir(t);
  await put(dir, "windsurf-root/User/settings.json", "{}");
  const result = await parseWindsurf({ baseDirs: [path.join(dir, "windsurf-root")] });
  assert.deepEqual(result, {
    events: [],
    warnings: [],
    found: true,
    unsupported: true,
    note: "Detected locally; Windsurf local stores do not expose readable token usage",
  });
  const missing = await parseWindsurf({ baseDirs: [path.join(dir, "missing")] });
  assert.deepEqual(missing, { events: [], warnings: [], found: false });
});
