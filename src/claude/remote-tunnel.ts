import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicWriteFile, isMissingPathError } from "../config/atomic-write";
import { getConfigDir } from "../config/paths";
import { readBoundedRegularFileSync } from "../lib/bounded-file-read";
import {
  holderPidMayBeAlive, ownerScope, provableOwnerScope, samePidSpace, startIdentityDiffers, startIdentityOf,
  UNPROVABLE_OWNER_SCOPE,
} from "../lib/process-holder.mjs";
import { openVerifiedPidfd } from "../service/health-sentinel-linux";
import { observeOwnedTunnel, spawnOwnedNode, type TunnelObservation } from "../runtime/owned-processes";
import type { OcxClaudeRemoteHostConfig } from "../types";

/**
 * Reverse SSH tunnel manager for host-less remote Linux/macOS Claude 1P hosts (`ocx claude remote`).
 *
 * Each configured remote host gets a dedicated `ssh -N -T -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>`
 * process launched directly from an argv array (never shell interpolation) with `BatchMode=yes` and
 * `ExitOnForwardFailure=yes`. Active PIDs are recorded under `<configDir>/claude-intercept/remote-tunnels.json`
 * so orphans left behind by an unclean crash are reaped safely on restart.
 */

const REMOTE_SSH_HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._@%+:\[\]-]{0,252}$/;
const REMOTE_TUNNELS_PID_FILE = "remote-tunnels.json";

export const DEFAULT_TUNNEL_BASE_BACKOFF_MS = 1_000;
export const DEFAULT_TUNNEL_MAX_BACKOFF_MS = 30_000;
export const DEFAULT_TUNNEL_STABLE_AFTER_MS = 1_500;
export const DEFAULT_TUNNEL_STOP_GRACE_MS = 3_000;

export class ClaudeRemoteSshArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeRemoteSshArgumentError";
  }
}

/** Valid SSH host alias or user@host target. Leading "-" and shell metacharacters are refused. */
export function isValidRemoteSshHost(host: unknown): host is string {
  return typeof host === "string" && REMOTE_SSH_HOST_PATTERN.test(host);
}

export function assertValidRemoteSshHost(host: string): string {
  if (!isValidRemoteSshHost(host)) {
    throw new ClaudeRemoteSshArgumentError(`Invalid SSH host alias: ${JSON.stringify(host)}`);
  }
  return host;
}

export function assertValidTunnelPort(port: number, label: string): number {
  if (!validTunnelPort(port)) {
    throw new ClaudeRemoteSshArgumentError(`${label} must be an integer port between 1 and 65535`);
  }
  return port;
}

