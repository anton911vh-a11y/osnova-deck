import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RelayIdentity { keyId: string; publicKey: string; privateKey: string }
export interface RelayKeyChainEntry { relayKeyId: string; publicKey: string; signedByPrevious: string | null; signature: string; validFrom: number; validUntil: number }
export interface RelayKeyRing { version: 1; current: RelayIdentity; previous: RelayIdentity[]; chain: RelayKeyChainEntry[]; createdAt: number }
export interface HostCertificate { hostId: string; keyId: string; hostPublicKey: string; relayKeyId: string; issuedAt: number; expiresAt: number; signature: string }

/** RFC 8785-style canonical JSON for signing small objects. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const rec = value as Record<string, unknown>;
  return "{" + Object.keys(rec).filter(k => rec[k] !== undefined).sort().map(k => JSON.stringify(k) + ":" + canonicalJson(rec[k])).join(",") + "}";
}
export function sha256Hex(value: string | Buffer): string { return createHash("sha256").update(value).digest("hex"); }

export function signRelayPayload(identity: RelayIdentity, payload: unknown): string {
  const key = createPrivateKey({ key: Buffer.from(identity.privateKey, "base64"), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(canonicalJson(payload), "utf8"), key).toString("base64");
}
export function verifyRelayPayload(publicKey: string, payload: unknown, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(canonicalJson(payload), "utf8"), key, Buffer.from(signature, "base64"));
  } catch { return false; }
}

function newKeyPair(): RelayIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const priv = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const keyId = "rk-" + sha256Hex(Buffer.from(pub, "base64")).slice(0, 16);
  return { keyId, publicKey: pub, privateKey: priv };
}

function ringPath(dataDir: string): string { return join(dataDir, "relay-data", "relay-identity.json"); }

/** Load or create the relay key ring (current key + previous keys + rotation chain). */
export function loadOrCreateRelayKeyRing(dataDir: string): RelayKeyRing {
  const dir = join(dataDir, "relay-data");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = ringPath(dataDir);
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as Partial<RelayKeyRing> & Partial<RelayIdentity>;
    if (stored.current && stored.current.keyId && stored.current.publicKey && stored.current.privateKey) {
      return { version: 1, current: stored.current as RelayIdentity, previous: Array.isArray(stored.previous) ? stored.previous : [], chain: Array.isArray(stored.chain) ? stored.chain : [], createdAt: typeof stored.createdAt === "number" ? stored.createdAt : Date.now() };
    }
    if (typeof stored.keyId === "string" && typeof stored.publicKey === "string" && typeof stored.privateKey === "string") {
      // Migrate legacy single-key file.
      const current: RelayIdentity = { keyId: stored.keyId, publicKey: stored.publicKey, privateKey: stored.privateKey };
      const now = Date.now();
      const ring: RelayKeyRing = { version: 1, current, previous: [], chain: [{ relayKeyId: current.keyId, publicKey: current.publicKey, signedByPrevious: null, signature: "", validFrom: now, validUntil: now + 365 * 24 * 3600_000 }], createdAt: typeof stored.createdAt === "number" ? stored.createdAt : now };
      writeFileSync(path, JSON.stringify(ring, null, 2) + "\n", { mode: 0o600 });
      return ring;
    }
  } catch { /* create below */ }
  const current = newKeyPair();
  const now = Date.now();
  const ring: RelayKeyRing = { version: 1, current, previous: [], chain: [{ relayKeyId: current.keyId, publicKey: current.publicKey, signedByPrevious: null, signature: "", validFrom: now, validUntil: now + 365 * 24 * 3600_000 }], createdAt: now };
  writeFileSync(path, JSON.stringify(ring, null, 2) + "\n", { mode: 0o600 });
  return ring;
}

/** Rotate the relay key: the new key is signed by the previous one (chain), old keys remain valid for overlap. */
export function rotateRelayKey(dataDir: string, overlapMs = 24 * 3600_000): RelayKeyRing {
  const ring = loadOrCreateRelayKeyRing(dataDir);
  const now = Date.now();
  const next = newKeyPair();
  const validFrom = now;
  const validUntil = now + 365 * 24 * 3600_000;
  const signedBody = { relayKeyId: next.keyId, publicKey: next.publicKey, signedByPrevious: ring.current.keyId, validFrom, validUntil };
  const signature = signRelayPayload(ring.current, signedBody);
  for (const entry of ring.chain) { if (entry.relayKeyId === ring.current.keyId) entry.validUntil = now + overlapMs; }
  const updated: RelayKeyRing = {
    version: 1, current: next,
    previous: [...ring.previous, ring.current],
    chain: [...ring.chain.filter(e => e.relayKeyId !== next.keyId), { ...signedBody, signature }],
    createdAt: ring.createdAt,
  };
  writeFileSync(ringPath(dataDir), JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 });
  return updated;
}

/** Verify that a chain entry is signed by the previous relay key (or is the root). */
export function verifyRelayChain(chain: RelayKeyChainEntry[]): boolean {
  if (!chain.length) return false;
  for (let i = 1; i < chain.length; i += 1) {
    const entry = chain[i];
    const prev = chain.find(e => e.relayKeyId === entry.signedByPrevious);
    if (!prev || !entry.signature) return false;
    const { signature, ...body } = entry;
    if (!verifyRelayPayload(prev.publicKey, body, signature)) return false;
  }
  return true;
}

/** Relay signs hostCertificate binding a host key to the relay key. */
export function createHostCertificate(relay: RelayIdentity, host: { hostId: string; keyId: string; hostPublicKey: string }, ttlMs = 365 * 24 * 3600_000): HostCertificate {
  const now = Date.now();
  const body = { hostId: host.hostId, keyId: host.keyId, hostPublicKey: host.hostPublicKey, relayKeyId: relay.keyId, issuedAt: now, expiresAt: now + ttlMs };
  return { ...body, signature: signRelayPayload(relay, body) };
}

export function verifyHostCertificate(relayPublicKey: string, cert: HostCertificate): boolean {
  if (!cert || typeof cert.signature !== "string") return false;
  const { signature, ...body } = cert;
  if (typeof body.expiresAt === "number" && body.expiresAt < Date.now()) return false;
  return verifyRelayPayload(relayPublicKey, body, signature);
}

/** Verify a host proof for pairing: Ed25519 over JCS{codeHash, hostPublicKey, keyId, nonce, hostName, platform}. */
export function verifyHostProof(hostPublicKey: string, proof: string, fields: { codeHash: string; hostPublicKey: string; keyId: string; nonce: string; hostName: string; platform: string }): boolean {
  return verifyRelayPayload(hostPublicKey, fields, proof);
}
