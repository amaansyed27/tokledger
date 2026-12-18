import { useCallback, useEffect, useRef, useState } from "react";
import { HARNESS_LABELS, formatCompact, formatDateRange, formatInteger, formatPercentShare, formatUsd, localDateKey, parseDateKey } from "../lib/format.js";
import type { DerivedView } from "../lib/data.js";
import type { Theme } from "../lib/theme.js";

const CARD_WIDTH = 1200;
const CARD_HEIGHT = 630;
const SANS = '"Plus Jakarta Sans", "Segoe UI", system-ui, sans-serif';
const MONO = '"JetBrains Mono", Consolas, ui-monospace, monospace';

type Palette = {
  ground: string;
  surface: string;
  border: string;
  ink: string;
  muted: string;
  accent: string;
  heat: [string, string, string, string, string];
};

function readPalette(): Palette {
  const styles = getComputedStyle(document.documentElement);
  const read = (name: string, fallback: string): string => styles.getPropertyValue(name).trim() || fallback;
  return {
    ground: read("--ground", "#faf8f5"),
    surface: read("--surface", "#f2eee8"),
    border: read("--border", "#e2ddd5"),
    ink: read("--ink", "#141413"),
    muted: read("--muted", "#6b6862"),
    accent: read("--accent", "#1d4ed8"),
    heat: [
      read("--heat-0", "#ece8e1"),
      read("--heat-1", "#dce6fa"),
      read("--heat-2", "#a9c1f3"),
      read("--heat-3", "#5a86e6"),
      read("--heat-4", "#1d4ed8"),
    ],
  };
}

function heatLevel(value: number, max: number): number {
  if (!(value > 0) || !(max > 0)) return 0;
  return Math.min(4, Math.max(1, Math.ceil((value / max) * 4)));
}

function fitText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (ctx.measureText(`${text.slice(0, mid)}…`).width <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return low > 0 ? `${text.slice(0, low).trimEnd()}…` : "…";
}

function drawFitted(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  align: "left" | "right" | "center" = "left",
): void {
  ctx.textAlign = align;
  ctx.fillText(fitText(ctx, text, maxWidth), x, y);
}

function drawValue(
  ctx: CanvasRenderingContext2D,
  text: string,
  x: number,
  y: number,
  maxWidth: number,
  options: { weight: number; size: number; minSize: number; color: string; align?: "left" | "right"; family?: string },
): void {
  const family = options.family ?? SANS;
  let size = options.size;
  do {
    ctx.font = `${options.weight} ${size}px ${family}`;
    if (ctx.measureText(text).width <= maxWidth || size <= options.minSize) break;
    size -= 1;
  } while (size > options.minSize);
  ctx.fillStyle = options.color;
  drawFitted(ctx, text, x, y, maxWidth, options.align ?? "left");
}

