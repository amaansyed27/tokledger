import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { UsageEvent } from "./schema.js";

export const MODELS_DEV_URL = "https://models.dev/api.json";
export const PRICING_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const PRICING_FETCH_TIMEOUT_MS = 4000;

/** Rates are USD per 1M tokens. */
export type ModelPrice = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
};

export type PricingSource = "cache" | "live" | "stale-cache" | "fallback";

export type PriceResult = {
  costUsd: number | null;
  cacheSavingsUsd: number | null;
};

export type PricingTable = {
  updatedAt: string | null;
  warnings: string[];
  source: PricingSource;
  modelCount: number;
  priceEvent(event: UsageEvent): PriceResult;
};

export type LoadPricingOptions = {
  /** Never touch the network; use fresh cache, stale cache, then the built-in table. */
  offline?: boolean;
  /** Override the cache file location (tests). */
  cachePath?: string;
  /** Override fetch (tests). */
  fetchImpl?: typeof fetch;
  /** Override the clock in epoch milliseconds (tests). */
  nowMs?: number;
  /** Override the live fetch timeout in milliseconds (tests). */
  timeoutMs?: number;
};

export type PricingMeta = {
  updatedAt: string | null;
  source: PricingSource;
  warnings?: string[];
};

/**
 * Built-in minimal fallback table, used when neither the cache nor the network has
 * pricing. Rates were taken from models.dev (checked 2026-12-17) and are USD per 1M tokens.
 * It is always merged as the lowest-priority layer, so legacy model ids that
 * models.dev no longer lists can still be priced.
 */
