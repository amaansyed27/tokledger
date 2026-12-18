import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import {
  BUILTIN_PRICING,
  PRICING_CACHE_TTL_MS,
  PRICING_FETCH_TIMEOUT_MS,
  createPricingTable,
  loadPricing,
  normalizeModelId,
} from "../pricing.js";
import type { UsageEvent } from "../schema.js";

async function tempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "tokledger-pricing-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeEvent(overrides: Partial<UsageEvent> = {}): UsageEvent {
  return {
    id: "e1",
    harness: "claude-code",
    sessionId: "s1",
    timestamp: "2026-03-01T10:00:00.000Z",
    model: "claude-sonnet-4-5",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  };
}

/** Test pricing document with deliberately distinct rates so fixture vs built-in precedence is observable. */
function fixtureApi() {
  return {
    anthropic: {
      models: {
        // Fixture rate (10/20/1/2) differs from the built-in rate (3/15/0.3/3.75).
        "claude-sonnet-4-5": { cost: { input: 10, output: 20, cache_read: 1, cache_write: 2 } },
        "claude-haiku-4-5-20251001": { cost: { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 } },
      },
    },
    openai: {
      models: {
        // Fixture rate differs from the built-in gpt-4o rate (2.5/10/1.25).
        "gpt-4o": { cost: { input: 2, output: 8, cache_read: 0.5 } },
        "no-price-model": { cost: {} },
        "missing-cost-model": {},
      },
    },
    deepseek: {
      models: {
        "deepseek-v4-pro": { cost: { input: 1, output: 2, cache_read: 0.1, reasoning: 0.5 } },
      },
    },
    openrouter: {
      models: {
        "~anthropic/claude-opus-latest": { cost: { input: 100, output: 100 } },
        "openai/o4-mini": { cost: { input: 1.1, output: 4.4, cache_read: 0.275 } },
      },
    },
  };
}

const fixtureMeta = { updatedAt: "2026-03-01T00:00:00.000Z", source: "cache" as const };

function okResponse(data: unknown): Response {
  return { ok: true, status: 200, json: async () => data } as unknown as Response;
}

function failingFetch(reason = "network down"): typeof fetch {
  return (async () => {
    throw new TypeError(reason);
  }) as unknown as typeof fetch;
}

// ---------------------------------------------------------------------------
// Normalization + cost math
// ---------------------------------------------------------------------------

test("normalizeModelId strips provider prefixes, openrouter markers and bracket suffixes", () => {
  assert.equal(normalizeModelId("anthropic/claude-sonnet-4-5"), "claude-sonnet-4-5");
  assert.equal(normalizeModelId("openai/gpt-4o"), "gpt-4o");
  assert.equal(normalizeModelId("google/gemini-2.5-pro"), "gemini-2.5-pro");
  assert.equal(normalizeModelId("openrouter/anthropic/claude-opus-4.5"), "claude-opus-4.5");
  assert.equal(normalizeModelId("~anthropic/claude-opus-latest"), "claude-opus-latest");
  assert.equal(normalizeModelId("  OpenAI/GPT-4o  "), "gpt-4o");
  assert.equal(normalizeModelId("claude-opus-4-5[1m]"), "claude-opus-4-5");
  assert.equal(normalizeModelId(""), "");
});

test("pricing: provider prefixes, dates, dots/dashes and casing all resolve to the same price", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  const expected = 10; // 1M input tokens at the fixture claude-sonnet-4-5 rate
  const variants = [
    "claude-sonnet-4-5",
    "Claude-Sonnet-4-5",
    "anthropic/claude-sonnet-4-5",
    "claude-sonnet-4-5-20250929",
    "anthropic/claude-sonnet-4-5-20250929",
    "claude-sonnet-4-5@20250929",
    "claude-sonnet-4.5",
    "claude-sonnet-4.5-20250929",
    "openrouter/anthropic/claude-sonnet-4-5",
    "claude-sonnet-4-5[1m]",
  ];
  for (const model of variants) {
    const result = table.priceEvent(makeEvent({ model, inputTokens: 1_000_000 }));
    assert.equal(result.costUsd, expected, `model ${model}`);
    assert.equal(result.cacheSavingsUsd, 0, `model ${model}`);
  }
});

