export function LoadingSkeleton() {
  return (
    <div role="status" aria-live="polite" aria-busy="true">
      <span className="sr-only">Loading usage report…</span>
      <div aria-hidden="true">
        <div className="kpi-grid mt-6">
          {Array.from({ length: 6 }, (_, index) => (
            <div key={index} className="kpi-cell">
              <div className="skeleton h-2.5 w-20" />
              <div className="skeleton mt-4 h-8 w-28" />
              <div className="skeleton mt-3 h-2.5 w-16 opacity-60" />
            </div>
          ))}
        </div>

        <div className="mt-10">
          <div className="flex items-end justify-between gap-4 border-b border-[var(--border)] pb-3">
            <div className="skeleton h-6 w-36" />
            <div className="skeleton h-7 w-56" />
          </div>
          <div className="mt-6 grid gap-6 md:grid-cols-[minmax(0,auto)_minmax(0,1fr)] md:gap-6 lg:gap-8">
            <div className="min-w-0 overflow-hidden">
              <div className="heat-grid">
                {Array.from({ length: 15 * 7 }, (_, index) => (
                  <span
                    key={index}
                    className="skeleton"
                    style={{ width: 20, height: 20, opacity: 0.22 + ((index * 3) % 5) * 0.13 }}
                  />
                ))}
              </div>
              <div className="skeleton-soft mt-4 h-2.5 w-36" />
            </div>
            <div className="border-t border-[var(--border)] pt-5 md:border-l md:border-t-0 md:border-l-[var(--border)] md:pl-6 md:pt-0 lg:pl-8">
              <div className="skeleton h-2.5 w-28" />
              <div className="mt-5 grid grid-cols-2 gap-x-6 gap-y-5">
                {Array.from({ length: 4 }, (_, index) => (
                  <div key={index}>
                    <div className="skeleton h-2.5 w-20" />
                    <div className="skeleton mt-2 h-5 w-24" />
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>

        <div className="mt-10">
          <div className="border-b border-[var(--border)] pb-3">
            <div className="skeleton h-6 w-48" />
          </div>
          <div className="skeleton mt-6 h-[13px] w-full" />
          <div className="mt-4 flex flex-wrap gap-6">
            {Array.from({ length: 5 }, (_, index) => (
              <div key={index} className="skeleton h-2.5 w-28" />
            ))}
          </div>
        </div>

        <div className="mt-10">
          <div className="border-b border-[var(--border)] pb-3">
            <div className="skeleton h-6 w-28" />
          </div>
          <div className="mt-4 flex gap-3">
            {Array.from({ length: 5 }, (_, index) => (
              <div key={index} className="skeleton h-4 w-16" />
            ))}
          </div>
          <div className="mt-4 border border-[var(--border)]">
            {Array.from({ length: 7 }, (_, index) => (
              <div
                key={index}
                className="flex items-center gap-4 border-b border-[var(--border)] px-3 py-3 last:border-b-0"
              >
                <div className="skeleton h-2.5 w-24" />
                <div className="skeleton-soft ml-auto h-2.5 w-16" />
                <div className="skeleton-soft h-2.5 w-16" />
                <div className="skeleton-soft h-2.5 w-16" />
                <div className="skeleton-soft hidden h-2.5 w-16 sm:block" />
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function ErrorBanner({
  message,
  onRetry,
  busy,
}: {
  message: string;
  onRetry: () => void;
  busy: boolean;
}) {
  return (
    <div className="error-banner" role="alert">
      <div className="min-w-0">
        <h2 className="font-sans text-[20px] font-semibold leading-tight tracking-[-0.02em] text-[var(--ink)]">
          Could not load the usage report
        </h2>
        <p className="mt-1.5 break-words font-mono text-[11px] leading-relaxed text-[var(--muted)]">{message}</p>
      </div>
      <button type="button" className="btn btn-primary" onClick={onRetry} disabled={busy}>
        {busy ? "Retrying…" : "Retry"}
      </button>
    </div>
  );
}

export function EmptyState({ onRefresh, refreshing }: { onRefresh: () => void; refreshing: boolean }) {
  return (
    <section
      className="mt-8 border-y border-[var(--border)] py-14 md:py-20"
      aria-labelledby="empty-heading"
    >
      <p className="mono-label">Your ledger is empty</p>
      <h2
        id="empty-heading"
        className="mt-3 max-w-[22ch] font-sans text-[clamp(32px,4.6vw,52px)] font-semibold leading-[1.02] tracking-[-0.03em] text-[var(--ink)]"
      >
        No usage recorded yet.
      </h2>
      <p className="mt-4 max-w-[62ch] text-[14px] leading-relaxed text-[var(--muted)]">
        tokledger reads local logs from Claude Code, Codex, OpenCode, Gemini CLI, Copilot CLI, Cline and Roo Code. Run an
        agent session on this machine, then scan again — your logs never leave your computer.
      </p>
      <button type="button" className="btn btn-primary mt-6" onClick={onRefresh} disabled={refreshing}>
        {refreshing ? "Scanning…" : "Scan local logs"}
      </button>
    </section>
  );
}
