import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UsageEvent } from "../schema.js";
import type { HarnessParser, ParseResult } from "./types.js";
import {
  asRecord,
  asString,
  collectFiles,
  errorMessage,
  isDirectory,
  isFile,
  normalizeTimestamp,
  toCount,
  uniquePaths,
} from "./util.js";

const HARNESS = "opencode" as const;

export function defaultOpencodeDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.XDG_DATA_HOME) dirs.push(path.join(env.XDG_DATA_HOME, "opencode"));
  dirs.push(path.join(home, ".local", "share", "opencode"));
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, "opencode"));
  return uniquePaths(dirs);
}

type DbRow = Record<string, unknown>;
type DbStatement = { all: (...params: unknown[]) => DbRow[] };
type DbHandle = { prepare: (sql: string) => DbStatement; close: () => void };
type DbCtor = new (location: string, options?: { readOnly?: boolean }) => DbHandle;

type MessageContext = {
  fallbackId?: string;
  fallbackSessionId?: string;
  fallbackCreated?: unknown;
};

function parseJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return undefined;
  }
}

function extractEvent(rawRoot: unknown, ctx: MessageContext): { event?: UsageEvent; invalidTimestamp?: boolean } {
  const root = asRecord(rawRoot);
  if (!root) return {};
  // Older storage wrapped messages as { info, parts }; SQLite rows hold the message JSON directly.
  const info = asRecord(root.info) ?? root;
  const role = asString(info.role) ?? asString(root.role);
  if (role !== undefined && role !== "assistant") return {};

  const tokens = asRecord(info.tokens);
  if (!tokens) return {};

  const model = asString(info.modelID) ?? asString(asRecord(info.model)?.id) ?? asString(info.model);
  // Without an explicit role, require some assistant-shaped evidence.
  if (role === undefined && !model) return {};

  const input = toCount(tokens.input);
  const output = toCount(tokens.output);
  const reasoning = toCount(tokens.reasoning);
  const cache = asRecord(tokens.cache);
  const cacheRead = toCount(cache?.read);
  const cacheWrite = toCount(cache?.write);
  if (input + output + reasoning + cacheRead + cacheWrite === 0) return {};

  const time = asRecord(info.time);
  const created = time?.created ?? ctx.fallbackCreated;
  const timestamp = normalizeTimestamp(created);
  if (!timestamp) return { invalidTimestamp: true };

  const sessionId = asString(info.sessionID) ?? asString(info.session_id) ?? ctx.fallbackSessionId ?? "unknown";
  const messageId = asString(info.id) ?? ctx.fallbackId ?? `${sessionId}:${String(created ?? "")}`;
  const event: UsageEvent = {
    id: `${HARNESS}:${messageId}`,
    harness: HARNESS,
    sessionId,
    timestamp,
    model: model ?? "unknown",
    inputTokens: input,
    outputTokens: output,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: reasoning,
  };
  const cwd = asString(asRecord(info.path)?.cwd);
  if (cwd) event.projectPath = cwd;
  return { event };
}

type Tally = { invalidTimestamps: number; malformedFiles: number };

function addEvent(events: Map<string, UsageEvent>, rawRoot: unknown, ctx: MessageContext, tally: Tally): void {
  const { event, invalidTimestamp } = extractEvent(rawRoot, ctx);
  if (event && !events.has(event.id)) events.set(event.id, event);
  if (invalidTimestamp) tally.invalidTimestamps++;
}

async function readJsonStorage(baseDir: string, events: Map<string, UsageEvent>, tally: Tally, warnings: string[]): Promise<void> {
  const storageDir = path.join(baseDir, "storage", "message");
  if (!(await isDirectory(storageDir))) return;

  const { files, errors } = await collectFiles([storageDir], (_rel, name) => name.endsWith(".json"));
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = parseJson(await readFile(file.path, "utf8"));
    } catch {
      tally.malformedFiles++;
      continue;
    }
    if (parsed === undefined) {
      tally.malformedFiles++;
      continue;
    }
    const segments = file.relPath.split("/");
    const sessionFromPath = segments.length > 1 ? segments[0] : undefined;
    const idFromPath = path.basename(file.path, ".json");
    addEvent(events, parsed, { fallbackId: idFromPath, fallbackSessionId: sessionFromPath }, tally);
  }
  const firstError = errors[0];
  if (firstError) warnings.push(`${HARNESS}: could not scan message storage (${errorMessage(firstError)})`);
}

