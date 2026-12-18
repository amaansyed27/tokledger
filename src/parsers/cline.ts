import { createTaskLogParser } from "./task-logs.js";

/**
 * Cline task logs: VS Code / Cursor / Windsurf globalStorage
 * `saoudrizwan.claude-dev/tasks/<taskId>/{task_metadata,ui_messages,api_conversation_history}.json`
 */
export const parseCline = createTaskLogParser("cline", "saoudrizwan.claude-dev");
