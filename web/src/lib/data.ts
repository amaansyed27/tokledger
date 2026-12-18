import type {
  DailyBucket,
  HarnessBucket,
  HarnessId,
  ModelBucket,
  ModelDailyBucket,
  SessionSummary,
  TokenTotals,
  UsageReport,
} from "../../../src/schema.js";
import { HARNESS_ORDER, dayNumber, localDateKey, parseDateKey } from "./format.js";

export type HarnessFilter = "all" | HarnessId;

export type Metric = "tokens" | "cost";

export type TimeRange = "7d" | "30d" | "90d" | "all";

export const TIME_RANGES: { value: TimeRange; label: string; days: number | null; description: string }[] = [
  { value: "7d", label: "7D", days: 7, description: "Last 7 days" },
  { value: "30d", label: "30D", days: 30, description: "Last 30 days" },
  { value: "90d", label: "90D", days: 90, description: "Last 90 days" },
  { value: "all", label: "All", days: null, description: "All time" },
];

export function timeRangeLabel(range: TimeRange): string {
  return TIME_RANGES.find((item) => item.value === range)?.description ?? "All time";
}

export type TotalsAccumulator = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  costUsd: number | null;
  cacheSavingsUsd: number | null;
};

export function createAccumulator(): TotalsAccumulator {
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

export function accumulate(acc: TotalsAccumulator, totals: TokenTotals | null | undefined): void {
  if (!totals) return;
  acc.input += totals.input;
  acc.output += totals.output;
  acc.cacheRead += totals.cacheRead;
  acc.cacheWrite += totals.cacheWrite;
  acc.reasoning += totals.reasoning;
  acc.total += totals.total;
  if (totals.costUsd !== null) acc.costUsd = (acc.costUsd ?? 0) + totals.costUsd;
  if (totals.cacheSavingsUsd !== null) acc.cacheSavingsUsd = (acc.cacheSavingsUsd ?? 0) + totals.cacheSavingsUsd;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function finalizeAccumulator(acc: TotalsAccumulator): TokenTotals {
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

export function emptyTotals(): TokenTotals {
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

export function metricValue(totals: TokenTotals | null | undefined, metric: Metric): number | null {
  if (!totals) return null;
  return metric === "tokens" ? totals.total : totals.costUsd;
}

export type DailyPoint = {
  bucket: DailyBucket;
  date: string;
  /** Totals for the active harness filter, or null when that harness had no activity that day. */
  totals: TokenTotals | null;
  /** The full (all-harness) totals for that day. */
  allTotals: TokenTotals;
};

export type ModelRow = {
  model: string;
  tokens: number;
  costUsd: number | null;
  share: number;
  eventCount: number;
  harnesses: HarnessId[];
};

export type DerivedKpis = {
  lifetimeTokens: number;
  totalCostUsd: number | null;
  cacheSavingsUsd: number | null;
  peakDayTokens: number;
  peakDayDate: string | null;
  longestStreakDays: number;
  currentStreakDays: number;
};

export type DerivedView = {
  filter: HarnessFilter;
  range: TimeRange;
  rangeLabel: string;
  /** Inclusive local date window covered by the active time range. */
  windowStart: string;
  windowEnd: string;
  /** Harnesses with lifetime activity — the global harness pills never jump with the time range. */
  presentHarnesses: HarnessBucket[];
  /** Every day in the active window (including quiet days), ascending, with filtered totals. */
  days: DailyPoint[];
  /** Days where the filtered selection recorded tokens, ascending. */
  activeDays: DailyPoint[];
  kpis: DerivedKpis;
  composition: TokenTotals;
  models: ModelBucket[];
  /** Top models aggregated by model name across harnesses (range + harness filtered). */
  topModels: ModelRow[];
  harnesses: HarnessBucket[];
  sessions: SessionSummary[];
  monthly: DailyBucket[];
  modelDaily: ModelDailyBucket[];
  activeRange: { start: string | null; end: string | null };
  activeDayCount: number;
  spanDayCount: number;
};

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

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const date = parseDateKey(dateKey);
  return localDateKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + deltaDays));
}

function emptyBucket(date: string): DailyBucket {
  return { date, totals: emptyTotals(), byHarness: {} };
}

/** Aggregate per-model rows into model-name rows, largest first. */
export function aggregateModelsByName(
  rows: { model: string; harness: HarnessId; totals: TokenTotals; eventCount?: number }[],
  totalTokens: number,
): ModelRow[] {
  const map = new Map<string, { model: string; tokens: number; costUsd: number | null; eventCount: number; harnesses: Set<HarnessId> }>();
  for (const row of rows) {
    let entry = map.get(row.model);
    if (!entry) {
      entry = { model: row.model, tokens: 0, costUsd: null, eventCount: 0, harnesses: new Set() };
      map.set(row.model, entry);
    }
    entry.tokens += row.totals.total;
    if (row.totals.costUsd !== null) entry.costUsd = (entry.costUsd ?? 0) + row.totals.costUsd;
    entry.eventCount += row.eventCount ?? 0;
    entry.harnesses.add(row.harness);
  }
  return [...map.values()]
    .map((entry) => ({
      model: entry.model,
      tokens: entry.tokens,
      costUsd: entry.costUsd === null ? null : roundUsd(entry.costUsd),
      share: totalTokens > 0 ? entry.tokens / totalTokens : 0,
      eventCount: entry.eventCount,
      harnesses: HARNESS_ORDER.filter((harness) => entry.harnesses.has(harness)),
    }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
}

/** Top models inside an arbitrary set of local date keys (used by the activity drill-downs). */
export function topModelsForDates(
  view: DerivedView,
  dates: Set<string>,
  limit = 5,
): { model: string; tokens: number; costUsd: number | null; harnesses: HarnessId[] }[] {
  const map = new Map<string, { model: string; tokens: number; costUsd: number | null; harnesses: Set<HarnessId> }>();
  for (const row of view.modelDaily) {
    if (!dates.has(row.date)) continue;
    if (view.filter !== "all" && row.harness !== view.filter) continue;
    if (row.totals.total <= 0) continue;
    let entry = map.get(row.model);
    if (!entry) {
      entry = { model: row.model, tokens: 0, costUsd: null, harnesses: new Set() };
      map.set(row.model, entry);
    }
    entry.tokens += row.totals.total;
    if (row.totals.costUsd !== null) entry.costUsd = (entry.costUsd ?? 0) + row.totals.costUsd;
    entry.harnesses.add(row.harness);
  }
  return [...map.values()]
    .map((entry) => ({
      model: entry.model,
      tokens: entry.tokens,
      costUsd: entry.costUsd === null ? null : roundUsd(entry.costUsd),
      harnesses: HARNESS_ORDER.filter((harness) => entry.harnesses.has(harness)),
    }))
    .sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model))
    .slice(0, limit);
}

/** Cache hit rate: cached reads as a share of all prompt input (fresh + cached). */
export function cacheHitRate(totals: TokenTotals): number | null {
  const denominator = totals.input + totals.cacheRead;
  if (denominator <= 0) return null;
  return totals.cacheRead / denominator;
}

/**
 * Recompute every view of the report for the active harness filter and time range. The report
 * holds daily buckets (with per-harness splits), per-model daily rows and session summaries, so
 * KPIs, the day grid, composition, top models and tables can all be derived client-side.
 */
export function deriveView(report: UsageReport, filter: HarnessFilter, range: TimeRange = "all"): DerivedView {
  const orderedBuckets = [...report.daily].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const bucketByDate = new Map(orderedBuckets.map((bucket) => [bucket.date, bucket]));
  const todayKey = localDateKey();
  const lastBucketDate = orderedBuckets.length > 0 ? orderedBuckets[orderedBuckets.length - 1]!.date : todayKey;
  const rangeDays = TIME_RANGES.find((item) => item.value === range)?.days ?? null;

  let windowStart: string;
  let windowEnd: string;
  if (rangeDays !== null) {
    windowEnd = todayKey > lastBucketDate ? todayKey : lastBucketDate;
    windowStart = shiftDateKey(windowEnd, -(rangeDays - 1));
  } else {
    const firstBucketDate = orderedBuckets.length > 0 ? orderedBuckets[0]!.date : todayKey;
    windowStart = firstBucketDate < todayKey ? firstBucketDate : todayKey;
    windowEnd = lastBucketDate > todayKey ? lastBucketDate : todayKey;
  }

  const days: DailyPoint[] = [];
  const startDate = parseDateKey(windowStart);
  const endNumber = dayNumber(windowEnd);
  for (let i = 0; ; i++) {
    const date = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
    const dateKey = localDateKey(date);
    if (dayNumber(dateKey) > endNumber) break;
    const bucket = bucketByDate.get(dateKey) ?? emptyBucket(dateKey);
    const totals = filter === "all" ? bucket.totals : (bucket.byHarness[filter] ?? null);
    days.push({ bucket, date: dateKey, totals, allTotals: bucket.totals });
  }

  const activeDays = days.filter((day) => (day.totals?.total ?? 0) > 0);

  const overall = createAccumulator();
  for (const day of activeDays) accumulate(overall, day.totals);
  const composition = finalizeAccumulator(overall);

  let peakDayTokens = 0;
  let peakDayDate: string | null = null;
  for (const day of activeDays) {
    const total = day.totals?.total ?? 0;
    if (total > peakDayTokens) {
      peakDayTokens = total;
      peakDayDate = day.date;
    }
  }

  const dayNumbers = activeDays.map((day) => dayNumber(day.date)).sort((a, b) => a - b);
  const activeSet = new Set(dayNumbers);
  const todayNumber = dayNumber(todayKey);

  const harnessMap = new Map(report.byHarness.map((bucket) => [bucket.harness, bucket]));
  const presentHarnesses = HARNESS_ORDER.map((harness) => harnessMap.get(harness)).filter(
    (bucket): bucket is HarnessBucket => Boolean(bucket && bucket.totals.total > 0),
  );

  const modelDaily = report.modelDaily ?? [];
  const inWindow = (date: string): boolean => date >= windowStart && date <= windowEnd;

  // Models inside the window, from exact per-model daily rows.
  const modelMap = new Map<string, { model: string; harness: HarnessId; totals: TotalsAccumulator; eventCount: number }>();
  const harnessEventCounts = new Map<HarnessId, number>();
  for (const row of modelDaily) {
    if (!inWindow(row.date)) continue;
    if (filter !== "all" && row.harness !== filter) continue;
    if (row.totals.total <= 0) continue;
    harnessEventCounts.set(row.harness, (harnessEventCounts.get(row.harness) ?? 0) + row.eventCount);
    const key = `${row.harness}\u0000${row.model}`;
    let bucket = modelMap.get(key);
    if (!bucket) {
      bucket = { model: row.model, harness: row.harness, totals: createAccumulator(), eventCount: 0 };
      modelMap.set(key, bucket);
    }
    accumulate(bucket.totals, row.totals);
    bucket.eventCount += row.eventCount;
  }
  const models: ModelBucket[] =
    modelDaily.length > 0
      ? [...modelMap.values()]
          .map((bucket) => ({
            model: bucket.model,
            harness: bucket.harness,
            totals: finalizeAccumulator(bucket.totals),
            eventCount: bucket.eventCount,
          }))
          .sort(
            (a, b) =>
              b.totals.total - a.totals.total ||
              a.model.localeCompare(b.model) ||
              a.harness.localeCompare(b.harness),
          )
      : report.byModel
          .filter((bucket) => filter === "all" || bucket.harness === filter)
          .sort((a, b) => b.totals.total - a.totals.total);

  const topModels = aggregateModelsByName(
    models.map((bucket) => ({
      model: bucket.model,
      harness: bucket.harness,
      totals: bucket.totals,
      eventCount: bucket.eventCount,
    })),
    composition.total,
  );

  // Sessions whose start date falls inside the window.
  const sessions = report.sessions.filter((session) => {
    if (filter !== "all" && session.harness !== filter) return false;
    const started = new Date(session.startedAt);
    if (!Number.isFinite(started.getTime())) return false;
    const key = localDateKey(started);
    return inWindow(key);
  });

  // Harnesses inside the window: token/cost totals aggregated from the day buckets per harness,
  // event counts from the model-daily rows, session counts from the filtered sessions.
  const harnessAcc = new Map<HarnessId, TotalsAccumulator>();
  for (const day of days) {
    if (!inWindow(day.date)) continue;
    for (const [harness, totals] of Object.entries(day.bucket.byHarness) as [HarnessId, TokenTotals][]) {
      if (filter !== "all" && harness !== filter) continue;
      if (!totals || totals.total <= 0) continue;
      let acc = harnessAcc.get(harness);
      if (!acc) {
        acc = createAccumulator();
        harnessAcc.set(harness, acc);
      }
      accumulate(acc, totals);
    }
  }
  const sessionCountByHarness = new Map<HarnessId, number>();
  for (const session of sessions) {
    sessionCountByHarness.set(session.harness, (sessionCountByHarness.get(session.harness) ?? 0) + 1);
  }
  const harnesses: HarnessBucket[] =
    range === "all" && filter === "all"
      ? report.byHarness.filter((bucket) => bucket.totals.total > 0)
      : [...harnessAcc.entries()]
          .map(([harness, acc]) => ({
            harness,
            totals: finalizeAccumulator(acc),
            sessionCount: sessionCountByHarness.get(harness) ?? 0,
            eventCount: harnessEventCounts.get(harness) ?? 0,
          }))
          .filter((bucket) => bucket.totals.total > 0)
          .sort((a, b) => b.totals.total - a.totals.total || a.harness.localeCompare(b.harness));

  // Monthly buckets derived from the exact in-window days so short ranges never pull in
  // tokens from outside the window.
  const monthAcc = new Map<string, { totals: TotalsAccumulator; byHarness: Map<HarnessId, TotalsAccumulator> }>();
  for (const day of activeDays) {
    const monthKey = day.date.slice(0, 7);
    let month = monthAcc.get(monthKey);
    if (!month) {
      month = { totals: createAccumulator(), byHarness: new Map() };
      monthAcc.set(monthKey, month);
    }
    accumulate(month.totals, day.totals);
    if (filter === "all") {
      for (const [harness, totals] of Object.entries(day.bucket.byHarness) as [HarnessId, TokenTotals][]) {
        if (!totals || totals.total <= 0) continue;
        let acc = month.byHarness.get(harness);
        if (!acc) {
          acc = createAccumulator();
          month.byHarness.set(harness, acc);
        }
        accumulate(acc, totals);
      }
    }
  }
  const monthly: DailyBucket[] = [...monthAcc.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([monthKey, month]) => {
      const byHarness: Partial<Record<HarnessId, TokenTotals>> = {};
      for (const harness of HARNESS_ORDER) {
        const acc = month.byHarness.get(harness);
        if (acc) byHarness[harness] = finalizeAccumulator(acc);
      }
      return { date: monthKey, totals: finalizeAccumulator(month.totals), byHarness };
    });

  return {
    filter,
    range,
    rangeLabel: timeRangeLabel(range),
    windowStart,
    windowEnd,
    presentHarnesses,
    days,
    activeDays,
    kpis: {
      lifetimeTokens: composition.total,
      totalCostUsd: composition.costUsd,
      cacheSavingsUsd: composition.cacheSavingsUsd,
      peakDayTokens,
      peakDayDate,
      longestStreakDays: longestStreak(dayNumbers),
      currentStreakDays: currentStreak(activeSet, todayNumber),
    },
    composition,
    models,
    topModels,
    harnesses,
    sessions,
    monthly,
    modelDaily,
    activeRange: {
      start: activeDays.length > 0 ? activeDays[0]!.date : null,
      end: activeDays.length > 0 ? activeDays[activeDays.length - 1]!.date : null,
    },
    activeDayCount: activeDays.length,
    spanDayCount: days.length,
  };
}

export type WeekPoint = {
  /** Monday date key (YYYY-MM-DD). */
  key: string;
  start: string;
  end: string;
  totals: TokenTotals | null;
  days: DailyPoint[];
};

export function mondayOf(dateKey: string): string {
  const date = parseDateKey(dateKey);
  const offset = (date.getDay() + 6) % 7; // Monday = 0 … Sunday = 6
  const monday = new Date(date.getFullYear(), date.getMonth(), date.getDate() - offset);
  return localDateKey(monday);
}

/** Roll daily points up into Monday–Sunday weeks, preserving empty weeks in the range. */
export function buildWeeks(days: DailyPoint[]): WeekPoint[] {
  if (days.length === 0) return [];
  const map = new Map<string, { start: string; end: string; acc: TotalsAccumulator; active: boolean; days: DailyPoint[] }>();
  for (const day of days) {
    const key = mondayOf(day.date);
    let week = map.get(key);
    if (!week) {
      week = { start: day.date, end: day.date, acc: createAccumulator(), active: false, days: [] };
      map.set(key, week);
    }
    week.days.push(day);
    week.end = day.date;
    if ((day.totals?.total ?? 0) > 0) {
      week.active = true;
      accumulate(week.acc, day.totals);
    }
  }
  return [...map.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, week]) => ({
      key,
      start: week.start,
      end: week.end,
      totals: week.active ? finalizeAccumulator(week.acc) : null,
      days: week.days,
    }));
}