export const BUILTIN_PRICING: Record<string, ModelPrice> = {
  // Anthropic
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-8": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-7": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-6": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-5": { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
  "claude-opus-4-1": { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-sonnet-4-5": { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  // OpenAI
  "gpt-5.6-sol": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  "gpt-5.6": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
  "gpt-5.6-terra": { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5 },
  "gpt-5.5": { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-5.5-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
  "gpt-5.4": { input: 2.5, output: 15, cacheRead: 0.25, cacheWrite: 0 },
  "gpt-5.4-mini": { input: 0.75, output: 4.5, cacheRead: 0.075, cacheWrite: 0 },
  "gpt-5.4-nano": { input: 0.2, output: 1.25, cacheRead: 0.02, cacheWrite: 0 },
  "gpt-5.4-pro": { input: 30, output: 180, cacheRead: 0, cacheWrite: 0 },
  "gpt-5.3-codex": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.2": { input: 1.75, output: 14, cacheRead: 0.175, cacheWrite: 0 },
  "gpt-5.2-pro": { input: 21, output: 168, cacheRead: 0, cacheWrite: 0 },
  "gpt-5.1": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-5.1-codex": { input: 1.25, output: 10, cacheRead: 0.125, cacheWrite: 0 },
  "gpt-4.1": { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6, cacheRead: 0.1, cacheWrite: 0 },
  "gpt-4o": { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0 },
  o3: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 },
  "o3-mini": { input: 1.1, output: 4.4, cacheRead: 0.55, cacheWrite: 0 },
  "o4-mini": { input: 1.1, output: 4.4, cacheRead: 0.275, cacheWrite: 0 },
  // Google
  "gemini-2.5-pro": { input: 0.75, output: 3.75, cacheRead: 0.075, cacheWrite: 0 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5, cacheRead: 0.03, cacheWrite: 0 },
  "gemini-2.5-flash-lite": { input: 0.1, output: 0.4, cacheRead: 0.01, cacheWrite: 0 },
  // DeepSeek
  "deepseek-r1": { input: 0.5, output: 2.15, cacheRead: 0.35, cacheWrite: 0 },
  "deepseek-r1-0528": { input: 0.5, output: 2.15, cacheRead: 0.35, cacheWrite: 0 },
  "deepseek-reasoner": { input: 0.5, output: 2.15, cacheRead: 0.35, cacheWrite: 0 },
  "deepseek-v3": { input: 0.27, output: 1.1, cacheRead: 0.07, cacheWrite: 0 },
  "deepseek-v3.1": { input: 0.25, output: 0.95, cacheRead: 0.13, cacheWrite: 0 },
  "deepseek-v3.2": { input: 0.28, output: 0.42, cacheRead: 0.028, cacheWrite: 0 },
  "deepseek-chat": { input: 0.2574, output: 1.0287, cacheRead: 0, cacheWrite: 0 },
  "deepseek-v4-flash": { input: 0.15, output: 0.6, cacheRead: 0.003, cacheWrite: 0, reasoning: 0.6 },
  "deepseek-v4-pro": { input: 0.66, output: 1.98, cacheRead: 0.022, cacheWrite: 0, reasoning: 1.98 },
};

/** Providers from models.dev that are first-party or major gateways, in lookup priority order. */
const PROVIDER_PRIORITY = [
  "anthropic",
  "openai",
  "google",
  "deepseek",
  "openrouter",
  "xai",
  "mistral",
  "groq",
  "meta",
  "qwen",
  "moonshotai",
  "zhipuai",
  "minimax",
  "cerebras",
  "togetherai",
  "fireworks-ai",
  "deepinfra",
  "amazon-bedrock",
  "azure",
  "google-vertex",
  "github-copilot",
  "opencode",
  "alibaba",
];

const DATE_SUFFIX_RE = /(?:[-@])(\d{8}|\d{4}-\d{2}-\d{2})$/;
const BRACKET_SUFFIX_RE = /\[[^\]]*\]$/;

function stripDateSuffix(id: string): string {
  let current = id;
  for (;;) {
    const next = current.replace(DATE_SUFFIX_RE, "");
    if (next === current || next.length === 0) return current;
    current = next;
  }
}

function dashForm(id: string): string {
  return id.replace(/\./g, "-");
}

/** Lowercase, strip an OpenRouter-style "~" marker, provider prefixes ("anthropic/", "openrouter/openai/") and "[1m]"-style suffixes. */
export function normalizeModelId(raw: string): string {
  let id = raw.trim().toLowerCase();
  id = id.replace(/^~+/, "");
  const slash = id.lastIndexOf("/");
  if (slash >= 0) id = id.slice(slash + 1);
  id = id.replace(BRACKET_SUFFIX_RE, "");
  return id.trim();
}

function parsePrice(cost: unknown): ModelPrice | null {
  if (!cost || typeof cost !== "object" || Array.isArray(cost)) return null;
  const record = cost as Record<string, unknown>;
  const input = record.input;
  const output = record.output;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0) return null;
  if (typeof output !== "number" || !Number.isFinite(output) || output < 0) return null;

  const rate = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
  const reasoning = typeof record.reasoning === "number" && Number.isFinite(record.reasoning) && record.reasoning >= 0
    ? record.reasoning
    : undefined;

  const price: ModelPrice = {
    input,
    output,
    cacheRead: rate(record.cache_read),
    cacheWrite: rate(record.cache_write),
  };
  if (reasoning !== undefined) price.reasoning = reasoning;
  return price;
}

function isValidApiData(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value as Record<string, unknown>).some((provider) => {
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) return false;
    const models = (provider as Record<string, unknown>).models;
    return !!models && typeof models === "object" && !Array.isArray(models);
  });
}

function registerLayer(index: Map<string, ModelPrice>, entries: [string, ModelPrice][]): void {
  // Pass 1: exact normalised ids, so a layer's own aliases can never shadow its exact ids.
  for (const [rawId, price] of entries) {
    const base = normalizeModelId(rawId);
    if (base && !index.has(base)) index.set(base, price);
  }
  // Pass 2: date-stripped and dot/dash aliases, only where nothing is registered yet.
  for (const [rawId, price] of entries) {
    const base = normalizeModelId(rawId);
    if (!base) continue;
    const noDate = stripDateSuffix(base);
    for (const alias of [noDate, dashForm(base), dashForm(noDate)]) {
      if (alias && !index.has(alias)) index.set(alias, price);
    }
  }
}