test("pricing: date-suffixed index ids resolve from a date-less query and via prefix fallback", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  // Only "claude-haiku-4-5-20251001" exists in the fixture; the undated id must hit it.
  for (const model of ["claude-haiku-4-5", "anthropic/claude-haiku-4-5", "claude-haiku-4-5-20250929", "claude-haiku-4-5-20251001"]) {
    const result = table.priceEvent(makeEvent({ model, inputTokens: 1_000_000 }));
    assert.equal(result.costUsd, 1, `model ${model}`);
  }
  // openrouter-only dotted id, queried with a slash prefix.
  const o4 = table.priceEvent(makeEvent({ model: "openai/o4-mini", outputTokens: 1_000_000 }));
  assert.equal(o4.costUsd, 4.4);
});

test("pricing: live data overrides built-in rates and built-in fills models the live data lacks", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  // Fixture gpt-4o is 2/8/0.5; built-in gpt-4o is 2.5/10/1.25.
  assert.equal(table.priceEvent(makeEvent({ model: "openai/gpt-4o", inputTokens: 1_000_000 })).costUsd, 2);
  assert.equal(table.priceEvent(makeEvent({ model: "gpt-4o", outputTokens: 1_000_000 })).costUsd, 8);
  // Not in the fixture => built-in table (claude-opus-5-5: 4 input / 20 output).
  assert.equal(table.priceEvent(makeEvent({ model: "claude-opus-5-5", inputTokens: 1_000_000 })).costUsd, 4);
  assert.equal(table.priceEvent(makeEvent({ model: "anthropic/claude-opus-5-5", outputTokens: 1_000_000 })).costUsd, 20);
  // Not in the fixture => built-in gpt-4o-mini (0.15 / 0.6).
  assert.equal(table.priceEvent(makeEvent({ model: "gpt-4o-mini", inputTokens: 1_000_000 })).costUsd, 0.15);
});

test("pricing: unknown or unpriced models return null cost and null savings (never $0)", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  for (const model of ["acme-super-model", "no-price-model", "openai/missing-cost-model", "", "openrouter/some-vendor/mystery-9"]) {
    const result = table.priceEvent(makeEvent({ model, inputTokens: 1_000_000, outputTokens: 1_000_000, cacheReadTokens: 1_000_000 }));
    assert.deepEqual(result, { costUsd: null, cacheSavingsUsd: null }, `model ${JSON.stringify(model)}`);
  }
});

test("pricing: unknown models ending in :free are priced at $0, other unknown models stay null", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  for (const model of [
    "particle-ai/particle-1:free",
    "openrouter/some-vendor/mystery-9:free",
    "SOME-MODEL:FREE",
    "  seaglass-alpha-free:free  ",
  ]) {
    const result = table.priceEvent(
      makeEvent({ model, inputTokens: 1_000_000, outputTokens: 500_000, cacheReadTokens: 250_000, reasoningTokens: 100_000 }),
    );
    assert.deepEqual(result, { costUsd: 0, cacheSavingsUsd: 0 }, `model ${JSON.stringify(model)}`);
  }

  // Only the ":free" suffix qualifies; merely having "free" in the name does not.
  assert.deepEqual(table.priceEvent(makeEvent({ model: "seaglass-alpha-free", inputTokens: 1_000_000 })), {
    costUsd: null,
    cacheSavingsUsd: null,
  });
  assert.deepEqual(table.priceEvent(makeEvent({ model: "codex-auto-review", inputTokens: 1_000_000 })), {
    costUsd: null,
    cacheSavingsUsd: null,
  });
  assert.deepEqual(table.priceEvent(makeEvent({ model: "acme:free-ish", inputTokens: 1_000_000 })), {
    costUsd: null,
    cacheSavingsUsd: null,
  });

  // If the pricing table actually lists the model, its listed price wins over the :free shortcut.
  const listed = createPricingTable(
    { openrouter: { models: { "vendor/listed:free": { cost: { input: 1, output: 2 } } } } },
    fixtureMeta,
  );
  const priced = listed.priceEvent(makeEvent({ model: "vendor/listed:free", inputTokens: 1_000_000 }));
  assert.equal(priced.costUsd, 1);
  assert.equal(priced.cacheSavingsUsd, 0);
});

