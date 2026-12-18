import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessId, UsageEvent } from "./schema.js";

export const PARSE_CACHE_VERSION = 1;

/** Identity of a log file on disk. A cache entry is only reused when both values still match. */
export type FileSignature = {
  mtimeMs: number;
  size: number;
};

export type CachedFileResult = {
  events: UsageEvent[];
  warnings: string[];
};

export type ParseCacheEntry = FileSignature & CachedFileResult;

export type ParseCacheLoadOptions = {
  /** Override the cache file path (tests). Defaults to ~/.cache/tokledger/parse-cache-v1.json. */
  cachePath?: string;
  /** Read existing entries (default true). When false the cache starts empty but fresh results are still written. */
  read?: boolean;
  /** Persist on save() (default true). */
  write?: boolean;
};

export function defaultParseCachePath(): string {
  return path.join(os.homedir(), ".cache", "tokledger", "parse-cache-v1.json");
}

const HARNESS_IDS: readonly string[] = [
  "claude-code",
  "codex",
  "opencode",
  "gemini-cli",
  "copilot-cli",
  "cline",
  "roo-code",
  "kilo-code",
  "qwen-cli",
  "pi",
  "antigravity",
  "cursor",
  "windsurf",
];

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function sanitizeEvent(value: unknown): UsageEvent | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.id !== "string" ||
    typeof raw.harness !== "string" ||
    !HARNESS_IDS.includes(raw.harness) ||
    typeof raw.sessionId !== "string" ||
    typeof raw.timestamp !== "string" ||
    typeof raw.model !== "string"
  ) {
    return null;
  }
  const keys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const;
  for (const key of keys) {
    const count = raw[key];
    if (!isFiniteNumber(count) || count < 0) return null;
  }
  const event: UsageEvent = {
    id: raw.id,
    harness: raw.harness as HarnessId,
    sessionId: raw.sessionId,
    timestamp: raw.timestamp,
    model: raw.model,
    inputTokens: raw.inputTokens as number,
    outputTokens: raw.outputTokens as number,
    cacheReadTokens: raw.cacheReadTokens as number,
    cacheWriteTokens: raw.cacheWriteTokens as number,
    reasoningTokens: raw.reasoningTokens as number,
  };
  if (typeof raw.projectPath === "string") event.projectPath = raw.projectPath;
  return event;
}

function sanitizeEntry(value: unknown): ParseCacheEntry | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (!isFiniteNumber(raw.mtimeMs) || raw.mtimeMs < 0) return null;
  if (!isFiniteNumber(raw.size) || raw.size < 0) return null;
  if (!Array.isArray(raw.events) || !Array.isArray(raw.warnings)) return null;
  const events: UsageEvent[] = [];
  for (const item of raw.events) {
    const event = sanitizeEvent(item);
    if (!event) return null;
    events.push(event);
  }
  if (!raw.warnings.every((warning) => typeof warning === "string")) return null;
  return {
    mtimeMs: raw.mtimeMs,
    size: raw.size,
    events,
    warnings: raw.warnings as string[],
  };
}

/** Stat a file and return its cache signature, or null when it is missing / not a file. */
export async function fileSignature(filePath: string): Promise<FileSignature | null> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return null;
    return { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    return null;
  }
}

/**
 * Look up a cached result for one parser. Entries are keyed by file path, so if custom
 * log directories overlap, a parser ignores entries that belong to a different harness
 * instead of adopting another parser's events or warnings.
 */
export function cachedResultFor(
  cache: ParseCache | undefined,
  filePath: string,
  signature: FileSignature | null,
  harness: HarnessId,
): CachedFileResult | undefined {
  if (!cache || !signature) return undefined;
  const entry = cache.get(filePath, signature);
  if (!entry) return undefined;
  if (!entry.events.every((event) => event.harness === harness)) return undefined;
  const prefix = `${harness}: `;
  if (!entry.warnings.every((warning) => warning.startsWith(prefix))) return undefined;
  return { events: entry.events, warnings: entry.warnings };
}

/**
 * Per-file parse cache shared by the file-based parsers.
 * The on-disk format is versioned JSON: { version: 1, entries: { [absolutePath]: {...} } }.
 * Load and save never throw: a corrupt or outdated cache is discarded and rebuilt.
 */
