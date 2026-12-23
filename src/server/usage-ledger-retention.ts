/** The serving owner schedules ledger maintenance; appends never scan the ledger. */
import { existsSync } from "node:fs";
import type { OcxConfig } from "../types";
import { usageLedgerStoredBytes } from "../usage/ledger-file";
import { usageSegmentsDir } from "../usage/ledger-layout";
import { currentUsageLogRevision, setUsageLedgerAppendHook, usageLogPath } from "../usage/log";
import type { UsageLedgerCompaction } from "./usage-ledger-compaction";
import { compactUsageLedger, closeUsageCompaction, cleanupAbandonedUsageCompactionFiles } from "../usage/compaction";
import { drainUsageAccountingStore, refreshUsageAccountingStore, lastUsageCompactionBoundary } from "../usage/accounting-store";
import { discardRetainedFailureProjection } from "../usage/failure-projection-cache";
import { rehydrateRequestLogsAfterLedgerReplacement } from "./request-log";
import { USAGE_DETAIL_RETENTION_MS, type UsageLedgerRetentionStatus } from "../usage/retention-contract";
import { spendLedgerOwnerSnapshot } from "../lib/spend-ledger-owner";

const INTERVAL_MS = 3_600_000;
let configuredMaxBytes: number | undefined;
let compressionEnabled = false;
let compaction: UsageLedgerCompaction | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let generation = 0;
let running: Promise<void> | null = null;
let nextRun = 0;

async function invalidateLedgerReaders(): Promise<void> {
  discardRetainedFailureProjection();
  await drainUsageAccountingStore();
  const [{ discardRetainedUsageAggregate }, { closeRequestHistoryIndex, rebuildRequestHistoryIndex }] = await Promise.all([
    import("./management/usage-aggregate-cache"), import("../routing/history/indexer"),
  ]);
  discardRetainedUsageAggregate();
  closeRequestHistoryIndex();
  rehydrateRequestLogsAfterLedgerReplacement();
  // Finish both disposable projections before reporting the migration idle.
  await refreshUsageAccountingStore();
  await rebuildRequestHistoryIndex();
}

function usesSegmentedLedger(): boolean {
  return compressionEnabled || existsSync(usageSegmentsDir(usageLogPath()));
}

function installAppendHook(): void {
  if (compaction) setUsageLedgerAppendHook(compaction.noteAppend);
  else if (usesSegmentedLedger() || spendLedgerOwnerSnapshot().ownership !== "held") setUsageLedgerAppendHook(null);
  else setUsageLedgerAppendHook(() => { if (!running && Date.now() >= nextRun) schedule(0); });
}

function schedule(delay: number): void {
  if (timer !== undefined) return;
  const epoch = generation;
  timer = setTimeout(() => {
    timer = undefined;
    if (epoch !== generation || usesSegmentedLedger()) return;
    nextRun = Date.now() + INTERVAL_MS;
    if (spendLedgerOwnerSnapshot().ownership !== "held" || !currentUsageLogRevision()?.size) {
      schedule(INTERVAL_MS);
      return;
    }
    running = compactUsageLedger().then(async result => {
      if (result.kind === "replaced") {
        await invalidateLedgerReaders();
        console.info(`[usage-retention] compacted history; reclaimed ${result.removedBytes ?? 0} bytes`);
      } else if (result.kind === "deferred") {
        console.warn(`[usage-retention] compaction deferred: ${result.reason ?? "unavailable"}`);
      }
    }).catch(() => {
      console.warn("[usage-retention] compaction deferred; canonical history was preserved");
    }).finally(() => {
      running = null;
      if (epoch === generation) schedule(INTERVAL_MS);
    });
  }, delay);
  timer.unref();
}

type UsageLedgerSettings = Pick<OcxConfig, "usageLedgerMaxBytes" | "usageLedgerCompression">;

/** Preserve the running configuration if a new server fails to start. */
export function usageLedgerSettings(): UsageLedgerSettings {
  return { usageLedgerMaxBytes: configuredMaxBytes, usageLedgerCompression: compressionEnabled };
}

/** The byte ceiling is advisory. The plain-file writer and segment writer are mutually exclusive. */
export function configureUsageLedger(config: UsageLedgerSettings): void {
  configuredMaxBytes = config.usageLedgerMaxBytes;
  compressionEnabled = config.usageLedgerCompression === true;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  generation++;
  installAppendHook();
  if (usesSegmentedLedger() || spendLedgerOwnerSnapshot().ownership !== "held") return;
  if (!running) cleanupAbandonedUsageCompactionFiles();
  nextRun = Math.max(Date.now(), (lastUsageCompactionBoundary() ?? 0) + USAGE_DETAIL_RETENTION_MS + INTERVAL_MS);
  schedule(Math.max(250, nextRun - Date.now()));
}

/** Start lossless compression, or finish what an earlier run already started. */
export async function startConfiguredLedgerCompaction(isIdle: () => boolean): Promise<UsageLedgerCompaction | null> {
  if (!usesSegmentedLedger()) return null;
  const epoch = generation;
  const { startUsageLedgerCompaction } = await import("./usage-ledger-compaction");
  if (epoch !== generation) return null;
  // A configuration change can select compression while an age pass is already unwinding.
  await closeUsageCompaction();
  await running;
  if (epoch !== generation || !usesSegmentedLedger()) return null;
  const started = startUsageLedgerCompaction({
    settings: () => ({ enabled: compressionEnabled }),
    isIdle,
    onLedgerReplaced: invalidateLedgerReaders,
  });
  compaction = started;
  installAppendHook();
  return {
    noteAppend: started.noteAppend,
    drain: started.drain,
    stop() {
      started.stop();
      if (compaction !== started) return;
      compaction = null;
      installAppendHook();
    },
  };
}

export async function stopUsageLedgerRetention(): Promise<void> {
  generation++;
  if (timer !== undefined) clearTimeout(timer);
  timer = undefined;
  const stopping = compaction;
  compaction = null;
  stopping?.stop();
  setUsageLedgerAppendHook(null);
  await stopping?.drain();
  await closeUsageCompaction();
  await running;
  await drainUsageAccountingStore();
}

export function usageLedgerRetentionStatus(): UsageLedgerRetentionStatus {
  return {
    ...(configuredMaxBytes !== undefined ? { maxBytes: configuredMaxBytes } : {}),
    currentBytes: usageLedgerStoredBytes(),
  };
}
