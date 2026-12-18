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

const HARNESS = "pi" as const;

export function defaultPiDirs(_env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  return uniquePaths([path.join(home, ".pi", "agent", "sessions")]);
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
      `${HARNESS}: skipped ${counts.invalidTimestamps} usage entr${counts.invalidTimestamps === 1 ? "y" : "ies"} with an invalid timestamp`,
    );
  }
  if (counts.readFailures > 0) warnings.push(`${HARNESS}: could not read ${counts.readFailures} log file(s)`);
  return warnings;
}

/** `<timestamp>_<session-id>.jsonl` → `<session-id>`. */
function sessionIdFromFileName(filePath: string): string {
  const stem = path.basename(filePath, ".jsonl");
  const separator = stem.lastIndexOf("_");
  return separator >= 0 && separator < stem.length - 1 ? stem.slice(separator + 1) : stem;
}

/**
 * Pi usage objects: `{ input, output, cacheRead, cacheWrite, reasoning?, totalTokens, cost }`.
 * Reasoning is already included in `output`, so it is carved out to keep totals exact.
 */
function tokenCounts(usage: Record<string, unknown>): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  total: number;
} {
  const inputTokens = toCount(usage.input);
  const rawOutput = toCount(usage.output);
  const reasoningTokens = Math.min(toCount(usage.reasoning), rawOutput);
  const outputTokens = rawOutput - reasoningTokens;
  const cacheReadTokens = toCount(usage.cacheRead);
  const cacheWriteTokens = toCount(usage.cacheWrite);
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    total: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens,
  };
}

async function parsePiFile(file: { path: string }): Promise<ParsedFile> {
  let sessionId = sessionIdFromFileName(file.path);
  let projectPath: string | undefined;
  let malformed = 0;
  let invalidTimestamps = 0;
  let recognized = false;
  let rejected = false;
  const keyed = new Map<string, Pending>();

  const result = await forEachLine(file.path, (line, lineNumber) => {
    if (rejected) return;
    const trimmed = line.trim();
    if (!trimmed) return;

    if (!recognized) {
      // A Pi session file always begins with a `session` header; anything else is not ours.
      if (trimmed.charCodeAt(0) !== 0x7b /* "{" */) {
        rejected = true;
        return;
      }
      let first: unknown;
      try {
        first = JSON.parse(trimmed);
      } catch {
        rejected = true;
        return;
      }
      const header = asRecord(first);
      if (!header || asString(header.type) !== "session") {
        rejected = true;
        return;
      }
      recognized = true;
      const headerId = asString(header.id);
      if (headerId) sessionId = headerId;
      const cwd = asString(header.cwd);
      if (cwd) projectPath = cwd;
      return;
    }

    // Cheap prefilter: only messages and usage-bearing entries matter.
    if (
      !trimmed.includes('"message"') &&
      !trimmed.includes('"usage"') &&
      !trimmed.includes('"compaction"') &&
      !trimmed.includes('"branch_summary"')
    ) {
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformed++;
      return;
    }
    const entry = asRecord(parsed);
    if (!entry) return;
    const type = asString(entry.type);

    if (type === "session") return;

    let usage: Record<string, unknown> | undefined;
    let model = "unknown";
    let timestamp: string | null = null;

    if (type === "message") {
      const message = asRecord(entry.message);
      if (!message) return;
      const role = asString(message.role);
      if (role !== "assistant" && role !== "toolResult") return;
      usage = asRecord(message.usage);
      if (!usage) return;
      model = asString(message.model) ?? asString(entry.model) ?? "unknown";
      timestamp = normalizeTimestamp(entry.timestamp) ?? normalizeTimestamp(message.timestamp);
    } else if (type === "usage" || type === "compaction" || type === "branch_summary") {
      usage = asRecord(entry.usage);
      if (!usage) return;
      model = asString(entry.model) ?? "unknown";
      timestamp = normalizeTimestamp(entry.timestamp);
    } else {
      return;
    }

    const counts = tokenCounts(usage);
    if (counts.total <= 0) return;
    if (!timestamp) {
      invalidTimestamps++;
      return;
    }

    const entryId = asString(entry.id) ?? `line:${lineNumber}`;
    const id = `${HARNESS}:${sessionId}:${entryId}`;
    const event: UsageEvent = {
      id,
      harness: HARNESS,
      sessionId,
      timestamp,
      model,
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      cacheReadTokens: counts.cacheReadTokens,
      cacheWriteTokens: counts.cacheWriteTokens,
      reasoningTokens: counts.reasoningTokens,
    };
    if (projectPath) event.projectPath = projectPath;

    const current = keyed.get(id);
    if (!current || counts.total > current.total) keyed.set(id, { event, total: counts.total });
  });

  if (!recognized) {
    return { events: [], warnings: [], cacheable: false };
  }

  return {
    events: [...keyed.values()].map((pending) => pending.event),
    warnings: formatWarnings({ malformed, invalidTimestamps, readFailures: result.error ? 1 : 0 }),
    cacheable: !result.error,
  };
}

/**
 * Pi sessions: ~/.pi/agent/sessions/<encoded-project>/<timestamp>_<session-id>.jsonl
 * Each file starts with a `session` header (id + cwd) followed by tree entries; assistant
 * messages and standalone `usage` entries carry token usage.
 */
export const parsePi: HarnessParser = async (options): Promise<ParseResult> => {
  const dirs = uniquePaths(options?.baseDirs ?? defaultPiDirs());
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

  const outcomes = await mapWithConcurrency(files, 4, async (file): Promise<ParsedFile> => {
    const signature = cache ? await fileSignature(file.path) : null;
    const hit = cachedResultFor(cache, file.path, signature, HARNESS);
    if (hit) return { events: hit.events, warnings: hit.warnings, cacheable: true };
    const parsed = await parsePiFile(file);
    // Only store files this parser actually recognised (log dirs can overlap in custom setups).
    if (cache && signature && parsed.cacheable && (parsed.events.length > 0 || parsed.warnings.length > 0)) {
      cache.set(file.path, signature, { events: parsed.events, warnings: parsed.warnings });
    }
    return parsed;
  });

  const counts: WarningCounts = { malformed: 0, invalidTimestamps: 0, readFailures: 0 };
  const extraWarnings: string[] = [];
  const accumulateWarnings = (list: string[]): void => {
    for (const warning of list) {
      let match = /^pi: skipped (\d+) malformed line\(s\)$/.exec(warning);
      if (match) {
        counts.malformed += Number(match[1]);
        continue;
      }
      match = /^pi: skipped (\d+) usage entr(?:y|ies) with an invalid timestamp$/.exec(warning);
      if (match) {
        counts.invalidTimestamps += Number(match[1]);
        continue;
      }
      match = /^pi: could not read (\d+) log file\(s\)$/.exec(warning);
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
  if (firstError) warnings.push(`${HARNESS}: could not scan a log directory (${errorMessage(firstError)})`);

  return {
    events: [...merged.values()].map((pending) => pending.event),
    warnings,
    found: true,
    failed: Boolean(firstError),
  };
};
