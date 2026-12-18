import { ParseCache } from "../cache.js";
import type { HarnessId, HarnessStatus, UsageEvent } from "../schema.js";
import { parseClaudeCode } from "./claude-code.js";
import { parseCodex } from "./codex.js";
import { parseCline } from "./cline.js";
import { parseCopilotCli } from "./copilot-cli.js";
import { parseGeminiCli } from "./gemini-cli.js";
import { parseKiloCode } from "./kilo-code.js";
import { parseOpencode } from "./opencode.js";
import { parseAntigravity } from "./antigravity.js";
import { parseCursor } from "./cursor.js";
import { parsePi } from "./pi.js";
import { parseQwenCli } from "./qwen-cli.js";
import { parseRooCode } from "./roo-code.js";
import { parseWindsurf } from "./windsurf.js";
import type { HarnessParser, ParseResult, ParserOptions } from "./types.js";

export const HARNESS_LABELS: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  "gemini-cli": "Gemini CLI",
  "copilot-cli": "Copilot CLI",
  cline: "Cline",
  "roo-code": "Roo Code",
  "kilo-code": "Kilo Code",
  "qwen-cli": "Qwen Code",
  pi: "Pi",
  antigravity: "Antigravity",
  cursor: "Cursor",
  windsurf: "Windsurf",
};

export const PARSERS: { harness: HarnessId; parse: HarnessParser }[] = [
  { harness: "claude-code", parse: parseClaudeCode },
  { harness: "codex", parse: parseCodex },
  { harness: "opencode", parse: parseOpencode },
  { harness: "gemini-cli", parse: parseGeminiCli },
  { harness: "copilot-cli", parse: parseCopilotCli },
  { harness: "cline", parse: parseCline },
  { harness: "roo-code", parse: parseRooCode },
  { harness: "kilo-code", parse: parseKiloCode },
  { harness: "qwen-cli", parse: parseQwenCli },
  { harness: "pi", parse: parsePi },
  { harness: "antigravity", parse: parseAntigravity },
  { harness: "cursor", parse: parseCursor },
  { harness: "windsurf", parse: parseWindsurf },
];

export type ParseAllOptions = {
  /** Override the default harness log directories (tests). */
  baseDirs?: string[];
  /** Per-harness override of the default log directories (takes precedence over baseDirs). */
  baseDirsByHarness?: Partial<Record<HarnessId, string[]>>;
  /**
   * Bypass reading existing parse-cache entries and re-read every log file.
   * The fresh results are still written back to the cache.
   */
  noCache?: boolean;
  /** Override the parse cache path (defaults to ~/.cache/tokledger/parse-cache-v1.json). */
  cachePath?: string;
  /** Pre-loaded cache instance; parseAllHarnesses saves it after the scan. */
  cache?: ParseCache;
};

function statusFor(harness: HarnessId, result: ParseResult): HarnessStatus {
  const events = result.events;
  const sessions = new Set(events.map((event) => event.sessionId));
  let status: HarnessStatus["status"];
  if (events.length > 0) status = "active";
  else if (result.unsupported) status = "unsupported";
  else if (result.failed) status = "error";
  else if (result.found === false) status = "not-found";
  else status = "empty";

  const entry: HarnessStatus = {
    harness,
    label: HARNESS_LABELS[harness],
    status,
    eventCount: events.length,
    sessionCount: sessions.size,
  };
  if (status === "error") {
    const note = result.warnings[0];
    if (note) entry.note = note;
  } else if (status === "unsupported") {
    entry.note = result.note ?? "Detected locally; logs do not expose readable token usage";
  }
  return entry;
}

export type ParsedAll = ParseResult & { harnessStatuses: HarnessStatus[] };

/**
 * Run every harness parser concurrently and merge their events, warnings and statuses.
 * The per-file parse cache is loaded once here, shared with the file-based parsers,
 * then pruned and saved atomically after the scan.
 * Parsers are expected not to throw; the try/catch here is a last line of defence
 * so one broken harness can never take down the whole report.
 */
export async function parseAllHarnesses(options: ParseAllOptions = {}): Promise<ParsedAll> {
  const cache = options.cache ?? (await ParseCache.load({ cachePath: options.cachePath, read: !options.noCache }));

  const results = await Promise.all(
    PARSERS.map(async ({ harness, parse }): Promise<{ harness: HarnessId; result: ParseResult }> => {
      const parserOptions: ParserOptions = {
        baseDirs: options.baseDirsByHarness?.[harness] ?? options.baseDirs,
        cache,
      };
      try {
        return { harness, result: await parse(parserOptions) };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          harness,
          result: { events: [], warnings: [`${harness}: parser failed unexpectedly (${message})`], found: true, failed: true },
        };
      }
    }),
  );

  await cache.save();

  const events: UsageEvent[] = [];
  const warnings: string[] = [];
  const harnessStatuses: HarnessStatus[] = [];
  for (const { harness, result } of results) {
    events.push(...result.events);
    warnings.push(...result.warnings);
    harnessStatuses.push(statusFor(harness, result));
  }
  for (const warning of cache.warnings) {
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  return { events, warnings, harnessStatuses };
}

export type { HarnessParser, ParseResult, ParserOptions };
