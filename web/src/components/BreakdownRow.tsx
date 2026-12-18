import type { TokenTotals } from "../../../src/schema.js";
import {
  COMPOSITION_SEGMENTS,
  cacheHitRate,
  type CompositionKey,
  type DerivedView,
} from "../lib/data.js";
import { HARNESS_LABELS, formatCompact, formatInteger, formatPercentShare, formatUsd } from "../lib/format.js";

const SEGMENT_COLORS: Record<CompositionKey, string> = {
  input: "var(--ink)",
  output: "var(--accent)",
  cacheWrite: "var(--cost)",
  reasoning: "var(--mix-reasoning)",
};

function percentText(ratio: number): string {
  return `${(ratio * 100).toFixed(1)}%`;
}

function TopModelsCard({ view }: { view: DerivedView }) {
  const top = view.topModels.slice(0, 6);
  const max = top.length > 0 ? top[0]!.tokens : 0;

  return (
    <article className="breakdown-card" aria-labelledby="top-models-heading">
      <div className="breakdown-card-head">
        <h3 id="top-models-heading" className="breakdown-card-title">
          Top Models
        </h3>
        <span className="font-mono text-[10px] text-[var(--muted)] tnum">
          {top.length > 0 ? `top ${top.length} by tokens` : "no tokens"}
        </span>
      </div>

      {top.length > 0 ? (
        <ol className="model-bars">
          {top.map((row, index) => {
            const width = max > 0 ? Math.max(1.5, (row.tokens / max) * 100) : 0;
            return (
              <li key={row.model} className="model-bar-row">
                <div className="model-bar-head">
                  <span className="model-rank tnum">{String(index + 1).padStart(2, "0")}</span>
                  <span className="model-name" title={`${row.model} · ${row.harnesses.map((h) => HARNESS_LABELS[h]).join(", ")}`}>
                    {row.model}
                  </span>
                  <span className="model-share tnum" title={`${formatInteger(row.tokens)} tokens`}>
                    {percentText(row.share)}
                  </span>
                  <span
                    className="model-cost tnum"
                    title={row.costUsd === null ? "Pricing unavailable" : `${formatUsd(row.costUsd)} USD`}
                  >
                    {row.costUsd === null ? "—" : formatUsd(row.costUsd)}
                  </span>
                </div>
                <div className="model-bar-track" aria-hidden="true">
                  <span className="model-bar-fill" style={{ width: `${width}%` }} />
                </div>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="note-strip">No model usage recorded for this selection.</p>
      )}
    </article>
  );
}

function TokenMixCard({ composition }: { composition: TokenTotals }) {
  const total = composition.total;
  const activeTokens = composition.input + composition.output + composition.cacheWrite + composition.reasoning;
  const cacheRead = composition.cacheRead;
  const hitRate = cacheHitRate(composition);
  const activeShare = total > 0 ? activeTokens / total : 0;
  const cacheShare = total > 0 ? cacheRead / total : 0;

  const segments = COMPOSITION_SEGMENTS.map((segment) => ({
    key: segment.key,
    label: segment.label,
    value: composition[segment.key],
    shareOfActive: activeTokens > 0 ? composition[segment.key] / activeTokens : 0,
  }));

  return (
    <article className="breakdown-card" aria-labelledby="token-mix-heading">
      <div className="breakdown-card-head">
        <h3 id="token-mix-heading" className="breakdown-card-title">
          Token Mix
        </h3>
        <span className="font-mono text-[10px] text-[var(--muted)] tnum" title={`${formatInteger(total)} tokens total`}>
          {total > 0 ? `${formatCompact(total)} total` : "no tokens"}
        </span>
      </div>

      {total > 0 ? (
        <div className="token-mix">
          <div className="token-mix-row">
            <div className="min-w-0">
              <div className="mix-label">Active tokens</div>
              <div className="mix-value tnum" title={`${formatInteger(activeTokens)} active tokens`}>
                {formatCompact(activeTokens)}
              </div>
            </div>
            <div className="mix-side tnum">{formatPercentShare(activeTokens, total)} of all</div>
          </div>

          <div
            className="mix-bar"
            role="img"
            aria-label={`Active tokens: ${segments.map((s) => `${s.label} ${percentText(s.shareOfActive)}`).join(", ")}`}
          >
            {segments.map((segment) => {
              if (segment.value <= 0) return null;
              return (
                <span
                  key={segment.key}
                  className="mix-seg"
                  style={{ flexGrow: segment.shareOfActive, flexBasis: 0, background: SEGMENT_COLORS[segment.key] }}
                  title={`${segment.label}: ${formatInteger(segment.value)} tokens (${percentText(segment.shareOfActive)} of active)`}
                />
              );
            })}
          </div>

          <div className="mix-legend">
            {segments.map((segment) => (
              <div key={segment.key} className="mix-legend-item" title={`${formatInteger(segment.value)} tokens`}>
                <span className="mix-swatch" style={{ background: SEGMENT_COLORS[segment.key] }} aria-hidden="true" />
                <span className="mix-legend-label">{segment.label}</span>
                <span className="mix-legend-pct tnum">{percentText(segment.shareOfActive)}</span>
                <span className="mix-legend-num tnum">{formatCompact(segment.value)}</span>
              </div>
            ))}
          </div>

          <div className="mix-divider" aria-hidden="true" />

          <div className="token-mix-row">
            <div className="min-w-0">
              <div className="mix-label">Cache Read</div>
              <div className="mix-value mix-value--cache tnum" title={`${formatInteger(cacheRead)} cache-read tokens`}>
                {formatCompact(cacheRead)}
              </div>
            </div>
            <div className="mix-cache-stats">
              <div className="mix-stat">
                <span className="mix-stat-label">Cache hit rate</span>
                <span className="mix-stat-value tnum">{hitRate === null ? "—" : percentText(hitRate)}</span>
              </div>
              <div className="mix-stat">
                <span className="mix-stat-label">Share of all</span>
                <span className="mix-stat-value tnum">{formatPercentShare(cacheRead, total)}</span>
              </div>
            </div>
          </div>

          <div
            className="mix-ratio"
            role="img"
            aria-label={`Cache read ${percentText(cacheShare)} versus active tokens ${percentText(activeShare)}`}
          >
            {cacheRead > 0 ? (
              <span
                className="mix-ratio-seg mix-ratio-seg--cache"
                style={{ flexGrow: cacheShare }}
                title={`Cache Read: ${formatInteger(cacheRead)} tokens (${percentText(cacheShare)})`}
              />
            ) : null}
            {activeTokens > 0 ? (
              <span
                className="mix-ratio-seg mix-ratio-seg--active"
                style={{ flexGrow: activeShare }}
                title={`Active tokens: ${formatInteger(activeTokens)} tokens (${percentText(activeShare)})`}
              />
            ) : null}
          </div>
          <div className="mix-ratio-labels">
            <span>
              <span className="mix-swatch mix-swatch--cache" aria-hidden="true" /> Cache Read {formatPercentShare(cacheRead, total)}
            </span>
            <span>
              <span className="mix-swatch mix-swatch--active" aria-hidden="true" /> Active {formatPercentShare(activeTokens, total)}
            </span>
          </div>
        </div>
      ) : (
        <p className="note-strip">No tokens recorded for this selection.</p>
      )}
    </article>
  );
}

export function BreakdownRow({ view, composition }: { view: DerivedView; composition: TokenTotals }) {
  return (
    <section className="mt-10" aria-labelledby="breakdown-heading">
      <div className="section-head">
        <h2 id="breakdown-heading" className="section-title">
          <span className="section-kicker">02</span>
          Breakdown
        </h2>
        <span className="font-mono text-[10px] text-[var(--muted)] tnum">
          {view.filter === "all" ? "All harnesses" : `${HARNESS_LABELS[view.filter]} only`} · {view.rangeLabel}
        </span>
      </div>

      <div className="breakdown-grid mt-6">
        <TopModelsCard view={view} />
        <TokenMixCard composition={composition} />
      </div>
    </section>
  );
}
