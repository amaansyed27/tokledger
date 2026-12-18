import type { DerivedView } from "../lib/data.js";
import { formatCompact, formatDateKey, formatDateRange, formatInteger, formatUsd } from "../lib/format.js";

export function KpiStrip({ view }: { view: DerivedView }) {
  const { kpis, activeDayCount, activeRange, range, rangeLabel } = view;
  const costAvailable = kpis.totalCostUsd !== null;
  const savingsAvailable = kpis.cacheSavingsUsd !== null;
  const rangeDates = formatDateRange(activeRange.start, activeRange.end);
  const sessionsSub = activeRange.start ? rangeDates : rangeLabel;

  return (
    <section className="kpi-grid" aria-label="Ledger summary">
      <div className="kpi-cell">
        <div className="kpi-label">{range === "all" ? "Lifetime Tokens" : "Period Tokens"}</div>
        <div className="kpi-value" title={`${formatInteger(kpis.lifetimeTokens)} tokens`}>
          {kpis.lifetimeTokens > 0 ? formatCompact(kpis.lifetimeTokens) : "0"}
        </div>
        <div className="kpi-sub">
          {activeDayCount > 0
            ? `${formatInteger(activeDayCount)} active ${activeDayCount === 1 ? "day" : "days"} · ${rangeLabel}`
            : `No activity · ${rangeLabel}`}
        </div>
      </div>

      <div className="kpi-cell">
        <div className="kpi-label">Est. API Cost</div>
        <div
          className="kpi-value kpi-value--cost"
          title={costAvailable ? `${formatUsd(kpis.totalCostUsd)} USD at list prices` : "Pricing unavailable"}
        >
          {formatUsd(kpis.totalCostUsd)}
        </div>
        <div className="kpi-sub">{costAvailable ? "USD · list rates" : "Pricing unavailable"}</div>
      </div>

      <div className="kpi-cell">
        <div className="kpi-label">Cache Savings</div>
        <div
          className="kpi-value kpi-value--savings"
          title={savingsAvailable ? `${formatUsd(kpis.cacheSavingsUsd)} USD saved by cache reads` : "Pricing unavailable"}
        >
          {formatUsd(kpis.cacheSavingsUsd)}
        </div>
        <div className="kpi-sub">{savingsAvailable ? "USD · cache reads" : "Pricing unavailable"}</div>
      </div>

      <div className="kpi-cell">
        <div className="kpi-label">Peak Day</div>
        <div
          className="kpi-value"
          title={
            kpis.peakDayDate
              ? `${formatInteger(kpis.peakDayTokens)} tokens on ${formatDateKey(kpis.peakDayDate)}`
              : "No activity"
          }
        >
          {kpis.peakDayDate ? formatCompact(kpis.peakDayTokens) : "—"}
        </div>
        <div className="kpi-sub">{kpis.peakDayDate ? formatDateKey(kpis.peakDayDate) : "No activity"}</div>
      </div>

      <div className="kpi-cell">
        <div className="kpi-label">Streak</div>
        <div
          className="kpi-value"
          title={`${kpis.currentStreakDays} day current streak, ${kpis.longestStreakDays} day longest streak`}
        >
          {kpis.currentStreakDays} / {kpis.longestStreakDays}
        </div>
        <div className="kpi-sub">current / longest days</div>
      </div>

      <div className="kpi-cell">
        <div className="kpi-label">Sessions</div>
        <div className="kpi-value" title={`${formatInteger(view.sessions.length)} sessions, ${sessionsSub}`}>
          {formatInteger(view.sessions.length)}
        </div>
        <div className="kpi-sub" title={sessionsSub}>
          {sessionsSub}
        </div>
      </div>
    </section>
  );
}
