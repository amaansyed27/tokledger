import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { cachedResultFor, fileSignature, type CachedFileResult } from "../cache.js";
import type { HarnessId, UsageEvent } from "../schema.js";
import type { HarnessParser, ParseResult } from "./types.js";
import {
  asRecord,
  asString,
  collectFiles,
  errorMessage,
  isDirectory,
  mapWithConcurrency,
  normalizeTimestamp,
  toCount,
  uniquePaths,
} from "./util.js";

const SESSION_FILE_RE = /^session-.*\.json$/;

export function defaultGeminiDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.GEMINI_CLI_HOME) dirs.push(path.join(env.GEMINI_CLI_HOME, "tmp"));
  dirs.push(path.join(home, ".gemini", "tmp"));
  return uniquePaths(dirs);
}

type Pending = { event: UsageEvent; total: number };
type WarningCounts = { unreadable: number; invalidDocuments: number; invalidTimestamps: number };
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

function formatWarnings(harness: HarnessId, counts: WarningCounts): string[] {
  const warnings: string[] = [];
  if (counts.unreadable > 0) warnings.push(`${harness}: could not read ${counts.unreadable} session file(s)`);
  if (counts.invalidDocuments > 0) warnings.push(`${harness}: skipped ${counts.invalidDocuments} malformed session file(s)`);
  if (counts.invalidTimestamps > 0) {
    warnings.push(`${harness}: skipped ${counts.invalidTimestamps} gemini message(s) with an invalid timestamp`);
  }
  return warnings;
}

async function parseSessionFile(harness: HarnessId, file: { path: string }): Promise<ParsedFile> {
  let text: string;
  try {
    text = await readFile(file.path, "utf8");
  } catch {
    return {
      events: [],
      warnings: formatWarnings(harness, { unreadable: 1, invalidDocuments: 0, invalidTimestamps: 0 }),
      cacheable: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return {
      events: [],
      warnings: formatWarnings(harness, { unreadable: 0, invalidDocuments: 1, invalidTimestamps: 0 }),
      cacheable: true,
    };
  }
  const doc = asRecord(parsed);
  if (!doc) {
    return {
      events: [],
      warnings: formatWarnings(harness, { unreadable: 0, invalidDocuments: 1, invalidTimestamps: 0 }),
      cacheable: true,
    };
  }

  const sessionId = asString(doc.sessionId) ?? path.basename(file.path, ".json");
  const messages = Array.isArray(doc.messages) ? doc.messages : [];
  const keyed = new Map<string, Pending>();
  let invalidTimestamps = 0;

  for (let index = 0; index < messages.length; index++) {
    const message = asRecord(messages[index]);
    if (!message || message.type !== "gemini") continue;
    const tokens = asRecord(message.tokens);
    if (!tokens) continue;

    const inputTokens = toCount(tokens.input);
    const outputTokens = toCount(tokens.output);
    const cacheReadTokens = toCount(tokens.cached);
    const reasoningTokens = toCount(tokens.thoughts);
    const total = inputTokens + outputTokens + cacheReadTokens + reasoningTokens;
    if (total === 0) continue;

    const timestamp =
      normalizeTimestamp(message.timestamp) ??
      normalizeTimestamp(doc.startTime) ??
      normalizeTimestamp(doc.lastUpdated);
    if (!timestamp) {
      invalidTimestamps++;
      continue;
    }

    const model = asString(message.model) ?? asString(doc.model) ?? "unknown";
    const messageId = asString(message.id) ?? String(index);
    const id = `${harness}:${sessionId}:${messageId}`;
    const event: UsageEvent = {
      id,
      harness,
      sessionId,
      timestamp,
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens: 0,
      reasoningTokens,
    };

    const existingEvent = keyed.get(id);
    if (!existingEvent || total > existingEvent.total) {
      keyed.set(id, { event, total });
    }
  }

  return {
    events: [...keyed.values()].map((entry) => entry.event),
    warnings: formatWarnings(harness, { unreadable: 0, invalidDocuments: 0, invalidTimestamps }),
    cacheable: true,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Shared parser for Gemini CLI session recordings (and Qwen Code, which uses the same
 * session format): <base>/<project>/chats/session-*.json. Only messages with
 * `type === "gemini"` and a `tokens` object carry usage.
 */
export function createGeminiSessionParser(harness: HarnessId, defaultDirs: () => string[]): HarnessParser {
  const prefix = escapeRegExp(harness);
  return async (options): Promise<ParseResult> => {
    const dirs = uniquePaths(options?.baseDirs ?? defaultDirs());
    const existing: string[] = [];
    for (const dir of dirs) {
      if (await isDirectory(dir)) existing.push(dir);
    }

    const warnings: string[] = [];
    if (existing.length === 0) {
      return { events: [], warnings, found: false };
    }

    const cache = options?.cache;
    const { files, errors } = await collectFiles(existing, (relPath, name) => {
      if (!SESSION_FILE_RE.test(name)) return false;
      const segments = relPath.split("/");
      return segments.length >= 2 && segments[segments.length - 2] === "chats";
    });

    const outcomes = await mapWithConcurrency(files, 4, async (file): Promise<ParsedFile> => {
      const signature = cache ? await fileSignature(file.path) : null;
      const hit = cachedResultFor(cache, file.path, signature, harness);
      if (hit) return { events: hit.events, warnings: hit.warnings, cacheable: true };
      const parsed = await parseSessionFile(harness, file);
      // Only store files this parser actually recognised (log dirs can overlap in custom setups).
      if (cache && signature && parsed.cacheable && (parsed.events.length > 0 || parsed.warnings.length > 0)) {
        cache.set(file.path, signature, { events: parsed.events, warnings: parsed.warnings });
      }
      return parsed;
    });

    const counts: WarningCounts = { unreadable: 0, invalidDocuments: 0, invalidTimestamps: 0 };
    const extraWarnings: string[] = [];
    // Cached files only carry warning strings, so fold their counts back into the aggregate.
    const accumulateWarnings = (list: string[]): void => {
      for (const warning of list) {
        let match = new RegExp(`^${prefix}: could not read (\\d+) session file\\(s\\)$`).exec(warning);
        if (match) {
          counts.unreadable += Number(match[1]);
          continue;
        }
        match = new RegExp(`^${prefix}: skipped (\\d+) malformed session file\\(s\\)$`).exec(warning);
        if (match) {
          counts.invalidDocuments += Number(match[1]);
          continue;
        }
        match = new RegExp(`^${prefix}: skipped (\\d+) gemini message\\(s\\) with an invalid timestamp$`).exec(warning);
        if (match) {
          counts.invalidTimestamps += Number(match[1]);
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

    warnings.push(...formatWarnings(harness, counts), ...extraWarnings);
    const firstError = errors[0];
    if (firstError) warnings.push(`${harness}: could not scan a log directory (${errorMessage(firstError)})`);

    return {
      events: [...merged.values()].map((entry) => entry.event),
      warnings,
      found: true,
      failed: Boolean(firstError),
    };
  };
}

/**
 * Gemini CLI chat recordings: ~/.gemini/tmp/<project>/chats/session-*.json
 * Only messages with `type === "gemini"` and a `tokens` object carry usage.
 */
export const parseGeminiCli: HarnessParser = createGeminiSessionParser("gemini-cli", defaultGeminiDirs);
