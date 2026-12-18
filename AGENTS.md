# AGENTS.md — tokledger contributor guide

tokledger is a local-first `npx` CLI + web UI that reads local AI coding-agent logs and shows token usage and live API cost. Logs never leave the user's machine.

## Directory layout

```
src/
  cli.ts       CLI entrypoint (shebang, flag parsing, server lifecycle, browser open)
  server.ts    Local HTTP server bound strictly to 127.0.0.1; serves dist/web + /api/usage
  schema.ts    Core TypeScript types shared by parsers, server and UI
  pricing.ts   models.dev fetch + 24h cache + built-in fallback table, per-event cost
  cache.ts     Per-file parse cache at ~/.cache/tokledger/parse-cache-v1.json (mtime+size keyed, pruned, atomic write)
  aggregator.ts  UsageEvents -> UsageReport (daily/monthly buckets, byModel/byHarness, sessions, KPIs)
  parsers/     One file per harness (claude-code, codex, opencode, gemini-cli) + index.ts (parseAllHarnesses), types.ts, util.ts
  test/        node:test suites (parsers, pricing, aggregator, cache, server); fixtures live in temp dirs
web/
  index.html   Vite entry (fonts, favicon, pre-paint theme script)
  src/
    main.tsx, App.tsx   React root; fetch/refresh, theme and harness-filter state
    components/  Masthead, KpiStrip, ActivitySection, CompositionBar, Ledger, WarningsFooter, States
    lib/         format.ts (numbers/dates/USD), data.ts (client-side filtering + derived series), theme.ts
    index.css    Tailwind v4 import + paper/ink tokens and component styles
vite.config.ts   root: web, outDir: ../dist/web, /api proxy to 127.0.0.1:43123
dist/          tsc output (dist/cli.js is the published bin) + dist/web/ built UI
```

## Commands

- `npm run build` — `build:cli` (`tsc`) then `build:web` (`vite build` into `dist/web`)
- `npm run build:cli` — compile the CLI/server/parsers with `tsc` into `dist/`
- `npm run build:web` — build the React UI with Vite into `dist/web/`
- `npm run typecheck` — type-check the Node sources and the web project (`web/tsconfig.json`) without emitting
- `npm test` — build, then run the `node:test` suites against `dist/test/*.test.js`
- `npm run dev -- --no-open` — run from source with `tsx`
- `npm run dev:web` — Vite dev server with HMR; proxies `/api` to a CLI server on 127.0.0.1:43123
- `node dist/cli.js --json` — print the `UsageReport` JSON and exit
- `node dist/cli.js --offline --json` — same, but never fetch models.dev live (cache or built-in rates)
- `node dist/cli.js --no-cache --json` — ignore cached parse results and re-read every log file
- `node dist/cli.js --port 43123 --no-open` — run the server on a fixed port (`GET /api/usage` is cached in memory; `?refresh=1` forces a fresh scan)

## `UsageEvent` contract

Every parser normalises harness logs into `UsageEvent` (see `src/schema.ts`). It is the only interface between parsers and the rest of the app.

- `harness` is one of `claude-code | codex | opencode | gemini-cli`.
- `id` is stable and unique across runs (e.g. `<harness>:<sessionId>:<timestamp>:<index>`), so re-parsing is idempotent.
- `timestamp` is an ISO 8601 UTC string. `startedAt` / `endedAt` in summaries are derived from these.
- Token fields (`inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, `reasoningTokens`) are non-negative integers; use `0` when a harness does not report a field. Never use `NaN` or negative numbers.
- `model` is the raw model id as reported by the harness (pricing resolves it later); use `"unknown"` if absent.
- `projectPath` is optional and only set when the log exposes it.

`UsageReport` is what `GET /api/usage` returns; `src/server.ts` never touches harness internals.

## Parser rules

- Each harness parser lives in `src/parsers/<harness>.ts` (e.g. `src/parsers/claude-code.ts`) and exports a function returning `{ events: UsageEvent[]; warnings: string[] }`.
- Parsers must **never throw** on missing directories, missing files, unreadable files, truncated lines or malformed JSON. Skip what can't be parsed and push a short human-readable message to `warnings` instead.
- Parsers are read-only: never write to or modify harness log directories.
- Keep warnings actionable and deduplicated; `UsageReport.warnings` surfaces them in the UI.

## Zero runtime dependencies (CLI/server core)

- `dependencies` in `package.json` must stay empty. The CLI, server and parsers use Node.js 20+ built-ins only (`node:http`, `node:fs`, `node:path`, `node:os`, `node:child_process`, …).
- Dev tooling (`typescript`, `tsx`, `@types/node`) and the frontend toolchain (`react`, `react-dom`, `vite`, `@vitejs/plugin-react`, `tailwindcss`, `@tailwindcss/vite`, `@types/react`, `@types/react-dom`) live in `devDependencies`. The UI is compiled into static assets in `dist/web/`.
- ESM only (`"type": "module"`, `NodeNext`): relative imports in `src/` use the `.js` extension. The web project uses `Bundler` resolution and `import type` from `../src/schema.js` for shared contracts.
- The server binds to `127.0.0.1` only and any file serving must stay inside `dist/web` (path traversal checks are in `src/server.ts`).
