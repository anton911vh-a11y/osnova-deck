import { spawnSync } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createIsolatedCopy, readWorktreeRecords, removeIsolatedCopy, sweepWorktrees } from "../src/worktrees.ts";

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "osnova-wt-src-"));
  dirs.push(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  await writeFile(join(dir, "a.txt"), "alpha\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

async function initHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "osnova-deck-home-"));
  dirs.push(home);
  return home;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

it("creates an isolated clone detached at baseCommit with origin removed and a real .git dir", async () => {
  const src = await initRepo();
  const home = await initHome();
  const base = git(src, ["rev-parse", "HEAD"]);
  const { tempDir, record } = await createIsolatedCopy({
    home, roomId: "room_1", assignmentId: "asg-1", localRepo: src, baseCommit: base, mode: "isolated-clone",
  });
  expect(record.mode).toBe("isolated-clone");
  expect(record.status).toBe("active");
  // Detached HEAD at baseCommit.
  expect(git(tempDir, ["rev-parse", "HEAD"])).toBe(base);
  expect(git(tempDir, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("HEAD");
  // Origin (and any remote) removed.
  expect(git(tempDir, ["remote"])).toBe("");
  // .git is a real directory (no worktree file / commondir pointer back to source).
  const dotGit = await stat(join(tempDir, ".git"));
  expect(dotGit.isDirectory()).toBe(true);
  await expect(readFile(join(tempDir, ".git", "objects", "info", "alternates"), "utf8")).rejects.toThrow();
  // Source repo is untouched.
  expect(git(src, ["rev-parse", "HEAD"])).toBe(base);
  expect(git(src, ["remote"])).toBe("");
  // The record is persisted in meta/worktrees.jsonl.
  const records = await readWorktreeRecords(home);
  expect(records.some((r) => r.path === tempDir && r.status === "active")).toBe(true);
  await removeIsolatedCopy(home, tempDir);
  await expect(access(tempDir)).rejects.toThrow();
  const after = await readWorktreeRecords(home);
  expect(after.find((r) => r.path === tempDir)?.status).toBe("cleaned");
});

it("creates an archive copy with files but no .git", async () => {
  const src = await initRepo();
  const home = await initHome();
  const base = git(src, ["rev-parse", "HEAD"]);
  const { tempDir } = await createIsolatedCopy({
    home, roomId: "room_1", assignmentId: "asg-archive", localRepo: src, baseCommit: base, mode: "archive",
  });
  expect(await readFile(join(tempDir, "a.txt"), "utf8")).toBe("alpha\n");
  await expect(access(join(tempDir, ".git"))).rejects.toThrow();
  await removeIsolatedCopy(home, tempDir);
  await expect(access(tempDir)).rejects.toThrow();
});

it("sweeps only expired records past their lease TTL", async () => {
  const src = await initRepo();
  const home = await initHome();
  const base = git(src, ["rev-parse", "HEAD"]);
  const expired = await createIsolatedCopy({
    home, roomId: "room_1", assignmentId: "asg-old", localRepo: src, baseCommit: base, mode: "isolated-clone", leaseExpiresAt: Date.now() - 1000,
  });
  const active = await createIsolatedCopy({
    home, roomId: "room_1", assignmentId: "asg-live", localRepo: src, baseCommit: base, mode: "isolated-clone", leaseExpiresAt: Date.now() + 60_000,
  });
  const removed = await sweepWorktrees(home);
  expect(removed).toContain(expired.tempDir);
  expect(removed).not.toContain(active.tempDir);
  await expect(access(expired.tempDir)).rejects.toThrow();
  // Active copy survives.
  await expect(readFile(join(active.tempDir, "a.txt"), "utf8")).resolves.toBe("alpha\n");
  await removeIsolatedCopy(home, active.tempDir);
});
