import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { cachedResultFor, fileSignature, type CachedFileResult } from "../cache.js";
import type { UsageEvent } from "../schema.js";
import type { HarnessParser, ParseResult } from "./types.js";
import {
  asRecord,
  asString,
  collectFiles,
  errorMessage,
  forEachLine,
  hasZstdDecompress,
  isDirectory,
  mapWithConcurrency,
  normalizeTimestamp,
  toCount,
  uniquePaths,
  zstdDecompressBuffer,
} from "./util.js";

const HARNESS = "codex" as const;

const USAGE_KEYS = ["input_tokens", "cached_input_tokens", "cache_write_input_tokens", "output_tokens", "reasoning_output_tokens"] as const;
type UsageKey = (typeof USAGE_KEYS)[number];
type UsageSnapshot = Record<UsageKey, number>;

const UUID_SUFFIX_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:jsonl|zst)$/i;

export function defaultCodexDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.CODEX_HOME) {
    dirs.push(path.join(env.CODEX_HOME, "sessions"));
    dirs.push(path.join(env.CODEX_HOME, "archived_sessions"));
  }
  dirs.push(path.join(home, ".codex", "sessions"));
  dirs.push(path.join(home, ".codex", "archived_sessions"));
  return uniquePaths(dirs);
}

function snapshot(value: unknown): UsageSnapshot | null {
  const record = asRecord(value);
  if (!record) return null;
  return {
    input_tokens: toCount(record.input_tokens),
    cached_input_tokens: toCount(record.cached_input_tokens),
    cache_write_input_tokens: toCount(record.cache_write_input_tokens),
    output_tokens: toCount(record.output_tokens),
    reasoning_output_tokens: toCount(record.reasoning_output_tokens),
  };
}

/** Delta between two cumulative snapshots. A decreasing total is treated as a reset. */
function diffSnapshot(current: UsageSnapshot, previous: UsageSnapshot | null): UsageSnapshot {
  if (!previous) return current;
  const reset = current.input_tokens + current.output_tokens < previous.input_tokens + previous.output_tokens;
  const delta = {} as UsageSnapshot;
  for (const key of USAGE_KEYS) {
    delta[key] = reset ? current[key] : Math.max(0, current[key] - previous[key]);
  }
  return delta;
}

function usageToTokens(raw: UsageSnapshot): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
} {
  const cacheReadTokens = raw.cached_input_tokens;
  // Codex's input_tokens already includes cached_input_tokens; only count the non-cached part as input.
  const inputTokens = raw.input_tokens >= cacheReadTokens ? raw.input_tokens - cacheReadTokens : raw.input_tokens;
  // OpenAI's output_tokens already includes reasoning_output_tokens, so split them instead of
  // storing both in full (which would double-count reasoning in totals and output cost).
  const reasoningTokens = raw.reasoning_output_tokens;
  const outputTokens = Math.max(0, raw.output_tokens - reasoningTokens);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: raw.cache_write_input_tokens,
    reasoningTokens,
  };
}

