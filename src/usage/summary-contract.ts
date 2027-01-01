import type { ClassifierStageFilter } from "./classifier-stage";
import type { UsageAppSummary } from "./app-breakdown";
import { createReportingCalendar, type ReportingCalendar } from "./reporting-calendar";
import type { UsageSourceFilter } from "./source-filter";
import type { UsageTimeWindow } from "./time-range";
import type { CacheTelemetryProvenance, PersistedUsageEntry, UsageStatus } from "./log";

/** Canonical range members shared by cache warm-up, invalidation, and summary APIs. */
export const USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export type UsageRange = typeof USAGE_RANGES[number];
export const USAGE_SURFACES = ["all", "codex", "claude", "grok"] as const;
export type UsageSurface = typeof USAGE_SURFACES[number];
/** Maximum number of calendar buckets returned by the all-history chart. */
export const MAX_USAGE_DAY_BUCKETS = 366;
export const DAY_MS = 86_400_000;
export const MAX_USAGE_MODEL_BREAKDOWN_ROWS = 256;
/** Bumped when cached aggregates cannot reconstruct accumulator output (`saved-totals.ts`). */
export const USAGE_SUMMARY_SHAPE_VERSION = 3;
export const LEGACY_AMBIGUOUS_ACCOUNT_LABEL = "legacy-ambiguous";

export const REQUEST_REPORTED = 1 << 0;
export const REQUEST_ESTIMATED = 1 << 1;
export const REQUEST_UNREPORTED = 1 << 2;
export const REQUEST_UNSUPPORTED = 1 << 3;
export const REQUEST_PRICED = 1 << 4;
export const REQUEST_UNPRICED = 1 << 5;
export const REQUEST_MEASURED = 1 << 6;
export const REQUEST_STATUS_MASK = REQUEST_REPORTED | REQUEST_ESTIMATED | REQUEST_UNREPORTED | REQUEST_UNSUPPORTED;

// Retained-size estimates intentionally favor over-counting so memory-budget checks stay O(1).
export const ESTIMATED_ACCUMULATOR_BASE_BYTES = 2_048;
export const ESTIMATED_PARTITION_BYTES = 1_024;
export const ESTIMATED_BREAKDOWN_BYTES = 1_024;
export const ESTIMATED_EXACT_REQUEST_ID_BYTES = 1_024;
export const ESTIMATED_REQUEST_FACT_BYTES = 512;
export const ESTIMATED_ACCOUNT_REQUEST_BYTES = 256;
export const ESTIMATED_OVERLAP_BYTES = 128;
export const ESTIMATED_OVERLAP_MODEL_BYTES = 256;

export interface UsageSummaryTotals {
  requests: number;
  attemptCount: number;
  measuredRequests: number;
  reportedRequests: number;
  unreportedRequests: number;
  unsupportedRequests: number;
  estimatedRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  coverageRatio: number;
  estimatedCostUsd: number;
  pricedRequests: number;
  unpricedRequests: number;
  unmeteredRequests: number;
  sends?: number;
  settledSends?: number;
  unresolvedSends?: number;
  spendRequests?: number;
  cacheObservedInputTokens?: number;
  cacheObservedRequests?: number;
  cacheSynthesizedRequests?: number;
  cacheUnknownRequests?: number;
  nonReadInputTokens?: number;
  nonReadInputRequests?: number;
  breakdownRequests?: number;
  durationMs?: number;
  durationSamples?: number;
  throughputOutputTokens?: number;
  throughputDurationMs?: number;
  throughputSamples?: number;
  throughputTokensPerSec?: number;
}

export interface UsageDay {
  date: string;
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
  models: UsageDayModel[];
}

export interface UsageDayModel {
  model: string;
  provider: string;
  hasUnresolvedRequestedModel?: true;
  requests: number;
  attemptCount: number;
  measuredAttempts?: number;
  measuredTotalTokens?: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  cacheObservedInputTokens?: number;
  estimatedCostUsd?: number;
}

