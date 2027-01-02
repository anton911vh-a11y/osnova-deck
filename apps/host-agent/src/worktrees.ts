import { spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { osnovaDeckHome } from "./config.ts";

/** Section 21.3 / 19.4: isolated reviewer copy via clone or archive. Never mutates the source repo. */

const DEFAULT_LEASE_TTL_MS = 35 * 60_000;

export interface WorktreeRecord {
  assignmentId: string;
  roomId: string;
  path: string;
  mode: "isolated-clone" | "archive";
  baseCommit: string;
  status: "active" | "cleaned" | "failed";
  createdAt: number;
  leaseExpiresAt: number;
  cleanedAt?: number;
}

function git(cwd: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (res.error || res.status !== 0) return { ok: false, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  return { ok: true, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

export function worktreesDir(home: string, roomId: string): string {
  return join(home, "worktrees", roomId);
}

export function worktreesLogPath(home: string): string {
  return join(home, "meta", "worktrees.jsonl");
}

export async function readWorktreeRecords(home: string): Promise<WorktreeRecord[]> {
  try {
    const text = await readFile(worktreesLogPath(home), "utf8");
    return text.split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l) as WorktreeRecord);
  } catch {
    return [];
  }
}

async function appendRecord(home: string, record: WorktreeRecord): Promise<void> {
  await mkdir(join(home, "meta"), { recursive: true, mode: 0o700 });
  await appendFile(worktreesLogPath(home), JSON.stringify(record) + "\n", { encoding: "utf8", mode: 0o600 });
}

async function rewriteRecords(home: string, records: WorktreeRecord[]): Promise<void> {
  await mkdir(join(home, "meta"), { recursive: true, mode: 0o700 });
  await writeFile(worktreesLogPath(home), records.map((r) => JSON.stringify(r)).join("\n") + "\n", { encoding: "utf8", mode: 0o600 });
}

export interface CreateIsolatedCopyOptions {
  home?: string;
  roomId: string;
  assignmentId: string;
  localRepo: string;
  baseCommit: string;
  mode: "isolated-clone" | "archive";
  leaseExpiresAt?: number;
}

export interface IsolatedCopy {
  tempDir: string;
  record: WorktreeRecord;
}

function runClone(localRepo: string, tempDir: string, baseCommit: string): void {
  const clone = git(localRepo, ["clone", "--no-local", "--no-hardlinks", localRepo, tempDir]);
  if (!clone.ok) throw new Error("clone failed: " + clone.stderr.trim());
  const checkout = git(tempDir, ["checkout", "--detach", baseCommit]);
  if (!checkout.ok) throw new Error("checkout failed: " + checkout.stderr.trim());
  git(tempDir, ["remote", "remove", "origin"]);
  // Remove any remaining remotes/refs that point back at the source repo.
  const remotes = git(tempDir, ["remote"]);
  for (const name of remotes.stdout.trim().split(/\s+/).filter(Boolean)) {
    git(tempDir, ["remote", "remove", name]);
  }
}

function runArchive(localRepo: string, tempDir: string, baseCommit: string): void {
  const tarPath = tempDir + ".tar";
  try {
    const archive = git(localRepo, ["archive", "--format=tar", "--output=" + tarPath, baseCommit]);
    if (!archive.ok) throw new Error("archive failed: " + archive.stderr.trim());
    const extract = spawnSync("tar", ["-xf", tarPath, "-C", tempDir], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (extract.error || extract.status !== 0) throw new Error("tar extract failed: " + (extract.stderr ?? "").trim());
  } finally {
    rm(tarPath, { force: true }).catch(() => {});
  }
}

export async function createIsolatedCopy(opts: CreateIsolatedCopyOptions): Promise<IsolatedCopy> {
  const home = opts.home ?? osnovaDeckHome();
  const now = Date.now();
  const leaseExpiresAt = opts.leaseExpiresAt ?? now + DEFAULT_LEASE_TTL_MS;
  const dir = worktreesDir(home, opts.roomId);
  const tempDir = join(dir, opts.assignmentId);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await rm(tempDir, { recursive: true, force: true });
  if (opts.mode === "isolated-clone") {
    runClone(opts.localRepo, tempDir, opts.baseCommit);
  } else {
    await mkdir(tempDir, { recursive: true, mode: 0o700 });
    runArchive(opts.localRepo, tempDir, opts.baseCommit);
  }
  const record: WorktreeRecord = {
    assignmentId: opts.assignmentId,
    roomId: opts.roomId,
    path: tempDir,
    mode: opts.mode,
    baseCommit: opts.baseCommit,
    status: "active",
    createdAt: now,
    leaseExpiresAt,
  };
  await appendRecord(home, record);
  return { tempDir, record };
}

export async function removeIsolatedCopy(home: string, tempDir: string): Promise<void> {
  await rm(tempDir, { recursive: true, force: true });
  const records = await readWorktreeRecords(home);
  const now = Date.now();
  await rewriteRecords(home, records.map((r) => r.path === tempDir && r.status === "active" ? { ...r, status: "cleaned", cleanedAt: now } : r));
}

export async function sweepWorktrees(home: string, now: number = Date.now()): Promise<string[]> {
  const records = await readWorktreeRecords(home);
  const expired = records.filter((r) => r.status === "active" && r.leaseExpiresAt < now);
  const removed: string[] = [];
  for (const r of expired) {
    await rm(r.path, { recursive: true, force: true });
    removed.push(r.path);
  }
  if (expired.length > 0) {
    await rewriteRecords(home, records.map((r) => expired.some((e) => e.path === r.path) ? { ...r, status: "cleaned", cleanedAt: now } : r));
  }
  return removed;
}
