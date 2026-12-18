export type HarnessId =
  | "claude-code"
  | "codex"
  | "opencode"
  | "gemini-cli"
  | "copilot-cli"
  | "cline"
  | "roo-code"
  | "kilo-code"
  | "qwen-cli"
  | "pi"
  | "antigravity"
  | "cursor"
  | "windsurf";

export type HarnessStatus = {
  harness: HarnessId;
  label: string;
  status: "active" | "empty" | "not-found" | "unsupported" | "error";
  eventCount: number;
  sessionCount: number;
  note?: string;
};

export type UsageEvent = {
  id: string;
  harness: HarnessId;
  sessionId: string;
  timestamp: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  projectPath?: string;
};

export type TokenTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  costUsd: number | null;
  cacheSavingsUsd: number | null;
};

export type DailyBucket = {
  date: string;
  totals: TokenTotals;
  byHarness: Partial<Record<HarnessId, TokenTotals>>;
};

export type ModelBucket = {
  model: string;
  harness: HarnessId;
  totals: TokenTotals;
  eventCount: number;
};

export type ModelDailyBucket = {
  date: string;
  model: string;
  harness: HarnessId;
  totals: TokenTotals;
  eventCount: number;
};

export type HarnessBucket = {
  harness: HarnessId;
  totals: TokenTotals;
  sessionCount: number;
  eventCount: number;
};

export type SessionSummary = {
  sessionId: string;
  harness: HarnessId;
  model: string;
  startedAt: string;
  endedAt: string;
  projectPath?: string;
  totals: TokenTotals;
};

export type UsageReport = {
  generatedAt: string;
  pricingUpdatedAt: string | null;
  kpis: {
    lifetimeTokens: number;
    peakDayTokens: number;
    peakDayDate: string | null;
    longestStreakDays: number;
    currentStreakDays: number;
    totalCostUsd: number | null;
    cacheSavingsUsd: number | null;
  };
  daily: DailyBucket[];
  monthly: DailyBucket[];
  byModel: ModelBucket[];
  modelDaily: ModelDailyBucket[];
  byHarness: HarnessBucket[];
  sessions: SessionSummary[];
  warnings: string[];
  harnessStatuses: HarnessStatus[];
};
