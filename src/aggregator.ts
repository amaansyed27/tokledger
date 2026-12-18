import type {
  DailyBucket,
  HarnessBucket,
  HarnessId,
  HarnessStatus,
  ModelBucket,
  ModelDailyBucket,
  SessionSummary,
  TokenTotals,
  UsageEvent,
  UsageReport,
} from "./schema.js";
import type { PricingTable } from "./pricing.js";

export type BuildUsageReportInput = {
  events: UsageEvent[];
  pricing: PricingTable;
  warnings: string[];
  harnessStatuses?: HarnessStatus[];
  now?: Date;
};

const HARNESS_ORDER: HarnessId[] = [
  "claude-code",
  "codex",
  "opencode",
  "gemini-cli",
  "copilot-cli",
  "cline",
  "roo-code",
  "kilo-code",
  "qwen-cli",
  "pi",
  "antigravity",
  "cursor",
  "windsurf",
];
const DAY_MS = 86_400_000;

type Accumulator = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  costUsd: number | null;
  cacheSavingsUsd: number | null;
};

function emptyAccumulator(): Accumulator {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    costUsd: null,
    cacheSavingsUsd: null,
  };
}

function nonNegativeInt(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function addToAccumulator(
  acc: Accumulator,
  counts: { input: number; output: number; cacheRead: number; cacheWrite: number; reasoning: number; total: number },
  costUsd: number | null,
  cacheSavingsUsd: number | null,
): void {
  acc.input += counts.input;
  acc.output += counts.output;
  acc.cacheRead += counts.cacheRead;
  acc.cacheWrite += counts.cacheWrite;
  acc.reasoning += counts.reasoning;
  acc.total += counts.total;
  if (costUsd !== null) acc.costUsd = (acc.costUsd ?? 0) + costUsd;
  if (cacheSavingsUsd !== null) acc.cacheSavingsUsd = (acc.cacheSavingsUsd ?? 0) + cacheSavingsUsd;
}

function finalize(acc: Accumulator): TokenTotals {
  return {
    input: acc.input,
    output: acc.output,
    cacheRead: acc.cacheRead,
    cacheWrite: acc.cacheWrite,
    reasoning: acc.reasoning,
    total: acc.total,
    costUsd: acc.costUsd === null ? null : roundUsd(acc.costUsd),
    cacheSavingsUsd: acc.cacheSavingsUsd === null ? null : roundUsd(acc.cacheSavingsUsd),
  };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local (not UTC) calendar day, YYYY-MM-DD. */
function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Local calendar month, YYYY-MM. */
function localMonthKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}`;
}

/** Days since epoch for a YYYY-MM-DD key, computed in UTC so DST never affects streak math. */
function dayNumber(dateKey: string): number {
  const [year, month, day] = dateKey.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) / DAY_MS;
}

function byHarnessRecord(map: Map<HarnessId, Accumulator>): Partial<Record<HarnessId, TokenTotals>> {
  const out: Partial<Record<HarnessId, TokenTotals>> = {};
  for (const harness of HARNESS_ORDER) {
    const acc = map.get(harness);
    if (acc) out[harness] = finalize(acc);
  }
  // Defensive: include any harness value not in the known order list.
  for (const [harness, acc] of map) {
    if (!(harness in out)) out[harness] = finalize(acc);
  }
  return out;
}

function longestStreak(sortedDayNumbers: number[]): number {
  let longest = 0;
  let run = 0;
  let previous: number | null = null;
  for (const day of sortedDayNumbers) {
    run = previous !== null && day === previous + 1 ? run + 1 : 1;
    if (run > longest) longest = run;
    previous = day;
  }
  return longest;
}

/**
 * Current streak: consecutive active days ending today, or yesterday when today has
 * no activity yet. A gap of a full day resets it to 0.
 */
function currentStreak(activeDays: Set<number>, todayNumber: number): number {
  let cursor: number | null = null;
  if (activeDays.has(todayNumber)) cursor = todayNumber;
  else if (activeDays.has(todayNumber - 1)) cursor = todayNumber - 1;
  let streak = 0;
  while (cursor !== null && activeDays.has(cursor)) {
    streak++;
    cursor--;
  }
  return streak;
}

export function buildUsageReport(input: BuildUsageReportInput): UsageReport {
  const now = input.now ?? new Date();
  const pricing = input.pricing;

  // Deduplicate by event id (first occurrence wins).
  const unique = new Map<string, UsageEvent>();
  for (const event of input.events) {
    if (!unique.has(event.id)) unique.set(event.id, event);
  }

  const overall = emptyAccumulator();
  const daily = new Map<string, { totals: Accumulator; byHarness: Map<HarnessId, Accumulator> }>();
  const monthly = new Map<string, { totals: Accumulator; byHarness: Map<HarnessId, Accumulator> }>();
  const byModel = new Map<string, { model: string; harness: HarnessId; totals: Accumulator; eventCount: number }>();
  const modelDaily = new Map<string, { date: string; model: string; harness: HarnessId; totals: Accumulator; eventCount: number }>();
  const byHarness = new Map<HarnessId, { totals: Accumulator; sessions: Set<string>; eventCount: number }>();
  const sessions = new Map<
    string,
    {
      sessionId: string;
      harness: HarnessId;
      startMs: number;
      endMs: number;
      projectPath?: string;
      totals: Accumulator;
      models: Map<string, number>;
    }
  >();

  let invalidTimestamps = 0;
  let skippedEvents = 0;

  for (const event of unique.values()) {
    const eventDate = new Date(event.timestamp);
    const timeMs = eventDate.getTime();
    if (!Number.isFinite(timeMs)) {
      invalidTimestamps++;
      continue;
    }

    const inputTokens = nonNegativeInt(event.inputTokens);
    const outputTokens = nonNegativeInt(event.outputTokens);
    const cacheReadTokens = nonNegativeInt(event.cacheReadTokens);
    const cacheWriteTokens = nonNegativeInt(event.cacheWriteTokens);
    const reasoningTokens = nonNegativeInt(event.reasoningTokens);
    const total = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens + reasoningTokens;
    if (total === 0) {
      skippedEvents++;
      continue;
    }

    let costUsd: number | null = null;
    let cacheSavingsUsd: number | null = null;
    try {
      const priced = pricing.priceEvent(event);
      if (priced && typeof priced.costUsd === "number" && Number.isFinite(priced.costUsd)) costUsd = priced.costUsd;
      if (priced && typeof priced.cacheSavingsUsd === "number" && Number.isFinite(priced.cacheSavingsUsd)) {
        cacheSavingsUsd = priced.cacheSavingsUsd;
      }
    } catch {
      // A pricing failure leaves this event unpriced rather than breaking the report.
    }

    const harness = event.harness;
    const model = typeof event.model === "string" && event.model.length > 0 ? event.model : "unknown";
    const sessionId = typeof event.sessionId === "string" && event.sessionId.length > 0 ? event.sessionId : "unknown";
    const counts = {
      input: inputTokens,
      output: outputTokens,
      cacheRead: cacheReadTokens,
      cacheWrite: cacheWriteTokens,
      reasoning: reasoningTokens,
      total,
    };

    addToAccumulator(overall, counts, costUsd, cacheSavingsUsd);

    const dateKey = localDateKey(eventDate);
    let day = daily.get(dateKey);
    if (!day) {
      day = { totals: emptyAccumulator(), byHarness: new Map() };
      daily.set(dateKey, day);
    }
    addToAccumulator(day.totals, counts, costUsd, cacheSavingsUsd);
    // byHarness inside a day must NOT include the day total twice; only add the event once.
    let dayHarness = day.byHarness.get(harness);
    if (!dayHarness) {
      dayHarness = emptyAccumulator();
      day.byHarness.set(harness, dayHarness);
    }
    addToAccumulator(dayHarness, counts, costUsd, cacheSavingsUsd);

    const monthKey = localMonthKey(eventDate);
    let month = monthly.get(monthKey);
    if (!month) {
      month = { totals: emptyAccumulator(), byHarness: new Map() };
      monthly.set(monthKey, month);
    }
    addToAccumulator(month.totals, counts, costUsd, cacheSavingsUsd);
    let monthHarness = month.byHarness.get(harness);
    if (!monthHarness) {
      monthHarness = emptyAccumulator();
      month.byHarness.set(harness, monthHarness);
    }
    addToAccumulator(monthHarness, counts, costUsd, cacheSavingsUsd);

    const modelKey = `${harness}\u0000${model}`;
    let modelBucket = byModel.get(modelKey);
    if (!modelBucket) {
      modelBucket = { model, harness, totals: emptyAccumulator(), eventCount: 0 };
      byModel.set(modelKey, modelBucket);
    }
    addToAccumulator(modelBucket.totals, counts, costUsd, cacheSavingsUsd);
    modelBucket.eventCount++;

    const modelDayKey = `${dateKey}\u0000${harness}\u0000${model}`;
    let modelDayBucket = modelDaily.get(modelDayKey);
    if (!modelDayBucket) {
      modelDayBucket = { date: dateKey, model, harness, totals: emptyAccumulator(), eventCount: 0 };
      modelDaily.set(modelDayKey, modelDayBucket);
    }
    addToAccumulator(modelDayBucket.totals, counts, costUsd, cacheSavingsUsd);
    modelDayBucket.eventCount++;

    let harnessBucket = byHarness.get(harness);
    if (!harnessBucket) {
      harnessBucket = { totals: emptyAccumulator(), sessions: new Set(), eventCount: 0 };
      byHarness.set(harness, harnessBucket);
    }
    addToAccumulator(harnessBucket.totals, counts, costUsd, cacheSavingsUsd);
    harnessBucket.sessions.add(sessionId);
    harnessBucket.eventCount++;

    const sessionKey = `${harness}\u0000${sessionId}`;
    let sessionBucket = sessions.get(sessionKey);
    if (!sessionBucket) {
      sessionBucket = {
        sessionId,
        harness,
        startMs: timeMs,
        endMs: timeMs,
        totals: emptyAccumulator(),
        models: new Map(),
      };
      sessions.set(sessionKey, sessionBucket);
    }
    if (timeMs < sessionBucket.startMs) sessionBucket.startMs = timeMs;
    if (timeMs > sessionBucket.endMs) sessionBucket.endMs = timeMs;
    if (sessionBucket.projectPath === undefined && typeof event.projectPath === "string" && event.projectPath.length > 0) {
      sessionBucket.projectPath = event.projectPath;
    }
    addToAccumulator(sessionBucket.totals, counts, costUsd, cacheSavingsUsd);
    sessionBucket.models.set(model, (sessionBucket.models.get(model) ?? 0) + total);
  }

  const sortByKey = <T>(map: Map<string, T>): [string, T][] =>
    [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

  const dailyBuckets: DailyBucket[] = sortByKey(daily).map(([date, bucket]) => ({
    date,
    totals: finalize(bucket.totals),
    byHarness: byHarnessRecord(bucket.byHarness),
  }));

  const monthlyBuckets: DailyBucket[] = sortByKey(monthly).map(([date, bucket]) => ({
    date,
    totals: finalize(bucket.totals),
    byHarness: byHarnessRecord(bucket.byHarness),
  }));

  const modelBuckets: ModelBucket[] = [...byModel.values()]
    .map((bucket) => ({
      model: bucket.model,
      harness: bucket.harness,
      totals: finalize(bucket.totals),
      eventCount: bucket.eventCount,
    }))
    .sort((a, b) => b.totals.total - a.totals.total || a.model.localeCompare(b.model) || a.harness.localeCompare(b.harness));

  const modelDailyBuckets: ModelDailyBucket[] = [...modelDaily.values()]
    .map((bucket) => ({
      date: bucket.date,
      model: bucket.model,
      harness: bucket.harness,
      totals: finalize(bucket.totals),
      eventCount: bucket.eventCount,
    }))
    .sort(
      (a, b) =>
        (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) ||
        b.totals.total - a.totals.total ||
        a.model.localeCompare(b.model) ||
        a.harness.localeCompare(b.harness),
    );

  const harnessBuckets: HarnessBucket[] = [...byHarness.entries()]
    .map(([harness, bucket]) => ({
      harness,
      totals: finalize(bucket.totals),
      sessionCount: bucket.sessions.size,
      eventCount: bucket.eventCount,
    }))
    .sort((a, b) => b.totals.total - a.totals.total || a.harness.localeCompare(b.harness));

  const sessionSummaries: SessionSummary[] = [...sessions.values()]
    .map((bucket) => {
      let dominantModel = "unknown";
      let dominantTokens = -1;
      for (const [model, tokens] of bucket.models) {
        if (tokens > dominantTokens) {
          dominantModel = model;
          dominantTokens = tokens;
        }
      }
      const summary: SessionSummary = {
        sessionId: bucket.sessionId,
        harness: bucket.harness,
        model: dominantModel,
        startedAt: new Date(bucket.startMs).toISOString(),
        endedAt: new Date(bucket.endMs).toISOString(),
        totals: finalize(bucket.totals),
      };
      if (bucket.projectPath !== undefined) summary.projectPath = bucket.projectPath;
      return { summary, endMs: bucket.endMs, startMs: bucket.startMs, key: `${bucket.harness}:${bucket.sessionId}` };
    })
    .sort((a, b) => b.endMs - a.endMs || b.startMs - a.startMs || a.key.localeCompare(b.key))
    .map((entry) => entry.summary);

  // KPIs
  let peakDayTokens = 0;
  let peakDayDate: string | null = null;
  if (dailyBuckets.length > 0) {
    let best = -1;
    for (const bucket of dailyBuckets) {
      if (bucket.totals.total > best) {
        best = bucket.totals.total;
        peakDayTokens = bucket.totals.total;
        peakDayDate = bucket.date;
      }
    }
  }

  const dayNumbers = dailyBuckets.map((bucket) => dayNumber(bucket.date)).sort((a, b) => a - b);
  const activeDays = new Set(dayNumbers);
  const todayNumber = dayNumber(localDateKey(now));

  const warnings: string[] = [];
  const pushWarning = (warning: unknown) => {
    if (typeof warning === "string" && warning.length > 0 && !warnings.includes(warning)) warnings.push(warning);
  };
  for (const warning of input.warnings ?? []) pushWarning(warning);
  for (const warning of pricing.warnings ?? []) pushWarning(warning);
  if (invalidTimestamps > 0) pushWarning(`aggregator: skipped ${invalidTimestamps} event(s) with an invalid timestamp`);
  if (skippedEvents > 0) pushWarning(`aggregator: ignored ${skippedEvents} event(s) with zero tokens`);

  // Recompute status counts from the events that actually made it into the report,
  // downgrading an "active" harness to "empty" when every one of its events was skipped.
  const harnessStatuses: HarnessStatus[] = (input.harnessStatuses ?? []).map((status) => {
    const bucket = byHarness.get(status.harness);
    const eventCount = bucket?.eventCount ?? 0;
    const sessionCount = bucket?.sessions.size ?? 0;
    let next: HarnessStatus = { ...status, eventCount, sessionCount };
    if (status.status === "active" && eventCount === 0) next = { ...next, status: "empty", note: "No usage recorded yet" };
    // Only a harness that was merely missing or quiet can be promoted by events; an explicit
    // "unsupported" or "error" verdict must stay honest.
    if ((status.status === "not-found" || status.status === "empty") && eventCount > 0) {
      next = { ...next, status: "active" };
    }
    return next;
  });

  return {
    generatedAt: now.toISOString(),
    pricingUpdatedAt: pricing.updatedAt ?? null,
    kpis: {
      lifetimeTokens: overall.total,
      peakDayTokens,
      peakDayDate,
      longestStreakDays: longestStreak(dayNumbers),
      currentStreakDays: currentStreak(activeDays, todayNumber),
      totalCostUsd: overall.costUsd === null ? null : roundUsd(overall.costUsd),
      cacheSavingsUsd: overall.cacheSavingsUsd === null ? null : roundUsd(overall.cacheSavingsUsd),
    },
    daily: dailyBuckets,
    monthly: monthlyBuckets,
    byModel: modelBuckets,
    modelDaily: modelDailyBuckets,
    byHarness: harnessBuckets,
    sessions: sessionSummaries,
    warnings,
    harnessStatuses,
  };
}
