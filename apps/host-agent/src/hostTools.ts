import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { open, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, win32 } from "node:path";
import { promisify } from "node:util";
import type { GitSummaryResult, HostLogsResult, WorkspaceBrowseEntry, WorkspaceBrowseResult } from "@osnova-deck/protocol";
import { HostError, isSensitivePath, isWithinRoot, validateCwd } from "./util.ts";

const runExecFile = promisify(execFile);

function detectWindowsDrives(): string[] {
  if (process.platform !== "win32") return [];
  const drives: string[] = [];
  for (let code = 67; code <= 90; code++) {
    const drive = `${String.fromCharCode(code)}:\\`;
    try {
      accessSync(drive, constants.F_OK);
      drives.push(drive);
    } catch {
      // Drive not mounted.
    }
  }
  return drives;
}

export async function validateWorkspaceRoots(paths: unknown): Promise<string[]> {
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new HostError("bad-request", "Expected a non-empty list of workspace directories");
  }
  const resolved: string[] = [];
  for (const raw of paths) {
    if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) {
      throw new HostError("bad-request", "Invalid workspace path");
    }
    const trimmed = raw.trim();
    if (!isAbsolute(trimmed)) throw new HostError("bad-request", `Workspace must be an absolute path: ${trimmed}`);
    let canonical: string;
    try {
      canonical = await realpath(trimmed);
      if (!(await stat(canonical)).isDirectory()) throw new Error();
    } catch {
      throw new HostError("bad-request", `Workspace directory does not exist: ${trimmed}`);
    }
    if (isSensitivePath(canonical)) {
      throw new HostError("forbidden", `Workspace path is restricted: ${trimmed}`);
    }
    if (!resolved.includes(canonical)) resolved.push(canonical);
  }
  return resolved;
}

async function firstExistingDirectory(candidates: string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const canonical = await realpath(candidate);
      if ((await stat(canonical)).isDirectory() && !isSensitivePath(canonical)) return canonical;
    } catch {
      // Skip non-existent default roots (for example ~/Projects on a fresh server).
    }
  }
  return undefined;
}

export async function browseWorkspaces(
  allowedRoots: string[],
  requestedPath?: string,
  restrictToAllowed = false,
): Promise<WorkspaceBrowseResult> {
  const drives = restrictToAllowed ? [] : detectWindowsDrives();
  const explicit = requestedPath?.trim();
  const fallback = explicit
    ? undefined
    : (await firstExistingDirectory(allowedRoots)) ?? (restrictToAllowed ? allowedRoots[0] : homedir());
  const base = explicit || fallback || homedir();
  if (!isAbsolute(base)) throw new HostError("bad-request", "Path must be absolute");
  let canonical: string;
  if (restrictToAllowed) {
    canonical = await validateCwd(base, allowedRoots);
  } else {
    try {
      canonical = await realpath(base);
      if (!(await stat(canonical)).isDirectory()) throw new Error();
    } catch {
      throw new HostError("bad-request", "Directory does not exist");
    }
    if (isSensitivePath(canonical)) {
      throw new HostError("forbidden", "Directory access is restricted");
    }
  }

  const parentRaw = process.platform === "win32" ? win32.dirname(canonical) : dirname(canonical);
  let parent = parentRaw && parentRaw !== canonical ? parentRaw : null;
  if (parent && restrictToAllowed) {
    const canonicalRoots = (await Promise.all(allowedRoots.map(root => realpath(root).catch(() => undefined))))
      .filter((root): root is string => Boolean(root));
    if (!canonicalRoots.some(root => isWithinRoot(parent!, root)) || isSensitivePath(parent)) {
      parent = null;
    }
  }

  const dirents = await readdir(canonical, { withFileTypes: true }).catch(() => {
    throw new HostError("forbidden", "Cannot read directory");
  });
  const entries: WorkspaceBrowseEntry[] = dirents
    .filter(d => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules" && !isSensitivePath(join(canonical, d.name)))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 200)
    .map(d => ({ name: d.name, path: join(canonical, d.name), isDir: true }));

  return {
    path: canonical,
    parent,
    entries,
    roots: [...allowedRoots],
    ...(drives.length ? { drives } : {}),
  };
}

export async function readHostLogs(home: string, maxLines = 200): Promise<HostLogsResult> {
  const path = join(home, "logs", "host.log");
  const limit = Number.isFinite(maxLines) ? Math.max(10, Math.min(1000, Math.trunc(maxLines))) : 200;
  const MAX_TAIL_BYTES = 128 * 1024;
  let fh;
  try {
    fh = await open(path, "r");
    const { size } = await fh.stat();
    if (size <= 0) return { path, lines: [] };
    const len = Math.min(size, MAX_TAIL_BYTES);
    const offset = size - len;
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, offset);
    let text = buf.subarray(0, bytesRead).toString("utf8");
    if (offset > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : text;
    }
    const lines = text.split(/\r?\n/).filter(Boolean);
    return { path, lines: lines.slice(-limit) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path, lines: [] };
    throw new HostError("internal", "Could not read host logs");
  } finally {
    await fh?.close().catch(() => {});
  }
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await runExecFile("git", args, {
    cwd,
    timeout: 10_000,
    maxBuffer: 2 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export async function gitSummary(cwd: string, allowedRoots: string[]): Promise<GitSummaryResult> {
  const canonical = await validateCwd(cwd, allowedRoots);
  try {
    const statusRaw = await runGit(canonical, ["status", "--short", "--branch"]);
    const [diffStatRaw, diffRaw] = await Promise.all([
      runGit(canonical, ["diff", "--stat"]).catch(() => ""),
      runGit(canonical, ["diff", "--no-color"]).catch(() => ""),
    ]);
    const lines = statusRaw.split(/\r?\n/);
    const branchLine = lines[0]?.startsWith("## ") ? lines[0].slice(3).trim() : "";
    const statusBody = (lines[0]?.startsWith("## ") ? lines.slice(1) : lines).join("\n").trim();
    const MAX_DIFF = 64 * 1024;
    const truncated = diffRaw.length > MAX_DIFF;
    const diff = truncated ? diffRaw.slice(0, MAX_DIFF) + "\n… (diff truncated)" : diffRaw;
    return {
      branch: branchLine || "HEAD",
      status: statusBody,
      diffStat: diffStatRaw.trim(),
      diff: diff.trim(),
      truncated,
      clean: statusBody.length === 0 && diffRaw.trim().length === 0,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/not a git repository/i.test(message)) {
      throw new HostError("bad-request", "Папка не является Git-репозиторием");
    }
    throw new HostError("agent-error", "Не удалось выполнить git status/diff");
  }
}
