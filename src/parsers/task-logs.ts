import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessId, UsageEvent } from "../schema.js";
import type { HarnessParser, ParseResult } from "./types.js";
import {
  asRecord,
  asString,
  collectFiles,
  errorMessage,
  isDirectory,
  normalizeTimestamp,
  toCount,
  uniquePaths,
} from "./util.js";

const EDITOR_NAMES = ["Code", "Code - Insiders", "Cursor", "Windsurf", "VSCodium"];
const TASK_FILE_NAMES = new Set(["task_metadata.json", "ui_messages.json", "api_conversation_history.json"]);

/**
 * Default task roots for a VS Code-family extension in every common editor install:
 *   %APPDATA%/<Editor>/User/globalStorage/<extension>/tasks
 *   ~/.config/<Editor>/User/globalStorage/<extension>/tasks
 *   ~/Library/Application Support/<Editor>/User/globalStorage/<extension>/tasks  (macOS)
 */
export function defaultTaskDirs(
  extensionId: string,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string[] {
  const dirs: string[] = [];
  const addRoot = (base: string) => {
    for (const editor of EDITOR_NAMES) {
      dirs.push(path.join(base, editor, "User", "globalStorage", extensionId, "tasks"));
    }
  };
  if (env.APPDATA) addRoot(env.APPDATA);
  if (env.XDG_CONFIG_HOME) addRoot(env.XDG_CONFIG_HOME);
  if (home) {
    addRoot(path.join(home, ".config"));
    if (process.platform === "darwin") addRoot(path.join(home, "Library", "Application Support"));
  }
  return uniquePaths(dirs);
}

function pickCount(record: Record<string, unknown>, keys: string[]): number {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "number") return toCount(value);
  }
  return 0;
}

function pickString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = asString(record[key]);
    if (value) return value;
  }
  return undefined;
}

function parseJsonObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "string") {
    try {
      return asRecord(JSON.parse(value.charCodeAt(0) === 0xfeff ? value.slice(1) : value));
    } catch {
      return undefined;
    }
  }
  return asRecord(value);
}

type ReadOutcome = { value?: unknown; malformed?: boolean; unreadable?: boolean };

async function readJson(filePath: string): Promise<ReadOutcome> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    return { unreadable: true };
  }
  try {
    return { value: JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) };
  } catch {
    return { malformed: true };
  }
}

type TaskTally = { malformedFiles: number; unreadableFiles: number; invalidTimestamps: number };

type TaskFileGroup = { taskDir: string; taskId: string; metadata?: string; ui?: string; history?: string };

function makeEvent(
  harness: HarnessId,
  sessionId: string,
  idSuffix: string,
  timestamp: string,
  model: string,
  tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number },
  projectPath?: string,
): UsageEvent {
  const event: UsageEvent = {
    id: `${harness}:${sessionId}:${idSuffix}`,
    harness,
    sessionId,
    timestamp,
    model,
    inputTokens: tokens.inputTokens,
    outputTokens: tokens.outputTokens,
    cacheReadTokens: tokens.cacheReadTokens,
    cacheWriteTokens: tokens.cacheWriteTokens,
    reasoningTokens: 0,
  };
  if (projectPath) event.projectPath = projectPath;
  return event;
}

function totalOf(tokens: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number }): number {
  return tokens.inputTokens + tokens.outputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens;
}