function validTunnelPort(port: unknown): port is number {
  return typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export interface BuildRemoteTunnelArgvOptions {
  host: string;
  remotePort: number;
  localProxyPort: number;
}

/** Build the pure argv vector for `ssh -N -R 127.0.0.1:<remotePort>:127.0.0.1:<localProxyPort>`. */
export function buildClaudeRemoteTunnelArgv(options: BuildRemoteTunnelArgvOptions): string[] {
  const host = assertValidRemoteSshHost(options.host);
  const remotePort = assertValidTunnelPort(options.remotePort, "remotePort");
  const localProxyPort = assertValidTunnelPort(options.localProxyPort, "localProxyPort");
  return [
    "ssh",
    "-N",
    "-T",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ConnectTimeout=10",
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ForwardAgent=no",
    "-o", "ForwardX11=no",
    "-o", "PermitLocalCommand=no",
    "-o", "LogLevel=ERROR",
    "-R", `127.0.0.1:${remotePort}:127.0.0.1:${localProxyPort}`,
    "--",
    host,
  ];
}

function tunnelKey(host: string): string {
  return "claude:" + createHash("sha256").update(host).digest("hex");
}

export function observeClaudeRemoteTunnel(configDir: string, host: string): TunnelObservation {
  return observeOwnedTunnel(configDir, tunnelKey(host));
}

export interface RemoteTunnelPidRecord {
  host: string;
  pid: number;
  remotePort: number;
  localProxyPort: number;
  startedAt: string;
  argv?: readonly string[];
  startIdentity?: string;
  ownerScope?: object;
}

export function remoteTunnelsPidFilePath(configDir = getConfigDir()): string {
  return join(configDir, "claude-intercept", REMOTE_TUNNELS_PID_FILE);
}

/** An absent receipt is empty. Unreadable or malformed evidence may still describe a live tunnel. */
function readPidReceipt(configDir: string): RemoteTunnelPidRecord[] | null {
  try {
    const raw = new TextDecoder("utf8", { fatal: true }).decode(
      readBoundedRegularFileSync(remoteTunnelsPidFilePath(configDir), 1024 * 1024),
    );
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const out: RemoteTunnelPidRecord[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const rec = item as Partial<RemoteTunnelPidRecord>;
      if (!isValidRemoteSshHost(rec.host)
        || typeof rec.pid !== "number" || !Number.isInteger(rec.pid) || rec.pid <= 1 || rec.pid > 0x7fffffff
        || !validTunnelPort(rec.remotePort) || !validTunnelPort(rec.localProxyPort) || typeof rec.startedAt !== "string"
        || (rec.argv !== undefined && (!Array.isArray(rec.argv) || !rec.argv.length || rec.argv.some(arg => typeof arg !== "string")))
        || (rec.startIdentity !== undefined && (typeof rec.startIdentity !== "string" || !rec.startIdentity || rec.startIdentity.length > 80))
        || (rec.ownerScope !== undefined && (!rec.ownerScope || typeof rec.ownerScope !== "object" || Array.isArray(rec.ownerScope)))) return null;
      out.push({
        host: rec.host, pid: rec.pid, remotePort: rec.remotePort, localProxyPort: rec.localProxyPort,
        startedAt: rec.startedAt,
        ...(rec.argv ? { argv: rec.argv } : {}),
        ...(rec.startIdentity ? { startIdentity: rec.startIdentity } : {}),
        ...(rec.ownerScope ? { ownerScope: rec.ownerScope } : {}),
      });
    }
    return out;
  } catch (error) {
    return isMissingPathError(error) ? [] : null;
  }
}

export function readRemoteTunnelPids(configDir = getConfigDir()): RemoteTunnelPidRecord[] {
  return readPidReceipt(configDir) ?? [];
}

function persistRemoteTunnelPids(configDir: string, records: readonly RemoteTunnelPidRecord[]): void {
  const path = remoteTunnelsPidFilePath(configDir);
  if (records.length === 0) {
    try { unlinkSync(path); } catch { /* absent is clean */ }
    return;
  }
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    atomicWriteFile(path, `${JSON.stringify(records, null, 2)}\n`);
  } catch { /* best-effort persistence */ }
}

function readTunnelArgv(pid: number): readonly string[] | undefined {
  try {
    if (process.platform !== "linux") return;
    const command = new TextDecoder("utf-8", { fatal: true }).decode(
      readBoundedRegularFileSync(`/proc/${pid}/cmdline`, 64 * 1024),
    );
    if (command.endsWith("\0") && command.length > 1) return command.slice(0, -1).split("\0");
  } catch { /* keep unreadable processes in reconciliation */ }
}

export interface ReapOrphanTunnelsDeps {
  isPidAlive?: (pid: number) => boolean;
  readArgv?: (pid: number) => readonly string[] | undefined;
  readStartIdentity?: (pid: number) => string | undefined;
  ownScope?: ReturnType<typeof ownerScope>;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
}

function signalVerifiedTunnel(pid: number, matches: () => boolean, kill?: ReapOrphanTunnelsDeps["kill"]): boolean {
  if (kill) {
    if (!matches()) return false;
    kill(pid, "SIGTERM");
    return true;
  }
  if (process.platform !== "linux") return false;
  const target = openVerifiedPidfd(pid, matches);
  if (target.kind !== "bound") return false;
  try { return target.handle.terminate(15) === "terminated"; } finally { target.handle.close(); }
}

function reconcileOrphans(records: readonly RemoteTunnelPidRecord[], signalled: Set<RemoteTunnelPidRecord>, deps: ReapOrphanTunnelsDeps) {
  const alive = deps.isPidAlive ?? holderPidMayBeAlive;
  const readArgv = deps.readArgv ?? readTunnelArgv;
  const readStart = deps.readStartIdentity ?? startIdentityOf;
  const ownScope = deps.ownScope ?? ownerScope();
  let sent = 0;
  const retained = records.filter(record => {
    const { pid, argv, startIdentity } = record;
    const scoped = samePidSpace(record.ownerScope, ownScope);
    if (record.ownerScope !== undefined && !scoped) return true;
    if (!alive(pid)) return false;
    if (!scoped || !startIdentity) return true;
    const currentStart = readStart(pid);
    const staleIdentity = deps.readStartIdentity
      ? currentStart !== undefined && currentStart !== startIdentity
      : currentStart !== startIdentity && startIdentityDiffers(pid, startIdentity);
    if (staleIdentity) return false;
    if (pid === process.pid || currentStart !== startIdentity || !argv || signalled.has(record)) return true;
    const matches = (): boolean => {
      const currentArgv = readArgv(pid);
      return currentArgv?.length === argv.length && argv.every((arg, index) => arg === currentArgv[index])
        && readStart(pid) === startIdentity;
    };
    try {
      if (signalVerifiedTunnel(pid, matches, deps.kill)) {
        signalled.add(record);
        sent++;
      }
    } catch { /* preserve until a later read confirms the process exited */ }
    return true;
  });
  for (const record of signalled) if (!retained.includes(record)) signalled.delete(record);
  return { retained, sent };
}