function extractLiveEntries(apiData: Record<string, unknown>): [string, ModelPrice][][] {
  const layers: [string, ModelPrice][][] = [];
  const seen = new Set<string>();
  const addProvider = (providerId: string) => {
    const provider = apiData[providerId];
    if (!provider || typeof provider !== "object" || Array.isArray(provider)) return;
    const models = (provider as Record<string, unknown>).models;
    if (!models || typeof models !== "object" || Array.isArray(models)) return;
    const entries: [string, ModelPrice][] = [];
    for (const [modelId, model] of Object.entries(models as Record<string, unknown>)) {
      if (!model || typeof model !== "object" || Array.isArray(model)) continue;
      const price = parsePrice((model as Record<string, unknown>).cost);
      if (price) entries.push([modelId, price]);
    }
    if (entries.length > 0) layers.push(entries);
  };

  for (const providerId of PROVIDER_PRIORITY) {
    seen.add(providerId);
    addProvider(providerId);
  }
  // Any other provider models.dev adds later still counts, but only fills ids nobody else claimed.
  for (const providerId of Object.keys(apiData)) {
    if (!seen.has(providerId)) addProvider(providerId);
  }
  return layers;
}

type Lookup = (rawModel: string) => ModelPrice | null;

function buildLookup(apiData: unknown): { lookup: Lookup; modelCount: number } {
  const index = new Map<string, ModelPrice>();

  if (isValidApiData(apiData)) {
    for (const layer of extractLiveEntries(apiData)) {
      registerLayer(index, layer);
    }
  }
  // Lowest-priority layer: built-in rates fill whatever live/cache data did not cover.
  registerLayer(index, Object.entries(BUILTIN_PRICING));

  const lookup = (rawModel: string): ModelPrice | null => {
    if (typeof rawModel !== "string" || rawModel.trim().length === 0) return null;
    const base = normalizeModelId(rawModel);
    if (!base) return null;
    const noDate = stripDateSuffix(base);
    const candidates = [base, noDate, dashForm(base), dashForm(noDate), stripDateSuffix(dashForm(base))];
    for (const candidate of candidates) {
      const hit = index.get(candidate);
      if (hit) return hit;
    }
    return null;
  };

  return { lookup, modelCount: index.size };
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

export function createPricingTable(apiData: unknown, meta: PricingMeta): PricingTable {
  const { lookup, modelCount } = buildLookup(apiData);
  const warnings = [...(meta.warnings ?? [])];

  return {
    updatedAt: meta.updatedAt,
    warnings,
    source: meta.source,
    modelCount,
    priceEvent(event: UsageEvent): PriceResult {
      const price = lookup(event.model);
      if (!price) {
        // OpenRouter-style ":free" variants are genuinely free; price them at $0.
        if (typeof event.model === "string") {
          const raw = event.model.trim().toLowerCase();
          if (raw.endsWith(":free") || normalizeModelId(raw).endsWith(":free")) {
            return { costUsd: 0, cacheSavingsUsd: 0 };
          }
        }
        // Unknown model: never pretend it is free.
        return { costUsd: null, cacheSavingsUsd: null };
      }
      const input = count(event.inputTokens);
      const output = count(event.outputTokens);
      const cacheRead = count(event.cacheReadTokens);
      const cacheWrite = count(event.cacheWriteTokens);
      const reasoning = count(event.reasoningTokens);

      const reasoningRate = price.reasoning ?? price.output;
      const costUsd =
        (input * price.input +
          output * price.output +
          cacheRead * price.cacheRead +
          cacheWrite * price.cacheWrite +
          reasoning * reasoningRate) /
        1_000_000;
      const cacheSavingsUsd =
        cacheRead > 0 ? (cacheRead * Math.max(0, price.input - price.cacheRead)) / 1_000_000 : 0;

      return { costUsd, cacheSavingsUsd };
    },
  };
}

export function defaultPricingCachePath(): string {
  return path.join(os.homedir(), ".cache", "tokledger", "models.dev.json");
}

type CacheState =
  | { kind: "ok"; data: Record<string, unknown>; mtimeMs: number }
  | { kind: "missing" }
  | { kind: "corrupt" };

async function readCache(cachePath: string): Promise<CacheState> {
  let info;
  try {
    info = await stat(cachePath);
  } catch {
    return { kind: "missing" };
  }
  if (!info.isFile()) return { kind: "corrupt" };
  try {
    const parsed: unknown = JSON.parse(await readFile(cachePath, "utf8"));
    if (!isValidApiData(parsed)) return { kind: "corrupt" };
    return { kind: "ok", data: parsed, mtimeMs: info.mtimeMs };
  } catch {
    return { kind: "corrupt" };
  }
}

async function writeCache(cachePath: string, data: unknown): Promise<void> {
  const tmpPath = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(tmpPath, JSON.stringify(data), "utf8");
    await rename(tmpPath, cachePath);
  } catch {
    // Caching is best-effort; a failed write must never break pricing.
    try {
      await unlink(tmpPath);
    } catch {
      // Ignore cleanup failures.
    }
  }
}