/** `task_metadata.json` → `model_usage[]` (one entry per API request in current Cline/Roo Code). */
async function parseMetadataFile(
  harness: HarnessId,
  group: TaskFileGroup,
  tally: TaskTally,
): Promise<{ events: UsageEvent[]; projectPath?: string }> {
  if (!group.metadata) return { events: [] };
  const outcome = await readJson(group.metadata);
  if (outcome.malformed) tally.malformedFiles++;
  if (outcome.unreadable) tally.unreadableFiles++;
  const meta = asRecord(outcome.value);
  if (!meta) return { events: [] };

  const projectPath = pickString(meta, ["cwdOnTaskInitialization", "workspace", "cwd", "projectPath"]);
  const usage = Array.isArray(meta.model_usage) ? meta.model_usage : [];
  const events: UsageEvent[] = [];
  usage.forEach((rawEntry, index) => {
    const entry = asRecord(rawEntry);
    if (!entry) return;
    const tokens = {
      inputTokens: pickCount(entry, ["tokens_in", "tokensIn", "inputTokens", "input_tokens"]),
      outputTokens: pickCount(entry, ["tokens_out", "tokensOut", "outputTokens", "output_tokens"]),
      cacheReadTokens: pickCount(entry, ["cache_reads", "cacheReads", "cacheReadTokens", "cache_read_input_tokens"]),
      cacheWriteTokens: pickCount(entry, ["cache_writes", "cacheWrites", "cacheWriteTokens", "cache_write_input_tokens"]),
    };
    if (totalOf(tokens) <= 0) return;
    const timestamp = normalizeTimestamp(entry.timestamp) ?? normalizeTimestamp(entry.created_at);
    if (!timestamp) {
      tally.invalidTimestamps++;
      return;
    }
    const model = pickString(entry, ["model_id", "modelId", "model"]) ?? "unknown";
    events.push(makeEvent(harness, group.taskId, `metadata:${index}`, timestamp, model, tokens, projectPath));
  });
  return { events, projectPath };
}

/** `ui_messages.json` → `say: "api_req_started"` (or `api_req_finished`) entries with JSON text. */
async function parseUiMessagesFile(
  harness: HarnessId,
  group: TaskFileGroup,
  projectPath: string | undefined,
  tally: TaskTally,
): Promise<UsageEvent[]> {
  if (!group.ui) return [];
  const outcome = await readJson(group.ui);
  if (outcome.malformed) tally.malformedFiles++;
  if (outcome.unreadable) tally.unreadableFiles++;
  if (!Array.isArray(outcome.value)) return [];

  const started: UsageEvent[] = [];
  const finished: UsageEvent[] = [];

  outcome.value.forEach((rawItem, index) => {
    const item = asRecord(rawItem);
    if (!item) return;
    const say = asString(item.say);
    if (say !== "api_req_started" && say !== "api_req_finished") return;
    const text = parseJsonObject(item.text);
    if (!text) return;
    // api_req_started carries the request payload; only rows that received usage are useful.
    const tokens = {
      inputTokens: pickCount(text, ["tokensIn", "tokens_in", "inputTokens", "input_tokens"]),
      outputTokens: pickCount(text, ["tokensOut", "tokens_out", "outputTokens", "output_tokens"]),
      cacheReadTokens: pickCount(text, ["cacheReads", "cache_reads", "cacheReadTokens"]),
      cacheWriteTokens: pickCount(text, ["cacheWrites", "cache_writes", "cacheWriteTokens"]),
    };
    if (totalOf(tokens) <= 0) return;
    const timestamp = normalizeTimestamp(item.ts) ?? normalizeTimestamp(item.timestamp);
    if (!timestamp) {
      tally.invalidTimestamps++;
      return;
    }
    const model = pickString(item, ["modelId", "model_id", "model"]) ?? pickString(text, ["modelId", "model_id", "model"]) ?? "unknown";
    const event = makeEvent(harness, group.taskId, `ui:${say}:${index}`, timestamp, model, tokens, projectPath);
    if (say === "api_req_started") started.push(event);
    else finished.push(event);
  });

  return started.length > 0 ? started : finished;
}

