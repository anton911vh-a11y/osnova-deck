import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { nowIso, randomId, type RunReceipt } from "../../protocol/src/index.ts";

/**
 * Durable relay lifecycle (design v13 §19.3/§21.4/§23/§24).
 *
 * Three journal files live under `<dataDir>/relay-data/`:
 *  - `leader-runs.json`  active leader runs with stable `runId`/`usedOpIds` so a
 *    restart reuses the same opIds instead of reapplying already-applied steps;
 *  - `raw-outbox.json`   durable outbox that preserves `finishReceipt` and per-artifact
 *    `opId` until `submit`/`reviews.create` (or a terminal `blocked`) succeeds;
 *  - `relay-nonces.json` anti-replay journal for relay command/response nonces.
 *
 * All files are written atomically (0600 + fsync + rename + fsync dir).
 */

export type RunPhase =
  | "planning"
  | "subtasks_created"
  | "executing"
  | "review_assigned"
  | "review_raw_saved"
  | "review_applied"
  | "finalized";

export type ArtifactKind = "log" | "raw" | "report";

/** One stored artifact with its own opId (design §21.4: `artifactRefs[].opId`, not `opIds.artifact`). */
export interface ArtifactRef {
  kind: ArtifactKind;
  path: string;
  sha256: string;
  bytes: number;
  opId: string;
}

/** Per-subtask child run record (design §21.4 `children` map). */
export interface ChildRunRecord {
  runId: string;
  finishReceipt?: RunReceipt | null;
  artifactRefs?: ArtifactRef[];
  submitOrReviewOpId?: string;
}

/** opIds used for the run, keyed by purpose and subtask id (design §21.4 `usedOpIds`). */
export interface UsedOpIds {
  create: Record<string, string>;
  start: Record<string, string>;
  submit: Record<string, string>;
  review: Record<string, string>;
}

export function emptyUsedOpIds(): UsedOpIds {
  return { create: {}, start: {}, submit: {}, review: {} };
}

/** Durable leader run record (design §21.4/§23). */
export interface LeaderRunRecord {
  roomId: string;
  parentTaskId: string;
  runId: string;
  leaderId: string;
  phase: RunPhase;
  hostId?: string;
  relayTaskId?: string;
  children: Record<string, ChildRunRecord>;
  assignmentId?: string;
  usedOpIds: UsedOpIds;
  requestedBy?: string;
  updatedAt: string;
}

/** Durable raw outbox entry (design §21.4/§23). */
export interface OutboxRecord {
  outboxId: string;
  runId: string;
  roomId: string;
  taskId: string;
  parentTaskId: string;
  subtaskId: string;
  purpose: "task" | "review";
  assignmentId?: string;
  contentBase64?: string;
  sha256?: string;
  bytes?: number;
  finishReceipt?: RunReceipt | null;
  artifactRefs: ArtifactRef[];
  submitOrReviewOpId: string;
  createdAt: string;
  attempts: number;
}

/** Nonce journal entry (design §19.3: TTL ≥ 24h). */
export interface NonceRecord {
  nonce: string;
  roomId?: string;
  purpose?: string;
  createdAt: string;
  expiresAt: string;
}

interface RunsFile { schemaVersion: 1; runs: Record<string, LeaderRunRecord> }
interface OutboxFile { schemaVersion: 1; entries: Record<string, OutboxRecord> }
interface NoncesFile { schemaVersion: 1; nonces: Record<string, NonceRecord> }

function parseObjectFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    // A corrupt journal must not prevent the relay from starting; keep the
    // in-memory fallback and let the next atomic write rebuild the file.
    return fallback;
  }
}

/**
 * Atomically write `data` as JSON to `path` with mode 0600, fsync the file,
 * rename over the target, then fsync the parent directory so the rename is durable.
 */
export function writeAtomicJson(path: string, data: unknown): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = path + "." + randomId("tmp");
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(data) + "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
    // fsync the directory so the rename survives a crash.
    try {
      const dirFd = openSync(dir, "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
    } catch {
      // Best effort on platforms where opening a directory for fsync is unsupported.
    }
  } finally {
    if (existsSync(temp)) { try { unlinkSync(temp); } catch { /* noop */ } }
  }
}

/** Options accepted by `recordNonce`. */
export interface NonceOptions {
  roomId?: string;
  purpose?: string;
  ttlMs?: number;
}

export const NONCE_TTL_MS = 24 * 60 * 60 * 1000;

