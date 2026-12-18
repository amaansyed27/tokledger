import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { startServer, type RunningServer } from "../server.js";
import type { UsageReport } from "../schema.js";

function makeReport(scanNumber: number): UsageReport {
  return {
    generatedAt: new Date(2026, 0, 1, 0, 0, scanNumber).toISOString(),
    pricingUpdatedAt: null,
    kpis: {
      lifetimeTokens: scanNumber,
      peakDayTokens: scanNumber,
      peakDayDate: null,
      longestStreakDays: 0,
      currentStreakDays: 0,
      totalCostUsd: null,
      cacheSavingsUsd: null,
    },
    daily: [],
    monthly: [],
    byModel: [],
    modelDaily: [],
    byHarness: [],
    sessions: [],
    warnings: [`scan ${scanNumber}`],
    harnessStatuses: [],
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll until the predicate holds (used instead of guessing how long a request takes to arrive). */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await sleep(5);
  }
}

async function serve(t: TestContext, getReport: () => Promise<UsageReport>): Promise<RunningServer> {
  const server = await startServer({ port: 0, getReport });
  t.after(() => server.close());
  return server;
}

async function getUsage(server: RunningServer, query = ""): Promise<UsageReport> {
  const response = await fetch(`${server.url}/api/usage${query}`);
  assert.equal(response.status, 200);
  return (await response.json()) as UsageReport;
}

test("server: /api/usage caches the report in memory and deduplicates concurrent in-flight scans", async (t) => {
  let calls = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const server = await serve(t, async () => {
    calls++;
    await gate;
    return makeReport(calls);
  });

  // Two browser tabs ask at once: only one scan starts.
  const first = getUsage(server);
  const second = getUsage(server);
  await waitFor(() => calls > 0);
  await sleep(20);
  assert.equal(calls, 1, "concurrent requests must share one in-flight scan");

  release!();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(calls, 1);
  assert.deepEqual(r1, r2);
  assert.equal(r1.kpis.lifetimeTokens, 1);

  // Once built, later default requests are served from memory without scanning again.
  const r3 = await getUsage(server);
  assert.equal(calls, 1);
  assert.deepEqual(r3, r1);
});

test("server: ?refresh=1 triggers a fresh scan and replaces the cached report", async (t) => {
  let calls = 0;
  let gate: Promise<void> | null = null;
  let release: (() => void) | undefined;
  const server = await serve(t, async () => {
    calls++;
    const myCall = calls;
    if (myCall === 2) await gate;
    return makeReport(myCall);
  });

  const initial = await getUsage(server);
  assert.equal(initial.kpis.lifetimeTokens, 1);
  assert.equal(calls, 1);

  const cached = await getUsage(server);
  assert.equal(cached.kpis.lifetimeTokens, 1);
  assert.equal(calls, 1, "default requests must not rescan");

  // A refresh starts a new scan. While it runs, another refresh joins the same in-flight
  // scan, and a default request keeps being served the previous cached report immediately.
  gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const refreshed = getUsage(server, "?refresh=1");
  await waitFor(() => calls === 2);
  const secondRefresh = getUsage(server, "?refresh=1");
  const whileRefreshing = await getUsage(server);
  await sleep(20);
  assert.equal(calls, 2, "concurrent refreshes must share one in-flight scan");
  assert.equal(whileRefreshing.kpis.lifetimeTokens, 1, "default requests serve the cached report while a refresh runs");
  release!();
  const [r1, r2] = await Promise.all([refreshed, secondRefresh]);
  assert.equal(calls, 2);
  assert.equal(r1.kpis.lifetimeTokens, 2);
  assert.equal(r2.kpis.lifetimeTokens, 2);

  // The refreshed report is now the cached one.
  const afterRefresh = await getUsage(server);
  assert.equal(afterRefresh.kpis.lifetimeTokens, 2);
  assert.equal(calls, 2);

  // refresh=0 behaves like a default request.
  const noRefresh = await getUsage(server, "?refresh=0");
  assert.equal(noRefresh.kpis.lifetimeTokens, 2);
  assert.equal(calls, 2);
});

test("server: a failed scan returns 500 and is not cached, so the next request retries", async (t) => {
  let calls = 0;
  const server = await serve(t, async () => {
    calls++;
    if (calls === 1) throw new Error("simulated scan failure");
    return makeReport(calls);
  });

  const failed = await fetch(`${server.url}/api/usage`);
  assert.equal(failed.status, 500);
  const body = (await failed.json()) as { error: string };
  assert.match(body.error, /simulated scan failure/);

  const recovered = await getUsage(server);
  assert.equal(calls, 2);
  assert.equal(recovered.kpis.lifetimeTokens, 2);

  const cached = await getUsage(server);
  assert.equal(calls, 2);
  assert.equal(cached.kpis.lifetimeTokens, 2);
});
