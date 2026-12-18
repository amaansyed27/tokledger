import assert from "node:assert/strict";
import { test } from "node:test";
import { buildUsageReport } from "../aggregator.js";
import { createPricingTable } from "../pricing.js";
import type { UsageEvent } from "../schema.js";

/** ISO string for a local wall-clock time, so local-date bucketing is identical in every timezone. */
function localIso(year: number, month: number, day: number, hour: number, minute = 0): string {
  return new Date(year, month - 1, day, hour, minute, 0, 0).toISOString();
}

function makePricing() {
  const api = {
    anthropic: { models: { "claude-sonnet-4-5": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
    openai: { models: { "gpt-4o": { cost: { input: 2.5, output: 10, cache_read: 1.25 } } } },
  };
  return createPricingTable(api, {
    updatedAt: "2026-02-01T00:00:00.000Z",
    source: "cache",
    warnings: ["pricing test warning", "shared warning"],
  });
}

let eventCounter = 0;
function ev(overrides: Partial<UsageEvent> & { id?: string }): UsageEvent {
  eventCounter++;
  return {
    id: overrides.id ?? `evt-${eventCounter}`,
    harness: "claude-code",
    sessionId: "sess-a",
    timestamp: localIso(2026, 3, 1, 10),
    model: "claude-sonnet-4-5",
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    ...overrides,
  };
}

function fixtureEvents(): UsageEvent[] {
  return [
    // February (gemini-2.5-pro is not in the fixture pricing doc => built-in rate 0.75 / 3.75 / 0.075)
    ev({
      id: "e0",
      harness: "gemini-cli",
      sessionId: "sess-g",
      timestamp: localIso(2026, 2, 27, 8),
      model: "gemini-2.5-pro",
      inputTokens: 1000,
      outputTokens: 100,
    }),
    // March 1 (claude-code, cache reads => savings)
    ev({
      id: "e1",
      harness: "claude-code",
      sessionId: "sess-a",
      timestamp: localIso(2026, 3, 1, 10),
      model: "claude-sonnet-4-5",
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 2000,
      projectPath: "D:\\proj-a",
    }),
    // March 2 (claude-code)
    ev({
      id: "e2",
      harness: "claude-code",
      sessionId: "sess-a",
      timestamp: localIso(2026, 3, 2, 9),
      model: "claude-sonnet-4-5",
      inputTokens: 500,
      outputTokens: 50,
    }),
    // March 2 late (codex) — same local day as e2, different harness
    ev({
      id: "e3",
      harness: "codex",
      sessionId: "sess-b",
      timestamp: localIso(2026, 3, 2, 23, 30),
      model: "gpt-4o",
      inputTokens: 2000,
      outputTokens: 200,
      reasoningTokens: 100,
    }),
    // March 3 (codex)
    ev({
      id: "e4",
      harness: "codex",
      sessionId: "sess-b",
      timestamp: localIso(2026, 3, 3, 0, 10),
      model: "gpt-4o",
      inputTokens: 100,
      outputTokens: 10,
    }),
    // March 3 (opencode, unknown model => null cost)
    ev({
      id: "e5",
      harness: "opencode",
      sessionId: "sess-c",
      timestamp: localIso(2026, 3, 3, 12),
      model: "acme-mystery-model",
      inputTokens: 700,
    }),
    // March 5 (opencode, priced) — March 4 is intentionally empty, breaking the streak
    ev({
      id: "e6",
      harness: "opencode",
      sessionId: "sess-c",
      timestamp: localIso(2026, 3, 5, 12),
      model: "gpt-4o",
      inputTokens: 10,
    }),
    // Duplicate id of e1 with bogus tokens: must be ignored.
    ev({
      id: "e1",
      harness: "claude-code",
      sessionId: "sess-a",
      timestamp: localIso(2026, 3, 1, 10),
      model: "claude-sonnet-4-5",
      inputTokens: 999_999,
      outputTokens: 999_999,
    }),
    // Invalid timestamp: skipped with a warning.
    ev({ id: "e-bad-time", timestamp: "not-a-timestamp", inputTokens: 123 }),
    // Zero tokens: ignored with a warning.
    ev({ id: "e-zero", timestamp: localIso(2026, 3, 6, 10), inputTokens: 0, outputTokens: 0 }),
  ];
}

test("aggregator: daily and monthly buckets group by local date with byHarness breakdowns", () => {
  const now = new Date(2026, 2, 5, 18, 0, 0);
  const report = buildUsageReport({
    events: fixtureEvents(),
    pricing: makePricing(),
    warnings: ["parser test warning", "shared warning"],
    now,
  });

  assert.equal(report.generatedAt, now.toISOString());
  assert.equal(report.pricingUpdatedAt, "2026-02-01T00:00:00.000Z");

  assert.deepEqual(report.daily.map((d) => d.date), ["2026-02-27", "2026-03-01", "2026-03-02", "2026-03-03", "2026-03-05"]);
  const daily = Object.fromEntries(report.daily.map((d) => [d.date, d]));

  assert.deepEqual(daily["2026-02-27"]!.totals, {
    input: 1000,
    output: 100,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 1100,
    costUsd: 0.001125,
    cacheSavingsUsd: 0,
  });
  assert.deepEqual(Object.keys(daily["2026-02-27"]!.byHarness), ["gemini-cli"]);

  // March 1: claude-sonnet-4-5 (3/15/0.3/3.75): 1000*3 + 100*15 + 2000*0.3 = 5100 per 1e6 = 0.0051
  assert.deepEqual(daily["2026-03-01"]!.totals, {
    input: 1000,
    output: 100,
    cacheRead: 2000,
    cacheWrite: 0,
    reasoning: 0,
    total: 3100,
    costUsd: 0.0051,
    // 2000 * (3 - 0.3) / 1e6
    cacheSavingsUsd: 0.0054,
  });
  assert.deepEqual(Object.keys(daily["2026-03-01"]!.byHarness), ["claude-code"]);

  // March 2 combines claude-code (550 tokens, 0.00225) and codex (2300 tokens, 0.008).
  const mar2 = daily["2026-03-02"]!;
  assert.equal(mar2.totals.total, 2850);
  assert.equal(mar2.totals.input, 2500);
  assert.equal(mar2.totals.output, 250);
  assert.equal(mar2.totals.reasoning, 100);
  assert.equal(mar2.totals.costUsd, 0.01025);
  assert.equal(mar2.totals.cacheSavingsUsd, 0);
  assert.deepEqual(Object.keys(mar2.byHarness).sort(), ["claude-code", "codex"]);
  assert.equal(mar2.byHarness["claude-code"]!.total, 550);
  assert.equal(mar2.byHarness["claude-code"]!.costUsd, 0.00225);
  assert.equal(mar2.byHarness["codex"]!.total, 2300);
  assert.equal(mar2.byHarness["codex"]!.costUsd, 0.008);

  // March 3: codex priced (0.00035) + opencode unknown model (null cost) => day cost is the sum of known pricing only.
  const mar3 = daily["2026-03-03"]!;
  assert.equal(mar3.totals.total, 810);
  assert.equal(mar3.totals.costUsd, 0.00035);
  assert.equal(mar3.byHarness["opencode"]!.total, 700);
  assert.equal(mar3.byHarness["opencode"]!.costUsd, null);
  assert.equal(mar3.byHarness["opencode"]!.cacheSavingsUsd, null);
  assert.equal(mar3.byHarness["codex"]!.costUsd, 0.00035);

  const mar5 = daily["2026-03-05"]!;
  assert.equal(mar5.totals.total, 10);
  assert.equal(mar5.totals.costUsd, 0.000025);

  // Monthly buckets: February and March, ascending.
  assert.deepEqual(report.monthly.map((m) => m.date), ["2026-02", "2026-03"]);
  assert.equal(report.monthly[0]!.totals.total, 1100);
  assert.equal(report.monthly[0]!.totals.costUsd, 0.001125);
  assert.equal(report.monthly[1]!.totals.total, 6770);
  assert.equal(report.monthly[1]!.totals.costUsd, 0.015725);
  assert.equal(report.monthly[1]!.totals.cacheSavingsUsd, 0.0054);
  assert.deepEqual(Object.keys(report.monthly[1]!.byHarness), ["claude-code", "codex", "opencode"]);
  assert.equal(report.monthly[1]!.byHarness["claude-code"]!.total, 3650);
  assert.equal(report.monthly[1]!.byHarness["codex"]!.total, 2410);
  assert.equal(report.monthly[1]!.byHarness["opencode"]!.total, 710);

  // Duplicate e1 and the zero-token event must not change totals.
  assert.equal(report.kpis.lifetimeTokens, 7870);
});

test("aggregator: byModel and byHarness are sorted by total tokens descending with event/session counts", () => {
  const report = buildUsageReport({
    events: fixtureEvents(),
    pricing: makePricing(),
    warnings: [],
    now: new Date(2026, 2, 5, 18, 0, 0),
  });

  assert.deepEqual(
    report.byModel.map((m) => [m.model, m.harness, m.totals.total, m.totals.costUsd, m.eventCount]),
    [
      ["claude-sonnet-4-5", "claude-code", 3650, 0.00735, 2],
      ["gpt-4o", "codex", 2410, 0.00835, 2],
      ["gemini-2.5-pro", "gemini-cli", 1100, 0.001125, 1],
      ["acme-mystery-model", "opencode", 700, null, 1],
      ["gpt-4o", "opencode", 10, 0.000025, 1],
    ],
  );
  assert.equal(report.byModel[2]!.totals.costUsd, 0.001125); // gemini priced via the built-in layer

  assert.deepEqual(
    report.byHarness.map((h) => [h.harness, h.totals.total, h.sessionCount, h.eventCount, h.totals.costUsd]),
    [
      ["claude-code", 3650, 1, 2, 0.00735],
      ["codex", 2410, 1, 2, 0.00835],
      ["gemini-cli", 1100, 1, 1, 0.001125],
      ["opencode", 710, 1, 2, 0.000025],
    ],
  );
  assert.equal(report.byHarness[0]!.totals.cacheSavingsUsd, 0.0054);
  assert.equal(report.byHarness[3]!.totals.cacheSavingsUsd, 0);
});

test("aggregator: sessions are grouped by (harness, sessionId) and sorted by endedAt descending", () => {
  const events = fixtureEvents();
  // A second claude-code session with the same sessionId string must stay separate from codex's.
  events.push(
    ev({
      id: "e7",
      harness: "codex",
      sessionId: "sess-a",
      timestamp: localIso(2026, 3, 4, 10),
      model: "gpt-4o",
      inputTokens: 1,
    }),
  );
  const report = buildUsageReport({ events, pricing: makePricing(), warnings: [], now: new Date(2026, 2, 5, 18) });

  assert.deepEqual(
    report.sessions.map((s) => [s.harness, s.sessionId, s.model, s.totals.total, s.startedAt, s.endedAt]),
    [
      ["opencode", "sess-c", "acme-mystery-model", 710, localIso(2026, 3, 3, 12), localIso(2026, 3, 5, 12)],
      ["codex", "sess-a", "gpt-4o", 1, localIso(2026, 3, 4, 10), localIso(2026, 3, 4, 10)],
      ["codex", "sess-b", "gpt-4o", 2410, localIso(2026, 3, 2, 23, 30), localIso(2026, 3, 3, 0, 10)],
      ["claude-code", "sess-a", "claude-sonnet-4-5", 3650, localIso(2026, 3, 1, 10), localIso(2026, 3, 2, 9)],
      ["gemini-cli", "sess-g", "gemini-2.5-pro", 1100, localIso(2026, 2, 27, 8), localIso(2026, 2, 27, 8)],
    ],
  );

  const claudeSession = report.sessions.find((s) => s.harness === "claude-code" && s.sessionId === "sess-a")!;
  assert.equal(claudeSession.projectPath, "D:\\proj-a");
  assert.equal(claudeSession.totals.costUsd, 0.00735);
  assert.equal(claudeSession.totals.cacheSavingsUsd, 0.0054);

  const codexSessA = report.sessions.find((s) => s.harness === "codex" && s.sessionId === "sess-a")!;
  assert.equal(codexSessA.projectPath, undefined);
  // byHarness session counts are distinct per harness: codex now has 2 sessions.
  assert.equal(report.byHarness.find((h) => h.harness === "codex")!.sessionCount, 2);
  assert.equal(report.byHarness.find((h) => h.harness === "claude-code")!.sessionCount, 1);
});

test("aggregator: KPIs (lifetime, peak day, streaks, totals) for the fixture", () => {
  // Active local days: Feb 27, Mar 1, Mar 2, Mar 3, Mar 5.
  // Longest run: Mar 1-3 = 3 days. On Mar 5 the current streak is 1 (Mar 4 is missing).
  const reports = [
    { now: new Date(2026, 2, 5, 18), current: 1 },
    { now: new Date(2026, 2, 6, 1), current: 1 }, // latest active day is yesterday => still alive
    { now: new Date(2026, 2, 7, 0, 5), current: 0 }, // full gap day => reset
    { now: new Date(2026, 2, 3, 23), current: 3 }, // today is Mar 3, ending the Mar 1-3 run
  ];

  for (const { now, current } of reports) {
    const report = buildUsageReport({ events: fixtureEvents(), pricing: makePricing(), warnings: [], now });
    assert.deepEqual(report.kpis, {
      lifetimeTokens: 7870,
      peakDayTokens: 3100,
      peakDayDate: "2026-03-01",
      longestStreakDays: 3,
      currentStreakDays: current,
      totalCostUsd: 0.01685,
      cacheSavingsUsd: 0.0054,
    }, `now=${now.toString()}`);
  }
});

test("aggregator: streaks span month boundaries and reset on gaps", () => {
  const events = [
    ev({ id: "s1", timestamp: localIso(2026, 2, 27, 10), inputTokens: 10 }),
    ev({ id: "s2", timestamp: localIso(2026, 2, 28, 10), inputTokens: 10 }),
    ev({ id: "s3", timestamp: localIso(2026, 3, 1, 9), inputTokens: 10 }),
  ];
  const pricing = makePricing();

  const onMar1 = buildUsageReport({ events, pricing, warnings: [], now: new Date(2026, 2, 1, 20) });
  assert.equal(onMar1.kpis.longestStreakDays, 3);
  assert.equal(onMar1.kpis.currentStreakDays, 3);
  assert.equal(onMar1.kpis.peakDayTokens, 10);
  assert.equal(onMar1.kpis.peakDayDate, "2026-02-27"); // first day wins ties

  const onMar2 = buildUsageReport({ events, pricing, warnings: [], now: new Date(2026, 2, 2, 8) });
  assert.equal(onMar2.kpis.currentStreakDays, 3, "yesterday keeps the streak alive");

  const onMar3 = buildUsageReport({ events, pricing, warnings: [], now: new Date(2026, 2, 3, 8) });
  assert.equal(onMar3.kpis.currentStreakDays, 0, "a missed day resets the current streak");
  assert.equal(onMar3.kpis.longestStreakDays, 3);
});

test("aggregator: empty input yields a valid empty report", () => {
  const pricing = makePricing();
  const now = new Date(2026, 2, 5, 18);
  const report = buildUsageReport({ events: [], pricing, warnings: ["no logs"], now });

  assert.deepEqual(report, {
    generatedAt: now.toISOString(),
    pricingUpdatedAt: "2026-02-01T00:00:00.000Z",
    kpis: {
      lifetimeTokens: 0,
      peakDayTokens: 0,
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
    warnings: ["no logs", "pricing test warning", "shared warning"],
    harnessStatuses: [],
  });
});

test("aggregator: cost is null (not 0) when no event has known pricing", () => {
  const now = new Date(2026, 2, 5, 18);
  const events = [
    ev({ id: "u1", timestamp: localIso(2026, 3, 1, 10), model: "acme-mystery-model", inputTokens: 500, outputTokens: 100, cacheReadTokens: 50 }),
    ev({ id: "u2", harness: "codex", sessionId: "s-x", timestamp: localIso(2026, 3, 2, 10), model: "another-unknown-model", inputTokens: 1000 }),
  ];
  const report = buildUsageReport({ events, pricing: makePricing(), warnings: [], now });

  assert.equal(report.kpis.lifetimeTokens, 1650);
  assert.equal(report.kpis.totalCostUsd, null);
  assert.equal(report.kpis.cacheSavingsUsd, null);
  for (const bucket of [...report.daily, ...report.monthly]) {
    assert.equal(bucket.totals.costUsd, null);
    assert.equal(bucket.totals.cacheSavingsUsd, null);
    for (const totals of Object.values(bucket.byHarness)) {
      assert.equal(totals!.costUsd, null);
      assert.equal(totals!.cacheSavingsUsd, null);
    }
  }
  for (const bucket of [...report.byModel, ...report.byHarness, ...report.sessions]) {
    assert.equal(bucket.totals.costUsd, null);
    assert.equal(bucket.totals.cacheSavingsUsd, null);
  }
});

test("aggregator: known and unknown pricing mix sums known events only; warnings are merged and deduped", () => {
  const now = new Date(2026, 2, 5, 18);
  const events = [
    ev({ id: "k1", timestamp: localIso(2026, 3, 1, 10), model: "gpt-4o", inputTokens: 1_000_000 }),
    ev({ id: "k2", harness: "codex", sessionId: "s-x", timestamp: localIso(2026, 3, 1, 11), model: "acme-mystery-model", inputTokens: 5_000_000 }),
  ];
  const report = buildUsageReport({
    events,
    pricing: makePricing(),
    warnings: ["dup warning", "dup warning", "pricing test warning", "shared warning"],
    now,
  });

  // gpt-4o fixture rate: 2.5 per 1M input; unknown model contributes tokens but no cost.
  assert.equal(report.kpis.totalCostUsd, 2.5);
  assert.equal(report.kpis.cacheSavingsUsd, 0);
  assert.equal(report.daily[0]!.totals.costUsd, 2.5);
  assert.equal(report.daily[0]!.totals.total, 6_000_000);
  assert.equal(report.daily[0]!.byHarness["codex"]!.costUsd, null);
  assert.equal(report.byModel.find((m) => m.model === "acme-mystery-model")!.totals.costUsd, null);

  assert.deepEqual(report.warnings, ["dup warning", "pricing test warning", "shared warning"]);
});

test("aggregator: harness statuses are recomputed from final events and downgrade active harnesses with only skipped events", () => {
  const now = new Date(2026, 2, 5, 18);
  const events = [
    ev({ id: "c1", harness: "cline", sessionId: "task-1", timestamp: localIso(2026, 3, 1, 10), model: "gpt-4o", inputTokens: 1000 }),
    ev({ id: "z1", harness: "roo-code", sessionId: "task-2", timestamp: localIso(2026, 3, 1, 11), model: "gpt-4o", inputTokens: 0 }),
  ];
  const report = buildUsageReport({
    events,
    pricing: makePricing(),
    warnings: [],
    harnessStatuses: [
      { harness: "claude-code", label: "Claude Code", status: "not-found", eventCount: 0, sessionCount: 0 },
      { harness: "cline", label: "Cline", status: "active", eventCount: 2, sessionCount: 1 },
      { harness: "roo-code", label: "Roo Code", status: "active", eventCount: 1, sessionCount: 1 },
    ],
    now,
  });
  const byHarness = new Map(report.harnessStatuses.map((status) => [status.harness, status]));
  assert.equal(byHarness.get("claude-code")!.status, "not-found");
  assert.equal(byHarness.get("cline")!.status, "active");
  assert.equal(byHarness.get("cline")!.eventCount, 1);
  assert.equal(byHarness.get("cline")!.sessionCount, 1);
  assert.equal(byHarness.get("roo-code")!.status, "empty");
  assert.equal(byHarness.get("roo-code")!.eventCount, 0);
  assert.equal(byHarness.get("roo-code")!.sessionCount, 0);
});

test("aggregator: preserves unsupported harness verdicts and notes", () => {
  const now = new Date(2026, 2, 5, 18);
  const report = buildUsageReport({
    events: [],
    pricing: makePricing(),
    warnings: [],
    harnessStatuses: [
      {
        harness: "cursor",
        label: "Cursor",
        status: "unsupported",
        eventCount: 0,
        sessionCount: 0,
        note: "Detected locally; Cursor chat stores do not expose readable token usage",
      },
      { harness: "codex", label: "Codex", status: "not-found", eventCount: 0, sessionCount: 0 },
    ],
    now,
  });
  const byHarness = new Map(report.harnessStatuses.map((status) => [status.harness, status]));
  assert.equal(byHarness.get("cursor")!.status, "unsupported");
  assert.equal(
    byHarness.get("cursor")!.note,
    "Detected locally; Cursor chat stores do not expose readable token usage",
  );
  assert.equal(byHarness.get("codex")!.status, "not-found");
});
