import os from "node:os";
import path from "node:path";
import { cachedResultFor, fileSignature, type CachedFileResult } from "../cache.js";
import type { UsageEvent } from "../schema.js";
import type { HarnessParser, ParseResult } from "./types.js";
import {
  asRecord,
  asString,
  collectFiles,
  errorMessage,
  forEachLine,
  isDirectory,
  mapWithConcurrency,
  normalizeTimestamp,
  toCount,
  uniquePaths,
} from "./util.js";

const HARNESS = "claude-code" as const;

export function defaultClaudeDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.CLAUDE_CONFIG_DIR) dirs.push(path.join(env.CLAUDE_CONFIG_DIR, "projects"));
  dirs.push(path.join(home, ".claude", "projects"));
  dirs.push(path.join(home, ".config", "claude", "projects"));
  return uniquePaths(dirs);
}

type Pending = { event: UsageEvent; total: number };

type WarningCounts = { malformed: number; invalidTimestamps: number; readFailures: number };

type ParsedFile = CachedFileResult & { cacheable: boolean };

function eventTotal(event: UsageEvent): number {
  return (
    event.inputTokens +
    event.outputTokens +
    event.cacheReadTokens +
    event.cacheWriteTokens +
    event.reasoningTokens
  );
}

function formatWarnings(counts: WarningCounts): string[] {
  const warnings: string[] = [];
  if (counts.malformed > 0) warnings.push(`${HARNESS}: skipped ${counts.malformed} malformed line(s)`);
  if (counts.invalidTimestamps > 0) {
    warnings.push(
      `${HARNESS}: skipped ${counts.invalidTimestamps} assistant entr${counts.invalidTimestamps === 1 ? "y" : "ies"} with an invalid timestamp`,
    );
  }
  if (counts.readFailures > 0) warnings.push(`${HARNESS}: could not read ${counts.readFailures} log file(s)`);
  return warnings;
}

async function parseClaudeFile(file: { path: string; relPath: string }): Promise<ParsedFile> {
  const stem = path.basename(file.path, ".jsonl");
  const keyed = new Map<string, Pending>();
  const unkeyed: UsageEvent[] = [];
  let malformed = 0;
  let invalidTimestamps = 0;

  const result = await forEachLine(file.path, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.charCodeAt(0) !== 0x7b /* "{" */) {
      malformed++;
      return;
    }
    // Cheap prefilter: every assistant entry with usage contains the "usage" key.
    if (!trimmed.includes('"usage"')) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformed++;
      return;
    }

    const entry = asRecord(parsed);
    if (!entry || entry.type !== "assistant") return;
    const message = asRecord(entry.message);
    const usage = asRecord(message?.usage);
    if (!message || !usage) return;

    // Anthropic's output_tokens already includes thinking tokens, so reasoningTokens stays 0.
    const inputTokens = toCount(usage.input_tokens);
    const outputTokens = toCount(usage.output_tokens);
    const cacheReadTokens = toCount(usage.cache_read_input_tokens);
    const cacheWriteTokens = toCount(usage.cache_creation_input_tokens);
    const total = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
    if (total === 0) return;

    const timestamp = normalizeTimestamp(entry.timestamp);
    if (!timestamp) {
      invalidTimestamps++;
      return;
    }

    const messageId = asString(message.id);
    const requestId = asString(entry.requestId);
    const uuid = asString(entry.uuid);
    const model = asString(message.model) ?? "unknown";
    const sessionId = asString(entry.sessionId) ?? stem;
    const projectPath = asString(entry.cwd);

    let dedupeKey: string | null = null;
    let id: string;
    if (messageId) {
      dedupeKey = `${messageId}:${requestId ?? ""}`;
      id = requestId ? `${HARNESS}:${messageId}:${requestId}` : `${HARNESS}:${messageId}`;
    } else {
      id = `${HARNESS}:${uuid ?? `${file.relPath}:${timestamp}`}`;
    }

    const event: UsageEvent = {
      id,
      harness: HARNESS,
      sessionId,
      timestamp,
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens: 0,
    };
    if (projectPath) event.projectPath = projectPath;

    if (dedupeKey === null) {
      unkeyed.push(event);
      return;
    }
    // Streaming writes the same message several times; keep the most complete entry.
    const current = keyed.get(dedupeKey);
    if (!current || total > current.total) {
      keyed.set(dedupeKey, { event, total });
    }
  });

  return {
    events: [...keyed.values()].map((pending) => pending.event).concat(unkeyed),
    warnings: formatWarnings({ malformed, invalidTimestamps, readFailures: result.error ? 1 : 0 }),
    cacheable: !result.error,
  };
}

