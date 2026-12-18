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

const HARNESS = "antigravity" as const;

const ANTIGRAVITY_TIER_SUFFIX =
  /^(gemini-4-hydrogen)(?:-(?:xhigh|high|medium|low|minimal|tiered-high|tiered-medium|tiered-low|tiered-xhigh))$/;

function normalizeAntigravityModel(raw: string | undefined): string {
  if (!raw) return "unknown";
  // Antigravity emits effort/tier variants (e.g. gemini-4-hydrogen-xhigh,
  // gemini-4-hydrogen-tiered-high). models.dev publishes pricing for the base
  // gemini-4-hydrogen model, not these tier-suffixed ids, so map to the base.
  const match = ANTIGRAVITY_TIER_SUFFIX.exec(raw);
  return match ? match[1]! : raw;
}

export function defaultAntigravityDirs(_env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  return uniquePaths([
    path.join(home, ".gemini", "antigravity"),
    path.join(home, ".gemini", "antigravity-cli"),
  ]);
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

/**
 * One brain session's transcript.jsonl. Rows with numeric token fields (`input_tokens`,
 * `output_tokens`, `cache_read_tokens`) record one model call; repeated `step_index:type`
 * rows (streaming/rewrites) are deduplicated keeping the highest total.
 */
async function parseTranscriptFile(file: { path: string; relPath: string }): Promise<ParsedFile> {
  const segments = file.relPath.split("/");
  const sessionId = segments[0] ?? path.basename(path.dirname(path.dirname(path.dirname(file.path))));
  const keyed = new Map<string, Pending>();
  let malformed = 0;
  let invalidTimestamps = 0;

  const result = await forEachLine(file.path, (line, lineNumber) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.charCodeAt(0) !== 0x7b /* "{" */) {
      malformed++;
      return;
    }
    // Cheap prefilter: token rows always carry at least one of these numeric keys.
    if (!trimmed.includes("_tokens")) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformed++;
      return;
    }
    const entry = asRecord(parsed);
    if (!entry) return;

    const hasTokenFields =
      typeof entry.input_tokens === "number" ||
      typeof entry.output_tokens === "number" ||
      typeof entry.cache_read_tokens === "number" ||
      typeof entry.cache_write_tokens === "number" ||
      typeof entry.reasoning_tokens === "number";
    if (!hasTokenFields) return;

    const inputTokens = toCount(entry.input_tokens);
    const outputTokens = toCount(entry.output_tokens);
    const cacheReadTokens = toCount(entry.cache_read_tokens);
    const cacheWriteTokens = toCount(entry.cache_write_tokens);
    const reasoningTokens = toCount(entry.reasoning_tokens);
    const total = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
    if (total <= 0) return;

    const timestamp = normalizeTimestamp(entry.created_at);
    if (!timestamp) {
      invalidTimestamps++;
      return;
    }

    const model = normalizeAntigravityModel(asString(entry.model));
    const type = asString(entry.type) ?? "usage";
    const stepIndex =
      typeof entry.step_index === "number" && Number.isFinite(entry.step_index)
        ? String(Math.floor(entry.step_index))
        : null;
    const idSuffix = stepIndex !== null ? `${stepIndex}:${type}` : `line:${lineNumber}:${type}`;
    const id = `${HARNESS}:${sessionId}:${idSuffix}`;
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
      reasoningTokens,
    };

    const current = keyed.get(id);
    if (!current || total > current.total) keyed.set(id, { event, total });
  });

  return {
    events: [...keyed.values()].map((pending) => pending.event),
    warnings: formatWarnings({ malformed, invalidTimestamps, readFailures: result.error ? 1 : 0 }),
    cacheable: !result.error,
  };
}

/**
 * Antigravity (and antigravity-cli): readable token usage lives in plain JSONL at
 * ~/.gemini/antigravity{,-cli}/brain/<sessionUuid>/.system_generated/logs/transcript.jsonl.
 * The sibling protobuf/sqlite files and duplicated transcript_full.jsonl are ignored.
 * If an install is present but has no brain transcripts yet, report `unsupported`
 * with an honest note rather than pretending the opaque logs are empty.
 */
export const parseAntigravity: HarnessParser = async (options): Promise<ParseResult> => {
  const dirs = uniquePaths(options?.baseDirs ?? defaultAntigravityDirs());
  const existing: string[] = [];
  const brainDirs: string[] = [];
  for (const dir of dirs) {
    if (!(await isDirectory(dir))) continue;
    existing.push(dir);
    const brain = path.join(dir, "brain");
    if (await isDirectory(brain)) brainDirs.push(brain);
  }

  if (existing.length === 0) {
    return { events: [], warnings: [], found: false };
  }

  if (brainDirs.length === 0) {
    return {
      events: [],
      warnings: [],
      found: true,
      unsupported: true,
      note: "Detected locally; protobuf logs do not expose readable token counts",
    };
  }

  const warnings: string[] = [];
  const cache = options?.cache;
  const { files, errors } = await collectFiles(brainDirs, (relPath, name) => {
    if (name !== "transcript.jsonl") return false;
    const segments = relPath.split("/");
    return segments.length >= 4 && segments[1] === ".system_generated" && segments[2] === "logs";
  });

  if (files.length === 0 && errors.length === 0) {
    return {
      events: [],
      warnings: [],
      found: true,
      unsupported: true,
      note: "Detected locally; no readable token logs found yet",
    };
  }

  const outcomes = await mapWithConcurrency(files, 4, async (file): Promise<ParsedFile> => {
    const signature = cache ? await fileSignature(file.path) : null;
    const hit = cachedResultFor(cache, file.path, signature, HARNESS);
    if (hit) return { events: hit.events, warnings: hit.warnings, cacheable: true };
    const parsed = await parseTranscriptFile(file);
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
      let match = /^antigravity: skipped (\d+) malformed line\(s\)$/.exec(warning);
      if (match) {
        counts.malformed += Number(match[1]);
        continue;
      }
      match = /^antigravity: skipped (\d+) usage entr(?:y|ies) with an invalid timestamp$/.exec(warning);
      if (match) {
        counts.invalidTimestamps += Number(match[1]);
        continue;
      }
      match = /^antigravity: could not read (\d+) log file\(s\)$/.exec(warning);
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