test("pricing: cost formula and cache savings use per-1M rates", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  // claude-sonnet-4-5 fixture: input 10, output 20, cache_read 1, cache_write 2.
  const result = table.priceEvent(
    makeEvent({
      model: "claude-sonnet-4-5",
      inputTokens: 1_000_000,
      outputTokens: 500_000,
      cacheReadTokens: 2_000_000,
      cacheWriteTokens: 250_000,
      reasoningTokens: 0,
    }),
  );
  // 10 + 10 + 2 + 0.5 = 22.5
  assert.ok(result.costUsd !== null);
  assert.equal(Number(result.costUsd!.toFixed(10)), 22.5);
  // 2M cache reads * (10 - 1) per 1M = 18
  assert.equal(Number(result.cacheSavingsUsd!.toFixed(10)), 18);
});

test("pricing: cache savings are 0 (not null) for a known model with no cache reads", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  const result = table.priceEvent(makeEvent({ model: "gpt-4o", inputTokens: 1_000_000 }));
  assert.equal(result.cacheSavingsUsd, 0);
  assert.equal(result.costUsd, 2);
});

test("pricing: reasoning tokens use reasoningRate when present and outputRate otherwise", () => {
  const table = createPricingTable(fixtureApi(), fixtureMeta);
  // deepseek-v4-pro fixture: input 1, output 2, cache_read 0.1, reasoning 0.5.
  const withReasoningRate = table.priceEvent(
    makeEvent({ harness: "opencode", model: "deepseek-v4-pro", outputTokens: 1_000_000, reasoningTokens: 1_000_000 }),
  );
  // output 1M * 2 + reasoning 1M * 0.5 = 2.5
  assert.equal(Number(withReasoningRate.costUsd!.toFixed(10)), 2.5);

  // gpt-4o fixture has no reasoning rate => reasoning falls back to the output rate (8).
  const fallbackRate = table.priceEvent(makeEvent({ harness: "codex", model: "gpt-4o", reasoningTokens: 1_000_000 }));
  assert.equal(Number(fallbackRate.costUsd!.toFixed(10)), 8);
});

// ---------------------------------------------------------------------------
// loadPricing fallback order
// ---------------------------------------------------------------------------

test("loadPricing: offline with no cache uses the built-in fallback table and never fetches", async (t) => {
  const dir = await tempDir(t);
  let fetched = 0;
  const fetchImpl = (async () => {
    fetched++;
    return okResponse(fixtureApi());
  }) as unknown as typeof fetch;

  const table = await loadPricing({ offline: true, cachePath: path.join(dir, "cache", "models.dev.json"), fetchImpl });

  assert.equal(fetched, 0);
  assert.equal(table.source, "fallback");
  assert.equal(table.updatedAt, null);
  assert.equal(table.warnings.length, 1);
  assert.match(table.warnings[0]!, /offline mode and no cached pricing; using built-in fallback/);
  // Built-in table covers the required model families.
  for (const model of ["claude-sonnet-4-5", "claude-opus-5-5", "claude-haiku-4-5", "gpt-4o", "gpt-4.1", "gpt-5", "o3", "o4-mini", "gemini-2.5-pro", "gemini-2.5-flash", "deepseek-r1", "deepseek-v3"]) {
    const priced = table.priceEvent(makeEvent({ model, inputTokens: 1_000_000 }));
    assert.ok(typeof priced.costUsd === "number" && priced.costUsd > 0, `built-in pricing for ${model}`);
  }
  assert.deepEqual(table.priceEvent(makeEvent({ model: "acme-super-model", inputTokens: 1_000_000 })), { costUsd: null, cacheSavingsUsd: null });
  // The exported built-in table is the same data that priced these events.
  assert.equal(BUILTIN_PRICING["claude-sonnet-4-5"]!.input, 3);
});

test("loadPricing: fresh cache is used without fetching, even when online", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify(fixtureApi()), "utf8");
  const nowMs = Date.now();
  const cacheTime = new Date(nowMs - 60 * 60 * 1000); // 1 hour old
  await utimes(cachePath, cacheTime, cacheTime);
  const info = await stat(cachePath);

  let fetched = 0;
  const fetchImpl = (async () => {
    fetched++;
    return okResponse({ anthropic: { models: { "claude-sonnet-4-5": { cost: { input: 999, output: 999 } } } } });
  }) as unknown as typeof fetch;

  const table = await loadPricing({ cachePath, fetchImpl, nowMs });

  assert.equal(fetched, 0);
  assert.equal(table.source, "cache");
  assert.equal(table.updatedAt, new Date(info.mtimeMs).toISOString());
  assert.deepEqual(table.warnings, []);
  // Cache content (fixture rate 10), not built-in (3) or the fetch mock (999).
  assert.equal(table.priceEvent(makeEvent({ model: "claude-sonnet-4-5", inputTokens: 1_000_000 })).costUsd, 10);
});