/**
 * Claude Code logs: ~/.claude/projects/<project>/<session>.jsonl
 * Assistant entries carry `message.usage`; streaming writes the same message id more
 * than once, so entries are deduplicated by `message.id:requestId` keeping the
 * highest total token count.
 */
export const parseClaudeCode: HarnessParser = async (options): Promise<ParseResult> => {
  const dirs = uniquePaths(options?.baseDirs ?? defaultClaudeDirs());
  const existing: string[] = [];
  for (const dir of dirs) {
    if (await isDirectory(dir)) existing.push(dir);
  }

  const warnings: string[] = [];
  if (existing.length === 0) {
    return { events: [], warnings, found: false };
  }

  const cache = options?.cache;
  const { files, errors } = await collectFiles(existing, (_rel, name) => name.endsWith(".jsonl"));

  // Log directories can hold gigabytes; parse a few files concurrently (I/O overlaps)
  // and merge in file order so the result stays deterministic.
  const outcomes = await mapWithConcurrency(files, 4, async (file): Promise<ParsedFile> => {
    const signature = cache ? await fileSignature(file.path) : null;
    const hit = cachedResultFor(cache, file.path, signature, HARNESS);
    if (hit) return { events: hit.events, warnings: hit.warnings, cacheable: true };
    const parsed = await parseClaudeFile(file);
    // Only store files this parser actually recognised (log dirs can overlap in custom setups).
    if (cache && signature && parsed.cacheable && (parsed.events.length > 0 || parsed.warnings.length > 0)) {
      cache.set(file.path, signature, { events: parsed.events, warnings: parsed.warnings });
    }
    return parsed;
  });

  const counts: WarningCounts = { malformed: 0, invalidTimestamps: 0, readFailures: 0 };
  const extraWarnings: string[] = [];
  // Cached files only carry warning strings, so fold their counts back into the aggregate.
  const accumulateWarnings = (list: string[]): void => {
    for (const warning of list) {
      let match = /^claude-code: skipped (\d+) malformed line\(s\)$/.exec(warning);
      if (match) {
        counts.malformed += Number(match[1]);
        continue;
      }
      match = /^claude-code: skipped (\d+) assistant entr(?:y|ies) with an invalid timestamp$/.exec(warning);
      if (match) {
        counts.invalidTimestamps += Number(match[1]);
        continue;
      }
      match = /^claude-code: could not read (\d+) log file\(s\)$/.exec(warning);
      if (match) {
        counts.readFailures += Number(match[1]);
        continue;
      }
      if (!extraWarnings.includes(warning)) extraWarnings.push(warning);
    }
  };

  // Deduplicate across files (and cached entries) by event id, keeping the highest total.
  const merged = new Map<string, Pending>();
  for (const outcome of outcomes) {
    accumulateWarnings(outcome.warnings);
    for (const event of outcome.events) {
      const total = eventTotal(event);
      const current = merged.get(event.id);
      if (!current || total > current.total) merged.set(event.id, { event, total });
    }
  }

  warnings.push(...formatWarnings(counts), ...extraWarnings);
  const firstError = errors[0];
  if (firstError) {
    warnings.push(`${HARNESS}: could not scan a log directory (${errorMessage(firstError)})`);
  }

  return { events: [...merged.values()].map((pending) => pending.event), warnings, found: true, failed: Boolean(firstError) };
};
