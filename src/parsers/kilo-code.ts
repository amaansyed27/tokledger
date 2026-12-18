import { createTaskLogParser } from "./task-logs.js";

/**
 * Kilo Code task logs: VS Code / Cursor / Windsurf globalStorage
 * `kilocode.kilo-code/tasks/<taskId>/{task_metadata,ui_messages,api_conversation_history}.json`
 */
export const parseKiloCode = createTaskLogParser("kilo-code", "kilocode.kilo-code");
