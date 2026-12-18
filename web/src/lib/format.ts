import type { HarnessId } from "../../../src/schema.js";

export const HARNESS_LABELS: Record<HarnessId, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  "gemini-cli": "Gemini CLI",
  "copilot-cli": "Copilot CLI",
  cline: "Cline",
  "roo-code": "Roo Code",
  "kilo-code": "Kilo Code",
  "qwen-cli": "Qwen Code",
  pi: "Pi",
  antigravity: "Antigravity",
  cursor: "Cursor",
  windsurf: "Windsurf",
};

/** Display order for the harness filter bar. Only harnesses present in the report are shown. */
export const HARNESS_ORDER: HarnessId[] = [
  "codex",
  "claude-code",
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

const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });
const integerNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const usd2 = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const usdCompact = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  notation: "compact",
  maximumFractionDigits: 1,
});

const DAY_MS = 86_400_000;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** Local calendar date key YYYY-MM-DD, matching the aggregator's daily bucket keys. */
export function localDateKey(date: Date = new Date()): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/** Parse a YYYY-MM-DD key as a local calendar date (never UTC, so it cannot shift a day). */
export function parseDateKey(dateKey: string): Date {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(year ?? 1970, (month ?? 1) - 1, day ?? 1);
}

/** Days since the Unix epoch for a YYYY-MM-DD key; UTC keeps DST out of streak math. */
export function dayNumber(dateKey: string): number {
  const [year, month, day] = dateKey.split("-").map(Number);
  return Date.UTC(year ?? 1970, (month ?? 1) - 1, day ?? 1) / DAY_MS;
}

export function formatCompact(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return compactNumber.format(value);
}

export function formatInteger(value: number): string {
  if (!Number.isFinite(value)) return "—";
  return integerNumber.format(Math.round(value));
}

/**
 * Format a USD amount. Returns "—" for null (unpriced). Small non-zero amounts keep extra
 * decimals so a paid call is never misprinted as $0.00; exact zero (free) prints $0.00.
 */
export function formatUsd(value: number | null, options: { compact?: boolean } = {}): string {
  if (value === null || !Number.isFinite(value)) return "—";
  if (options.compact) return usdCompact.format(value);
  if (value === 0) return "$0.00";
  const absolute = Math.abs(value);
  if (absolute >= 1) return usd2.format(value);
  const digits = absolute >= 0.01 ? 4 : 6;
  const formatted = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  }).format(value);
  // A real non-zero cost must never be misprinted as $0.00.
  if (formatted === "$0.00" || formatted === "-$0.00") return "<$0.000001";
  return formatted;
}

/** Axis labels: integers for tokens, compact dollars for cost. */
export function formatAxisValue(value: number, metric: "tokens" | "cost"): string {
  if (metric === "tokens") return value === 0 ? "0" : formatCompact(value);
  return value === 0 ? "$0" : formatUsd(value, { compact: true });
}

export function formatPercentShare(part: number, total: number): string {
  if (total <= 0 || part <= 0) return "0%";
  const percent = (part / total) * 100;
  if (percent < 0.1) return `${percent.toFixed(2)}%`;
  return `${percent.toFixed(1)}%`;
}

export function formatDateTime(iso: string | null): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function formatDateKey(dateKey: string): string {
  const date = parseDateKey(dateKey);
  if (!Number.isFinite(date.getTime())) return dateKey;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric" }).format(date);
}

export function formatDateKeyWeekday(dateKey: string): string {
  const date = parseDateKey(dateKey);
  if (!Number.isFinite(date.getTime())) return dateKey;
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

export function formatMonthKey(monthKey: string): string {
  const [year, month] = monthKey.split("-").map(Number);
  const date = new Date(year ?? 1970, (month ?? 1) - 1, 1);
  if (!Number.isFinite(date.getTime())) return monthKey;
  return new Intl.DateTimeFormat("en-GB", { month: "short", year: "numeric" }).format(date);
}

export function formatShortMonth(dateKey: string): string {
  const date = parseDateKey(dateKey);
  if (!Number.isFinite(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { month: "short" }).format(date);
}

export function formatDayMonth(dateKey: string): string {
  const date = parseDateKey(dateKey);
  if (!Number.isFinite(date.getTime())) return dateKey;
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(date);
}

/** Compact local timestamp for dense ledger cells: YYYY-MM-DD HH:mm. */
export function formatTableTimestamp(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** Human date span for the sessions KPI: "27 Aug – 17 Dec 2026" when years match. */
export function formatDateRange(startKey: string | null, endKey: string | null): string {
  if (!startKey || !endKey) return "—";
  if (startKey === endKey) return formatDateKey(startKey);
  if (startKey.slice(0, 4) === endKey.slice(0, 4)) {
    return `${formatDayMonth(startKey)} – ${formatDateKey(endKey)}`;
  }
  return `${formatDateKey(startKey)} – ${formatDateKey(endKey)}`;
}

export function formatWeekRange(startKey: string, endKey: string): string {
  if (startKey.slice(0, 7) === endKey.slice(0, 7)) {
    return `${parseDateKey(startKey).getDate()}–${formatDateKey(endKey)}`;
  }
  return `${formatDayMonth(startKey)} – ${formatDateKey(endKey)}`;
}

export function formatDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "—";
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${pad2(seconds)}s`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return `${hours}h ${pad2(remMinutes)}m`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return `${days}d ${remHours}h`;
}
