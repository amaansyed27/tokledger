import { useEffect, useState } from "react";
import type { HarnessBucket, HarnessId, HarnessStatus, UsageReport } from "../../../src/schema.js";
import { TIME_RANGES, type HarnessFilter, type TimeRange } from "../lib/data.js";
import { HARNESS_LABELS, formatCompact, formatDateTime, formatInteger } from "../lib/format.js";
import type { Theme } from "../lib/theme.js";

type MastheadProps = {
  report: UsageReport | null;
  filter: HarnessFilter;
  range: TimeRange;
  presentHarnesses: HarnessBucket[];
  allTokens: number;
  loading: boolean;
  refreshing: boolean;
  theme: Theme;
  onThemeChange: (theme: Theme) => void;
  onFilterChange: (filter: HarnessFilter) => void;
  onRangeChange: (range: TimeRange) => void;
  onRefresh: () => void;
  onShareCard: () => void;
  canShare: boolean;
};

const STATUS_LABELS: Record<HarnessStatus["status"], string> = {
  active: "active",
  empty: "empty",
  "not-found": "not found",
  unsupported: "unsupported",
  error: "error",
};

function RefreshIcon({ spinning }: { spinning: boolean }) {
  return (
    <svg
      className="refresh-icon"
      data-spinning={spinning ? "true" : "false"}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      aria-hidden="true"
    >
      <path d="M10.2 5.2A4.4 4.4 0 1 0 10 7.8" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <path d="M10.5 2.2v3.2H7.3" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ShareIcon() {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
      <rect x="1.2" y="2.2" width="9.6" height="7.6" rx="1" stroke="currentColor" strokeWidth="1.1" />
      <path d="M3.2 7.4 5 5.4l1.5 1.4 2.3-2.6" stroke="currentColor" strokeWidth="1.1" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function HarnessButton({
  value,
  label,
  reading,
  active,
  onSelect,
}: {
  value: HarnessFilter;
  label: string;
  reading: string;
  active: boolean;
  onSelect: (value: HarnessFilter) => void;
}) {
  return (
    <button
      type="button"
      className="harness-btn"
      aria-pressed={active}
      onClick={() => onSelect(value)}
      title={`Filter the ledger to ${label}`}
    >
      <span>{label}</span>
      <span className="harness-reading">{reading}</span>
    </button>
  );
}

function statusDetail(status: HarnessStatus): string {
  if (status.status === "active") {
    return `${formatInteger(status.sessionCount)} ${status.sessionCount === 1 ? "session" : "sessions"} · ${formatInteger(status.eventCount)} events`;
  }
  if (status.status === "empty") return status.note ?? "Log source found, no usage yet";
  if (status.status === "not-found") return "No log directory on this machine";
  if (status.status === "unsupported") return status.note ?? "Detected locally; logs do not expose readable token usage";
  return status.note ?? "Could not read logs";
}

export function Masthead({
  report,
  filter,
  range,
  presentHarnesses,
  allTokens,
  loading,
  refreshing,
  theme,
  onThemeChange,
  onFilterChange,
  onRangeChange,
  onRefresh,
  onShareCard,
  canShare,
}: MastheadProps) {
  const busy = loading || refreshing;
  const [statusOpen, setStatusOpen] = useState(false);
  const statuses = report?.harnessStatuses ?? [];
  const activeCount = statuses.filter((status) => status.status === "active").length;
  const totalCount = statuses.length;
  const showHarnessStrip = presentHarnesses.length > 0 || totalCount > 0;

  useEffect(() => {
    if (!statusOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setStatusOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [statusOpen]);

  return (
    <header className="w-full">
      <div className="page-pad flex flex-wrap items-end justify-between gap-x-8 gap-y-4 pt-7 pb-6">
        <div className="min-w-0">
          <h1 className="wordmark">tokledger</h1>
          <p className="subtitle mt-2.5">Local Token &amp; API Cost Ledger</p>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-3">
          <dl className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <div className="flex items-baseline gap-2">
              <dt className="meta-label">Generated</dt>
              <dd className="meta-value">{report ? formatDateTime(report.generatedAt) : "—"}</dd>
            </div>
            <span aria-hidden="true" className="meta-divider hidden sm:block" />
            <div className="flex items-baseline gap-2">
              <dt className="meta-label">Pricing</dt>
              <dd className="meta-value">
                {report ? (report.pricingUpdatedAt ? formatDateTime(report.pricingUpdatedAt) : "Offline fallback") : "—"}
              </dd>
            </div>
          </dl>

          <div className="flex flex-wrap items-center gap-2">
            <div className="seg" role="group" aria-label="Time range">
              {TIME_RANGES.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className="seg-btn"
                  aria-pressed={range === option.value}
                  onClick={() => onRangeChange(option.value)}
                  title={`${option.description}. Updates KPIs, charts, breakdowns and tables.`}
                >
                  {option.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              className="btn"
              onClick={onRefresh}
              disabled={busy}
              title="Re-scan local logs and reload pricing"
            >
              <RefreshIcon spinning={refreshing} />
              <span>{refreshing ? "Refreshing…" : "Refresh"}</span>
            </button>

            <button
              type="button"
              className="btn"
              onClick={onShareCard}
              disabled={!canShare}
              title="Preview and download a shareable 1200 × 630 stats card"
            >
              <ShareIcon />
              <span>Share Card</span>
            </button>

            <div className="seg" role="group" aria-label="Theme">
              <button
                type="button"
                className="seg-btn"
                aria-pressed={theme === "paper"}
                onClick={() => onThemeChange("paper")}
                title="Paper light theme"
              >
                Paper
              </button>
              <button
                type="button"
                className="seg-btn"
                aria-pressed={theme === "obsidian"}
                onClick={() => onThemeChange("obsidian")}
                title="Obsidian dark theme"
              >
                Obsidian
              </button>
            </div>
          </div>
        </div>
      </div>

      {showHarnessStrip ? (
        <nav className="harness-strip w-full" aria-label="Harness filter">
          <div className="page-pad harness-strip-inner">
            <span className="mono-label harness-strip-label">Harness</span>
            <HarnessButton
              value="all"
              label="All"
              reading={formatCompact(allTokens)}
              active={filter === "all"}
              onSelect={onFilterChange}
            />
            {presentHarnesses.map((bucket: HarnessBucket) => (
              <HarnessButton
                key={bucket.harness}
                value={bucket.harness as HarnessId}
                label={HARNESS_LABELS[bucket.harness]}
                reading={formatCompact(bucket.totals.total)}
                active={filter === bucket.harness}
                onSelect={onFilterChange}
              />
            ))}
            {totalCount > 0 ? (
              <button
                type="button"
                className="status-pill ml-auto"
                aria-expanded={statusOpen}
                aria-controls="harness-status-panel"
                onClick={() => setStatusOpen((value) => !value)}
                title="All harnesses tokledger checks on this machine"
              >
                <span className="status-summary-label">Harnesses</span>
                <span className="tnum">
                  ({activeCount}/{totalCount} active)
                </span>
                <span className="status-chevron" aria-hidden="true">
                  {statusOpen ? "▴" : "▾"}
                </span>
              </button>
            ) : null}
          </div>
        </nav>
      ) : null}

      {statusOpen && statuses.length > 0 ? (
        <div id="harness-status-panel" className="harness-status-panel w-full">
          <div className="page-pad py-4">
            <div className="harness-status-grid">
              {statuses.map((status) => (
                <div key={status.harness} className="status-item" data-status={status.status}>
                  <div className="flex items-center gap-2">
                    <span className="status-dot" data-status={status.status} aria-hidden="true" />
                    <span className="font-sans text-[12px] font-medium text-[var(--ink)]">{status.label}</span>
                    <span className="status-tag" data-status={status.status}>
                      {STATUS_LABELS[status.status]}
                    </span>
                  </div>
                  <div className="status-detail">{statusDetail(status)}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      ) : null}
    </header>
  );
}
