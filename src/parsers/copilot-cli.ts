import { readFile } from "node:fs/promises";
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
  isFile,
  mapWithConcurrency,
  normalizeTimestamp,
  openReadOnlySqlite,
  toCount,
  uniquePaths,
} from "./util.js";

const HARNESS = "copilot-cli" as const;

export function defaultCopilotDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.COPILOT_HOME) dirs.push(env.COPILOT_HOME);
  dirs.push(path.join(home, ".copilot"));
  return uniquePaths(dirs);
}

type Pending = { event: UsageEvent; total: number };
type WarningCounts = { malformed: number; invalidTimestamps: number; readFailures: number };
type ParsedFile = CachedFileResult & { cacheable: boolean };

type ShutdownModel = {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
};

type ShutdownDraft = { timestamp: string; models: ShutdownModel[] };
type AssistantDraft = { messageId?: string; timestamp: string; model: string; outputTokens: number };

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
    warnings.push(`${HARNESS}: skipped ${counts.invalidTimestamps} usage entr${counts.invalidTimestamps === 1 ? "y" : "ies"} with an invalid timestamp`);
  }
  if (counts.readFailures > 0) warnings.push(`${HARNESS}: could not read ${counts.readFailures} log file(s)`);
  return warnings;
}

/** Read only the `cwd` field from a session's workspace.yaml (metadata, never prompt text). */
async function readWorkspaceCwd(eventsPath: string): Promise<string | undefined> {
  const yamlPath = path.join(path.dirname(eventsPath), "workspace.yaml");
  let text: string;
  try {
    text = await readFile(yamlPath, "utf8");
  } catch {
    return undefined;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^cwd\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[1]!.trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    // Strip a trailing YAML comment only when separated by whitespace.
    value = value.replace(/\s+#.*$/, "").trim();
    return value.length > 0 ? value : undefined;
  }
  return undefined;
}

async function parseEventFile(file: { path: string }): Promise<ParsedFile> {
  const sessionDir = path.dirname(file.path);
  const dirSessionId = path.basename(sessionDir);
  const projectPath = await readWorkspaceCwd(file.path);

  let sessionId: string | undefined;
  let currentModel: string | undefined;
  const shutdowns: ShutdownDraft[] = [];
  const assistants: AssistantDraft[] = [];
  let malformed = 0;
  let invalidTimestamps = 0;

  const result = await forEachLine(file.path, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (trimmed.charCodeAt(0) !== 0x7b /* "{" */) {
      malformed++;
      return;
    }
    // Cheap prefilter: only these event types matter for usage accounting.
    if (
      !trimmed.includes('"session.shutdown"') &&
      !trimmed.includes('"assistant.message"') &&
      !trimmed.includes('"session.model_change"') &&
      !trimmed.includes('"session.start"')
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
    const data = asRecord(entry.data);

    if (type === "session.start") {
      sessionId = asString(data?.sessionId) ?? sessionId;
      const selected = asString(data?.selectedModel);
      if (selected) currentModel = selected;
      return;
    }

    if (type === "session.model_change") {
      const next = asString(data?.newModel);
      if (next) currentModel = next;
      return;
    }

    if (type === "assistant.message") {
      const outputTokens = toCount(data?.outputTokens);
      if (outputTokens <= 0) return;
      const timestamp = normalizeTimestamp(entry.timestamp);
      if (!timestamp) {
        invalidTimestamps++;
        return;
      }
      assistants.push({
        messageId: asString(data?.messageId),
        timestamp,
        model: currentModel ?? "unknown",
        outputTokens,
      });
      return;
    }

    if (type === "session.shutdown") {
      const metrics = asRecord(data?.modelMetrics);
      if (!metrics) return;
      const timestamp = normalizeTimestamp(entry.timestamp) ?? normalizeTimestamp(data?.sessionStartTime);
      if (!timestamp) {
        invalidTimestamps++;
        return;
      }
      const models: ShutdownModel[] = [];
      for (const [model, rawMetric] of Object.entries(metrics)) {
        const usage = asRecord(asRecord(rawMetric)?.usage);
        if (!usage) continue;
        const counts: ShutdownModel = {
          model,
          inputTokens: toCount(usage.inputTokens),
          outputTokens: toCount(usage.outputTokens),
          cacheReadTokens: toCount(usage.cacheReadTokens),
          cacheWriteTokens: toCount(usage.cacheWriteTokens),
          reasoningTokens: toCount(usage.reasoningTokens),
        };
        const total =
          counts.inputTokens +
          counts.outputTokens +
          counts.cacheReadTokens +
          counts.cacheWriteTokens +
          counts.reasoningTokens;
        if (total > 0) models.push(counts);
      }
      if (models.length > 0) shutdowns.push({ timestamp, models });
    }
  });

  const resolvedSessionId = sessionId ?? dirSessionId;
  const events: UsageEvent[] = [];

  if (shutdowns.length > 0) {
    // A shutdown event carries exact per-model totals for that session segment. Prefer it over
    // the partial per-message output counts so nothing is counted twice.
    shutdowns.forEach((shutdown, shutdownIndex) => {
      shutdown.models.forEach((model) => {
        const event: UsageEvent = {
          id: `${HARNESS}:${resolvedSessionId}:shutdown:${shutdownIndex}:${model.model}`,
          harness: HARNESS,
          sessionId: resolvedSessionId,
          timestamp: shutdown.timestamp,
          model: model.model,
          inputTokens: model.inputTokens,
          outputTokens: model.outputTokens,
          cacheReadTokens: model.cacheReadTokens,
          cacheWriteTokens: model.cacheWriteTokens,
          reasoningTokens: model.reasoningTokens,
        };
        if (projectPath) event.projectPath = projectPath;
        events.push(event);
      });
    });
  } else {
    // Running sessions without a shutdown record yet: assistant.message events expose output
    // tokens only (input tokens are never logged per message in Copilot CLI event files).
    const deduped = new Map<string, Pending>();
    assistants.forEach((draft, index) => {
      const id = `${HARNESS}:${resolvedSessionId}:${draft.messageId ?? `msg:${index}:${draft.timestamp}`}`;
      const event: UsageEvent = {
        id,
        harness: HARNESS,
        sessionId: resolvedSessionId,
        timestamp: draft.timestamp,
        model: draft.model,
        inputTokens: 0,
        outputTokens: draft.outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
      };
      if (projectPath) event.projectPath = projectPath;
      const current = deduped.get(id);
      if (!current || draft.outputTokens > current.total) deduped.set(id, { event, total: draft.outputTokens });
    });
    for (const pending of deduped.values()) events.push(pending.event);
  }

  return {
    events,
    warnings: formatWarnings({ malformed, invalidTimestamps, readFailures: result.error ? 1 : 0 }),
    cacheable: !result.error,
  };
}

async function readDatabase(
  dbPath: string,
  events: Map<string, UsageEvent>,
  dbSessions: Set<string>,
  tally: WarningCounts,
  warnings: string[],
): Promise<boolean> {
  const { db, error } = await openReadOnlySqlite(dbPath);
  if (!db) {
    if (error) warnings.push(`${HARNESS}: ${error}; falling back to session event files`);
    return true;
  }
  let failed = false;
  try {
    let tables = new Set<string>();
    try {
      const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
      tables = new Set(rows.map((row) => asString(row.name)).filter((name): name is string => name !== undefined));
    } catch (caught) {
      warnings.push(`${HARNESS}: could not inspect session-store.db (${errorMessage(caught)})`);
      return true;
    }

    if (!tables.has("assistant_usage_events")) return false;

    const sessionCwd = new Map<string, string>();
    if (tables.has("sessions")) {
      try {
        for (const row of db.prepare("SELECT id, cwd FROM sessions").all()) {
          const id = asString(row.id);
          const cwd = asString(row.cwd);
          if (id && cwd) sessionCwd.set(id, cwd);
        }
      } catch {
        // Session metadata is optional; usage rows are still readable.
      }
    }

    try {
      const rows = db.prepare("SELECT * FROM assistant_usage_events ORDER BY id").all();
      rows.forEach((row, index) => {
        const inputTokens = toCount(row.input_tokens);
        const outputTokens = toCount(row.output_tokens);
        const cacheReadTokens = toCount(row.cache_read_tokens);
        const cacheWriteTokens = toCount(row.cache_write_tokens);
        const reasoningTokens = toCount(row.reasoning_tokens);
        const total = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
        if (total <= 0) return;

        const timestamp = normalizeTimestamp(row.created_at);
        if (!timestamp) {
          tally.invalidTimestamps++;
          return;
        }

        const sessionId = asString(row.session_id) ?? "unknown";
        const model = asString(row.model) ?? "unknown";
        const idSuffix = asString(row.event_id) ?? asString(row.id) ?? `row:${index}`;
        const event: UsageEvent = {
          id: `${HARNESS}:db:${idSuffix}`,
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
        const cwd = sessionCwd.get(sessionId);
        if (cwd) event.projectPath = cwd;
        events.set(event.id, event);
        dbSessions.add(sessionId);
      });
    } catch (caught) {
      warnings.push(`${HARNESS}: could not read session-store.db assistant_usage_events (${errorMessage(caught)})`);
      failed = true;
    }
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close failures on a read-only handle.
    }
  }
  return failed;
}

/**
 * GitHub Copilot CLI stores usage in two places under ~/.copilot:
 *   a) session-store.db `assistant_usage_events` (SQLite, read-only through node:sqlite)
 *   b) session-state/<session>/events.jsonl, where `session.shutdown` carries exact per-model
 *      `modelMetrics` totals and `assistant.message` carries output tokens for live sessions.
 * Database rows win for a session; event-file totals are used for sessions with no DB rows.
 */
export const parseCopilotCli: HarnessParser = async (options): Promise<ParseResult> => {
  const dirs = uniquePaths(options?.baseDirs ?? defaultCopilotDirs());
  const existing: string[] = [];
  for (const dir of dirs) {
    if (await isDirectory(dir)) existing.push(dir);
  }

  if (existing.length === 0) return { events: [], warnings: [], found: false };

  const warnings: string[] = [];
  const dbEvents = new Map<string, UsageEvent>();
  const dbSessions = new Set<string>();
  const dbTally: WarningCounts = { malformed: 0, invalidTimestamps: 0, readFailures: 0 };
  let dbFailed = false;

  const cache = options?.cache;
  const collectedFiles: { path: string; relPath: string; root: string }[] = [];
  const extraErrors: string[] = [];

  for (const baseDir of existing) {
    const dbPath = path.join(baseDir, "session-store.db");
    if (await isFile(dbPath)) {
      const failed = await readDatabase(dbPath, dbEvents, dbSessions, dbTally, warnings);
      if (failed) dbFailed = true;
    }
    const sessionStateDir = path.join(baseDir, "session-state");
    if (await isDirectory(sessionStateDir)) {
      const { files, errors } = await collectFiles([sessionStateDir], (_rel, name) => name === "events.jsonl");
      collectedFiles.push(...files);
      for (const error of errors) extraErrors.push(error);
    }
  }

  const outcomes = await mapWithConcurrency(collectedFiles, 4, async (file): Promise<ParsedFile> => {
    const signature = cache ? await fileSignature(file.path) : null;
    const hit = cachedResultFor(cache, file.path, signature, HARNESS);
    if (hit) return { events: hit.events, warnings: hit.warnings, cacheable: true };
    const parsed = await parseEventFile(file);
    // Only store files this parser actually recognised (log dirs can overlap in custom setups).
    if (cache && signature && parsed.cacheable && (parsed.events.length > 0 || parsed.warnings.length > 0)) {
      cache.set(file.path, signature, { events: parsed.events, warnings: parsed.warnings });
    }
    return parsed;
  });

  const counts: WarningCounts = { ...dbTally };
  const extraWarnings: string[] = [];
  const accumulateWarnings = (list: string[]): void => {
    for (const warning of list) {
      let match = /^copilot-cli: skipped (\d+) malformed line\(s\)$/.exec(warning);
      if (match) {
        counts.malformed += Number(match[1]);
        continue;
      }
      match = /^copilot-cli: skipped (\d+) usage entr(?:y|ies) with an invalid timestamp$/.exec(warning);
      if (match) {
        counts.invalidTimestamps += Number(match[1]);
        continue;
      }
      match = /^copilot-cli: could not read (\d+) log file\(s\)$/.exec(warning);
      if (match) {
        counts.readFailures += Number(match[1]);
        continue;
      }
      if (!extraWarnings.includes(warning)) extraWarnings.push(warning);
    }
  };

  const merged = new Map<string, Pending>();
  for (const event of dbEvents.values()) merged.set(event.id, { event, total: eventTotal(event) });

  for (const outcome of outcomes) {
    accumulateWarnings(outcome.warnings);
    for (const event of outcome.events) {
      if (dbSessions.has(event.sessionId)) continue;
      const total = eventTotal(event);
      const current = merged.get(event.id);
      if (!current || total > current.total) merged.set(event.id, { event, total });
    }
  }

  warnings.push(...formatWarnings(counts), ...extraWarnings);
  const firstError = extraErrors[0];
  if (firstError) warnings.push(`${HARNESS}: could not scan session-state (${errorMessage(firstError)})`);

  return {
    events: [...merged.values()].map((pending) => pending.event),
    warnings,
    found: true,
    failed: dbFailed || Boolean(firstError),
  };
};
