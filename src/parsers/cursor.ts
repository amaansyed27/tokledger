import os from "node:os";
import path from "node:path";
import { createUnsupportedDetector } from "./unsupported.js";
import { uniquePaths } from "./util.js";

export function defaultCursorDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, "Cursor"));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "cursor"), path.join(env.LOCALAPPDATA, "Cursor"));
  if (env.XDG_CONFIG_HOME) dirs.push(path.join(env.XDG_CONFIG_HOME, "Cursor"));
  if (env.XDG_DATA_HOME) dirs.push(path.join(env.XDG_DATA_HOME, "cursor"));
  if (home) {
    dirs.push(path.join(home, ".cursor"));
    dirs.push(path.join(home, ".config", "Cursor"));
    if (process.platform === "darwin") dirs.push(path.join(home, "Library", "Application Support", "Cursor"));
  }
  return uniquePaths(dirs);
}

/**
 * Cursor stores chat state in opaque local databases (e.g. AgentStores index files)
 * that do not expose readable per-message token usage. Detect the install so the
 * status panel can say so honestly instead of reporting "not found".
 */
export const parseCursor = createUnsupportedDetector(
  "cursor",
  defaultCursorDirs,
  "Detected locally; Cursor chat stores do not expose readable token usage",
);