/** `api_conversation_history.json` → assistant messages carrying a `usage` object. */
async function parseHistoryFile(
  harness: HarnessId,
  group: TaskFileGroup,
  projectPath: string | undefined,
  tally: TaskTally,
): Promise<UsageEvent[]> {
  if (!group.history) return [];
  const outcome = await readJson(group.history);
  if (outcome.malformed) tally.malformedFiles++;
  if (outcome.unreadable) tally.unreadableFiles++;
  if (!Array.isArray(outcome.value)) return [];

  const events: UsageEvent[] = [];
  outcome.value.forEach((rawItem, index) => {
    const item = asRecord(rawItem);
    if (!item) return;
    const role = asString(item.role);
    if (role !== undefined && role !== "assistant") return;
    const usage = asRecord(item.usage);
    if (!usage) return;
    const tokens = {
      inputTokens: pickCount(usage, ["inputTokens", "input_tokens", "input"]),
      outputTokens: pickCount(usage, ["outputTokens", "output_tokens", "output"]),
      cacheReadTokens: pickCount(usage, ["cacheReads", "cache_reads", "cacheReadInputTokens", "cache_read_input_tokens", "cacheRead"]),
      cacheWriteTokens: pickCount(usage, ["cacheWrites", "cache_writes", "cacheWriteInputTokens", "cache_write_input_tokens", "cacheWrite"]),
    };
    if (totalOf(tokens) <= 0) return;
    const timestamp = normalizeTimestamp(item.ts) ?? normalizeTimestamp(item.timestamp) ?? normalizeTimestamp(item.createdAt);
    if (!timestamp) {
      tally.invalidTimestamps++;
      return;
    }
    const modelInfo = asRecord(item.modelInfo);
    const model =
      pickString(item, ["model", "modelId", "model_id"]) ?? pickString(modelInfo ?? {}, ["id", "model"]) ?? "unknown";
    events.push(makeEvent(harness, group.taskId, `history:${index}`, timestamp, model, tokens, projectPath));
  });
  return events;
}

/**
 * Generic parser for VS Code-family extension task logs (Cline, Roo Code).
 * For each task, usage comes from the first source that has it — `task_metadata.json`
 * (`model_usage`), then `ui_messages.json` (`api_req_started`), then
 * `api_conversation_history.json` (assistant `usage`) — so one request is never counted twice.
 */
export function createTaskLogParser(harness: HarnessId, extensionId: string): HarnessParser {
  return async (options): Promise<ParseResult> => {
    const dirs = uniquePaths(options?.baseDirs ?? defaultTaskDirs(extensionId));
    const existing: string[] = [];
    for (const dir of dirs) {
      if (await isDirectory(dir)) existing.push(dir);
    }
    if (existing.length === 0) return { events: [], warnings: [], found: false };

    const { files, errors } = await collectFiles(existing, (_rel, name) => TASK_FILE_NAMES.has(name));
    const groups = new Map<string, TaskFileGroup>();
    for (const file of files) {
      const taskDir = path.dirname(file.path);
      let group = groups.get(taskDir);
      if (!group) {
        group = { taskDir, taskId: path.basename(taskDir) };
        groups.set(taskDir, group);
      }
      const name = path.basename(file.path);
      if (name === "task_metadata.json") group.metadata = file.path;
      else if (name === "ui_messages.json") group.ui = file.path;
      else if (name === "api_conversation_history.json") group.history = file.path;
    }

    const tally: TaskTally = { malformedFiles: 0, unreadableFiles: 0, invalidTimestamps: 0 };
    const events: UsageEvent[] = [];
    const sortedGroups = [...groups.values()].sort((a, b) =>
      a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : a.taskDir.localeCompare(b.taskDir),
    );

    for (const group of sortedGroups) {
      const metadata = await parseMetadataFile(harness, group, tally);
      let taskEvents = metadata.events;
      if (taskEvents.length === 0) {
        taskEvents = await parseUiMessagesFile(harness, group, metadata.projectPath, tally);
      }
      if (taskEvents.length === 0) {
        taskEvents = await parseHistoryFile(harness, group, metadata.projectPath, tally);
      }
      events.push(...taskEvents);
    }

    const warnings: string[] = [];
    if (tally.malformedFiles > 0) warnings.push(`${harness}: skipped ${tally.malformedFiles} malformed task file(s)`);
    if (tally.unreadableFiles > 0) warnings.push(`${harness}: could not read ${tally.unreadableFiles} task file(s)`);
    if (tally.invalidTimestamps > 0) {
      warnings.push(`${harness}: skipped ${tally.invalidTimestamps} usage entr${tally.invalidTimestamps === 1 ? "y" : "ies"} with an invalid timestamp`);
    }
    const firstError = errors[0];
    if (firstError) warnings.push(`${harness}: could not scan a task directory (${errorMessage(firstError)})`);

    return { events, warnings, found: true, failed: Boolean(firstError) };
  };
}
