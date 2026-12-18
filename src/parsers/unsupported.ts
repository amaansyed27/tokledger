import type { HarnessId } from "../schema.js";
import type { HarnessParser, ParseResult } from "./types.js";
import { isDirectory, uniquePaths } from "./util.js";

/**
 * Shared detector for harnesses whose local stores exist on disk but do not expose
 * readable token usage. A missing store is reported as `not-found`; a present one
 * returns `unsupported` with a short explanation instead of pretending to be empty.
 */
export function createUnsupportedDetector(harness: HarnessId, defaultDirs: () => string[], note: string): HarnessParser {
  return async (options): Promise<ParseResult> => {
    const dirs = uniquePaths(options?.baseDirs ?? defaultDirs());
    for (const dir of dirs) {
      if (await isDirectory(dir)) {
        return { events: [], warnings: [], found: true, unsupported: true, note };
      }
    }
    return { events: [], warnings: [], found: false };
  };
}
