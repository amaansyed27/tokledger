import type { ParseCache } from "../cache.js";
import type { UsageEvent } from "../schema.js";

export type ParseResult = {
  events: UsageEvent[];
  warnings: string[];
  /** True when at least one log directory / database for this harness exists on disk. */
  found?: boolean;
  /** True when a harness source exists but could not be read (e.g. unreadable directory or database). */
  failed?: boolean;
  /** True when the harness is detected on disk but its logs do not expose readable token usage. */
  unsupported?: boolean;
  /** Short human-readable explanation shown beside the harness status (e.g. unsupported note). */
  note?: string;
};

export type ParserOptions = {
  /** Override the default harness log directories (used by tests). */
  baseDirs?: string[];
  /** Per-file parse cache. When omitted, files are read from disk every time. */
  cache?: ParseCache;
};

export type HarnessParser = (options?: ParserOptions) => Promise<ParseResult>;