/** Signal only matching orphans and retain their records until their exit is confirmed. */
export function reapOrphanRemoteTunnels(configDir = getConfigDir(), deps: ReapOrphanTunnelsDeps = {}): number {
  const records = readPidReceipt(configDir);
  if (records === null) return 0;
  const { retained, sent } = reconcileOrphans(records, new Set(), deps);
  persistRemoteTunnelPids(configDir, retained);
  return sent;
}

export interface TunnelChildProcess {
  readonly pid: number | undefined;
  kill(signal?: NodeJS.Signals): boolean;
  onExit(cb: (code: number | null, signal: NodeJS.Signals | null, stderr?: string) => void): void;
}

export type TunnelSpawnImpl = (argv: readonly string[]) => TunnelChildProcess;

/** A failed signal also emits `error`. Only an exit or a failed spawn settles ownership. */
export function watchTunnelChildExit(
  child: Pick<ChildProcess, "pid" | "on" | "once">,
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void,
): void {
  let settled = false;
  const finish = (code: number | null, signal: NodeJS.Signals | null) => {
    if (settled) return;
    settled = true;
    onExit(code, signal);
  };
  child.once("exit", finish);
  child.on("error", () => { if (child.pid === undefined) finish(1, null); });
}

function defaultTunnelSpawn(argv: readonly string[], host: string): TunnelChildProcess {
  const [command, ...args] = argv;
  const child = spawnOwnedNode("ssh", () => spawn(command!, args, {
    stdio: ["ignore", "ignore", "pipe"],
    shell: false,
  }), tunnelKey(host));
  let stderr = "";
  child.stderr?.on("data", chunk => {
    if (stderr.length < 2048) stderr += chunk.toString("utf8");
  });
  return {
    get pid() { return child.pid; },
    kill(signal: NodeJS.Signals = "SIGTERM") {
      try { return child.kill(signal); } catch { return false; }
    },
    onExit(cb) {
      watchTunnelChildExit(child, (code, signal) => cb(code, signal, stderr.trim() || undefined));
    },
  };
}

export type RemoteTunnelState = "starting" | "connected" | "reconnecting" | "stopped" | "failed";

export interface ClaudeRemoteTunnelStatus {
  host: string;
  remotePort: number;
  localProxyPort: number;
  state: RemoteTunnelState;
  pid: number | null;
  attempts: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
}

export interface ClaudeRemoteTunnelSupervisorOptions {
  configDir?: string;
  spawnImpl?: TunnelSpawnImpl;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  stableAfterMs?: number;
  stopGraceMs?: number;
  reapOrphansOnCreate?: boolean;
  orphanReapDeps?: ReapOrphanTunnelsDeps;
}

export interface ClaudeRemoteTunnelSupervisor {
  syncHosts(hosts: readonly OcxClaudeRemoteHostConfig[], localProxyPort: number): void;
  status(): ClaudeRemoteTunnelStatus[];
  hostStatus(host: string): ClaudeRemoteTunnelStatus | null;
  stop(): Promise<void>;
}

interface ManagedTunnelEntry {
  host: string;
  remotePort: number;
  localProxyPort: number;
  state: RemoteTunnelState;
  child: TunnelChildProcess | null;
  pid: number | null;
  pidRecord: RemoteTunnelPidRecord | null;
  attempts: number;
  backoffAttempt: number;
  lastConnectedAt: string | null;
  lastError: string | null;
  nextRetryAt: string | null;
  stableTimer: ReturnType<typeof setTimeout> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  stopping: boolean;
  exitResolvers: Array<() => void>;
}

