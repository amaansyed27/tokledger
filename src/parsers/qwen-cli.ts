import os from "node:os";
import path from "node:path";
import { createGeminiSessionParser } from "./gemini-cli.js";
import { uniquePaths } from "./util.js";

/**
 * Qwen Code chat recordings: ~/.qwen/tmp/<project>/chats/session-*.json
 * Qwen Code keeps Gemini CLI's session recording format (`messages[].type === "gemini"`
 * with a `tokens` object), so it shares the session-file parser.
 */
export function defaultQwenDirs(env: NodeJS.ProcessEnv = process.env, home: string = os.homedir()): string[] {
  const dirs: string[] = [];
  if (env.QWEN_HOME) dirs.push(path.join(env.QWEN_HOME, "tmp"));
  dirs.push(path.join(home, ".qwen", "tmp"));
  return uniquePaths(dirs);
}

export const parseQwenCli = createGeminiSessionParser("qwen-cli", () => defaultQwenDirs());
