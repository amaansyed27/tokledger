import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { SessionSummary, TokenTotals } from "../../../src/schema.js";
import type { DerivedView } from "../lib/data.js";
import {
  HARNESS_LABELS,
  formatDateKey,
  formatDateTime,
  formatDuration,
  formatInteger,
  formatMonthKey,
  formatTableTimestamp,
  formatUsd,
} from "../lib/format.js";

type TabId = "daily" | "monthly" | "models" | "harnesses" | "sessions";
type SortDir = "asc" | "desc";
type SortState = { key: string; dir: SortDir };
type SortValue = string | number | null;

type NumericKey = "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning" | "total" | "costUsd" | "cacheSavingsUsd";

type PreColumn = { key: string; label: string; align?: "left" | "right" };

type LedgerRow = {
  id: string;
  totals: TokenTotals;
  sortValues: Record<string, SortValue>;
  cells: ReactNode[];
  session?: SessionSummary;
};

export type LedgerFocus = { start: string; end: string; label: string; id: number };

const DAILY_PAGE_SIZE = 14;
const SESSION_PAGE_SIZE = 25;

const TABS: { id: TabId; label: string }[] = [
  { id: "daily", label: "Daily" },
  { id: "monthly", label: "Monthly" },
  { id: "models", label: "Models" },
  { id: "harnesses", label: "Harnesses" },
  { id: "sessions", label: "Sessions" },
];

const NUMERIC_COLUMNS: { key: NumericKey; label: string }[] = [
  { key: "input", label: "Input" },
  { key: "output", label: "Output" },
  { key: "cacheRead", label: "Cache Read" },
  { key: "cacheWrite", label: "Cache Write" },
  { key: "reasoning", label: "Reasoning" },
  { key: "total", label: "Total" },
  { key: "costUsd", label: "Cost" },
  { key: "cacheSavingsUsd", label: "Cache Savings" },
];
const NUMERIC_KEYS = new Set<string>(NUMERIC_COLUMNS.map((column) => column.key));

const DAILY_COLUMNS: PreColumn[] = [{ key: "date", label: "Date" }];
const MONTHLY_COLUMNS: PreColumn[] = [{ key: "date", label: "Month" }];
const MODEL_COLUMNS: PreColumn[] = [
  { key: "model", label: "Model" },
  { key: "harness", label: "Harness" },
  { key: "eventCount", label: "Events", align: "right" },
];
const HARNESS_COLUMNS: PreColumn[] = [
  { key: "harness", label: "Harness" },
  { key: "sessionCount", label: "Sessions", align: "right" },
  { key: "eventCount", label: "Events", align: "right" },
];
const SESSION_COLUMNS: PreColumn[] = [
  { key: "sessionId", label: "Session" },
  { key: "harness", label: "Harness" },
  { key: "model", label: "Model" },
  { key: "projectPath", label: "Project" },
  { key: "startedAt", label: "Started" },
  { key: "durationMs", label: "Duration", align: "right" },
];

const COLUMNS_BY_TAB: Record<TabId, PreColumn[]> = {
  daily: DAILY_COLUMNS,
  monthly: MONTHLY_COLUMNS,
  models: MODEL_COLUMNS,
  harnesses: HARNESS_COLUMNS,
  sessions: SESSION_COLUMNS,
};

const DEFAULT_SORTS: Record<TabId, SortState> = {
  daily: { key: "date", dir: "desc" },
  monthly: { key: "date", dir: "desc" },
  models: { key: "total", dir: "desc" },
  harnesses: { key: "total", dir: "desc" },
  sessions: { key: "startedAt", dir: "desc" },
};

const DESCENDING_BY_DEFAULT = new Set([
  "date",
  "startedAt",
  "total",
  "costUsd",
  "cacheSavingsUsd",
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "reasoning",
  "eventCount",
  "sessionCount",
  "durationMs",
]);

function defaultDirection(key: string): SortDir {
  return DESCENDING_BY_DEFAULT.has(key) ? "desc" : "asc";
}

function numericValue(totals: TokenTotals, key: NumericKey): number | null {
  if (key === "costUsd") return totals.costUsd;
  if (key === "cacheSavingsUsd") return totals.cacheSavingsUsd;
  return totals[key];
}

