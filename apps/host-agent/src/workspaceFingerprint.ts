import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "./roomCrypto.ts";

/** Section 18.3: single deterministic fingerprint formula shared by Node/Rust/relay. */

interface GitResult { ok: boolean; stdout: string }

function git(cwd: string, args: string[], env?: Record<string, string | undefined>): GitResult {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: env ? { ...process.env, ...env } : process.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.error || res.status !== 0) return { ok: false, stdout: "" };
  return { ok: true, stdout: res.stdout ?? "" };
}

export function isGitRepo(cwd: string): boolean {
  const res = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  return res.ok && res.stdout.trim() === "true";
}

function normalizePath(p: string): string {
  return p.split("\\").join("/");
}

function isExcluded(p: string): boolean {
  return p === ".git" || p.startsWith(".git/") || p === ".osnova-deck" || p.startsWith(".osnova-deck/");
}

export function listWorkspaceFiles(cwd: string): string[] {
  if (!isGitRepo(cwd)) return [];
  const tracked = git(cwd, ["-c", "core.quotepath=false", "ls-files", "-z"]);
  const untracked = git(cwd, ["-c", "core.quotepath=false", "ls-files", "--others", "--exclude-standard", "-z"]);
  const set = new Set<string>();
  for (const chunk of [tracked, untracked]) {
    if (!chunk.ok) continue;
    for (const raw of chunk.stdout.split("\0")) {
      if (!raw) continue;
      const p = normalizePath(raw);
      if (!isExcluded(p)) set.add(p);
    }
  }
  return [...set].sort();
}

function fileSha256(cwd: string, rel: string): string {
  try {
    return sha256Hex(readFileSync(join(cwd, rel)));
  } catch {
    return sha256Hex(Buffer.alloc(0));
  }
}

export function baseCommit(cwd: string): string {
  if (!isGitRepo(cwd)) return "none";
  const res = git(cwd, ["rev-parse", "HEAD"]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : "none";
}

export function dirtyDigest(cwd: string): string {
  const files = listWorkspaceFiles(cwd);
  const entries = files.map((p) => ({ path: p, sha256: fileSha256(cwd, p) }));
  return sha256Hex(canonicalJson(entries));
}

export function cleanTree(cwd: string): boolean {
  if (!isGitRepo(cwd)) return false;
  const res = git(cwd, ["status", "--porcelain=v1", "--untracked-files=all", "--", ".", ":(exclude).osnova-deck"]);
  return res.ok && res.stdout === "";
}

export function treeHash(cwd: string): string {
  if (!isGitRepo(cwd)) return "none";
  const res = git(cwd, ["show", "-s", "--format=%T", "HEAD"]);
  return res.ok && res.stdout.trim() ? res.stdout.trim() : "none";
}

export function dirtyTreeHash(cwd: string): string {
  if (!isGitRepo(cwd)) return "none";
  const tmp = mkdtempSync(join(tmpdir(), "osnova-index-"));
  const indexFile = join(tmp, "index");
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    if (!git(cwd, ["read-tree", "HEAD"], env).ok) return "none";
    if (!git(cwd, ["add", "-A"], env).ok) return "none";
    const res = git(cwd, ["write-tree"], env);
    return res.ok && res.stdout.trim() ? res.stdout.trim() : "none";
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function workspaceFingerprint(cwd: string): string {
  const clean = cleanTree(cwd);
  if (clean) return "git:" + baseCommit(cwd) + ":tree:" + treeHash(cwd);
  return "git:" + baseCommit(cwd) + ":dirty:" + dirtyDigest(cwd);
}

export function bindingFingerprint(cwd: string): string {
  return baseCommit(cwd) + ":" + dirtyDigest(cwd);
}

export interface WorkspaceFingerprintComponents {
  baseCommit: string;
  dirtyDigest: string;
  cleanTree: boolean;
  treeHash?: string;
  workspaceFingerprint: string;
  bindingFingerprint: string;
}

export function computeWorkspaceFingerprint(cwd: string): WorkspaceFingerprintComponents {
  const commit = baseCommit(cwd);
  const digest = dirtyDigest(cwd);
  const clean = cleanTree(cwd);
  const tree = clean ? treeHash(cwd) : undefined;
  return {
    baseCommit: commit,
    dirtyDigest: digest,
    cleanTree: clean,
    treeHash: tree,
    workspaceFingerprint: clean ? "git:" + commit + ":tree:" + tree : "git:" + commit + ":dirty:" + digest,
    bindingFingerprint: commit + ":" + digest,
  };
}