export function createClaudeRemoteTunnelSupervisor(
  options: ClaudeRemoteTunnelSupervisorOptions = {},
): ClaudeRemoteTunnelSupervisor {
  const configDir = options.configDir ?? getConfigDir();
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_TUNNEL_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_TUNNEL_MAX_BACKOFF_MS;
  const stableAfterMs = options.stableAfterMs ?? DEFAULT_TUNNEL_STABLE_AFTER_MS;
  const stopGraceMs = options.stopGraceMs ?? DEFAULT_TUNNEL_STOP_GRACE_MS;

  const reapDeps = options.orphanReapDeps ?? {};
  const signalled = new Set<RemoteTunnelPidRecord>();
  const initialReceipt = readPidReceipt(configDir);
  let receiptBlocked = initialReceipt === null;
  let orphans = initialReceipt ?? [];
  if (options.reapOrphansOnCreate && orphans.length) {
    orphans = reconcileOrphans(orphans, signalled, reapDeps).retained;
    persistRemoteTunnelPids(configDir, orphans);
  }

  const entries = new Map<string, ManagedTunnelEntry>();
  const stoppingRecords = new Set<RemoteTunnelPidRecord>();
  let supervisorStopped = false;

  const trackedRecords = (): Set<RemoteTunnelPidRecord> => {
    const records = new Set([...orphans, ...stoppingRecords]);
    for (const entry of entries.values()) {
      if (entry.pidRecord) records.add(entry.pidRecord);
    }
    return records;
  };

  const flushPids = (): void => {
    if (readPidReceipt(configDir) === null) receiptBlocked = true;
    if (!receiptBlocked) persistRemoteTunnelPids(configDir, [...trackedRecords()]);
  };

  const clearTimers = (entry: ManagedTunnelEntry): void => {
    if (entry.stableTimer) { clearTimeout(entry.stableTimer); entry.stableTimer = null; }
    if (entry.retryTimer) { clearTimeout(entry.retryTimer); entry.retryTimer = null; }
  };

  const launch = (entry: ManagedTunnelEntry): void => {
    if (supervisorStopped || entry.stopping) return;
    clearTimers(entry);
    entry.nextRetryAt = null;
    const receipt = readPidReceipt(configDir);
    if (receipt === null) {
      receiptBlocked = true;
      entry.lastError = "Waiting for the SSH tunnel PID record to become readable";
      scheduleReconnect(entry);
      return;
    }
    if (receiptBlocked) {
      const identity = (record: RemoteTunnelPidRecord) => JSON.stringify([
        record.host, record.remotePort, record.localProxyPort, record.pid, record.startedAt, record.startIdentity, record.ownerScope,
      ]);
      const tracked = new Set([...trackedRecords()].map(identity));
      for (const record of receipt) {
        if (!tracked.has(identity(record))) orphans.push(record);
      }
      receiptBlocked = false;
    }
    const conflicts = (record: RemoteTunnelPidRecord) => record.host === entry.host && record.remotePort === entry.remotePort;
    if (orphans.some(conflicts)) {
      orphans = reconcileOrphans(orphans, signalled, reapDeps).retained;
      flushPids();
    }
    if (orphans.some(conflicts) || [...stoppingRecords].some(conflicts)) {
      entry.lastError = "Waiting for the previous SSH tunnel to exit or be verified";
      scheduleReconnect(entry);
      return;
    }
    entry.state = entry.attempts > 0 ? "reconnecting" : "starting";
    entry.attempts += 1;
    let argv: string[];
    try {
      argv = buildClaudeRemoteTunnelArgv({
        host: entry.host,
        remotePort: entry.remotePort,
        localProxyPort: entry.localProxyPort,
      });
    } catch (error) {
      entry.state = "failed";
      entry.lastError = error instanceof Error ? error.message : String(error);
      return;
    }

    let child: TunnelChildProcess;
    try {
      child = options.spawnImpl ? options.spawnImpl(argv) : defaultTunnelSpawn(argv, entry.host);
    } catch (error) {
      entry.state = "failed";
      entry.lastError = error instanceof Error ? error.message : String(error);
      scheduleReconnect(entry);
      return;
    }

    entry.child = child;
    entry.pid = child.pid ?? null;
    if (entry.pid && entry.pid > 1) {
      const startIdentity = startIdentityOf(entry.pid);
      entry.pidRecord = {
        host: entry.host, pid: entry.pid, remotePort: entry.remotePort, localProxyPort: entry.localProxyPort,
        startedAt: new Date().toISOString(), argv, ...(startIdentity ? { startIdentity } : {}),
        ownerScope: provableOwnerScope() ?? UNPROVABLE_OWNER_SCOPE,
      };
    }
    flushPids();

    entry.stableTimer = setTimeout(() => {
      entry.stableTimer = null;
      if (!entry.stopping && entry.child === child) {
        entry.state = "connected";
        entry.backoffAttempt = 0;
        entry.lastError = null;
        entry.lastConnectedAt = new Date().toISOString();
      }
    }, stableAfterMs);

    child.onExit((code, signal, stderr) => {
      if (entry.child === child) {
        clearTimers(entry);
        entry.child = null;
        entry.pid = null;
        entry.pidRecord = null;
        flushPids();
      }
      const resolvers = entry.exitResolvers.splice(0);
      for (const resolve of resolvers) resolve();

      if (supervisorStopped || entry.stopping) {
        entry.state = "stopped";
        return;
      }
      const detail = stderr ? `: ${stderr}` : "";
      entry.lastError = signal
        ? `ssh exited with signal ${signal}${detail}`
        : `ssh exited with code ${code ?? "unknown"}${detail}`;
      scheduleReconnect(entry);
    });
  };

  const scheduleReconnect = (entry: ManagedTunnelEntry): void => {
    if (supervisorStopped || entry.stopping) return;
    const delayMs = Math.min(baseBackoffMs * (2 ** entry.backoffAttempt), maxBackoffMs);
    entry.backoffAttempt = Math.min(entry.backoffAttempt + 1, 16);
    entry.state = "reconnecting";
    entry.nextRetryAt = new Date(Date.now() + delayMs).toISOString();
    entry.retryTimer = setTimeout(() => {
      entry.retryTimer = null;
      launch(entry);
    }, delayMs);
  };

  const stopEntry = async (entry: ManagedTunnelEntry): Promise<void> => {
    entry.stopping = true;
    clearTimers(entry);
    entry.nextRetryAt = null;
    const child = entry.child;
    if (!child) {
      entry.state = "stopped";
      entry.pid = null;
      flushPids();
      return;
    }
    const record = entry.pidRecord;
    if (record) stoppingRecords.add(record);
    const exited = new Promise<void>(resolve => { entry.exitResolvers.push(resolve); });
    child.kill("SIGTERM");
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      exited,
      new Promise<void>(resolve => {
        graceTimer = setTimeout(() => {
          child.kill("SIGKILL");
          resolve();
        }, stopGraceMs);
      }),
    ]);
    if (graceTimer) clearTimeout(graceTimer);
    if (record) stoppingRecords.delete(record);
    if (entry.pidRecord) {
      orphans.push(entry.pidRecord);
      entry.pidRecord = null;
    }
    entry.child = null;
    entry.pid = null;
    entry.state = "stopped";
    flushPids();
  };

  const snapshot = (entry: ManagedTunnelEntry): ClaudeRemoteTunnelStatus => ({
    host: entry.host,
    remotePort: entry.remotePort,
    localProxyPort: entry.localProxyPort,
    state: entry.state,
    pid: entry.pid,
    attempts: entry.attempts,
    lastConnectedAt: entry.lastConnectedAt,
    lastError: entry.lastError,
    nextRetryAt: entry.nextRetryAt,
  });

  return {
    syncHosts(hosts, localProxyPort) {
      if (supervisorStopped) return;
      const desired = new Map<string, OcxClaudeRemoteHostConfig>();
      for (const item of hosts) {
        if (item.enabled === false) continue;
        if (!isValidRemoteSshHost(item.host)) continue;
        desired.set(item.host, item);
      }
      // Stop removed or changed entries.
      for (const [host, existing] of [...entries.entries()]) {
        const next = desired.get(host);
        if (!next || next.remotePort !== existing.remotePort || existing.localProxyPort !== localProxyPort) {
          entries.delete(host);
          void stopEntry(existing);
        }
      }
      // Start new entries.
      for (const [host, spec] of desired.entries()) {
        if (entries.has(host)) continue;
        const entry: ManagedTunnelEntry = {
          host,
          remotePort: spec.remotePort,
          localProxyPort,
          state: "starting",
          child: null,
          pid: null,
          pidRecord: null,
          attempts: 0,
          backoffAttempt: 0,
          lastConnectedAt: null,
          lastError: null,
          nextRetryAt: null,
          stableTimer: null,
          retryTimer: null,
          stopping: false,
          exitResolvers: [],
        };
        entries.set(host, entry);
        launch(entry);
      }
    },
    status() {
      return [...entries.values()].map(snapshot);
    },
    hostStatus(host) {
      const entry = entries.get(host);
      return entry ? snapshot(entry) : null;
    },
    async stop() {
      supervisorStopped = true;
      const all = [...entries.values()];
      await Promise.all(all.map(stopEntry));
      flushPids();
    },
  };
}

let activeRemoteSupervisor: ClaudeRemoteTunnelSupervisor | null = null;

export function getClaudeRemoteTunnelSupervisor(): ClaudeRemoteTunnelSupervisor | null {
  return activeRemoteSupervisor;
}

export function setClaudeRemoteTunnelSupervisor(supervisor: ClaudeRemoteTunnelSupervisor | null): void {
  activeRemoteSupervisor = supervisor;
}
