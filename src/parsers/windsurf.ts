import os from "node:os";
import path from "node:path";
import { createUnsupportedDetector } from "./unsupported.js";
import { uniquePaths } from "./util.js";

export function defaultWindsurfDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.APPDATA) dirs.push(path.join(env.APPDATA, "Windsurf"));
  if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "Windsurf"));
  if (env.XDG_CONFIG_HOME) dirs.push(path.join(env.XDG_CONFIG_HOME, "Windsurf"));
  if (home) {
    dirs.push(path.join(home, ".codeium", "windsurf"));
    dirs.push(path.join(home, ".config", "Windsurf"));
    if (process.platform === "darwin") dirs.push(path.join(home, "Library", "Application Support", "Windsurf"));
  }
  return uniquePaths(dirs);
}

/**
 * Windsurf leaves only settings and opaque service state locally; no readable
 * token usage is exposed. Detect the install and report `unsupported`.
 */
export const parseWindsurf = createUnsupportedDetector(
  "windsurf",
  defaultWindsurfDirs,
  "Detected locally; Windsurf local stores do not expose readable token usage",
);