test("loadPricing: cache TTL boundary is 24 hours", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, JSON.stringify(fixtureApi()), "utf8");
  const nowMs = Date.now();

  const freshTime = new Date(nowMs - (PRICING_CACHE_TTL_MS - 60_000));
  await utimes(cachePath, freshTime, freshTime);
  const fresh = await loadPricing({ offline: true, cachePath, nowMs });
  assert.equal(fresh.source, "cache");

  const staleTime = new Date(nowMs - (PRICING_CACHE_TTL_MS + 60_000));
  await utimes(cachePath, staleTime, staleTime);
  const stale = await loadPricing({ offline: true, cachePath, nowMs });
  assert.equal(stale.source, "stale-cache");
});

test("loadPricing: stale cache + offline uses stale cache with a warning and no fetch", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await writeFile(cachePath, JSON.stringify(fixtureApi()), "utf8");
  const nowMs = Date.now();
  const old = new Date(nowMs - 48 * 60 * 60 * 1000);
  await utimes(cachePath, old, old);
  const info = await stat(cachePath);

  let fetched = 0;
  const fetchImpl = (async () => {
    fetched++;
    return okResponse(fixtureApi());
  }) as unknown as typeof fetch;

  const table = await loadPricing({ offline: true, cachePath, fetchImpl, nowMs });
  assert.equal(fetched, 0);
  assert.equal(table.source, "stale-cache");
  assert.equal(table.updatedAt, new Date(info.mtimeMs).toISOString());
  assert.match(table.warnings[0]!, /offline mode and the cached pricing is older than 24h/);
  assert.equal(table.priceEvent(makeEvent({ model: "claude-sonnet-4-5", inputTokens: 1_000_000 })).costUsd, 10);
});

test("loadPricing: no cache + live fetch succeeds, writes cache and reports live source", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "nested", "models.dev.json");
  const nowMs = Date.now();
  let fetchedUrl: string | undefined;

  const fetchImpl = (async (input: string | URL | Request) => {
    fetchedUrl = String(input);
    return okResponse(fixtureApi());
  }) as unknown as typeof fetch;

  const table = await loadPricing({ cachePath, fetchImpl, nowMs });
  assert.equal(fetchedUrl, "https://models.dev/api.json");
  assert.equal(table.source, "live");
  assert.equal(table.updatedAt, new Date(nowMs).toISOString());
  assert.deepEqual(table.warnings, []);
  assert.equal(table.priceEvent(makeEvent({ model: "claude-sonnet-4-5", inputTokens: 1_000_000 })).costUsd, 10);

  // Cache file written with the fetched document.
  const cached = JSON.parse(await readFile(cachePath, "utf8")) as { anthropic?: { models?: Record<string, unknown> } };
  assert.ok(cached.anthropic?.models?.["claude-sonnet-4-5"]);
  assert.equal(PRICING_FETCH_TIMEOUT_MS, 4000);

  // A second load within the TTL uses the fresh cache instead of fetching again.
  let fetchedAgain = 0;
  const second = await loadPricing({
    cachePath,
    nowMs: Date.now() + 1000,
    fetchImpl: (async () => {
      fetchedAgain++;
      return okResponse({});
    }) as unknown as typeof fetch,
  });
  assert.equal(fetchedAgain, 0);
  assert.equal(second.source, "cache");
});

test("loadPricing: stale cache + live fetch succeeds refreshes the cache", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await writeFile(cachePath, JSON.stringify(fixtureApi()), "utf8");
  const nowMs = Date.now();
  const old = new Date(nowMs - 72 * 60 * 60 * 1000);
  await utimes(cachePath, old, old);

  const freshDoc = { anthropic: { models: { "claude-sonnet-4-5": { cost: { input: 7, output: 14, cache_read: 0.7, cache_write: 1.4 } } } } };
  const table = await loadPricing({ cachePath, fetchImpl: (async () => okResponse(freshDoc)) as unknown as typeof fetch, nowMs });
  assert.equal(table.source, "live");
  assert.equal(table.priceEvent(makeEvent({ model: "claude-sonnet-4-5", inputTokens: 1_000_000 })).costUsd, 7);
  const cached = JSON.parse(await readFile(cachePath, "utf8")) as { anthropic: { models: Record<string, { cost: { input: number } }> } };
  assert.equal(cached.anthropic.models["claude-sonnet-4-5"]!.cost.input, 7);
});

