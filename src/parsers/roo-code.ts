import { createTaskLogParser } from "./task-logs.js";

/**
 * Roo Code task logs: VS Code / Cursor / Windsurf globalStorage
 * `rooveterinaryinc.roo-cline/tasks/<taskId>/{task_metadata,ui_messages,api_conversation_history}.json`
 */
export const parseRooCode = createTaskLogParser("roo-code", "rooveterinaryinc.roo-cline");