async function openDatabase(dbPath: string): Promise<{ db?: DbHandle; error?: string }> {
  let ctor: DbCtor | undefined;
  try {
    const mod = (await import("node:sqlite")) as unknown as { DatabaseSync?: DbCtor };
    ctor = mod.DatabaseSync;
  } catch (error) {
    return {
      error: `node:sqlite is not available in this Node.js runtime (${errorMessage(error)}); skipped opencode.db, JSON storage is still read`,
    };
  }
  if (typeof ctor !== "function") {
    return { error: "node:sqlite is not available in this Node.js runtime; skipped opencode.db, JSON storage is still read" };
  }
  try {
    return { db: new ctor(dbPath, { readOnly: true }) };
  } catch (error) {
    return { error: `could not open opencode.db (${errorMessage(error)})` };
  }
}

function readDatabaseRows(db: DbHandle, events: Map<string, UsageEvent>, tally: Tally, warnings: string[]): void {
  let tables = new Set<string>();
  try {
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    tables = new Set(rows.map((r) => asString(r.name)).filter((n): n is string => n !== undefined));
  } catch (error) {
    warnings.push(`${HARNESS}: could not inspect opencode.db (${errorMessage(error)})`);
    return;
  }

  // Legacy schema: `message` table with JSON in `data` (id, session_id, time_created, data).
  if (tables.has("message")) {
    try {
      for (const row of db.prepare("SELECT * FROM message").all()) {
        const root = asRecord(parseJson(row.data));
        if (!root) continue;
        const info = asRecord(root.info) ?? root;
        const role = asString(row.type) ?? asString(row.role) ?? asString(root.role) ?? asString(info.role);
        if (role !== undefined && role !== "assistant") continue;
        addEvent(
          events,
          info,
          {
            fallbackId: asString(row.id),
            fallbackSessionId: asString(row.session_id) ?? asString(row.sessionID),
            fallbackCreated: row.time_created ?? row.timeCreated,
          },
          tally,
        );
      }
    } catch (error) {
      warnings.push(`${HARNESS}: could not read opencode.db message table (${errorMessage(error)})`);
    }
  }

  // Newer schema: `session_message` table with a `type` column and message JSON in `data`.
  if (tables.has("session_message")) {
    try {
      for (const row of db.prepare("SELECT * FROM session_message").all()) {
        if (asString(row.type) !== "assistant") continue;
        const data = parseJson(row.data);
        if (!asRecord(data)) continue;
        addEvent(
          events,
          data,
          {
            fallbackId: asString(row.id),
            fallbackSessionId: asString(row.session_id) ?? asString(row.sessionID),
            fallbackCreated: row.time_created ?? row.timeCreated,
          },
          tally,
        );
      }
    } catch (error) {
      warnings.push(`${HARNESS}: could not read opencode.db session_message table (${errorMessage(error)})`);
    }
  }

  if (!tables.has("message") && !tables.has("session_message")) {
    warnings.push(`${HARNESS}: opencode.db has an unsupported schema (no message or session_message table)`);
  }
}

async function readDatabase(baseDir: string, events: Map<string, UsageEvent>, tally: Tally, warnings: string[]): Promise<void> {
  const dbPath = path.join(baseDir, "opencode.db");
  if (!(await isFile(dbPath))) return;

  const { db, error } = await openDatabase(dbPath);
  if (!db) {
    if (error) warnings.push(`${HARNESS}: ${error}`);
    return;
  }
  try {
    readDatabaseRows(db, events, tally, warnings);
  } finally {
    try {
      db.close();
    } catch {
      // Ignore close failures on a read-only handle.
    }
  }
}

/**
 * OpenCode stores assistant messages in two possible layouts under its data dir:
 *   a) storage/message/**\/*.json  (JSON files)
 *   b) opencode.db                 (SQLite, read through node:sqlite when available)
 * Both are read and deduplicated by message id.
 */
export const parseOpencode: HarnessParser = async (options): Promise<ParseResult> => {
  const dirs = uniquePaths(options?.baseDirs ?? defaultOpencodeDirs());
  const existing: string[] = [];
  for (const dir of dirs) {
    if (await isDirectory(dir)) existing.push(dir);
  }

  const warnings: string[] = [];
  if (existing.length === 0) {
    return { events: [], warnings, found: false };
  }

  const events = new Map<string, UsageEvent>();
  const tally: Tally = { invalidTimestamps: 0, malformedFiles: 0 };

  for (const baseDir of existing) {
    // The SQLite database is the current store, so it wins dedupe against legacy JSON files.
    await readDatabase(baseDir, events, tally, warnings);
    await readJsonStorage(baseDir, events, tally, warnings);
  }

  if (tally.malformedFiles > 0) warnings.push(`${HARNESS}: skipped ${tally.malformedFiles} unreadable or malformed JSON file(s)`);
  if (tally.invalidTimestamps > 0) warnings.push(`${HARNESS}: skipped ${tally.invalidTimestamps} assistant message(s) with an invalid timestamp`);

  return { events: [...events.values()], warnings, found: true };
};
