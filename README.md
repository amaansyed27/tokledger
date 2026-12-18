# tokledger

Local-first CLI + web ledger for AI coding-agent token usage and live API cost. It reads the logs your coding agents already write on your machine, normalises every usage event, prices it with [models.dev](https://models.dev) rates, and renders a Paper / Obsidian dashboard plus a shareable stats card.

**Your logs never leave your machine.** Nothing is uploaded, telemetered or committed.

## Quick start

```bash
npx tokledger
```

This scans your local agent logs, starts a small server strictly bound to `127.0.0.1` on a random free port, and opens the dashboard in your browser.

```bash
npx tokledger --port 43123 --no-open
```

### Flags

| Flag | What it does |
| --- | --- |
| `--port <number>` | Port to listen on (default: `0`, a random free port). |
| `--no-open` | Start the server without opening the browser. |
| `--json` | Print the full usage report as JSON and exit. |
| `--offline` | Never fetch models.dev live; use the cached price table or built-in fallback rates. |
| `--no-cache` | Ignore cached parse results and re-read every log file. |
| `-h`, `--help` | Show usage. |

## Supported harnesses

Each harness reports an honest status in the Harnesses popover: `active`, `empty`, `not-found`, `unsupported`, or `error`. A detected install whose logs do not expose readable token usage is marked `unsupported` with a note instead of being silently treated as empty.

| Harness | Where tokledger reads | Status |
| --- | --- | --- |
| Claude Code | `~/.claude/projects/**/*.jsonl`, `~/.config/claude/projects`, `CLAUDE_CONFIG_DIR` | Full parser |
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions`, `CODEX_HOME` (JSONL, including zstd rollouts) | Full parser |
| OpenCode | `~/.local/share/opencode` JSON message storage and SQLite (`storage`, `opencode.db`) | Full parser |
| Gemini CLI | `~/.gemini/tmp/*/chats/session-*.json`, `GEMINI_CLI_HOME` | Full parser |
| GitHub Copilot CLI | `~/.copilot` event logs and `session-store.db`, `COPILOT_HOME` | Full parser |
| Cline | VS Code-family `globalStorage/saoudrizwan.claude-dev/tasks/*/{task_metadata,ui_messages,api_conversation_history}.json` | Full parser |
| Roo Code | VS Code-family `globalStorage/rooveterinaryinc.roo-cline/tasks/*` | Full parser |
| Kilo Code | VS Code-family `globalStorage/kilocode.kilo-code/tasks/*` | Full parser |
| Qwen Code | `~/.qwen/tmp/*/chats/session-*.json`, `QWEN_HOME` | Full parser |
| Pi | `~/.pi/agent/sessions/**/*.jsonl` | Full parser |
| Antigravity / Antigravity CLI | `~/.gemini/antigravity*/brain/*/.system_generated/logs/transcript.jsonl` | Full parser for JSONL transcripts; protobuf/DB-only installs report `unsupported` |
| Cursor | `%APPDATA%/Cursor`, `~/.cursor`, `~/.config/Cursor`, macOS Application Support | `unsupported` when detected: local chat stores are opaque and do not expose readable token usage |
| Windsurf | `%APPDATA%/Windsurf`, `~/.codeium/windsurf`, `~/.config/Windsurf` | `unsupported` when detected: local stores do not expose readable token usage |

Parsers are read-only, never throw on missing or malformed files, and deduplicate streaming/retry writes by event id (keeping the highest token total).

## Privacy

- **100% local.** tokledger reads local agent logs and serves its UI from `127.0.0.1` only. It does not send logs, prompts, usage data, or identifiers anywhere.
- **Only optional outbound request:** a `GET https://models.dev/api.json` to refresh the public model-price table. The response is cached locally for 24 hours at `~/.cache/tokledger/models.dev.json`. Use `--offline` to skip the network entirely and fall back to cached or built-in rates.
- **Parse cache:** file parse results are cached locally at `~/.cache/tokledger/parse-cache-v1.json`, keyed by file mtime + size. Delete it or pass `--no-cache` to force a full re-read.
- **No runtime dependencies:** the published CLI/server core uses Node.js 20+ built-ins only.

## Development

```bash
npm install
npm run dev -- --no-open    # run CLI/server from source with tsx on 127.0.0.1:43123
npm run dev:web             # Vite dev server with HMR, proxies /api to 127.0.0.1:43123
npm run typecheck           # tsc for Node sources + web project
npm run build               # build CLI (dist/) and web UI (dist/web/)
npm test                    # build, then run node:test suites
node dist/cli.js --json     # print the JSON usage report
```

### Adding a parser

1. Add the harness id to `HarnessId` in `src/schema.ts`, to `HARNESS_LABELS` / `PARSERS` in `src/parsers/index.ts`, to `HARNESS_IDS` in `src/cache.ts`, to `HARNESS_ORDER` in `src/aggregator.ts`, and to the label/order maps in `web/src/lib/format.ts`.
2. Create `src/parsers/<harness>.ts` exporting a `HarnessParser` (`(options) => Promise<ParseResult>`). Return `{ events, warnings, found }`; set `unsupported: true` + `note` when an install exists but has no readable token data, or `failed: true` if a directory/database could not be read.
3. Normalise every record to a `UsageEvent` (`src/schema.ts`): stable id (`<harness>:<sessionId>:<entryId>`), ISO 8601 UTC timestamp, non-negative integer token counts, raw model id (or `"unknown"`), optional `projectPath`.
4. Use the shared parse cache helpers (`cachedResultFor`, `fileSignature`) for file-based logs, and never throw on missing/unreadable/malformed input — skip and add a short deduplicated warning.
5. Add a parser test in `src/test/parsers.test.ts` covering happy path, malformed input and missing directories (use `baseDirs` overrides with temp dirs; never touch real logs).

## License

MIT — see [LICENSE](./LICENSE).