type PendingEvent = {
  timestamp: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

type WarningCounts = {
  malformed: number;
  invalidTimestamps: number;
  readFailures: number;
  badZst: number;
};

type ParsedFile = CachedFileResult & { cacheable: boolean };

function formatWarnings(counts: WarningCounts): string[] {
  const warnings: string[] = [];
  if (counts.malformed > 0) warnings.push(`${HARNESS}: skipped ${counts.malformed} malformed line(s)`);
  if (counts.invalidTimestamps > 0) {
    warnings.push(`${HARNESS}: skipped ${counts.invalidTimestamps} token_count event(s) with an invalid timestamp`);
  }
  if (counts.readFailures > 0) warnings.push(`${HARNESS}: could not read ${counts.readFailures} log file(s)`);
  if (counts.badZst > 0) warnings.push(`${HARNESS}: could not decompress ${counts.badZst} .zst rollout file(s)`);
  return warnings;
}

async function parseCodexFile(filePath: string, isZst: boolean): Promise<ParsedFile> {
  let sessionId: string | undefined;
  let projectPath: string | undefined;
  let model = "unknown";
  let lastCumulative: UsageSnapshot | null = null;
  const pending: PendingEvent[] = [];
  let malformed = 0;
  let invalidTimestamps = 0;

  const handleLine = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.charCodeAt(0) !== 0x7b) {
      malformed++;
      return;
    }
    // Cheap prefilter: only these record types matter.
    if (!trimmed.includes("token_count") && !trimmed.includes("session_meta") && !trimmed.includes("turn_context")) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformed++;
      return;
    }
    const entry = asRecord(parsed);
    const payload = asRecord(entry?.payload);
    if (!entry || !payload) return;

    if (entry.type === "session_meta") {
      sessionId = asString(payload.id) ?? asString(payload.session_id) ?? sessionId;
      projectPath = asString(payload.cwd) ?? projectPath;
      return;
    }
    if (entry.type === "turn_context") {
      model = asString(payload.model) ?? model;
      return;
    }
    if (entry.type !== "event_msg" || payload.type !== "token_count") return;

    const info = asRecord(payload.info);
    if (!info) return;
    const lastUsage = snapshot(info.last_token_usage);
    const totalUsage = snapshot(info.total_token_usage);

    let usage: UsageSnapshot | null = null;
    if (lastUsage) {
      usage = lastUsage;
    } else if (totalUsage) {
      usage = diffSnapshot(totalUsage, lastCumulative);
    }
    // Keep the cumulative baseline up to date even on lines that used last_token_usage,
    // so a later cumulative-only line diffs against the right snapshot.
    if (totalUsage) lastCumulative = totalUsage;
    if (!usage) return;

    const tokens = usageToTokens(usage);
    const total = tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens + tokens.reasoningTokens;
    if (total === 0) return;

    const timestamp = normalizeTimestamp(entry.timestamp) ?? normalizeTimestamp(payload.timestamp);
    if (!timestamp) {
      invalidTimestamps++;
      return;
    }
    pending.push({ timestamp, model, ...tokens });
  };

  let readFailed = false;
  let zstFailed = false;
  if (isZst) {
    try {
      const compressed = await readFile(filePath);
      const decompressed = await zstdDecompressBuffer(compressed);
      const result = await forEachLine(Readable.from([decompressed]), handleLine);
      if (result.error) readFailed = true;
    } catch {
      zstFailed = true;
    }
  } else {
    const result = await forEachLine(filePath, handleLine);
    if (result.error) readFailed = true;
  }

  let resolvedSessionId: string | undefined = sessionId;
  if (!resolvedSessionId) {
    const match = UUID_SUFFIX_RE.exec(path.basename(filePath));
    resolvedSessionId = match?.[1] ?? path.basename(filePath).replace(/\.(jsonl|zst)$/i, "");
  }
  const finalSessionId = resolvedSessionId || "unknown";

  const events: UsageEvent[] = pending.map((p, index) => {
    const event: UsageEvent = {
      // One session can span several rollout files (resumes), so include the timestamp in the id.
      id: `${HARNESS}:${finalSessionId}:${p.timestamp}:${index}`,
      harness: HARNESS,
      sessionId: finalSessionId,
      timestamp: p.timestamp,
      model: p.model,
      inputTokens: p.inputTokens,
      outputTokens: p.outputTokens,
      cacheReadTokens: p.cacheReadTokens,
      cacheWriteTokens: p.cacheWriteTokens,
      reasoningTokens: p.reasoningTokens,
    };
    if (projectPath) event.projectPath = projectPath;
    return event;
  });

  return {
    events,
    warnings: formatWarnings({
      malformed,
      invalidTimestamps,
      readFailures: readFailed ? 1 : 0,
      badZst: zstFailed ? 1 : 0,
    }),
    cacheable: !readFailed && !zstFailed,
  };
}

