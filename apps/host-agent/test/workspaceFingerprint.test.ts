import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  baseCommit, bindingFingerprint, cleanTree, computeWorkspaceFingerprint, dirtyDigest, dirtyTreeHash,
  isGitRepo, listWorkspaceFiles, treeHash, workspaceFingerprint,
} from "../src/workspaceFingerprint.ts";

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout;
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "osnova-fp-"));
  dirs.push(dir);
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  git(dir, ["config", "commit.gpgsign", "false"]);
  return dir;
}

function commitAll(dir: string, msg: string): void {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", msg]);
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

it("reports a clean tree with tree hash and git:...:tree:... fingerprint", async () => {
  const dir = await initRepo();
  await writeFile(join(dir, "a.txt"), "alpha\n");
  await mkdir(join(dir, "sub"), { recursive: true });
  await writeFile(join(dir, "sub", "b.txt"), "beta\n");
  commitAll(dir, "init");
  expect(isGitRepo(dir)).toBe(true);
  expect(cleanTree(dir)).toBe(true);
  const fp = computeWorkspaceFingerprint(dir);
  expect(fp.cleanTree).toBe(true);
  expect(fp.baseCommit).toBe(git(dir, ["rev-parse", "HEAD"]).trim());
  expect(fp.treeHash).toBe(git(dir, ["show", "-s", "--format=%T", "HEAD"]).trim());
  expect(fp.workspaceFingerprint).toBe(`git:${fp.baseCommit}:tree:${fp.treeHash}`);
  expect(fp.bindingFingerprint).toBe(`${fp.baseCommit}:${fp.dirtyDigest}`);
  expect(listWorkspaceFiles(dir)).toEqual(["a.txt", "sub/b.txt"]);
});

it("detects a modified tracked file as dirty and changes the dirty digest", async () => {
  const dir = await initRepo();
  await writeFile(join(dir, "a.txt"), "alpha\n");
  commitAll(dir, "init");
  const cleanDigest = dirtyDigest(dir);
  await writeFile(join(dir, "a.txt"), "alpha-changed\n");
  expect(cleanTree(dir)).toBe(false);
  expect(dirtyDigest(dir)).not.toBe(cleanDigest);
  const fp = workspaceFingerprint(dir);
  expect(fp).toMatch(/^git:[0-9a-f]{40}:dirty:[0-9a-f]{64}$/);
});

it("includes untracked-unignored files in the fingerprint but ignores .gitignore and .osnova-deck", async () => {
  const dir = await initRepo();
  await writeFile(join(dir, "a.txt"), "alpha\n");
  await writeFile(join(dir, ".gitignore"), "*.log\n");
  commitAll(dir, "init");
  expect(cleanTree(dir)).toBe(true);
  // Untracked, unignored file makes the tree dirty.
  await writeFile(join(dir, "extra.txt"), "extra\n");
  expect(cleanTree(dir)).toBe(false);
  expect(listWorkspaceFiles(dir)).toContain("extra.txt");
  const withUntracked = dirtyDigest(dir);
  await writeFile(join(dir, "extra.txt"), "extra-2\n");
  expect(dirtyDigest(dir)).not.toBe(withUntracked);
  // Ignored files and .osnova-deck are excluded from F and from cleanTree.
  await writeFile(join(dir, "ignored.log"), "noise\n");
  await mkdir(join(dir, ".osnova-deck"), { recursive: true });
  await writeFile(join(dir, ".osnova-deck", "secret.txt"), "secret\n");
  const files = listWorkspaceFiles(dir);
  expect(files).not.toContain("ignored.log");
  expect(files).not.toContain(".osnova-deck/secret.txt");
  expect(files.every((f) => !f.startsWith(".osnova-deck/"))).toBe(true);
});

it("computes dirtyTreeHash via a temp index without mutating the original index", async () => {
  const dir = await initRepo();
  await writeFile(join(dir, "a.txt"), "alpha\n");
  commitAll(dir, "init");
  const originalIndex = git(dir, ["write-tree"]).trim();
  await writeFile(join(dir, "b.txt"), "beta\n");
  const dirty = dirtyTreeHash(dir);
  expect(dirty).toMatch(/^[0-9a-f]{40}$/);
  expect(dirty).not.toBe(originalIndex);
  expect(git(dir, ["write-tree"]).trim()).toBe(originalIndex);
});

it("returns none for a non-git directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "osnova-nogit-"));
  dirs.push(dir);
  expect(isGitRepo(dir)).toBe(false);
  expect(baseCommit(dir)).toBe("none");
  expect(treeHash(dir)).toBe("none");
  expect(cleanTree(dir)).toBe(false);
  expect(bindingFingerprint(dir)).toBe("none:" + dirtyDigest(dir));
});