export type CumulativePoint = {
  date: string;
  totals: TokenTotals | null;
  cumulativeTokens: number;
  cumulativeCostUsd: number | null;
};

/** Running totals across every day in the range (including quiet days) for the curve. */
export function buildCumulative(days: DailyPoint[]): CumulativePoint[] {
  let tokens = 0;
  let cost: number | null = null;
  return days.map((day) => {
    const total = day.totals;
    if (total && total.total > 0) {
      tokens += total.total;
      if (total.costUsd !== null) cost = (cost ?? 0) + total.costUsd;
    }
    return {
      date: day.date,
      totals: day.totals,
      cumulativeTokens: tokens,
      cumulativeCostUsd: cost,
    };
  });
}

export type HarnessSplit = { harness: HarnessId; totals: TokenTotals };

/** Per-harness split for one day, respecting the active harness filter. */
export function splitForDay(day: DailyPoint, filter: HarnessFilter, presentHarnesses: HarnessBucket[]): HarnessSplit[] {
  if (filter !== "all") {
    const totals = day.bucket.byHarness[filter];
    return totals && totals.total > 0 ? [{ harness: filter, totals }] : [];
  }
  const split: HarnessSplit[] = [];
  const order = presentHarnesses.length > 0 ? presentHarnesses.map((bucket) => bucket.harness) : HARNESS_ORDER;
  for (const harness of order) {
    const totals = day.bucket.byHarness[harness];
    if (totals && totals.total > 0) split.push({ harness, totals });
  }
  // Defensive: include harnesses present in the day but not in the lifetime order list.
  for (const [harness, totals] of Object.entries(day.bucket.byHarness) as [HarnessId, TokenTotals][]) {
    if (totals && totals.total > 0 && !split.some((row) => row.harness === harness)) split.push({ harness, totals });
  }
  return split.sort((a, b) => b.totals.total - a.totals.total);
}