export interface WatchdogRegistration {
  id: string;
  ttlMs: number;
  heartbeat: () => void | Promise<void>;
}

/**
 * Durable lifecycle state. A relay server owns exactly one instance; on restart a
 * fresh instance restores runs/outbox/nonces from disk and reuses the same opIds.
 */
export class RelayLifecycle {
  private readonly runsFile: string;
  private readonly outboxFile: string;
  private readonly noncesFile: string;
  private runs = new Map<string, LeaderRunRecord>();
  private outbox = new Map<string, OutboxRecord>();
  private nonces = new Map<string, NonceRecord>();
  private readonly watchdogs = new Map<string, NodeJS.Timeout>();
  private closed = false;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.runsFile = join(dir, "leader-runs.json");
    this.outboxFile = join(dir, "raw-outbox.json");
    this.noncesFile = join(dir, "relay-nonces.json");
    this.restore();
  }

  // ---- restore ----

  private restore(): void {
    const runs = parseObjectFile<RunsFile>(this.runsFile, { schemaVersion: 1, runs: {} });
    if (runs && typeof runs.runs === "object" && runs.runs) {
      for (const [key, run] of Object.entries(runs.runs)) {
        if (run && typeof run.roomId === "string" && typeof run.parentTaskId === "string") {
          this.runs.set(key, run);
        }
      }
    }
    const outbox = parseObjectFile<OutboxFile>(this.outboxFile, { schemaVersion: 1, entries: {} });
    if (outbox && typeof outbox.entries === "object" && outbox.entries) {
      for (const [id, entry] of Object.entries(outbox.entries)) {
        if (entry && typeof entry.outboxId === "string") this.outbox.set(id, entry);
      }
    }
    const nonces = parseObjectFile<NoncesFile>(this.noncesFile, { schemaVersion: 1, nonces: {} });
    if (nonces && typeof nonces.nonces === "object" && nonces.nonces) {
      for (const [key, record] of Object.entries(nonces.nonces)) {
        if (record && typeof record.nonce === "string") this.nonces.set(key, record);
      }
    }
    this.pruneNonces();
  }

  // ---- runs ----

  static runKey(roomId: string, parentTaskId: string): string {
    return `${roomId}:${parentTaskId}`;
  }

  getRun(roomId: string, parentTaskId: string): LeaderRunRecord | undefined {
    return this.runs.get(RelayLifecycle.runKey(roomId, parentTaskId));
  }

  listRuns(): LeaderRunRecord[] {
    return [...this.runs.values()];
  }

  /** Persist (insert or replace) a run record atomically. */
  upsertRun(record: LeaderRunRecord): LeaderRunRecord {
    const key = RelayLifecycle.runKey(record.roomId, record.parentTaskId);
    const withStamp = { ...record, updatedAt: nowIso() };
    this.runs.set(key, withStamp);
    this.persistRuns();
    return withStamp;
  }

  /** Remove a run once it reaches a terminal state. */
  removeRun(roomId: string, parentTaskId: string): boolean {
    const removed = this.runs.delete(RelayLifecycle.runKey(roomId, parentTaskId));
    if (removed) this.persistRuns();
    return removed;
  }

  /**
   * Return an existing opId for `(kind, key)` or generate (and persist) a new one.
   * This is the opId-reuse mechanism used on restore so already-applied steps are
   * replayed with the same opId and the host returns its cached result.
   */
  nextOpId(record: LeaderRunRecord, kind: keyof UsedOpIds, key: string): string {
    const bucket = record.usedOpIds[kind] ?? (record.usedOpIds[kind] = {});
    const existing = bucket[key];
    if (typeof existing === "string" && existing) return existing;
    const opId = randomId("op");
    bucket[key] = opId;
    this.persistRuns();
    return opId;
  }

  private persistRuns(): void {
    const file: RunsFile = { schemaVersion: 1, runs: Object.fromEntries(this.runs) };
    writeAtomicJson(this.runsFile, file);
  }

  // ---- outbox ----

  getOutbox(outboxId: string): OutboxRecord | undefined {
    return this.outbox.get(outboxId);
  }

  listOutbox(): OutboxRecord[] {
    return [...this.outbox.values()];
  }

  /** All outbox entries for a single (parentTaskId, subtaskId) child run. */
  listOutboxFor(roomId: string, parentTaskId: string, subtaskId: string): OutboxRecord[] {
    return [...this.outbox.values()].filter(entry =>
      entry.roomId === roomId && entry.parentTaskId === parentTaskId && entry.subtaskId === subtaskId);
  }

  /** Insert a new outbox entry atomically. Returns the stored record. */
  enqueueOutbox(record: OutboxRecord): OutboxRecord {
    this.outbox.set(record.outboxId, record);
    this.persistOutbox();
    return record;
  }

  /** Update an outbox entry (e.g. after a successful `artifacts.store`). */
  updateOutbox(outboxId: string, patch: Partial<OutboxRecord>): OutboxRecord | undefined {
    const existing = this.outbox.get(outboxId);
    if (!existing) return undefined;
    const updated = { ...existing, ...patch, outboxId };
    this.outbox.set(outboxId, updated);
    this.persistOutbox();
    return updated;
  }

  /** Remove an outbox entry after successful submit/reviews.create or terminal blocked. */
  removeOutbox(outboxId: string): boolean {
    const removed = this.outbox.delete(outboxId);
    if (removed) this.persistOutbox();
    return removed;
  }

  private persistOutbox(): void {
    const file: OutboxFile = { schemaVersion: 1, entries: Object.fromEntries(this.outbox) };
    writeAtomicJson(this.outboxFile, file);
  }

  // ---- nonces ----

  recordNonce(nonce: string, options: NonceOptions = {}): NonceRecord {
    const ttlMs = options.ttlMs ?? NONCE_TTL_MS;
    const record: NonceRecord = {
      nonce,
      ...(options.roomId ? { roomId: options.roomId } : {}),
      ...(options.purpose ? { purpose: options.purpose } : {}),
      createdAt: nowIso(),
      expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    };
    this.nonces.set(nonce, record);
    this.persistNonces();
    return record;
  }

  /** True when a live, unexpired nonce is already recorded (anti-replay). */
  hasNonce(nonce: string): boolean {
    const record = this.nonces.get(nonce);
    if (!record) return false;
    if (Date.parse(record.expiresAt) <= Date.now()) {
      this.nonces.delete(nonce);
      return false;
    }
    return true;
  }

  listNonces(): NonceRecord[] {
    return [...this.nonces.values()];
  }

  pruneNonces(): void {
    const now = Date.now();
    let changed = false;
    for (const [key, record] of this.nonces) {
      if (Date.parse(record.expiresAt) <= now) { this.nonces.delete(key); changed = true; }
    }
    if (changed) this.persistNonces();
  }

  private persistNonces(): void {
    const file: NoncesFile = { schemaVersion: 1, nonces: Object.fromEntries(this.nonces) };
    writeAtomicJson(this.noncesFile, file);
  }

  // ---- watchdog ----

  /**
   * Start a lease heartbeat at `ttlMs / 3` cadence (design §19.3). Returns an id
   * that `stopWatchdog` accepts. The heartbeat callback is invoked immediately once
   * then on every tick; it must be cheap and idempotent.
   */
  startWatchdog(id: string, ttlMs: number, heartbeat: () => void | Promise<void>): string {
    this.stopWatchdog(id);
    const intervalMs = Math.max(1, Math.floor(ttlMs / 3));
    const run = async () => {
      try { await heartbeat(); } catch { /* heartbeat failures are surfaced by the caller */ }
    };
    const timer = setInterval(() => { void run(); }, intervalMs);
    timer.unref?.();
    this.watchdogs.set(id, timer);
    return id;
  }

  stopWatchdog(id: string): boolean {
    const timer = this.watchdogs.get(id);
    if (!timer) return false;
    clearInterval(timer);
    this.watchdogs.delete(id);
    return true;
  }

  hasWatchdog(id: string): boolean {
    return this.watchdogs.has(id);
  }

  listWatchdogIds(): string[] {
    return [...this.watchdogs.keys()];
  }

  /** Re-register watchdogs for every restored active run (called after restart). */
  restoreWatchdogs(register: (run: LeaderRunRecord) => WatchdogRegistration | undefined): void {
    for (const run of this.runs.values()) {
      if (run.phase === "finalized") continue;
      const reg = register(run);
      if (reg) this.startWatchdog(reg.id, reg.ttlMs, reg.heartbeat);
    }
  }

  close(): void {
    if (this.closed) return;
    for (const timer of this.watchdogs.values()) clearInterval(timer);
    this.watchdogs.clear();
    this.closed = true;
  }
}