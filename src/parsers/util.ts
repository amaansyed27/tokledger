import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import readline from "node:readline";
import type { Readable } from "node:stream";
import zlib from "node:zlib";

// Accessed through a loose type so the code compiles and runs on Node 20 types/runtimes too.
const zlibLike = zlib as unknown as {
  zstdDecompress?: (buffer: Buffer, callback: (error: Error | null, result: Buffer) => void) => void;
};

/** Coerce an unknown value to a non-negative integer token count. */
export function toCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code && !error.message.includes(code) ? `${error.message} (${code})` : error.message;
  }
  return String(error);
}

/** Parse an ISO string or epoch number (seconds or milliseconds) into an ISO UTC string. */
export function normalizeTimestamp(value: unknown): string | null {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    const ms = value < 1e11 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

export async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

export async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

export function uniquePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    const abs = path.resolve(p);
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(abs);
  }
  return out;
}

export type FileMatch = (relPath: string, name: string) => boolean;

export type CollectedFile = { path: string; root: string; relPath: string };

export type CollectedFiles = {
  files: CollectedFile[];
  errors: string[];
};

/**
 * Recursively collect files under the given roots. Symlinks are skipped.
 * relPath always uses "/" separators so matchers behave the same on every OS.
 */
export async function collectFiles(roots: string[], match: FileMatch): Promise<CollectedFiles> {
  const files: CollectedFile[] = [];
  const errors: string[] = [];

  async function walk(dir: string, root: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      errors.push(`${dir}: ${errorMessage(error)}`);
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(full, root, relPath);
      } else if (entry.isFile() && match(relPath, entry.name)) {
        files.push({ path: full, root, relPath });
      }
    }
  }

  for (const root of roots) {
    await walk(root, root, "");
  }
  return { files, errors };
}

export type LineHandler = (line: string, lineNumber: number) => void;

/**
 * Stream lines from a file path or readable source. Never throws: read errors are
 * returned as `{ error }`. A UTF-8 BOM on the first line is stripped.
 */
export async function forEachLine(source: string | Readable, onLine: LineHandler): Promise<{ error?: string }> {
  const input: Readable = typeof source === "string" ? createReadStream(source, { encoding: "utf8" }) : source;
  let streamError: Error | undefined;
  let rl: readline.Interface | undefined;

  const onError = (error: Error) => {
    streamError = streamError ?? error;
    rl?.close();
  };
  input.on("error", onError);

  rl = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  try {
    for await (let line of rl) {
      lineNumber++;
      if (lineNumber === 1 && line.charCodeAt(0) === 0xfeff) line = line.slice(1);
      onLine(line, lineNumber);
    }
  } catch (error) {
    streamError = streamError ?? (error as Error);
  } finally {
    rl.close();
    if (typeof source === "string") input.destroy();
  }
  return streamError ? { error: errorMessage(streamError) } : {};
}

/**
 * Run an async worker over items with bounded concurrency, returning results in input order.
 * Workers are expected to handle their own errors; a thrown error rejects the whole call.
 */
export async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async (): Promise<void> => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  };
  const workerCount = Math.max(1, Math.min(Math.floor(limit), items.length));
  await Promise.all(Array.from({ length: workerCount }, () => run()));
  return results;
}

/** True when this Node.js runtime can decompress zstd (Node 22.15+ / 23.8+). */
export function hasZstdDecompress(): boolean {
  return typeof zlibLike.zstdDecompress === "function";
}

export function zstdDecompressBuffer(buffer: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const fn = zlibLike.zstdDecompress;
    if (typeof fn !== "function") {
      reject(new Error("zstd decompression is not available in this Node.js runtime"));
      return;
    }
    fn(buffer, (error, result) => {
      if (error) reject(error);
      else resolve(result);
    });
  });
}

export type SqliteRow = Record<string, unknown>;
export type SqliteStatement = { all: (...params: unknown[]) => SqliteRow[] };
export type SqliteHandle = { prepare: (sql: string) => SqliteStatement; close: () => void };
type SqliteCtor = new (location: string, options?: { readOnly?: boolean }) => SqliteHandle;

/**
 * Open a SQLite database read-only through node:sqlite when the runtime offers it.
 * Never throws: returns `{ db }` on success or `{ error }` with a human-readable reason.
 */
export async function openReadOnlySqlite(dbPath: string): Promise<{ db?: SqliteHandle; error?: string }> {
  let ctor: SqliteCtor | undefined;
  try {
    const mod = (await import("node:sqlite")) as unknown as { DatabaseSync?: SqliteCtor };
    ctor = mod.DatabaseSync;
  } catch (error) {
    return { error: `node:sqlite is not available in this Node.js runtime (${errorMessage(error)})` };
  }
  if (typeof ctor !== "function") {
    return { error: "node:sqlite is not available in this Node.js runtime" };
  }
  try {
    return { db: new ctor(dbPath, { readOnly: true }) };
  } catch (error) {
    return { error: `could not open ${path.basename(dbPath)} (${errorMessage(error)})` };
  }
}
