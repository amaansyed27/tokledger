import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { HarnessId, TokenTotals } from "../../../src/schema.js";
import {
  buildCumulative,
  buildWeeks,
  metricValue,
  splitForDay,
  splitForDays,
  topModelsForDates,
  type DailyPoint,
  type DerivedView,
  type HarnessSplit,
  type Metric,
} from "../lib/data.js";
import {
  HARNESS_LABELS,
  formatAxisValue,
  formatCompact,
  formatDateKey,
  formatDateKeyWeekday,
  formatDateRange,
  formatDayMonth,
  formatInteger,
  formatShortMonth,
  formatUsd,
  formatWeekRange,
  parseDateKey,
} from "../lib/format.js";

type ActivityMode = "daily" | "weekly" | "cumulative";
type TooltipAnchor = { x: number; y: number };

type ActivityTooltip = {
  title: string;
  subtitle?: string;
  totals: TokenTotals | null;
  split: HarnessSplit[];
  extra?: { label: string; value: string };
  anchor: TooltipAnchor;
};

type ShowTooltip = (tooltip: ActivityTooltip | null) => void;

type DrillModel = { model: string; tokens: number; costUsd: number | null; harnesses: HarnessId[] };

type DrillState = {
  kind: "day" | "week";
  key: string;
  title: string;
  totals: TokenTotals | null;
  split: HarnessSplit[];
  models: DrillModel[];
  start: string;
  end: string;
  filterLabel: string;
};

type FocusLedgerHandler = (focus: { start: string; end: string; label: string }) => void;

const DAY_LABELS = ["Mon", "", "Wed", "", "Fri", "", "Sun"];

function heatLevel(value: number, max: number): number {
  if (!(value > 0) || !(max > 0)) return 0;
  return Math.min(4, Math.max(1, Math.ceil((value / max) * 4)));
}