test("loadPricing: stale cache + failed live fetch falls back to stale cache with a warning", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await writeFile(cachePath, JSON.stringify(fixtureApi()), "utf8");
  const nowMs = Date.now();
  const old = new Date(nowMs - 48 * 60 * 60 * 1000);
  await utimes(cachePath, old, old);
  const info = await stat(cachePath);

  let fetched = 0;
  const fetchImpl = (async () => {
    fetched++;
    throw new TypeError("network down");
  }) as unknown as typeof fetch;

  const table = await loadPricing({ cachePath, fetchImpl, nowMs });
  assert.equal(fetched, 1);
  assert.equal(table.source, "stale-cache");
  assert.equal(table.updatedAt, new Date(info.mtimeMs).toISOString());
  assert.equal(table.warnings.length, 1);
  assert.match(table.warnings[0]!, /live fetch failed \(network down\); using cached pricing from/);
  assert.equal(table.priceEvent(makeEvent({ model: "claude-sonnet-4-5", inputTokens: 1_000_000 })).costUsd, 10);
});

test("loadPricing: no cache + failed live fetch uses the built-in fallback with a warning", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");

  const table = await loadPricing({ cachePath, fetchImpl: failingFetch("offline machine") });
  assert.equal(table.source, "fallback");
  assert.equal(table.updatedAt, null);
  assert.equal(table.warnings.length, 1);
  assert.match(table.warnings[0]!, /live fetch failed \(offline machine\); using built-in fallback pricing table/);
  // Built-in rate for claude-sonnet-4-5 is 3 per 1M input tokens.
  assert.equal(table.priceEvent(makeEvent({ model: "claude-sonnet-4-5", inputTokens: 1_000_000 })).costUsd, 3);
});

test("loadPricing: corrupt cache behaves like a missing cache and is replaced by a live fetch", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await writeFile(cachePath, "{ definitely not json", "utf8");

  // Offline: fall back with a message about the unreadable cache.
  const offline = await loadPricing({ offline: true, cachePath });
  assert.equal(offline.source, "fallback");
  assert.match(offline.warnings[0]!, /offline mode and the cached pricing file is unreadable; using built-in fallback/);

  // Online: the fetch replaces the corrupt file.
  const online = await loadPricing({ cachePath, fetchImpl: (async () => okResponse(fixtureApi())) as unknown as typeof fetch });
  assert.equal(online.source, "live");
  assert.deepEqual(online.warnings, []);
  const rewritten = JSON.parse(await readFile(cachePath, "utf8")) as Record<string, unknown>;
  assert.ok(rewritten.anthropic);
});

test("loadPricing: invalid live payloads, HTTP errors and aborts fall back with clear reasons", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");

  const badShape = await loadPricing({ cachePath, fetchImpl: (async () => okResponse({})) as unknown as typeof fetch });
  assert.equal(badShape.source, "fallback");
  assert.match(badShape.warnings[0]!, /unexpected response shape/);

  const httpError = await loadPricing({
    cachePath,
    fetchImpl: (async () => ({ ok: false, status: 503, json: async () => ({}) }) as unknown as Response) as unknown as typeof fetch,
  });
  assert.equal(httpError.source, "fallback");
  assert.match(httpError.warnings[0]!, /HTTP 503/);

  // A fetch that only settles when the AbortSignal fires, with a short timeout override.
  const abortableFetch = ((_input: unknown, init?: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("This operation was aborted", "AbortError")));
    })) as unknown as typeof fetch;

  const started = Date.now();
  const timedOut = await loadPricing({ cachePath, fetchImpl: abortableFetch, timeoutMs: 30 });
  const elapsed = Date.now() - started;
  assert.equal(timedOut.source, "fallback");
  assert.match(timedOut.warnings[0]!, /timed out after 30 ms/);
  assert.ok(elapsed < 2000, `timeout should fire quickly, took ${elapsed}ms`);
});

test("loadPricing: a fetch failure leaves no cache behind", async (t) => {
  const dir = await tempDir(t);
  const cachePath = path.join(dir, "models.dev.json");
  await loadPricing({ cachePath, fetchImpl: failingFetch() });
  await assert.rejects(stat(cachePath));
});