/** Per-harness split for a multi-day bucket (e.g. one week), respecting the active filter. */
export function splitForDays(days: DailyPoint[], filter: HarnessFilter): HarnessSplit[] {
  const accumulators = new Map<HarnessId, TotalsAccumulator>();
  for (const day of days) {
    for (const [harness, totals] of Object.entries(day.bucket.byHarness) as [HarnessId, TokenTotals][]) {
      if (filter !== "all" && harness !== filter) continue;
      if (!totals || totals.total <= 0) continue;
      let acc = accumulators.get(harness);
      if (!acc) {
        acc = createAccumulator();
        accumulators.set(harness, acc);
      }
      accumulate(acc, totals);
    }
  }
  return [...accumulators.entries()]
    .map(([harness, acc]) => ({ harness, totals: finalizeAccumulator(acc) }))
    .filter((row) => row.totals.total > 0)
    .sort((a, b) => b.totals.total - a.totals.total);
}

/** Token breakdown segments in a fixed display order. */
export const COMPOSITION_SEGMENTS = [
  { key: "input", label: "Input" },
  { key: "output", label: "Output" },
  { key: "cacheWrite", label: "Cache Write" },
  { key: "reasoning", label: "Reasoning" },
] as const;

export type CompositionKey = (typeof COMPOSITION_SEGMENTS)[number]["key"];
