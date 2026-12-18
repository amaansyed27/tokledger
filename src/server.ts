import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { UsageReport } from "./schema.js";

const HOST = "127.0.0.1";
const here = path.dirname(fileURLToPath(import.meta.url));

// Built CLI lives in dist/, so dist/web sits beside it. Under `tsx src/...` it sits at ../dist/web.
const WEB_CANDIDATES = [path.join(here, "web"), path.resolve(here, "..", "dist", "web")];

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

const PLACEHOLDER_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>tokledger</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    background: Canvas; color: CanvasText;
  }
  main { text-align: center; padding: 2rem; }
  h1 { margin: 0 0 .75rem; font-size: 1.5rem; font-weight: 600; letter-spacing: -0.01em; }
  p { margin: 0; opacity: .72; font-size: .95rem; }
</style>
</head>
<body>
<main>
  <h1>tokledger — API ready at /api/usage</h1>
  <p>The web UI has not been built yet. Run <code>npm run build</code>, then reload.</p>
</main>
</body>
</html>
`;

export type ServerOptions = {
  port: number;
  getReport: () => Promise<UsageReport>;
};

export type RunningServer = {
  url: string;
  port: number;
  close: () => Promise<void>;
};

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

function sendText(res: ServerResponse, status: number, text: string, extraHeaders: Record<string, string> = {}): void {
  res.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function findWebRoot(): Promise<string | null> {
  for (const candidate of WEB_CANDIDATES) {
    if (await isFile(path.join(candidate, "index.html"))) return candidate;
  }
  return null;
}

/**
 * Resolve a URL pathname to a file inside webRoot, or null if it escapes webRoot
 * or is malformed. Returns webRoot itself for "/" so the caller can map it to index.html.
 */
function resolveSafePath(webRoot: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;

  const relative = decoded.replace(/^\/+/, "");
  const resolved = path.resolve(webRoot, relative);
  const rel = path.relative(webRoot, resolved);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}

type RequestHandler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function createHandler(options: ServerOptions): RequestHandler {
  // In-memory report cache: the first request builds the report, later requests reuse it.
  // Concurrent requests share one in-flight scan so multiple browser tabs never stampede.
  let cachedReport: UsageReport | null = null;
  let inFlight: Promise<UsageReport> | null = null;

  const getReport = (refresh: boolean): Promise<UsageReport> => {
    if (!refresh && cachedReport !== null) return Promise.resolve(cachedReport);
    if (inFlight !== null) return inFlight;
    const current = Promise.resolve()
      .then(() => options.getReport())
      .then(
        (report) => {
          cachedReport = report;
          if (inFlight === current) inFlight = null;
          return report;
        },
        (error: unknown) => {
          if (inFlight === current) inFlight = null;
          throw error;
        },
      );
    inFlight = current;
    return current;
  };

  return async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const isRead = method === "GET" || method === "HEAD";
      const url = new URL(req.url ?? "/", `http://${HOST}`);
      const pathname = url.pathname;

      if (!isRead) {
        sendJson(res, 405, { error: "method not allowed" });
        return;
      }

      if (pathname === "/api/health") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === "/api/usage") {
        // ?refresh=1 forces a fresh scan; anything else serves the cached in-memory report.
        const refreshParam = url.searchParams.get("refresh");
        const refresh = refreshParam === "1" || refreshParam === "true";
        const report = await getReport(refresh);
        sendJson(res, 200, report);
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "not found" });
        return;
      }

      const webRoot = await findWebRoot();
      if (!webRoot) {
        if (method === "HEAD") {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(PLACEHOLDER_HTML);
        return;
      }

      let filePath = resolveSafePath(webRoot, pathname);
      if (!filePath) {
        sendText(res, 400, "bad request");
        return;
      }

      if (filePath === webRoot) filePath = path.join(webRoot, "index.html");

      let data: Buffer | null = null;
      try {
        const info = await stat(filePath);
        if (info.isFile()) data = await readFile(filePath);
      } catch {
        data = null;
      }

      // SPA fallback: extension-less paths that aren't files serve index.html.
      if (!data && path.extname(filePath) === "") {
        const indexPath = path.join(webRoot, "index.html");
        try {
          data = await readFile(indexPath);
          filePath = indexPath;
        } catch {
          data = null;
        }
      }

      if (!data) {
        sendText(res, 404, "not found");
        return;
      }

      const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
      res.writeHead(200, {
        "content-type": contentType,
        "content-length": data.length,
        "cache-control": "no-cache",
      });
      res.end(method === "HEAD" ? undefined : data);
    } catch (error) {
      const message = error instanceof Error ? error.message : "internal error";
      if (!res.headersSent) {
        sendJson(res, 500, { error: message });
      } else {
        res.end();
      }
    }
  };
}

export function startServer(options: ServerOptions): Promise<RunningServer> {
  const { port } = options;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    return Promise.reject(new RangeError(`Invalid port: ${port}`));
  }

  const handler = createHandler(options);
  const server = createServer((req, res) => {
    void handler(req, res);
  });

  return new Promise<RunningServer>((resolve, reject) => {
    const onError = (error: Error) => {
      reject(error);
    };

    server.once("error", onError);
    server.listen(port, HOST, () => {
      server.off("error", onError);

      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      let closed = false;

      const close = () =>
        new Promise<void>((resolveClose) => {
          if (closed) {
            resolveClose();
            return;
          }
          closed = true;
          server.close(() => resolveClose());
          // Drop keep-alive sockets so close() doesn't hang.
          server.closeAllConnections();
        });

      resolve({
        url: `http://${HOST}:${actualPort}`,
        port: actualPort,
        close,
      });
    });
  });
}