type WorkerOutcome = { kind: "skipped" } | ({ kind: "parsed" } & ParsedFile);

/**
 * Codex rollout logs: ~/.codex/{sessions,archived_sessions}/**\/*.jsonl
 * Newer Codex versions compress old rollouts to *.zst; those are read when the
 * runtime offers zstd decompression, otherwise they are skipped with a warning.
 */
export const parseCodex: HarnessParser = async (options): Promise<ParseResult> => {
  const dirs = uniquePaths(options?.baseDirs ?? defaultCodexDirs());
  const existing: string[] = [];
  for (const dir of dirs) {
    if (await isDirectory(dir)) existing.push(dir);
  }

  const warnings: string[] = [];
  if (existing.length === 0) {
    return { events: [], warnings, found: false };
  }

  const cache = options?.cache;
  const canZstd = hasZstdDecompress();
  const { files, errors } = await collectFiles(existing, (_rel, name) => name.endsWith(".jsonl") || name.endsWith(".zst"));

  // Rollouts compress to several GB in total; parse a few files in parallel so zstd
  // decompression on the libuv pool overlaps with line parsing on the main thread.
  const outcomes = await mapWithConcurrency(files, 4, async (file): Promise<WorkerOutcome> => {
    const isZst = file.path.toLowerCase().endsWith(".zst");
    const signature = cache ? await fileSignature(file.path) : null;
    const hit = cachedResultFor(cache, file.path, signature, HARNESS);
    // A cached .zst file is reused even when this runtime cannot decompress zstd.
    if (hit) return { kind: "parsed", events: hit.events, warnings: hit.warnings, cacheable: true };
    if (isZst && !canZstd) return { kind: "skipped" };
    const parsed = await parseCodexFile(file.path, isZst);
    // Only store files this parser actually recognised (log dirs can overlap in custom setups).
    if (cache && signature && parsed.cacheable && (parsed.events.length > 0 || parsed.warnings.length > 0)) {
      cache.set(file.path, signature, { events: parsed.events, warnings: parsed.warnings });
    }
    return { kind: "parsed", ...parsed };
  });

  const events: UsageEvent[] = [];
  let skippedZst = 0;
  const counts: WarningCounts = { malformed: 0, invalidTimestamps: 0, readFailures: 0, badZst: 0 };
  const extraWarnings: string[] = [];
  // Cached files only carry warning strings, so fold their counts back into the aggregate.
  const accumulateWarnings = (list: string[]): void => {
    for (const warning of list) {
      let match = /^codex: skipped (\d+) malformed line\(s\)$/.exec(warning);
      if (match) {
        counts.malformed += Number(match[1]);
        continue;
      }
      match = /^codex: skipped (\d+) token_count event\(s\) with an invalid timestamp$/.exec(warning);
      if (match) {
        counts.invalidTimestamps += Number(match[1]);
        continue;
      }
      match = /^codex: could not read (\d+) log file\(s\)$/.exec(warning);
      if (match) {
        counts.readFailures += Number(match[1]);
        continue;
      }
      match = /^codex: could not decompress (\d+) \.zst rollout file\(s\)$/.exec(warning);
      if (match) {
        counts.badZst += Number(match[1]);
        continue;
      }
      if (!extraWarnings.includes(warning)) extraWarnings.push(warning);
    }
  };

  for (const outcome of outcomes) {
    if (outcome.kind === "skipped") {
      skippedZst++;
      continue;
    }
    events.push(...outcome.events);
    accumulateWarnings(outcome.warnings);
  }

  warnings.push(...formatWarnings(counts), ...extraWarnings);
  if (skippedZst > 0) {
    warnings.push(`${HARNESS}: skipped ${skippedZst} compressed rollout file(s) (.zst) — this Node.js runtime cannot decompress zstd`);
  }
  const firstError = errors[0];
  if (firstError) warnings.push(`${HARNESS}: could not scan a log directory (${errorMessage(firstError)})`);

  return { events, warnings, found: true, failed: Boolean(firstError) };
};