export interface UsageProvider {
  provider: string;
  requests: number;
  attemptCount: number;
  measuredAttempts?: number;
  measuredTotalTokens?: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  throughputTokensPerSec?: number;
  throughputSamples?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  cacheObservedInputTokens?: number;
  priceCoverageRatio?: number;
  pricedRequests?: number;
  unpricedRequests?: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

export interface UsageModel extends UsageProvider {
  model: string;
  hasUnresolvedRequestedModel?: true;
  resolvedModel?: string;
  inputTokens: number;
  outputTokens: number;
}

export interface UsageAccount {
  accountLogLabel: string;
  ambiguous: boolean;
  requests: number;
  attemptCount: number;
  measuredAttempts: number;
  reportedAttempts: number;
  estimatedAttempts: number;
  unmeteredAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  usageCoverageRatio: number;
  estimatedCostUsd?: number;
  pricedAttempts: number;
  unpricedAttempts: number;
  priceCoverageRatio: number;
}

export interface UsageSummary {
  range: UsageRange;
  surface: UsageSurface;
  since: number | null;
  customWindow?: true;
  until?: number;
  generatedAt: number;
  summary: UsageSummaryTotals;
  days: UsageDay[];
  models: UsageModel[];
  providers: UsageProvider[];
  apps: UsageAppSummary[];
  accounts: UsageAccount[];
  sourceFilter?: UsageSourceFilter;
  legacyUnclassifiedRequests?: number;
}

export interface UsageSummaryFilterInput {
  provider?: string | null;
  model?: string | null;
  apiKeyId?: string | null;
  classifierStage?: ClassifierStageFilter;
  sourceFilter?: UsageSourceFilter;
  /** Internal snapshot, never a client-supplied list or part of the response echo. */
  configuredApiKeyIds?: readonly string[];
}

export interface UsageFilterEcho {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  classifierStage?: ClassifierStageFilter;
  matched: boolean;
  comboOverlap: boolean;
}

export interface UsageAttribution {
  requestId: string;
  provider: string;
  model: string;
  resolvedModel?: string;
  hasUnresolvedRequestedModel?: true;
  accountLogLabel?: string;
  usageStatus: UsageStatus;
  usage?: PersistedUsageEntry["usage"];
  totalTokens?: number;
  durationMs?: number;
  cacheProvenance?: CacheTelemetryProvenance;
  attempts?: number;
}

export type UsagePartitionSurface = Exclude<UsageSurface, "all"> | "other";
export type UsageAccumulatorMode = "exact" | "row-unique";

export interface UsageRequestCounts {
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  pricedRequests: number;
  unpricedRequests: number;
}

export interface UsageModelOverlap {
  models: ReadonlyArray<readonly [modelKey: string, requestFacts: number]>;
  count: number;
  /** Earlier rollups derive measurement from status instead of an explicit bit. */
  measuredFacts?: true;
}

export interface UsageModelAccumulator {
  provider: string;
  model: string;
  resolvedModel?: string;
  hasUnresolvedRequestedModel?: true;
  firstSeen: number;
  attemptCount: number;
  dayTotalTokens: number;
  summaryTotalTokens: number;
  /** Absent when an earlier rollup omitted these attribution measurements. */
  measurement?: { attempts: number; totalTokens: number };
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheObserved: boolean;
  cacheObservedInputTokens: number;
  throughputOutputTokens: number;
  throughputDurationMs: number;
  throughputSamples: number;
  estimatedCostUsd?: number;
  requestCounts: UsageRequestCounts;
  requestFacts?: Map<number, number>;
}

export interface UsageAccountAccumulator {
  accountLogLabel: string;
  ambiguous: boolean;
  firstSeen: number;
  requests: number;
  requestIds?: Set<number>;
  attemptCount: number;
  measuredAttempts: number;
  reportedAttempts: number;
  estimatedAttempts: number;
  unmeteredAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  pricedAttempts: number;
  unpricedAttempts: number;
}

export interface UsagePartition {
  /** Absent in earlier rollups. */
  legacyUnclassifiedRequests?: number;
  comboOverlap: boolean;
  date: string;
  dayStart: number;
  surface: UsagePartitionSurface;
  oldestTimestamp: number | null;
  totals: UsageSummaryTotals;
  apps: Map<string, UsageSummaryTotals>;
  models: Map<string, UsageModelAccumulator>;
  providers?: Map<string, UsageModelAccumulator>;
  accounts: Map<string, UsageAccountAccumulator>;
  modelOverlaps: Map<string, UsageModelOverlap>;
}

export interface UsageDayAccumulator {
  totals: UsageSummaryTotals;
  models: Map<string, UsageModelAccumulator>;
  modelOverlaps: UsageModelOverlap[];
}

export interface NormalizedUsageFilter {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  classifierStage?: ClassifierStageFilter;
  sourceFilter?: UsageSourceFilter;
  configuredApiKeyIds?: readonly string[];
  configuredApiKeyIdSet?: ReadonlySet<string>;
}

/** JSON-safe numeric accounting state. Only row-unique accumulators may export. */
export interface UsageSummarySnapshot {
  version: 1;
  filter: NormalizedUsageFilter | null;
  window?: UsageTimeWindow;
  snapshotWindow: { start: number | null; end: number | null };
  nextOrdinal: number;
  comboOverlap: boolean;
  partitions: UsagePartitionSnapshot[];
}

export interface UsagePartitionSnapshot extends Omit<UsagePartition, "apps" | "models" | "providers" | "accounts" | "modelOverlaps"> {
  /** Absent in older v1 rollups, whose app attribution was not retained. */
  apps?: [string, UsageSummaryTotals][];
  models: [string, Omit<UsageModelAccumulator, "requestFacts">][];
  providers: [string, Omit<UsageModelAccumulator, "requestFacts">][];
  accounts: [string, Omit<UsageAccountAccumulator, "requestIds">][];
  modelOverlaps: UsageModelOverlap[];
}

export interface UsageSummaryAccumulator {
  add(entry: PersistedUsageEntry): void;
  exportSnapshot(): UsageSummarySnapshot;
  mergeSnapshot(snapshot: UsageSummarySnapshot): void;
  clone(): UsageSummaryAccumulator;
  noteLedgerSpan(start: number | null, end: number | null): void;
  summarize(range: UsageRange, now: number, surface?: UsageSurface): UsageSummary & { filter?: UsageFilterEcho };
  readonly snapshotWindow: { start: number | null; end: number | null };
  readonly priceAnswers: ReadonlyMap<string, string>;
  saveLines(): Iterable<string>;
  readonly estimatedBytes: number;
}

export function parseRange(input: string | null | undefined): UsageRange {
  if (input === "today" || input === "1d") return "today";
  if (input === "7d" || input === "30d" || input === "all") return input;
  return "30d";
}

export function parseUsageSurface(input: string | null | undefined): UsageSurface {
  return input === "codex" || input === "claude" || input === "grok" ? input : "all";
}

export function rangeWindow(range: UsageRange, now: number, timeZone?: string): { since: number | null; days: number } {
  return calendarRangeWindow(range, now, createReportingCalendar(timeZone));
}

export function calendarRangeWindow(range: UsageRange, now: number, calendar: ReportingCalendar): { since: number | null; days: number } {
  if (range !== "today" && range !== "7d" && range !== "30d") return { since: null, days: 0 };
  const days = range === "today" ? 1 : range === "7d" ? 7 : 30;
  return { since: calendar.shiftDay(calendar.startOfDay(now), 1 - days), days };
}

export function dayCountForAllRange(oldest: number | null, now: number): number {
  if (oldest === null) return 1;
  return Math.min(MAX_USAGE_DAY_BUCKETS, Math.max(1, Math.ceil((now - oldest) / DAY_MS) + 1));
}

export function customWindowDates(window: UsageTimeWindow, calendar: ReportingCalendar): string[] {
  const start = calendar.startOfDay(window.since);
  let date = calendar.startOfDay(window.until);
  const dates: string[] = [];
  while (date >= start && dates.length < MAX_USAGE_DAY_BUCKETS) {
    dates.push(calendar.dateKey(date));
    const previous = date;
    date = calendar.startOfDay(calendar.shiftDay(date, -1));
    // A skipped civil day can normalize back to this midnight; step through the prior instant.
    if (date >= previous) date = calendar.startOfDay(previous - 1);
  }
  return dates.reverse();
}

export function normalizeFilterValue(input: string | null | undefined, lowercase = true): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed === "" ? null : lowercase ? trimmed.toLowerCase() : trimmed;
}

export function usagePartitionSurface(entry: PersistedUsageEntry): UsagePartitionSurface {
  if (entry.surface === undefined) return "codex";
  if (entry.surface === "claude" || entry.surface === "claude-desktop") return "claude";
  if (entry.surface === "grok") return "grok";
  return "other";
}

export function usageSurfaceMatches(partition: UsagePartitionSurface, surface: UsageSurface): boolean {
  return surface === "all" || partition === surface;
}
