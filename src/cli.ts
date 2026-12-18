#!/usr/bin/env node
import { spawn } from "node:child_process";
import { buildUsageReport } from "./aggregator.js";
import { parseAllHarnesses } from "./parsers/index.js";
import { loadPricing } from "./pricing.js";
import { startServer, type RunningServer } from "./server.js";
import type { UsageReport } from "./schema.js";

const USAGE = `tokledger — local AI coding-agent token usage and cost

Usage:
  tokledger [options]

Options:
  --port <number>   Port to listen on (default: 0 for a random free port)
  --no-open         Do not open the browser
  --offline         Skip the live models.dev pricing fetch (use cache or built-in rates)
  --no-cache        Ignore cached parse results and re-read every agent log file
  --json            Print the usage report as JSON and exit
  -h, --help        Show this help
`;

type CliOptions = {
  port: number;
  open: boolean;
  json: boolean;
  offline: boolean;
  noCache: boolean;
  help: boolean;
};

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { port: 0, open: true, json: false, offline: false, noCache: false, help: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--no-open") {
      options.open = false;
    } else if (arg === "--json") {
      options.json = true;
    } else if (arg === "--offline") {
      options.offline = true;
    } else if (arg === "--no-cache") {
      options.noCache = true;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg === "--port" ? argv[++i] : arg.slice("--port=".length);
      if (raw === undefined || raw === "") {
        throw new Error("--port requires a number");
      }
      if (!/^\d+$/.test(raw)) {
        throw new Error(`invalid --port value: ${raw}`);
      }
      const port = Number(raw);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`port out of range (0-65535): ${raw}`);
      }
      options.port = port;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return options;
}

type ReportOptions = {
  offline: boolean;
  noCache: boolean;
};

async function getReport(options: ReportOptions): Promise<UsageReport> {
  const [parsed, pricing] = await Promise.all([
    parseAllHarnesses({ noCache: options.noCache }),
    loadPricing({ offline: options.offline }),
  ]);
  return buildUsageReport({
    events: parsed.events,
    pricing,
    warnings: parsed.warnings,
    harnessStatuses: parsed.harnessStatuses,
  });
}

function openBrowser(url: string): void {
  let command: string;
  let args: string[];

  if (process.platform === "win32") {
    command = "cmd";
    args = ["/c", "start", "", url];
  } else if (process.platform === "darwin") {
    command = "open";
    args = [url];
  } else {
    command = "xdg-open";
    args = [url];
  }

  try {
    const child = spawn(command, args, { detached: true, stdio: "ignore", windowsHide: true });
    // Openers can be missing (e.g. xdg-open on a headless box); never crash the server over it.
    child.on("error", () => {});
    child.unref();
  } catch {
    // Ignore: opening the browser is best-effort.
  }
}

async function main(): Promise<void> {
  let options: CliOptions;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`tokledger: ${message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }

  if (options.help) {
    process.stdout.write(USAGE);
    return;
  }

  if (options.json) {
    const report = await getReport({ offline: options.offline, noCache: options.noCache });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }

  let server: RunningServer;
  try {
    server = await startServer({
      port: options.port,
      getReport: () => getReport({ offline: options.offline, noCache: options.noCache }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`tokledger: failed to start server: ${message}\n`);
    process.exitCode = 1;
    return;
  }

  process.stdout.write(`tokledger listening at ${server.url}\n`);

  if (options.open) {
    openBrowser(server.url);
  }

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(`\ntokledger: ${signal} received, shutting down\n`);
    server
      .close()
      .then(() => {
        process.exit(0);
      })
      .catch(() => {
        process.exit(1);
      });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`tokledger: ${message}\n`);
  process.exit(1);
});