function sortValueFor(row: LedgerRow, key: string): SortValue {
  if (NUMERIC_KEYS.has(key)) return numericValue(row.totals, key as NumericKey);
  return row.sortValues[key] ?? null;
}

function compareRows(a: LedgerRow, b: LedgerRow, sort: SortState): number {
  const av = sortValueFor(a, sort.key);
  const bv = sortValueFor(b, sort.key);
  if (av === null && bv === null) return 0;
  if (av === null) return 1; // unpriced / missing values always sort last
  if (bv === null) return -1;
  const comparison =
    typeof av === "number" && typeof bv === "number"
      ? av - bv
      : String(av).localeCompare(String(bv), undefined, { numeric: true, sensitivity: "base" });
  return sort.dir === "asc" ? comparison : -comparison;
}

function ariaSort(sort: SortState, key: string): "ascending" | "descending" | "none" {
  if (sort.key !== key) return "none";
  return sort.dir === "asc" ? "ascending" : "descending";
}

function Unpriced() {
  return (
    <span className="unpriced" title="Pricing unavailable">
      —
    </span>
  );
}

function NumericCells({ totals }: { totals: TokenTotals }) {
  return (
    <>
      <td className="num">{formatInteger(totals.input)}</td>
      <td className="num">{formatInteger(totals.output)}</td>
      <td className="num">{formatInteger(totals.cacheRead)}</td>
      <td className="num">{formatInteger(totals.cacheWrite)}</td>
      <td className="num">{formatInteger(totals.reasoning)}</td>
      <td className="num col-total">{formatInteger(totals.total)}</td>
      <td className="num">{totals.costUsd === null ? <Unpriced /> : formatUsd(totals.costUsd)}</td>
      <td className="num col-savings">{totals.cacheSavingsUsd === null ? <Unpriced /> : formatUsd(totals.cacheSavingsUsd)}</td>
    </>
  );
}

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );

  const copy = async () => {
    let copiedOk = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(value);
        copiedOk = true;
      }
    } catch {
      copiedOk = false;
    }
    if (!copiedOk) {
      try {
        const area = document.createElement("textarea");
        area.value = value;
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        copiedOk = document.execCommand("copy");
        area.remove();
      } catch {
        copiedOk = false;
      }
    }
    setCopied(copiedOk);
    if (copiedOk) {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1400);
    }
  };

  return (
    <button type="button" className="copy-btn" onClick={copy} aria-label={`Copy ${label}`} title={`Copy ${label}`}>
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function SessionDetail({ session }: { session: SessionSummary }) {
  const durationMs = Math.max(0, new Date(session.endedAt).getTime() - new Date(session.startedAt).getTime());
  const { totals } = session;
  return (
    <div className="session-detail">
      <div className="session-detail-top">
        <div className="min-w-0">
          <div className="detail-label">Session ID</div>
          <div className="detail-full">
            <span className="detail-path">{session.sessionId}</span>
            <CopyButton value={session.sessionId} label="session ID" />
          </div>
        </div>
        <div className="min-w-0">
          <div className="detail-label">Project path</div>
          {session.projectPath ? (
            <div className="detail-full">
              <span className="detail-path">{session.projectPath}</span>
              <CopyButton value={session.projectPath} label="project path" />
            </div>
          ) : (
            <div className="detail-full detail-missing">—</div>
          )}
        </div>
      </div>

      <dl className="session-detail-meta">
        <div>
          <dt>Harness</dt>
          <dd>{HARNESS_LABELS[session.harness]}</dd>
        </div>
        <div>
          <dt>Model</dt>
          <dd className="detail-path">{session.model}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd className="tnum">{formatDateTime(session.startedAt)}</dd>
        </div>
        <div>
          <dt>Ended</dt>
          <dd className="tnum">{formatDateTime(session.endedAt)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd className="tnum">{formatDuration(durationMs)}</dd>
        </div>
      </dl>

      <dl className="session-detail-tokens">
        <div>
          <dt>Input</dt>
          <dd className="tnum">{formatInteger(totals.input)}</dd>
        </div>
        <div>
          <dt>Output</dt>
          <dd className="tnum">{formatInteger(totals.output)}</dd>
        </div>
        <div>
          <dt>Cache Read</dt>
          <dd className="tnum">{formatInteger(totals.cacheRead)}</dd>
        </div>
        <div>
          <dt>Cache Write</dt>
          <dd className="tnum">{formatInteger(totals.cacheWrite)}</dd>
        </div>
        <div>
          <dt>Reasoning</dt>
          <dd className="tnum">{formatInteger(totals.reasoning)}</dd>
        </div>
        <div>
          <dt>Total</dt>
          <dd className="tnum detail-strong">{formatInteger(totals.total)}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd className="tnum detail-cost">{totals.costUsd === null ? "—" : formatUsd(totals.costUsd)}</dd>
        </div>
        <div>
          <dt>Cache Savings</dt>
          <dd className="tnum detail-savings">
            {totals.cacheSavingsUsd === null ? "—" : formatUsd(totals.cacheSavingsUsd)}
          </dd>
        </div>
      </dl>
    </div>
  );
}

function SortHeaderButton({
  columnKey,
  label,
  sort,
  onSort,
}: {
  columnKey: string;
  label: string;
  sort: SortState;
  onSort: (key: string) => void;
}) {
  const active = sort.key === columnKey;
  return (
    <button type="button" className="sort-btn" onClick={() => onSort(columnKey)} title={`Sort by ${label}`}>
      <span>{label}</span>
      <span className="sort-arrow" data-idle={active ? "false" : "true"} aria-hidden="true">
        {active ? (sort.dir === "asc" ? "↑" : "↓") : "↕"}
      </span>
    </button>
  );
}

export function Ledger({
  view,
  focus,
  onClearFocus,
}: {
  view: DerivedView;
  focus: LedgerFocus | null;
  onClearFocus: () => void;
}) {
  const [tab, setTab] = useState<TabId>("daily");
  const [sorts, setSorts] = useState<Record<TabId, SortState>>(DEFAULT_SORTS);
  const [sessionQuery, setSessionQuery] = useState("");
  const [dailyVisible, setDailyVisible] = useState(DAILY_PAGE_SIZE);
  const [sessionVisible, setSessionVisible] = useState(SESSION_PAGE_SIZE);
  const [expandedSessionId, setExpandedSessionId] = useState<string | null>(null);

  const query = sessionQuery.trim().toLowerCase();

  useEffect(() => {
    setDailyVisible(DAILY_PAGE_SIZE);
    setSessionVisible(SESSION_PAGE_SIZE);
    setExpandedSessionId(null);
  }, [view.filter, view.range, view.sessions, view.activeDays, tab, query]);

  // A drill-down request always lands on the Daily tab with a local date filter applied.
  useEffect(() => {
    if (!focus) return;
    setTab("daily");
    setDailyVisible(DAILY_PAGE_SIZE);
    setExpandedSessionId(null);
    const frame = requestAnimationFrame(() => {
      const heading = document.getElementById("ledger-heading");
      if (!heading) return;
      const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      heading.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus]);

  const dailyRows = useMemo<LedgerRow[]>(
    () =>
      view.activeDays
        .filter((day) => !focus || (day.date >= focus.start && day.date <= focus.end))
        .map((day) => ({
          id: day.date,
          totals: day.totals!,
          sortValues: { date: day.date },
          cells: [<span key="date">{formatDateKey(day.date)}</span>],
        })),
    [view.activeDays, focus],
  );

  const monthlyRows = useMemo<LedgerRow[]>(
    () =>
      view.monthly.map((month) => ({
        id: month.date,
        totals: month.totals,
        sortValues: { date: month.date },
        cells: [<span key="month">{formatMonthKey(month.date)}</span>],
      })),
    [view.monthly],
  );

  const modelRows = useMemo<LedgerRow[]>(
    () =>
      view.models.map((bucket) => ({
        id: `${bucket.harness}:${bucket.model}`,
        totals: bucket.totals,
        sortValues: {
          model: bucket.model,
          harness: HARNESS_LABELS[bucket.harness],
          eventCount: bucket.eventCount,
        },
        cells: [
          <span key="model" className="cell-clip" title={bucket.model}>
            {bucket.model}
          </span>,
          <span key="harness" className="font-sans text-[11.5px] text-[var(--muted)]">
            {HARNESS_LABELS[bucket.harness]}
          </span>,
          <span key="events">{formatInteger(bucket.eventCount)}</span>,
        ],
      })),
    [view.models],
  );

  const harnessRows = useMemo<LedgerRow[]>(
    () =>
      view.harnesses.map((bucket) => ({
        id: bucket.harness,
        totals: bucket.totals,
        sortValues: {
          harness: HARNESS_LABELS[bucket.harness],
          sessionCount: bucket.sessionCount,
          eventCount: bucket.eventCount,
        },
        cells: [
          <span key="harness" className="font-sans text-[12px] font-medium text-[var(--ink)]">
            {HARNESS_LABELS[bucket.harness]}
          </span>,
          <span key="sessions">{formatInteger(bucket.sessionCount)}</span>,
          <span key="events">{formatInteger(bucket.eventCount)}</span>,
        ],
      })),
    [view.harnesses],
  );

  const filteredSessions = useMemo(() => {
    if (!query) return view.sessions;
    return view.sessions.filter(
      (session) =>
        session.sessionId.toLowerCase().includes(query) ||
        session.model.toLowerCase().includes(query) ||
        (session.projectPath ?? "").toLowerCase().includes(query),
    );
  }, [view.sessions, query]);

  const sessionRows = useMemo<LedgerRow[]>(
    () =>
      filteredSessions.map((session) => {
        const durationMs = Math.max(0, new Date(session.endedAt).getTime() - new Date(session.startedAt).getTime());
        return {
          id: `${session.harness}:${session.sessionId}`,
          totals: session.totals,
          session,
          sortValues: {
            sessionId: session.sessionId,
            harness: HARNESS_LABELS[session.harness],
            model: session.model,
            projectPath: session.projectPath ?? "",
            startedAt: session.startedAt,
            durationMs,
          },
          cells: [
            <span key="session" className="cell-clip cell-clip-sm" title={session.sessionId}>
              {session.sessionId}
            </span>,
            <span key="harness" className="font-sans text-[11.5px] text-[var(--muted)]">
              {HARNESS_LABELS[session.harness]}
            </span>,
            <span key="model" className="cell-clip" title={session.model}>
              {session.model}
            </span>,
            session.projectPath ? (
              <span key="project" className="cell-clip cell-muted" title={session.projectPath}>
                {session.projectPath}
              </span>
            ) : (
              <span key="project" className="cell-muted">
                —
              </span>
            ),
            <span key="started" title={formatDateTime(session.startedAt)}>
              {formatTableTimestamp(session.startedAt)}
            </span>,
            <span key="duration" title={`${formatDateTime(session.startedAt)} → ${formatDateTime(session.endedAt)}`}>
              {formatDuration(durationMs)}
            </span>,
          ],
        };
      }),
    [filteredSessions],
  );

  const rowsByTab: Record<TabId, LedgerRow[]> = {
    daily: dailyRows,
    monthly: monthlyRows,
    models: modelRows,
    harnesses: harnessRows,
    sessions: sessionRows,
  };

  const preColumns = COLUMNS_BY_TAB[tab];
  const sort = sorts[tab] ?? DEFAULT_SORTS[tab];

  const sortedRows = useMemo(() => {
    const rows = rowsByTab[tab];
    return [...rows].sort((a, b) => compareRows(a, b, sort));
    // rowsByTab is derived from the memoized row arrays above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, sort, dailyRows, monthlyRows, modelRows, harnessRows, sessionRows]);

  const totalCount = sortedRows.length;
  const pageSize = tab === "daily" ? DAILY_PAGE_SIZE : SESSION_PAGE_SIZE;
  const visibleCount = tab === "daily" ? dailyVisible : sessionVisible;
  const paginated = tab === "daily" || tab === "sessions";
  const shownRows = paginated ? sortedRows.slice(0, visibleCount) : sortedRows;
  const shownCount = shownRows.length;
  const columnCount = preColumns.length + NUMERIC_COLUMNS.length;

  const handleSort = (key: string) => {
    setSorts((previous) => {
      const current = previous[tab] ?? DEFAULT_SORTS[tab];
      const next: SortState =
        current.key === key
          ? { key, dir: current.dir === "asc" ? "desc" : "asc" }
          : { key, dir: defaultDirection(key) };
      return { ...previous, [tab]: next };
    });
  };

  const handleTabSelect = (nextTab: TabId) => {
    setTab(nextTab);
    if (focus) onClearFocus();
  };

  const handleTabListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const currentIndex = TABS.findIndex((item) => item.id === tab);
    let nextIndex = currentIndex;
    if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % TABS.length;
    else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = TABS.length - 1;
    const nextTab = TABS[nextIndex]!;
    handleTabSelect(nextTab.id);
    const container = event.currentTarget;
    requestAnimationFrame(() => {
      const button = container.querySelector<HTMLButtonElement>(`#ledger-tab-${nextTab.id}`);
      button?.focus();
    });
  };

  const activeTabLabel = TABS.find((item) => item.id === tab)?.label ?? tab;

  const showMore = () => {
    if (tab === "daily") setDailyVisible((count) => Math.min(totalCount, count + DAILY_PAGE_SIZE));
    else if (tab === "sessions") setSessionVisible((count) => Math.min(totalCount, count + SESSION_PAGE_SIZE));
  };
  const showAll = () => {
    if (tab === "daily") setDailyVisible(totalCount);
    else if (tab === "sessions") setSessionVisible(totalCount);
  };

  const remaining = Math.max(0, totalCount - shownCount);
  const nextBatch = Math.min(pageSize, remaining);

  let footerText: string;
  let noun: { one: string; many: string };
  switch (tab) {
    case "daily":
      noun = { one: "active day", many: "active days" };
      footerText = `Showing ${formatInteger(shownCount)} of ${formatInteger(totalCount)} ${noun.many}`;
      break;
    case "monthly":
      noun = { one: "month", many: "months" };
      footerText = `${formatInteger(totalCount)} ${totalCount === 1 ? noun.one : noun.many}`;
      break;
    case "models":
      noun = { one: "model", many: "models" };
      footerText = `${formatInteger(totalCount)} ${totalCount === 1 ? noun.one : noun.many}`;
      break;
    case "harnesses":
      noun = { one: "harness", many: "harnesses" };
      footerText = `${formatInteger(totalCount)} ${totalCount === 1 ? noun.one : noun.many}`;
      break;
    case "sessions":
      noun = { one: "session", many: "sessions" };
      footerText = `Showing ${formatInteger(shownCount)} of ${formatInteger(totalCount)} ${
        totalCount === 1 ? noun.one : noun.many
      }${query ? ` matching “${sessionQuery.trim()}”` : ""}`;
      break;
  }

  const footerActions =
    paginated && shownCount < totalCount ? (
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-primary" onClick={showMore}>
          Show {formatInteger(nextBatch)} more
        </button>
        <button type="button" className="btn" onClick={showAll}>
          Show all
        </button>
      </div>
    ) : null;

  const emptyMessage =
    tab === "sessions" && query ? (
      <>
        No sessions match “{sessionQuery.trim()}”.{" "}
        <button type="button" className="btn ml-1 align-middle" onClick={() => setSessionQuery("")}>
          Clear search
        </button>
      </>
    ) : focus && tab === "daily" ? (
      "No activity on this date for the current harness and range."
    ) : (
      "No rows to show for this selection."
    );

  return (
    <section className="mt-10" aria-labelledby="ledger-heading">
      <div className="section-head">
        <h2 id="ledger-heading" className="section-title">
          <span className="section-kicker">03</span>
          Ledger
        </h2>
        <span className="font-mono text-[10px] text-[var(--muted)]">
          {view.filter === "all" ? "All harnesses" : `${HARNESS_LABELS[view.filter]} only`} · {view.rangeLabel}
        </span>
      </div>

      <div className="mt-4 flex flex-wrap items-end justify-between gap-x-4 gap-y-3 border-b border-[var(--border)]">
        <div role="tablist" aria-label="Ledger tables" className="flex min-w-0 flex-wrap gap-0.5" onKeyDown={handleTabListKeyDown}>
          {TABS.map((item) => (
            <button
              key={item.id}
              id={`ledger-tab-${item.id}`}
              type="button"
              role="tab"
              className="ledger-tab"
              aria-selected={tab === item.id}
              aria-controls={`ledger-panel-${item.id}`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => handleTabSelect(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === "sessions" ? (
          <div className="w-full pb-2.5 sm:w-[300px] sm:max-w-full">
            <label className="sr-only" htmlFor="session-search">
              Search sessions by session id, model, or project path
            </label>
            <input
              id="session-search"
              type="search"
              className="search-input"
              value={sessionQuery}
              onChange={(event) => setSessionQuery(event.target.value)}
              placeholder="Search id, model, or project…"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        ) : null}
      </div>

      <div id={`ledger-panel-${tab}`} role="tabpanel" aria-labelledby={`ledger-tab-${tab}`} className="min-w-0">
        {focus && tab === "daily" ? (
          <div className="ledger-filter-bar">
            <span className="font-mono text-[10px] tracking-[0.04em] text-[var(--ink)] tnum">{focus.label}</span>
            <button type="button" className="btn" onClick={onClearFocus}>
              Clear date filter
            </button>
          </div>
        ) : null}

        <div
          className="ledger-scroll"
          tabIndex={0}
          role="region"
          aria-label={`${activeTabLabel} ledger table`}
        >
          <table className="ledger-table">
            <thead>
              <tr>
                {preColumns.map((column, index) => (
                  <th
                    key={column.key}
                    scope="col"
                    className={[column.align === "right" ? "th-right" : "", index === 0 ? "col-sticky" : ""]
                      .filter(Boolean)
                      .join(" ") || undefined}
                    aria-sort={ariaSort(sort, column.key)}
                  >
                    <SortHeaderButton columnKey={column.key} label={column.label} sort={sort} onSort={handleSort} />
                  </th>
                ))}
                {NUMERIC_COLUMNS.map((column) => (
                  <th key={column.key} scope="col" className="th-right" aria-sort={ariaSort(sort, column.key)}>
                    <SortHeaderButton columnKey={column.key} label={column.label} sort={sort} onSort={handleSort} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shownRows.length === 0 ? (
                <tr>
                  <td colSpan={columnCount} className="ledger-empty">
                    {emptyMessage}
                  </td>
                </tr>
              ) : (
                shownRows.map((row) => {
                  const isSession = tab === "sessions" && Boolean(row.session);
                  const expanded = isSession && expandedSessionId === row.id;
                  const detailId = `session-detail-${row.id.replace(/[^a-zA-Z0-9_-]/g, "_")}`;
                  return (
                    <FragmentRow key={row.id}>
                      <tr
                        className={isSession ? "ledger-row-clickable" : undefined}
                        data-expanded={expanded ? "true" : undefined}
                        onClick={
                          isSession
                            ? () => setExpandedSessionId((current) => (current === row.id ? null : row.id))
                            : undefined
                        }
                      >
                        {row.cells.map((cell, index) => {
                          const className = [
                            preColumns[index]?.align === "right" ? "num" : "",
                            index === 0 ? "col-sticky" : "",
                          ]
                            .filter(Boolean)
                            .join(" ");
                          if (isSession && index === 0) {
                            return (
                              <td key={preColumns[index]?.key ?? index} className={className}>
                                <button
                                  type="button"
                                  className="session-toggle"
                                  aria-expanded={expanded}
                                  aria-controls={detailId}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    setExpandedSessionId((current) => (current === row.id ? null : row.id));
                                  }}
                                >
                                  <span className="session-caret" aria-hidden="true">
                                    ▸
                                  </span>
                                  {cell}
                                </button>
                              </td>
                            );
                          }
                          return (
                            <td key={preColumns[index]?.key ?? index} className={className || undefined}>
                              {cell}
                            </td>
                          );
                        })}
                        <NumericCells totals={row.totals} />
                      </tr>
                      {expanded && row.session ? (
                        <tr className="session-detail-row" id={detailId}>
                          <td colSpan={columnCount}>
                            <div className="session-detail-sticky">
                              <SessionDetail session={row.session} />
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </FragmentRow>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        <div className="ledger-footer">
          <p className="font-mono text-[10px] tracking-[0.05em] text-[var(--muted)] tnum">{footerText}</p>
          {footerActions}
        </div>
      </div>
    </section>
  );
}

function FragmentRow({ children }: { children: ReactNode }) {
  return <>{children}</>;
}