function drawCard(canvas: HTMLCanvasElement, view: DerivedView, theme: Theme): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const palette = readPalette();
  const { kpis, composition, days, activeRange, windowStart, windowEnd, filter, range, rangeLabel } = view;
  const padding = 56;
  const right = CARD_WIDTH - padding;
  const filterLabel = filter === "all" ? "All harnesses" : (HARNESS_LABELS[filter] ?? filter);
  const dateLabel = formatDateRange(activeRange.start ?? windowStart, activeRange.end ?? windowEnd);

  ctx.clearRect(0, 0, CARD_WIDTH, CARD_HEIGHT);
  ctx.fillStyle = palette.ground;
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT);

  // Outer hairline frame, like a printed ledger card.
  ctx.strokeStyle = palette.border;
  ctx.lineWidth = 1;
  ctx.strokeRect(0.5, 0.5, CARD_WIDTH - 1, CARD_HEIGHT - 1);

  // Header: accent tick + wordmark, meta right-aligned.
  ctx.fillStyle = palette.accent;
  ctx.fillRect(padding, 44, 22, 3);

  ctx.fillStyle = palette.ink;
  ctx.font = `700 42px ${SANS}`;
  ctx.textAlign = "left";
  ctx.textBaseline = "alphabetic";
  ctx.fillText("tokledger", padding, 102);

  ctx.fillStyle = palette.muted;
  ctx.font = `500 11.5px ${MONO}`;
  ctx.fillText("LOCAL TOKEN & API COST LEDGER", padding + 1, 126);

  ctx.fillStyle = palette.ink;
  ctx.font = `500 15px ${MONO}`;
  drawFitted(ctx, dateLabel, right, 86, 560, "right");
  ctx.fillStyle = palette.muted;
  ctx.font = `400 11.5px ${MONO}`;
  drawFitted(ctx, `${filterLabel} · ${rangeLabel}`.toUpperCase(), right, 110, 560, "right");

  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(padding, 148);
  ctx.lineTo(right, 148);
  ctx.stroke();

  // Hero: tokens for the selected view.
  const tokensLabel = range === "all" ? "Lifetime Tokens" : "Period Tokens";
  ctx.fillStyle = palette.muted;
  ctx.font = `500 11.5px ${MONO}`;
  ctx.textAlign = "left";
  ctx.fillText(tokensLabel.toUpperCase(), padding, 190);

  drawValue(ctx, formatCompact(kpis.lifetimeTokens), padding, 270, 570, {
    weight: 700,
    size: 78,
    minSize: 44,
    color: palette.ink,
  });

  ctx.fillStyle = palette.muted;
  ctx.font = `400 13px ${MONO}`;
  drawFitted(
    ctx,
    `${formatInteger(kpis.lifetimeTokens)} tokens · ${formatInteger(view.activeDayCount)} active ${view.activeDayCount === 1 ? "day" : "days"}`,
    padding,
    298,
    580,
  );

  // Stats: cost, cache savings, streak (current / longest).
  const statGap = 20;
  const statsX = 660;
  const statWidth = (right - statsX - statGap * 2) / 3;
  const stats: { label: string; value: string; sub: string }[] = [
    {
      label: "Est. API Cost",
      value: formatUsd(kpis.totalCostUsd),
      sub: kpis.totalCostUsd === null ? "unpriced" : "at API list rates",
    },
    {
      label: "Cache Savings",
      value: formatUsd(kpis.cacheSavingsUsd),
      sub: kpis.cacheSavingsUsd === null ? "no cache data" : "from prompt caching",
    },
    {
      label: "Streak",
      value: `${kpis.currentStreakDays} / ${kpis.longestStreakDays}`,
      sub: "current / longest days",
    },
  ];
  stats.forEach((stat, index) => {
    const x = statsX + index * (statWidth + statGap);
    ctx.fillStyle = palette.muted;
    ctx.font = `500 10.5px ${MONO}`;
    ctx.textAlign = "left";
    ctx.fillText(stat.label.toUpperCase(), x, 190);
    drawValue(ctx, stat.value, x, 232, statWidth, {
      weight: 600,
      size: 27,
      minSize: 16,
      color: palette.ink,
    });
    ctx.fillStyle = palette.muted;
    ctx.font = `400 10.5px ${MONO}`;
    drawFitted(ctx, stat.sub, x, 254, statWidth);
  });

  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(padding, 322);
  ctx.lineTo(right, 322);
  ctx.stroke();

  // Mini activity heatmap: up to the last 26 weeks in view, right-aligned to the latest day.
  const maxHeatDays = 26 * 7;
  const heatCount = Math.min(days.length, maxHeatDays);
  const slice = heatCount > 0 ? days.slice(days.length - heatCount) : [];
  let maxHeat = 0;
  for (const day of slice) {
    const tokens = day.totals?.total ?? 0;
    if (tokens > maxHeat) maxHeat = tokens;
  }
  const startOffset = slice.length > 0 ? (parseDateKey(slice[0]!.date).getDay() + 6) % 7 : 0;
  const heatWeeks = slice.length > 0 ? Math.ceil((startOffset + slice.length) / 7) : 0;
  const cell = 13;
  const step = 16;
  const heatX = padding;
  const heatY = 362;

  ctx.fillStyle = palette.muted;
  ctx.font = `500 10.5px ${MONO}`;
  ctx.textAlign = "left";
  const heatLabel =
    days.length <= maxHeatDays ? `Daily Activity · ${rangeLabel}` : "Daily Activity · Last 26 Weeks";
  ctx.fillText(heatLabel.toUpperCase(), heatX, 350);

  for (let index = 0; index < heatWeeks * 7; index++) {
    const dayIndex = index - startOffset;
    if (dayIndex < 0 || dayIndex >= slice.length) continue;
    const day = slice[dayIndex]!;
    const tokens = day.totals?.total ?? 0;
    const level = heatLevel(tokens, maxHeat);
    const week = Math.floor(index / 7);
    const weekday = index % 7;
    ctx.fillStyle = palette.heat[level]!;
    ctx.fillRect(heatX + week * step, heatY + weekday * step, cell, cell);
  }

  // Heat legend under the grid.
  const legendY = 500;
  ctx.fillStyle = palette.muted;
  ctx.font = `400 9.5px ${MONO}`;
  ctx.textAlign = "left";
  ctx.fillText("LESS", heatX, legendY);
  const legendStart = heatX + 36;
  for (let level = 0; level < 5; level++) {
    ctx.fillStyle = palette.heat[level]!;
    ctx.fillRect(legendStart + level * step, legendY - 10, 11, 11);
  }
  ctx.fillStyle = palette.muted;
  ctx.fillText("MORE", legendStart + 5 * step + 6, legendY);

  // Top 3 models and harnesses.
  const topModels = view.topModels.slice(0, 3);
  const topHarnesses = [...view.harnesses]
    .sort((a, b) => b.totals.total - a.totals.total || a.harness.localeCompare(b.harness))
    .slice(0, 3);
  const totalTokens = composition.total;

  const drawTopList = (
    heading: string,
    x: number,
    maxWidth: number,
    items: { name: string; tokens: number }[],
  ) => {
    ctx.fillStyle = palette.muted;
    ctx.font = `500 10.5px ${MONO}`;
    ctx.textAlign = "left";
    ctx.fillText(heading.toUpperCase(), x, 350);
    if (items.length === 0) {
      ctx.font = `400 12px ${SANS}`;
      ctx.fillStyle = palette.muted;
      ctx.fillText("No usage in this view", x, 384);
      return;
    }
    items.forEach((item, index) => {
      const y = 382 + index * 54;
      ctx.fillStyle = palette.muted;
      ctx.font = `400 10px ${MONO}`;
      ctx.textAlign = "left";
      ctx.fillText(`0${index + 1}`, x, y);

      ctx.fillStyle = palette.ink;
      ctx.font = `500 14px ${SANS}`;
      drawFitted(ctx, item.name, x + 26, y, maxWidth - 26);

      ctx.fillStyle = palette.muted;
      ctx.font = `400 11px ${MONO}`;
      drawFitted(ctx, `${formatCompact(item.tokens)} · ${formatPercentShare(item.tokens, totalTokens)}`, x + 26, y + 19, maxWidth - 26);
    });
  };

  drawTopList(
    "Top Models",
    560,
    280,
    topModels.map((model) => ({ name: model.model, tokens: model.tokens })),
  );
  drawTopList(
    "Top Harnesses",
    888,
    256,
    topHarnesses.map((bucket) => ({
      name: HARNESS_LABELS[bucket.harness] ?? bucket.harness,
      tokens: bucket.totals.total,
    })),
  );

  // Footer.
  ctx.strokeStyle = palette.border;
  ctx.beginPath();
  ctx.moveTo(padding, 574);
  ctx.lineTo(right, 574);
  ctx.stroke();
  ctx.fillStyle = palette.muted;
  ctx.font = `400 10px ${MONO}`;
  ctx.textAlign = "left";
  ctx.fillText("100% LOCAL · LOGS NEVER LEAVE THIS MACHINE", padding, 600);
  ctx.textAlign = "right";
  ctx.fillText(`npx tokledger · ${theme === "obsidian" ? "Obsidian" : "Paper"}`.toUpperCase(), right, 600);
}

function canvasToBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

export function ShareCard({ view, theme, onClose }: { view: DerivedView; theme: Theme; onClose: () => void }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<string>("");

  useEffect(() => {
    let cancelled = false;
    const draw = () => {
      if (cancelled || !canvasRef.current) return;
      drawCard(canvasRef.current, view, theme);
    };
    draw();
    if (typeof document !== "undefined" && document.fonts?.ready) {
      void document.fonts.ready.then(draw).catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [view, theme]);

  useEffect(() => {
    setStatus("");
  }, [view, theme]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialogRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = previousOverflow;
    };
  }, [onClose]);

  const handleDownload = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const blob = await canvasToBlob(canvas);
    if (!blob) {
      setStatus("Could not render the PNG — try again.");
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `tokledger-card-${localDateKey()}.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus("PNG downloaded.");
  }, []);

  const handleCopy = useCallback(async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const blob = await canvasToBlob(canvas);
    if (!blob) {
      setStatus("Could not render the PNG — try again.");
      return;
    }
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
      setStatus("Clipboard images aren't supported in this browser — use Download PNG instead.");
      return;
    }
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      setStatus("Image copied to clipboard.");
    } catch {
      setStatus("Clipboard permission was blocked — use Download PNG instead.");
    }
  }, []);

  return (
    <div
      className="share-overlay"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="share-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-card-title"
        tabIndex={-1}
      >
        <div className="share-head">
          <div className="min-w-0">
            <h2 id="share-card-title" className="share-title">
              Share Card
            </h2>
            <p className="share-sub">
              1200 × 630 PNG · {theme === "obsidian" ? "Obsidian" : "Paper"} ·{" "}
              {view.filter === "all" ? "All harnesses" : (HARNESS_LABELS[view.filter] ?? view.filter)} ·{" "}
              {view.rangeLabel}
            </p>
          </div>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>

        <div className="share-preview">
          <canvas
            ref={canvasRef}
            width={CARD_WIDTH}
            height={CARD_HEIGHT}
            aria-label="Share card preview"
          />
        </div>

        <div className="share-actions">
          <button type="button" className="btn btn-primary" onClick={() => void handleDownload()}>
            Download PNG
          </button>
          <button type="button" className="btn" onClick={() => void handleCopy()}>
            Copy Image
          </button>
          <span className="share-status" role="status" aria-live="polite">
            {status}
          </span>
        </div>
      </div>
    </div>
  );
}