export class ParseCache {
  readonly cachePath: string;
  readonly read: boolean;
  readonly write: boolean;
  /** Non-fatal load problems, surfaced in UsageReport.warnings. */
  readonly warnings: string[] = [];

  private readonly entries = new Map<string, ParseCacheEntry>();
  private dirty = false;

  private constructor(cachePath: string, read: boolean, write: boolean) {
    this.cachePath = cachePath;
    this.read = read;
    this.write = write;
  }

  static async load(options: ParseCacheLoadOptions = {}): Promise<ParseCache> {
    const cachePath = options.cachePath ?? defaultParseCachePath();
    const read = options.read ?? true;
    const write = options.write ?? true;
    const cache = new ParseCache(cachePath, read, write);
    if (!read) return cache;

    let text: string;
    try {
      text = await readFile(cachePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        cache.warnings.push("parse-cache: could not read the cache file; starting fresh");
        cache.dirty = write;
      }
      return cache;
    }

    try {
      const parsed: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      const doc = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
      if (!doc || doc.version !== PARSE_CACHE_VERSION) {
        cache.warnings.push("parse-cache: ignoring an outdated or corrupt cache file; rebuilding it");
        cache.dirty = write;
        return cache;
      }
      const rawEntries = doc.entries;
      if (!rawEntries || typeof rawEntries !== "object" || Array.isArray(rawEntries)) {
        cache.warnings.push("parse-cache: ignoring an outdated or corrupt cache file; rebuilding it");
        cache.dirty = write;
        return cache;
      }
      let dropped = 0;
      for (const [filePath, rawEntry] of Object.entries(rawEntries as Record<string, unknown>)) {
        const entry = sanitizeEntry(rawEntry);
        if (entry && path.isAbsolute(filePath)) {
          cache.entries.set(path.resolve(filePath), entry);
        } else {
          dropped++;
        }
      }
      if (dropped > 0) cache.dirty = write;
    } catch {
      cache.warnings.push("parse-cache: ignoring an outdated or corrupt cache file; rebuilding it");
      cache.entries.clear();
      cache.dirty = write;
    }
    return cache;
  }

  /** Number of cached files. */
  get size(): number {
    return this.entries.size;
  }

  get(cacheKey: string, signature: FileSignature): ParseCacheEntry | undefined {
    if (!this.read) return undefined;
    const entry = this.entries.get(path.resolve(cacheKey));
    if (!entry) return undefined;
    if (entry.mtimeMs !== signature.mtimeMs || entry.size !== signature.size) return undefined;
    return entry;
  }

  set(cacheKey: string, signature: FileSignature, result: CachedFileResult): void {
    if (!this.write) return;
    this.entries.set(path.resolve(cacheKey), {
      mtimeMs: signature.mtimeMs,
      size: signature.size,
      events: result.events,
      warnings: result.warnings,
    });
    this.dirty = true;
  }

  /** Drop entries whose file no longer exists on disk. Returns the number removed. */
  async prune(): Promise<number> {
    let removed = 0;
    for (const key of [...this.entries.keys()]) {
      let exists = false;
      try {
        exists = (await stat(key)).isFile();
      } catch {
        exists = false;
      }
      if (!exists) {
        this.entries.delete(key);
        removed++;
      }
    }
    if (removed > 0) this.dirty = true;
    return removed;
  }

  /** Prune dead entries and atomically write the cache (.tmp then rename). Best-effort: never throws. */
  async save(): Promise<void> {
    if (!this.write) return;
    try {
      await this.prune();
      if (!this.dirty) return;
      const entries: Record<string, ParseCacheEntry> = {};
      for (const key of [...this.entries.keys()].sort()) {
        const entry = this.entries.get(key);
        if (entry) entries[key] = entry;
      }
      const payload = JSON.stringify({ version: PARSE_CACHE_VERSION, entries });
      const tmpPath = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await mkdir(path.dirname(this.cachePath), { recursive: true });
        await writeFile(tmpPath, payload, "utf8");
        await rename(tmpPath, this.cachePath);
        this.dirty = false;
      } catch {
        try {
          await unlink(tmpPath);
        } catch {
          // Ignore cleanup failures.
        }
      }
    } catch {
      // Caching is best-effort; a failure here must never break a scan.
    }
  }
}
