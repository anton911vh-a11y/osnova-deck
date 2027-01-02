import { spawnSync } from "node:child_process";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  buildBindingsSync, currentRevision, listBindings, nextRevision, removeBinding, setBinding, verifyBindingsSync, workspacesPath,
} from "../src/bindings.ts";
import { loadOrCreateHostIdentity, signHostPayload, verifyHostPayload } from "../src/roomCrypto.ts";
import { computeWorkspaceFingerprint } from "../src/workspaceFingerprint.ts";

const dirs: string[] = [];

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  return res.stdout.trim();
}

async function initHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "osnova-bind-home-"));
  dirs.push(home);
  return home;
}

async function initRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "osnova-bind-repo-"));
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

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

it("writes a 0600 workspaces.json and lists bindings", async () => {
  const home = await initHome();
  const repo = await initRepo();
  const rec = await setBinding(home, { roomId: "room_1", path: repo, access: "readwrite", canRunTests: true });
  expect(rec).toMatchObject({ roomId: "room_1", access: "readwrite", canRunTests: true });
  expect((await stat(workspacesPath(home))).mode & 0o777).toBe(0o600);
  const list = await listBindings(home);
  expect(list).toHaveLength(1);
  expect(list[0].roomId).toBe("room_1");
  expect(list[0].path).toBe(repo);
});

it("removes a binding as a terminal access:none tombstone", async () => {
  const home = await initHome();
  const repo = await initRepo();
  await setBinding(home, { roomId: "room_1", path: repo, access: "readwrite", canRunTests: true });
  const removed = await removeBinding(home, "room_1");
  expect(removed?.access).toBe("none");
  expect(removed?.removed).toBe(true);
  expect(await removeBinding(home, "missing")).toBeNull();
});

it("keeps a monotonic revision per (hostId, roomId)", async () => {
  const home = await initHome();
  expect(await currentRevision(home, "h1", "room_1")).toBe(0);
  expect(await nextRevision(home, "h1", "room_1")).toBe(1);
  expect(await nextRevision(home, "h1", "room_1")).toBe(2);
  expect(await nextRevision(home, "h1", "room_2")).toBe(1);
  expect(await currentRevision(home, "h1", "room_1")).toBe(2);
  expect(await currentRevision(home, "h1", "room_2")).toBe(1);
});

it("signs and verifies HostSignedBindingsSync and detects tampering, expiry and replay", async () => {
  const home = await initHome();
  const repo = await initRepo();
  const identity = await loadOrCreateHostIdentity(home);
  const fp = computeWorkspaceFingerprint(repo);
  const revision = await nextRevision(home, "h1", "room_1");
  const sync = buildBindingsSync(identity, {
    hostId: "h1", roomId: "room_1", access: "readwrite", canRunTests: true,
    gitCommit: fp.baseCommit, dirtyDigest: fp.dirtyDigest, bindingFingerprint: fp.bindingFingerprint,
    revision,
  });
  expect(sync.keyId).toBe(identity.keyId);
  expect(sync.payload.revision).toBe(revision);
  expect(verifyBindingsSync(sync, identity.publicKey)).toBeNull();
  // Tampering with the payload breaks the signature.
  const tampered = { ...sync, payload: { ...sync.payload, access: "none" as const } };
  expect(verifyBindingsSync(tampered, identity.publicKey)).toMatch(/signature/i);
  // Expired envelope is rejected.
  const expired = buildBindingsSync(identity, {
    hostId: "h1", roomId: "room_1", access: "readwrite", canRunTests: true,
    gitCommit: fp.baseCommit, dirtyDigest: fp.dirtyDigest, bindingFingerprint: fp.bindingFingerprint,
    revision, issuedAt: Date.now() - 900_000, expiresAt: Date.now() - 600_000,
  });
  expect(verifyBindingsSync(expired, identity.publicKey)).toMatch(/expired/i);
  // Replay: a newer revision then an old one is stale.
  const newer = buildBindingsSync(identity, {
    hostId: "h1", roomId: "room_1", access: "readonly", canRunTests: false,
    gitCommit: fp.baseCommit, dirtyDigest: fp.dirtyDigest, bindingFingerprint: fp.bindingFingerprint,
    revision: revision + 1,
  });
  expect(verifyBindingsSync(newer, identity.publicKey, { lastRevision: revision })).toBeNull();
  expect(verifyBindingsSync(sync, identity.publicKey, { lastRevision: revision + 1 })).toBe("stale-binding");
});

it("never leaks local paths into produced fingerprint/sync data", async () => {
  const home = await initHome();
  const repo = await initRepo();
  const identity = await loadOrCreateHostIdentity(home);
  const fp = computeWorkspaceFingerprint(repo);
  const revision = await nextRevision(home, "h1", "room_1");
  const sync = buildBindingsSync(identity, {
    hostId: "h1", roomId: "room_1", access: "readwrite", canRunTests: true,
    gitCommit: fp.baseCommit, dirtyDigest: fp.dirtyDigest, bindingFingerprint: fp.bindingFingerprint,
    revision,
  });
  const serialized = JSON.stringify(sync);
  // Local absolute paths (repo, home, any tempDir) must never appear in produced data.
  for (const secret of [repo, home]) {
    expect(serialized.includes(secret)).toBe(false);
  }
  expect(fp.workspaceFingerprint.includes(repo)).toBe(false);
  expect(fp.bindingFingerprint.includes(repo)).toBe(false);
  expect(fp.dirtyDigest.includes(repo)).toBe(false);
  expect(sync.payload.bindingFingerprint.includes(repo)).toBe(false);
});

it("uses the same host signing primitives for bindings as for receipts", async () => {
  const home = await initHome();
  const identity = await loadOrCreateHostIdentity(home);
  const payload = { b: 2, a: [1, { z: 9, y: 8 }] };
  const sig = signHostPayload(identity, payload);
  expect(verifyHostPayload(identity.publicKey, payload, sig)).toBe(true);
  expect(verifyHostPayload(identity.publicKey, { ...payload, b: 3 }, sig)).toBe(false);
});