function ActivityTooltipCard({ tip }: { tip: ActivityTooltip }) {
  const viewportWidth = typeof window !== "undefined" ? window.innerWidth : 1280;
  const width = Math.min(252, viewportWidth - 16);
  const half = width / 2;
  const x = Math.min(Math.max(tip.anchor.x, half + 8), viewportWidth - half - 8);
  const below = tip.anchor.y < 190;
  const style: CSSProperties = {
    left: x,
    top: below ? tip.anchor.y + 12 : tip.anchor.y - 10,
    transform: below ? "translate(-50%, 0)" : "translate(-50%, -100%)",
  };

  const totals = tip.totals;
  const hasActivity = Boolean(totals && totals.total > 0);

  return (
    <div className="tooltip-card" style={style} aria-hidden="true">
      <div className="font-sans text-[12px] font-medium leading-tight text-[var(--ink)]">{tip.title}</div>
      {tip.subtitle ? <div className="mt-1 text-[9.5px] text-[var(--muted)]">{tip.subtitle}</div> : null}

      <div className="mt-2.5 space-y-1">
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[var(--muted)]">Total tokens</span>
          <span className="text-[var(--ink)]">{hasActivity ? formatInteger(totals!.total) : "—"}</span>
        </div>
        <div className="flex items-baseline justify-between gap-3">
          <span className="text-[var(--muted)]">Cost</span>
          <span className="text-[var(--ink)]">
            {totals && totals.costUsd !== null ? formatUsd(totals.costUsd) : hasActivity ? "Unpriced" : "—"}
          </span>
        </div>
        {tip.extra ? (
          <div className="flex items-baseline justify-between gap-3">
            <span className="text-[var(--muted)]">{tip.extra.label}</span>
            <span className="text-[var(--ink)]">{tip.extra.value}</span>
          </div>
        ) : null}
      </div>

      <div className="mt-2.5 border-t border-[var(--border)] pt-2">
        <div className="mono-label mb-1.5 text-[9px]">By harness</div>
        {tip.split.length > 0 ? (
          <div className="space-y-1">
            {tip.split.map((row) => (
              <div key={row.harness} className="flex items-baseline justify-between gap-3">
                <span className="font-sans text-[11px] text-[var(--ink)]">{HARNESS_LABELS[row.harness]}</span>
                <span className="text-[10px] text-[var(--muted)]">
                  <span className="text-[var(--ink)]">{formatCompact(row.totals.total)}</span>
                  {" · "}
                  {row.totals.costUsd !== null ? formatUsd(row.totals.costUsd) : "—"}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-[10px] text-[var(--muted)]">No activity</div>
        )}
      </div>
    </div>
  );
}

function DrillPanel({
  drill,
  onClose,
  onFocusLedger,
}: {
  drill: DrillState;
  onClose: () => void;
  onFocusLedger: FocusLedgerHandler;
}) {
  const totalTokens = drill.totals?.total ?? 0;
  const cost = drill.totals?.costUsd ?? null;

  return (
    <section className="drill-panel" aria-label={`${drill.kind === "day" ? "Day" : "Week"} detail`}>
      <div className="drill-head">
        <div className="min-w-0">
          <div className="mono-label">{drill.kind === "day" ? "Day detail" : "Week detail"}</div>
          <h3 className="drill-title">{drill.title}</h3>
          <div className="drill-totals tnum">
            <span>{formatInteger(totalTokens)} tokens</span>
            <span aria-hidden="true">·</span>
            <span className="drill-cost">{cost !== null ? formatUsd(cost) : "Pricing unavailable"}</span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn btn-primary"
            onClick={() => onFocusLedger({ start: drill.start, end: drill.end, label: drill.filterLabel })}
          >
            {drill.filterLabel}
          </button>
          <button type="button" className="btn" onClick={onClose} aria-label="Close detail panel">
            Close
          </button>
        </div>
      </div>

      <div className="drill-grid">
        <div className="min-w-0">
          <div className="mono-label mb-2">By harness</div>
          {drill.split.length > 0 ? (
            <ul className="drill-list">
              {drill.split.map((row) => (
                <li key={row.harness} className="drill-row">
                  <span className="font-sans text-[12px] font-medium text-[var(--ink)]">{HARNESS_LABELS[row.harness]}</span>
                  <span className="drill-nums tnum">
                    <span>{formatCompact(row.totals.total)}</span>
                    <span className="text-[var(--muted)]">
                      {row.totals.costUsd !== null ? formatUsd(row.totals.costUsd) : "—"}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="drill-empty">No activity for this selection.</p>
          )}
        </div>

        <div className="min-w-0">
          <div className="mono-label mb-2">Top models</div>
          {drill.models.length > 0 ? (
            <ul className="drill-list">
              {drill.models.map((row) => (
                <li key={row.model} className="drill-row">
                  <span className="drill-model" title={`${row.model} · ${row.harnesses.map((h) => HARNESS_LABELS[h]).join(", ")}`}>
                    {row.model}
                  </span>
                  <span className="drill-nums tnum">
                    <span>{formatCompact(row.tokens)}</span>
                    <span className="text-[var(--muted)]">{row.costUsd !== null ? formatUsd(row.costUsd) : "—"}</span>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="drill-empty">No models recorded for this selection.</p>
          )}
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------------- */
/* Daily: calendar heatmap + period-at-a-glance side panel                    */
/* ------------------------------------------------------------------------- */

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function PeriodSummary({ view, metric }: { view: DerivedView; metric: Metric }) {
  const stats = useMemo(() => {
    const values: number[] = [];
    let peakValue: number | null = null;
    let peakDate: string | null = null;
    let sum = 0;
    for (const day of view.activeDays) {
      const value = metricValue(day.totals, metric);
      if (value === null || !Number.isFinite(value)) continue;
      values.push(value);
      sum += value;
      if (peakValue === null || value > peakValue) {
        peakValue = value;
        peakDate = day.date;
      }
    }
    return {
      peakValue,
      peakDate,
      average: values.length > 0 ? sum / values.length : null,
      median: median(values),
      valueDays: values.length,
    };
  }, [view.activeDays, metric]);

  const formatValue = (value: number | null): string => {
    if (value === null) return "—";
    return metric === "tokens" ? formatCompact(value) : formatUsd(value);
  };
  const perDayLabel = metric === "tokens" ? "per active day" : "per priced day";
  const range = formatDateRange(view.activeRange.start, view.activeRange.end);

  return (
    <div className="side-panel border-t border-[var(--border)] pt-5 xl:border-l xl:border-t-0 xl:border-l-[var(--border)] xl:pl-8 xl:pt-0">
      <div className="mono-label">Period at a glance</div>
      <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-4">
        <div className="side-stat">
          <dt>Active days</dt>
          <dd>
            {formatInteger(view.activeDayCount)}{" "}
            <span className="side-stat-sub">of {formatInteger(view.spanDayCount)}</span>
          </dd>
        </div>
        <div className="side-stat">
          <dt>Busiest day</dt>
          <dd title={stats.peakValue !== null && stats.peakDate ? `${formatDateKey(stats.peakDate)}` : undefined}>
            {formatValue(stats.peakValue)}
          </dd>
          <dd className="side-stat-sub mt-1">{stats.peakDate ? formatDateKey(stats.peakDate) : "No activity"}</dd>
        </div>
        <div className="side-stat">
          <dt>Daily average</dt>
          <dd>{formatValue(stats.average)}</dd>
          <dd className="side-stat-sub mt-1">{perDayLabel}</dd>
        </div>
        <div className="side-stat">
          <dt>Median day</dt>
          <dd>{formatValue(stats.median)}</dd>
          <dd className="side-stat-sub mt-1">{perDayLabel}</dd>
        </div>
      </dl>
      <p className="mt-5 border-t border-[var(--border)] pt-3 font-mono text-[10px] leading-relaxed text-[var(--muted)] tnum">
        {range} · {formatInteger(view.spanDayCount)} {view.spanDayCount === 1 ? "day" : "days"} tracked
        {stats.valueDays !== view.activeDayCount && metric === "cost"
          ? ` · ${formatInteger(stats.valueDays)} priced`
          : ""}
      </p>
    </div>
  );
}

function DailyCalendar({
  view,
  metric,
  onHover,
  onSelect,
  selectedKey,
}: {
  view: DerivedView;
  metric: Metric;
  onHover: ShowTooltip;
  onSelect: (drill: DrillState) => void;
  selectedKey: string | null;
}) {
  const { days } = view;
  const scrollRef = useRef<HTMLDivElement | null>(null);

  // Keep the latest weeks in view on narrow screens: jump to the right edge on mount,
  // whenever the range or harness filter changes, and when the container resizes.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const snapToLatest = () => {
      el.scrollLeft = el.scrollWidth;
    };
    snapToLatest();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(snapToLatest);
    observer.observe(el);
    return () => observer.disconnect();
  }, [view.filter, view.range, days.length]);

  const calendar = useMemo(() => {
    if (days.length === 0) return null;
    const startDate = parseDateKey(days[0]!.date);
    const startOffset = (startDate.getDay() + 6) % 7; // Monday-first columns
    const weeks = Math.ceil((startOffset + days.length) / 7);

    let max = 0;
    for (const day of days) {
      const value = metricValue(day.totals, metric);
      if (value !== null && value > max) max = value;
    }

    // One label per week column, shown only when the month changes.
    const monthLabels: string[] = [];
    let previousMonth: string | null = null;
    for (let week = 0; week < weeks; week++) {
      const dayIndex = Math.min(Math.max(0, week * 7 - startOffset), days.length - 1);
      const day = days[dayIndex]!;
      const month = day.date.slice(0, 7);
      if (previousMonth === null || month !== previousMonth) {
        monthLabels.push(formatShortMonth(day.date));
        previousMonth = month;
      } else {
        monthLabels.push("");
      }
    }

    return { startOffset, weeks, max, monthLabels };
  }, [days, metric]);

  if (!calendar) return null;

  const showDay = (day: DailyPoint, rect: DOMRect) => {
    onHover({
      title: formatDateKeyWeekday(day.date),
      totals: day.totals,
      split: splitForDay(day, view.filter, view.presentHarnesses),
      anchor: { x: rect.left + rect.width / 2, y: rect.top },
    });
  };

  const selectDay = (day: DailyPoint) => {
    if ((day.totals?.total ?? 0) <= 0) return;
    onSelect({
      kind: "day",
      key: day.date,
      title: formatDateKeyWeekday(day.date),
      totals: day.totals,
      split: splitForDay(day, view.filter, view.presentHarnesses),
      models: topModelsForDates(view, new Set([day.date]), 5),
      start: day.date,
      end: day.date,
      filterLabel: `Filter Ledger to ${formatDateKey(day.date)}`,
    });
  };

  return (
    <div className="heat-scope grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,auto)_minmax(0,1fr)] xl:gap-8" data-metric={metric}>
      <div className="min-w-0">
        <div
          ref={scrollRef}
          className="heat-scroll"
          role="group"
          aria-label={`Daily ${metric === "tokens" ? "token usage" : "cost"} calendar`}
        >
          <div className="heat-inner">
            <div
              className="heat-months"
              style={{ gridTemplateColumns: `repeat(${calendar.weeks}, 20px)` }}
              aria-hidden="true"
            >
              {calendar.monthLabels.map((label, index) => (
                <span key={index} className="heat-month">
                  {label || "\u00a0"}
                </span>
              ))}
            </div>
            <div className="heat-body">
              <div className="heat-days" aria-hidden="true">
                {DAY_LABELS.map((label, index) => (
                  <span key={index}>{label || "\u00a0"}</span>
                ))}
              </div>
              <div className="heat-grid" onMouseLeave={() => onHover(null)}>
                {Array.from({ length: calendar.startOffset }, (_, index) => (
                  <span key={`blank-${index}`} className="heat-blank" aria-hidden="true" />
                ))}
                {days.map((day) => {
                  const value = metricValue(day.totals, metric);
                  const level = heatLevel(value ?? 0, calendar.max);
                  const tokens = day.totals?.total ?? 0;
                  const cost = day.totals?.costUsd ?? null;
                  const label = `${formatDateKeyWeekday(day.date)}: ${
                    tokens > 0 ? `${formatCompact(tokens)} tokens` : "no activity"
                  }, ${cost !== null ? formatUsd(cost) : "pricing unavailable"}`;
                  return (
                    <button
                      key={day.date}
                      type="button"
                      className="heat-cell"
                      data-level={level}
                      data-selected={selectedKey === day.date ? "true" : "false"}
                      aria-label={`${label}. ${tokens > 0 ? "Open day detail" : "No activity"}`}
                      onMouseEnter={(event) => showDay(day, event.currentTarget.getBoundingClientRect())}
                      onFocus={(event) => showDay(day, event.currentTarget.getBoundingClientRect())}
                      onBlur={() => onHover(null)}
                      onClick={() => selectDay(day)}
                    />
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <div className="heat-legend" aria-label="Five-step scale, less to more">
            <span>Less</span>
            {[0, 1, 2, 3, 4].map((level) => (
              <span
                key={level}
                className="heat-legend-swatch"
                style={{ background: `var(--heat-${level})` }}
                aria-hidden="true"
              />
            ))}
            <span>More</span>
          </div>
          <span className="font-mono text-[9.5px] text-[var(--muted)]">
            {metric === "tokens" ? "Tokens per day · click a day for detail" : "Cost per day · click a day for detail"}
          </span>
        </div>
      </div>

      <PeriodSummary view={view} metric={metric} />
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Weekly: bar rollup                                                         */
/* ------------------------------------------------------------------------- */

function WeeklyBars({
  view,
  metric,
  onHover,
  onSelect,
  selectedKey,
}: {
  view: DerivedView;
  metric: Metric;
  onHover: ShowTooltip;
  onSelect: (drill: DrillState) => void;
  selectedKey: string | null;
}) {
  const weeks = useMemo(() => buildWeeks(view.days), [view.days]);
  const values = useMemo(() => weeks.map((week) => metricValue(week.totals, metric)), [weeks, metric]);
  const max = useMemo(
    () => values.reduce<number>((best, value) => (value !== null && value > best ? value : best), 0),
    [values],
  );

  const labels = useMemo(() => {
    let lastShown = -Infinity;
    return weeks.map((week, index) => {
      const month = week.start.slice(0, 7);
      const previousMonth = index > 0 ? weeks[index - 1]!.start.slice(0, 7) : null;
      const monthChanged = index === 0 || month !== previousMonth;
      const isLast = index === weeks.length - 1;
      if (index === 0 || (monthChanged && index - lastShown >= 2) || (isLast && index - lastShown >= 2)) {
        lastShown = index;
        return formatDayMonth(week.start);
      }
      return "";
    });
  }, [weeks]);

  if (weeks.length === 0) return null;

  const showWeek = (week: (typeof weeks)[number], rect: DOMRect) => {
    const value = metricValue(week.totals, metric) ?? 0;
    const ratio = max > 0 ? Math.min(1, Math.max(0, value / max)) : 0;
    onHover({
      title: formatWeekRange(week.start, week.end),
      totals: week.totals,
      split: splitForDays(week.days, view.filter),
      anchor: { x: rect.left + rect.width / 2, y: rect.bottom - ratio * rect.height },
    });
  };

  const selectWeek = (week: (typeof weeks)[number]) => {
    if (!week.totals || week.totals.total <= 0) return;
    const dates = new Set(week.days.map((day) => day.date));
    onSelect({
      kind: "week",
      key: week.key,
      title: formatWeekRange(week.start, week.end),
      totals: week.totals,
      split: splitForDays(week.days, view.filter),
      models: topModelsForDates(view, dates, 5),
      start: week.start,
      end: week.end,
      filterLabel: `Filter Ledger to ${formatWeekRange(week.start, week.end)}`,
    });
  };

  return (
    <div className="weekly-chart" role="group" aria-label={`Weekly ${metric === "tokens" ? "token usage" : "cost"} bar chart`}>
      <div className="weekly-yaxis" aria-hidden="true">
        <span className="weekly-ytick" style={{ bottom: "100%" }}>
          {formatAxisValue(max, metric)}
        </span>
        <span className="weekly-ytick" style={{ bottom: "50%" }}>
          {formatAxisValue(max / 2, metric)}
        </span>
        <span className="weekly-ytick" style={{ bottom: "0%" }}>
          {formatAxisValue(0, metric)}
        </span>
      </div>

      <div className="min-w-0">
        <div className="weekly-plot">
          <span className="weekly-gridline" style={{ bottom: "100%" }} aria-hidden="true" />
          <span className="weekly-gridline" style={{ bottom: "50%" }} aria-hidden="true" />
          <div className="weekly-bars" onMouseLeave={() => onHover(null)}>
            {weeks.map((week, index) => {
              const value = values[index];
              const hasValue = value !== null && value > 0 && max > 0;
              const height = hasValue ? `${Math.max(1.5, (value / max) * 100)}%` : "1px";
              const summary = `${formatWeekRange(week.start, week.end)}: ${
                value !== null && value > 0
                  ? metric === "tokens"
                    ? `${formatCompact(value)} tokens`
                    : formatUsd(value)
                  : "no activity"
              }`;
              return (
                <button
                  key={week.key}
                  type="button"
                  className="week-btn"
                  data-selected={selectedKey === week.key ? "true" : "false"}
                  aria-label={`${summary}. ${week.totals && week.totals.total > 0 ? "Open week detail" : "No activity"}`}
                  onMouseEnter={(event) => showWeek(week, event.currentTarget.getBoundingClientRect())}
                  onFocus={(event) => showWeek(week, event.currentTarget.getBoundingClientRect())}
                  onBlur={() => onHover(null)}
                  onClick={() => selectWeek(week)}
                >
                  <span className="week-bar" data-empty={value === null || value <= 0 ? "true" : "false"} style={{ height }} />
                </button>
              );
            })}
          </div>
        </div>
        <div className="weekly-labels" aria-hidden="true">
          {weeks.map((week, index) => (
            <span key={week.key} className="weekly-label">
              {labels[index] || "\u00a0"}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Cumulative: SVG area + line curve                                          */
/* ------------------------------------------------------------------------- */

function useMeasuredWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => setWidth(Math.floor(element.getBoundingClientRect().width));
    update();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", update);
      return () => window.removeEventListener("resize", update);
    }
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  return { ref, width };
}

function CumulativeChart({ view, metric, onHover }: { view: DerivedView; metric: Metric; onHover: ShowTooltip }) {
  const { ref, width } = useMeasuredWidth();
  const points = useMemo(() => buildCumulative(view.days), [view.days]);
  const values = useMemo(
    () => points.map((point) => (metric === "tokens" ? point.cumulativeTokens : (point.cumulativeCostUsd ?? 0))),
    [points, metric],
  );

  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const activeRef = useRef<number | null>(null);

  useEffect(() => {
    activeRef.current = null;
    setActiveIndex(null);
  }, [metric, view.days]);

  const compact = width > 0 && width < 560;
  const height = compact ? 210 : 252;
  const margin = { top: 16, right: 14, bottom: 30, left: compact ? 46 : 58 };
  const plotWidth = Math.max(0, width - margin.left - margin.right);
  const plotHeight = Math.max(0, height - margin.top - margin.bottom);
  const baselineY = margin.top + plotHeight;
  const lastIndex = Math.max(0, points.length - 1);
  const max = values.reduce((best, value) => (value > best ? value : best), 0);

  const coords = values.map((value, index) => {
    const x = points.length <= 1 ? margin.left + plotWidth / 2 : margin.left + (index / lastIndex) * plotWidth;
    const y = max <= 0 ? baselineY : margin.top + plotHeight - (value / max) * plotHeight;
    return { x, y };
  });

  const linePath = coords.map((coord, index) => `${index === 0 ? "M" : "L"}${coord.x.toFixed(2)} ${coord.y.toFixed(2)}`).join(" ");
  const firstCoord = coords[0];
  const lastCoord = coords[coords.length - 1];
  const areaPath =
    coords.length > 1 && firstCoord && lastCoord
      ? `${linePath} L${lastCoord.x.toFixed(2)} ${baselineY} L${firstCoord.x.toFixed(2)} ${baselineY} Z`
      : "";

  const yTicks = [0, 1 / 3, 2 / 3, 1];
  const tickCount = compact ? 3 : 5;
  const tickIndexes =
    points.length === 0
      ? []
      : points.length <= tickCount
        ? points.map((_, index) => index)
        : [
            ...new Set(
              Array.from({ length: tickCount }, (_, step) => Math.round((step * (points.length - 1)) / (tickCount - 1))),
            ),
          ];

  const clearActive = () => {
    activeRef.current = null;
    setActiveIndex(null);
  };

  const emitTooltip = (index: number, anchor: TooltipAnchor) => {
    const point = points[index];
    const day = view.days[index];
    if (!point || !day) return;
    onHover({
      title: formatDateKeyWeekday(point.date),
      totals: point.totals,
      split: splitForDay(day, view.filter, view.presentHarnesses),
      extra: {
        label: metric === "tokens" ? "Cumulative tokens" : "Cumulative cost",
        value: metric === "tokens" ? formatInteger(point.cumulativeTokens) : formatUsd(point.cumulativeCostUsd),
      },
      anchor,
    });
  };

  const activate = (index: number, anchor: TooltipAnchor) => {
    activeRef.current = index;
    setActiveIndex(index);
    emitTooltip(index, anchor);
  };

  const anchorForIndex = (index: number): TooltipAnchor => {
    const rect = ref.current?.getBoundingClientRect();
    const coord = coords[index];
    if (!rect || !coord) return { x: 0, y: 0 };
    return { x: rect.left + coord.x, y: rect.top + coord.y };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (width <= 0 || points.length === 0) return;
    const rect = ref.current?.getBoundingClientRect();
    if (!rect || plotWidth <= 0) return;
    const localX = event.clientX - rect.left;
    const ratio = Math.min(1, Math.max(0, (localX - margin.left) / plotWidth));
    const index = Math.round(ratio * lastIndex);
    if (index === activeRef.current) return;
    activate(index, anchorForIndex(index));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (points.length === 0) return;
    let next = activeRef.current;
    if (event.key === "ArrowLeft") next = next === null ? lastIndex : Math.max(0, next - 1);
    else if (event.key === "ArrowRight") next = next === null ? lastIndex : Math.min(lastIndex, next + 1);
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = lastIndex;
    else return;
    event.preventDefault();
    activate(next, anchorForIndex(next));
  };

  const ariaLabel =
    points.length > 0
      ? `Cumulative ${metric === "tokens" ? "tokens" : "cost"} from ${formatDateKey(points[0]!.date)} to ${formatDateKey(
          points[points.length - 1]!.date,
        )}, total ${
          metric === "tokens" ? formatInteger(points[points.length - 1]!.cumulativeTokens) : formatUsd(points[points.length - 1]!.cumulativeCostUsd)
        }`
      : "Cumulative activity";

  const textStyle: CSSProperties = {
    fontFamily: "var(--font-mono)",
    fontSize: 10,
    fill: "var(--muted)",
    fontVariantNumeric: "tabular-nums",
  };

  return (
    <div
      ref={ref}
      className="cumulative-wrap"
      style={{ height }}
      tabIndex={0}
      role="img"
      aria-label={ariaLabel}
      onPointerMove={handlePointerMove}
      onPointerLeave={() => {
        clearActive();
        onHover(null);
      }}
      onFocus={(event) => {
        // Only keyboard focus opens the readout; a mouse click should not jump to the last day.
        if (!event.currentTarget.matches(":focus-visible")) return;
        if (points.length > 0 && activeRef.current === null) activate(lastIndex, anchorForIndex(lastIndex));
      }}
      onBlur={() => {
        clearActive();
        onHover(null);
      }}
      onKeyDown={handleKeyDown}
    >
      {width > 0 && points.length > 0 ? (
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          {yTicks.map((ratio) => {
            const y = margin.top + plotHeight - ratio * plotHeight;
            return (
              <g key={ratio}>
                <line x1={margin.left} x2={width - margin.right} y1={y} y2={y} stroke="var(--border)" strokeWidth="1" />
                <text x={margin.left - 8} y={y + 3.5} textAnchor="end" style={textStyle}>
                  {formatAxisValue(max * ratio, metric)}
                </text>
              </g>
            );
          })}

          {tickIndexes.map((index) => {
            const coord = coords[index];
            const point = points[index];
            if (!coord || !point) return null;
            const anchor = index === 0 ? "start" : index === points.length - 1 ? "end" : "middle";
            return (
              <text key={index} x={coord.x} y={height - 8} textAnchor={anchor} style={textStyle}>
                {formatDayMonth(point.date)}
              </text>
            );
          })}

          {areaPath ? <path d={areaPath} fill="var(--accent)" fillOpacity="0.1" stroke="none" /> : null}
          {linePath ? (
            <path
              d={linePath}
              fill="none"
              stroke="var(--accent)"
              strokeWidth="1.75"
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          ) : null}

          {activeIndex !== null && coords[activeIndex] ? (
            <g>
              <line
                x1={coords[activeIndex]!.x}
                x2={coords[activeIndex]!.x}
                y1={margin.top}
                y2={baselineY}
                stroke="var(--border-strong)"
                strokeWidth="1"
                strokeDasharray="3 3"
              />
              <circle
                cx={coords[activeIndex]!.x}
                cy={coords[activeIndex]!.y}
                r="3.25"
                fill="var(--tooltip-bg)"
                stroke="var(--accent)"
                strokeWidth="2"
              />
            </g>
          ) : null}
        </svg>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------------- */
/* Section shell                                                              */
/* ------------------------------------------------------------------------- */

const MODE_OPTIONS: { value: ActivityMode; label: string }[] = [
  { value: "daily", label: "Daily" },
  { value: "weekly", label: "Weekly" },
  { value: "cumulative", label: "Cumulative" },
];

const METRIC_OPTIONS: { value: Metric; label: string }[] = [
  { value: "tokens", label: "Tokens" },
  { value: "cost", label: "Cost ($)" },
];

export function ActivitySection({ view, onFocusLedger }: { view: DerivedView; onFocusLedger: FocusLedgerHandler }) {
  const [mode, setMode] = useState<ActivityMode>("daily");
  const [metric, setMetric] = useState<Metric>("tokens");
  const [tooltip, setTooltip] = useState<ActivityTooltip | null>(null);
  const [drill, setDrill] = useState<DrillState | null>(null);

  const onHover = useCallback((next: ActivityTooltip | null) => setTooltip(next), []);
  const onSelectDrill = useCallback((next: DrillState) => {
    setTooltip(null);
    setDrill(next);
  }, []);

  useEffect(() => {
    setTooltip(null);
    setDrill(null);
  }, [view]);

  useEffect(() => {
    setTooltip(null);
  }, [mode, metric]);

  const hasCost = useMemo(
    () => view.activeDays.some((day) => day.totals?.costUsd !== null),
    [view.activeDays],
  );
  const costUnavailable = metric === "cost" && !hasCost;

  return (
    <section className="mt-10" aria-labelledby="activity-heading">
      <div className="section-head">
        <h2 id="activity-heading" className="section-title">
          <span className="section-kicker">01</span>
          Activity
        </h2>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="seg" role="group" aria-label="Activity view">
            {MODE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className="seg-btn"
                aria-pressed={mode === option.value}
                onClick={() => {
                  setMode(option.value);
                  setTooltip(null);
                  setDrill(null);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
          <div className="seg" role="group" aria-label="Activity metric">
            {METRIC_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                className="seg-btn"
                aria-pressed={metric === option.value}
                onClick={() => {
                  setMetric(option.value);
                  setTooltip(null);
                }}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <div className="mt-6">
        {costUnavailable ? (
          <p className="note-strip">
            Cost pricing is unavailable for {view.filter === "all" ? "these events" : "this harness"}. Switch the metric
            back to Tokens to keep reading the ledger.
          </p>
        ) : mode === "daily" ? (
          <DailyCalendar
            view={view}
            metric={metric}
            onHover={onHover}
            onSelect={onSelectDrill}
            selectedKey={drill?.kind === "day" ? drill.key : null}
          />
        ) : mode === "weekly" ? (
          <WeeklyBars
            view={view}
            metric={metric}
            onHover={onHover}
            onSelect={onSelectDrill}
            selectedKey={drill?.kind === "week" ? drill.key : null}
          />
        ) : (
          <CumulativeChart view={view} metric={metric} onHover={onHover} />
        )}
      </div>

      {drill ? <DrillPanel drill={drill} onClose={() => setDrill(null)} onFocusLedger={onFocusLedger} /> : null}

      {tooltip ? <ActivityTooltipCard tip={tooltip} /> : null}
    </section>
  );
}