function describeFetchError(error: unknown, aborted: boolean, timeoutMs: number): string {
  if (aborted) return `timed out after ${timeoutMs} ms`;
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const code =
      cause && typeof cause === "object" && "code" in cause ? String((cause as { code?: unknown }).code) : undefined;
    const message = error.message || error.name;
    return code && !message.includes(code) ? `${message} (${code})` : message;
  }
  return String(error);
}

async function fetchPricing(fetchImpl: typeof fetch, timeoutMs: number): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(MODELS_DEV_URL, {
      signal: controller.signal,
      headers: { accept: "application/json" },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!isValidApiData(data)) throw new Error("unexpected response shape");
    return data;
  } catch (error) {
    throw new Error(describeFetchError(error, controller.signal.aborted, timeoutMs));
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Load the pricing table.
 * Order: fresh cache (<= 24h) -> live fetch (unless offline) -> stale cache -> built-in table.
 */
export async function loadPricing(options: LoadPricingOptions = {}): Promise<PricingTable> {
  const offline = options.offline ?? false;
  const cachePath = options.cachePath ?? defaultPricingCachePath();
  const nowMs = options.nowMs ?? Date.now();
  const timeoutMs = options.timeoutMs ?? PRICING_FETCH_TIMEOUT_MS;

  const cache = await readCache(cachePath);
  const cacheUsable = cache.kind === "ok";
  const cacheAge = cacheUsable ? nowMs - cache.mtimeMs : Number.POSITIVE_INFINITY;
  const cacheFresh = cacheUsable && cacheAge >= 0 && cacheAge < PRICING_CACHE_TTL_MS;

  if (cache.kind === "ok" && cacheFresh) {
    return createPricingTable(cache.data, {
      updatedAt: new Date(cache.mtimeMs).toISOString(),
      source: "cache",
      warnings: [],
    });
  }

  if (offline) {
    if (cache.kind === "ok") {
      return createPricingTable(cache.data, {
        updatedAt: new Date(cache.mtimeMs).toISOString(),
        source: "stale-cache",
        warnings: [
          `pricing: offline mode and the cached pricing is older than 24h (from ${new Date(cache.mtimeMs).toISOString()}); using stale cache`,
        ],
      });
    }
    return createPricingTable(null, {
      updatedAt: null,
      source: "fallback",
      warnings: [
        cache.kind === "corrupt"
          ? "pricing: offline mode and the cached pricing file is unreadable; using built-in fallback pricing table"
          : "pricing: offline mode and no cached pricing; using built-in fallback pricing table",
      ],
    });
  }

  try {
    const data = await fetchPricing(options.fetchImpl ?? fetch, timeoutMs);
    await writeCache(cachePath, data);
    return createPricingTable(data, {
      updatedAt: new Date(nowMs).toISOString(),
      source: "live",
      warnings: [],
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (cache.kind === "ok") {
      const from = new Date(cache.mtimeMs).toISOString();
      return createPricingTable(cache.data, {
        updatedAt: from,
        source: "stale-cache",
        warnings: [`pricing: live fetch failed (${reason}); using cached pricing from ${from}`],
      });
    }
    return createPricingTable(null, {
      updatedAt: null,
      source: "fallback",
      warnings: [`pricing: live fetch failed (${reason}); using built-in fallback pricing table`],
    });
  }
}
