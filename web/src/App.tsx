import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { HarnessId, UsageReport } from "../../src/schema.js";
import { ActivitySection } from "./components/ActivitySection.js";
import { BreakdownRow } from "./components/BreakdownRow.js";
import { KpiStrip } from "./components/KpiStrip.js";
import { Ledger, type LedgerFocus } from "./components/Ledger.js";
import { Masthead } from "./components/Masthead.js";
import { ShareCard } from "./components/ShareCard.js";
import { EmptyState, ErrorBanner, LoadingSkeleton } from "./components/States.js";
import { WarningsFooter } from "./components/WarningsFooter.js";
import { deriveView, type HarnessFilter, type TimeRange } from "./lib/data.js";
import { useTheme } from "./lib/theme.js";

function isUsageReport(value: unknown): value is UsageReport {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<UsageReport>;
  return (
    typeof candidate.generatedAt === "string" &&
    Array.isArray(candidate.daily) &&
    Array.isArray(candidate.monthly) &&
    Array.isArray(candidate.byModel) &&
    Array.isArray(candidate.modelDaily) &&
    Array.isArray(candidate.byHarness) &&
    Array.isArray(candidate.sessions) &&
    Array.isArray(candidate.warnings) &&
    Array.isArray(candidate.harnessStatuses) &&
    typeof candidate.kpis === "object" &&
    candidate.kpis !== null
  );
}

async function fetchReport(refresh: boolean, signal?: AbortSignal): Promise<UsageReport> {
  let response: Response;
  try {
    response = await fetch(refresh ? "/api/usage?refresh=1" : "/api/usage", {
      headers: { Accept: "application/json" },
      signal,
      cache: "no-store",
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    const detail = error instanceof Error ? error.message : "network error";
    throw new Error(`Could not reach the local tokledger server (${detail}).`);
  }

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    let detail = text.trim().slice(0, 300);
    try {
      const parsed = JSON.parse(text) as { error?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) detail = parsed.error.trim();
    } catch {
      // Not JSON; keep the plain response text.
    }
    throw new Error(`Server responded ${response.status}${detail ? `: ${detail}` : "."}`);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error("Server returned a response that was not valid JSON.");
  }

  if (!isUsageReport(payload)) {
    throw new Error("Server returned an unexpected report shape.");
  }
  return payload;
}

function isHarnessPresent(report: UsageReport, filter: HarnessFilter): boolean {
  if (filter === "all") return true;
  return report.byHarness.some((bucket) => bucket.harness === (filter as HarnessId) && bucket.totals.total > 0);
}

function isEmptyReport(report: UsageReport): boolean {
  return report.sessions.length === 0 && report.kpis.lifetimeTokens <= 0;
}

export function App() {
  const { theme, setTheme } = useTheme();
  const [report, setReport] = useState<UsageReport | null>(null);
  const [filter, setFilter] = useState<HarnessFilter>("all");
  const [range, setRange] = useState<TimeRange>("all");
  const [ledgerFocus, setLedgerFocus] = useState<LedgerFocus | null>(null);
  const [shareOpen, setShareOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reportRef = useRef<UsageReport | null>(null);
  const requestIdRef = useRef(0);
  const focusIdRef = useRef(0);

  useEffect(() => {
    reportRef.current = report;
  }, [report]);

  const load = useCallback(async (refresh: boolean, signal?: AbortSignal) => {
    const requestId = ++requestIdRef.current;
    if (refresh) setRefreshing(true);
    else setLoading(true);
    try {
      const next = await fetchReport(refresh, signal);
      if (requestId !== requestIdRef.current) return;
      setReport(next);
      setError(null);
    } catch (caught) {
      if (caught instanceof DOMException && caught.name === "AbortError") return;
      if (requestId !== requestIdRef.current) return;
      const message = caught instanceof Error ? caught.message : "Unexpected error while loading the report.";
      setError(message);
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => {
      controller.abort();
      requestIdRef.current++;
    };
  }, [load]);

  // If a refresh drops the selected harness (e.g. its logs were cleared), fall back to All.
  useEffect(() => {
    if (report && filter !== "all" && !isHarnessPresent(report, filter)) {
      setFilter("all");
    }
  }, [report, filter]);

  const view = useMemo(() => (report ? deriveView(report, filter, range) : null), [report, filter, range]);

  const handleRefresh = useCallback(() => {
    void load(true);
  }, [load]);

  const handleRetry = useCallback(() => {
    void load(reportRef.current !== null);
  }, [load]);

  const handleFilterChange = useCallback((next: HarnessFilter) => {
    setFilter(next);
    setLedgerFocus(null);
  }, []);

  const handleRangeChange = useCallback((next: TimeRange) => {
    setRange(next);
    setLedgerFocus(null);
  }, []);

  const handleThemeChange = useCallback(
    (next: typeof theme) => {
      setTheme(next);
    },
    [setTheme],
  );

  const handleFocusLedger = useCallback((focus: { start: string; end: string; label: string }) => {
    focusIdRef.current += 1;
    setLedgerFocus({ ...focus, id: focusIdRef.current });
  }, []);

  const handleClearFocus = useCallback(() => setLedgerFocus(null), []);
  const handleOpenShare = useCallback(() => setShareOpen(true), []);
  const handleCloseShare = useCallback(() => setShareOpen(false), []);

  const hasReport = report !== null;
  const isEmpty = report !== null && isEmptyReport(report);
  const busy = loading || refreshing;
  const canShare = report !== null && view !== null && !isEmpty;

  return (
    <div className="min-h-screen bg-[var(--ground)] text-[var(--ink)]">
      <Masthead
        report={report}
        filter={filter}
        range={range}
        presentHarnesses={view?.presentHarnesses ?? []}
        allTokens={report?.kpis.lifetimeTokens ?? 0}
        loading={loading}
        refreshing={refreshing}
        theme={theme}
        onThemeChange={handleThemeChange}
        onFilterChange={handleFilterChange}
        onRangeChange={handleRangeChange}
        onRefresh={handleRefresh}
        onShareCard={handleOpenShare}
        canShare={canShare}
      />

      <main>
        {error ? (
          <div className="page-pad pt-6">
            <ErrorBanner message={error} onRetry={handleRetry} busy={busy} />
          </div>
        ) : null}

        {!hasReport && loading ? (
          <div className="page-pad">
            <LoadingSkeleton />
          </div>
        ) : null}

        {hasReport && report && view ? (
          isEmpty ? (
            <div className="page-pad pb-12">
              <EmptyState onRefresh={handleRefresh} refreshing={refreshing} />
              <WarningsFooter warnings={report.warnings} />
            </div>
          ) : (
            <>
              <KpiStrip view={view} />
              <div className="page-pad pb-12">
                <ActivitySection view={view} onFocusLedger={handleFocusLedger} />
                <BreakdownRow view={view} composition={view.composition} />
                <Ledger view={view} focus={ledgerFocus} onClearFocus={handleClearFocus} />
                <WarningsFooter warnings={report.warnings} />
              </div>
            </>
          )
        ) : null}
      </main>

      {shareOpen && report && view && !isEmpty ? (
        <ShareCard view={view} theme={theme} onClose={handleCloseShare} />
      ) : null}
    </div>
  );
}
