import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { HostSignedBindingsSync } from "@osnova-deck/protocol";
import { signHostPayload, verifyHostPayload, type HostIdentity } from "./roomCrypto.ts";

/** Section 18.4 / 17.9: local bindings store + HostSignedBindingsSync build/sign/verify. */

export interface WorkspaceBindingRecord {
  roomId: string;
  path: string;
  access: "readwrite" | "readonly" | "none";
  canRunTests: boolean;
  createdAt: number;
  updatedAt: number;
  removed?: boolean;
}

export interface WorkspacesFile {
  version: 1;
  bindings: WorkspaceBindingRecord[];
}

export function workspacesPath(home: string): string {
  return join(home, "workspaces.json");
}

export function revisionsPath(home: string): string {
  return join(home, "bindings-revisions.json");
}

async function atomicWrite(path: string, data: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID() + ".tmp";
  await writeFile(tmp, data, { encoding: "utf8", mode: 0o600, flag: "wx" });
  await rename(tmp, path);
}

export async function loadWorkspaces(home: string): Promise<WorkspacesFile> {
  try {
    const parsed = JSON.parse(await readFile(workspacesPath(home), "utf8")) as Partial<WorkspacesFile>;
    return { version: 1, bindings: Array.isArray(parsed.bindings) ? parsed.bindings : [] };
  } catch {
    return { version: 1, bindings: [] };
  }
}

export async function saveWorkspaces(home: string, ws: WorkspacesFile): Promise<void> {
  await atomicWrite(workspacesPath(home), JSON.stringify(ws, null, 2) + "\n");
}

export async function listBindings(home: string): Promise<WorkspaceBindingRecord[]> {
  return (await loadWorkspaces(home)).bindings;
}

export async function setBinding(
  home: string,
  input: { roomId: string; path: string; access: "readwrite" | "readonly"; canRunTests: boolean },
): Promise<WorkspaceBindingRecord> {
  const ws = await loadWorkspaces(home);
  const now = Date.now();
  const canonicalPath = resolve(input.path);
  const existing = ws.bindings.find((b) => b.roomId === input.roomId);
  let record: WorkspaceBindingRecord;
  if (existing) {
    record = { ...existing, path: canonicalPath, access: input.access, canRunTests: input.canRunTests, updatedAt: now, removed: false };
  } else {
    record = { roomId: input.roomId, path: canonicalPath, access: input.access, canRunTests: input.canRunTests, createdAt: now, updatedAt: now };
  }
  ws.bindings = [...ws.bindings.filter((b) => b.roomId !== input.roomId), record];
  await saveWorkspaces(home, ws);
  return record;
}

export async function removeBinding(home: string, roomId: string): Promise<WorkspaceBindingRecord | null> {
  const ws = await loadWorkspaces(home);
  const existing = ws.bindings.find((b) => b.roomId === roomId);
  if (!existing) return null;
  const record: WorkspaceBindingRecord = { ...existing, access: "none", removed: true, updatedAt: Date.now() };
  ws.bindings = ws.bindings.map((b) => (b.roomId === roomId ? record : b));
  await saveWorkspaces(home, ws);
  return record;
}

export async function loadRevisions(home: string): Promise<Record<string, number>> {
  try {
    const parsed = JSON.parse(await readFile(revisionsPath(home), "utf8")) as Record<string, number>;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function saveRevisions(home: string, map: Record<string, number>): Promise<void> {
  await atomicWrite(revisionsPath(home), JSON.stringify(map, null, 2) + "\n");
}

export function revisionKey(hostId: string, roomId: string): string {
  return hostId + ":" + roomId;
}

export async function currentRevision(home: string, hostId: string, roomId: string): Promise<number> {
  return (await loadRevisions(home))[revisionKey(hostId, roomId)] ?? 0;
}

/** Monotonic per (hostId, roomId): incremented on every set/remove/change. */
export async function nextRevision(home: string, hostId: string, roomId: string): Promise<number> {
  const map = await loadRevisions(home);
  const key = revisionKey(hostId, roomId);
  const next = (map[key] ?? 0) + 1;
  map[key] = next;
  await saveRevisions(home, map);
  return next;
}

export interface BuildBindingsSyncOptions {
  hostId: string;
  roomId: string;
  access: "readwrite" | "readonly" | "none";
  canRunTests: boolean;
  gitCommit: string;
  dirtyDigest: string;
  bindingFingerprint: string;
  revision: number;
  removed?: boolean;
  issuedAt?: number;
  expiresAt?: number;
  nonce?: string;
}

/** Build and Ed25519-sign a HostSignedBindingsSync envelope (signature covers everything except `signature`). */
export function buildBindingsSync(identity: HostIdentity, opts: BuildBindingsSyncOptions): HostSignedBindingsSync {
  const issuedAt = opts.issuedAt ?? Date.now();
  const expiresAt = opts.expiresAt ?? issuedAt + 5 * 60_000;
  const nonce = opts.nonce ?? randomUUID();
  const payload: HostSignedBindingsSync["payload"] = {
    revision: opts.revision,
    roomId: opts.roomId,
    access: opts.access,
    canRunTests: opts.canRunTests,
    gitCommit: opts.gitCommit,
    dirtyDigest: opts.dirtyDigest,
    bindingFingerprint: opts.bindingFingerprint,
  };
  if (opts.removed) payload.removed = true;
  const signedPart = {
    schemaVersion: 1 as const,
    kind: "bindings.sync" as const,
    hostId: opts.hostId,
    keyId: identity.keyId,
    revision: opts.revision,
    issuedAt,
    expiresAt,
    nonce,
    payload,
  };
  return { ...signedPart, signature: signHostPayload(identity, signedPart) };
}

export interface VerifyBindingsSyncOptions {
  now?: number;
  maxSkewMs?: number;
  lastRevision?: number;
}

/** Verify signature, timestamps and (optionally) revision monotonicity. Returns null on success. */
export function verifyBindingsSync(sync: HostSignedBindingsSync, publicKey: string, opts: VerifyBindingsSyncOptions = {}): string | null {
  if (!sync || typeof sync !== "object" || typeof sync.signature !== "string") return "missing signature";
  const { signature, ...signedPart } = sync;
  if (!verifyHostPayload(publicKey, signedPart, signature)) return "signature mismatch";
  const now = opts.now ?? Date.now();
  const skew = opts.maxSkewMs ?? 5 * 60_000;
  if (typeof sync.issuedAt !== "number" || typeof sync.expiresAt !== "number") return "timestamps missing";
  if (sync.issuedAt > now + skew) return "issuedAt in the future";
  if (sync.expiresAt < now - skew) return "expired";
  if (sync.expiresAt <= sync.issuedAt) return "invalid expiry";
  if (typeof opts.lastRevision === "number" && sync.revision <= opts.lastRevision) return "stale-binding";
  return null;
}
