import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyHostPayload } from "./roomCrypto.ts";

export interface RelayChainEntry { relayKeyId: string; publicKey: string; signedByPrevious: string | null; signature: string; validFrom?: number; validUntil?: number }
export interface RelayPin {
  pinnedRelayKeyId: string; relayPublicKey: string; pinnedAt: number; validUntil?: number;
  previousRelayKeyIds?: string[]; chain?: RelayChainEntry[]; minimumAcceptedVersion?: number; hostCertificate?: Record<string, unknown>;
}

export function verifyRelayChain(chain: RelayChainEntry[]): boolean {
  if (!Array.isArray(chain) || chain.length === 0) return false;
  for (let i = 1; i < chain.length; i += 1) {
    const entry = chain[i];
    const prev = chain.find(e => e.relayKeyId === entry.signedByPrevious);
    if (!prev || !entry.signature) return false;
    const { signature, ...body } = entry;
    try { if (!verifyHostPayload(prev.publicKey, body, signature)) return false; } catch { return false; }
  }
  return true;
}

export function readRelayPin(home: string): RelayPin | undefined {
  try { return JSON.parse(readFileSync(join(home, "relay-pin.json"), "utf8")) as RelayPin; } catch { return undefined; }
}

/** Accept relay key from hello-ok. A pinned key is trusted; a rotated key is accepted only via a chain signed by the pinned/previous key with overlap. */
export function acceptHelloRelayKey(home: string, frame: { relayKeyId?: string; relayPublicKey?: string; relayKeyChain?: RelayChainEntry[] }): void {
  if (typeof frame.relayKeyId !== "string" || typeof frame.relayPublicKey !== "string") return;
  const chain = Array.isArray(frame.relayKeyChain) ? frame.relayKeyChain : [];
  if (chain.length > 1 && !verifyRelayChain(chain)) return;
  const existing = readRelayPin(home);
  const now = Date.now();
  const pinFor = (keyId: string, publicKey: string, previous: string[], hostCertificate?: Record<string, unknown>): RelayPin => ({
    pinnedRelayKeyId: keyId, relayPublicKey: publicKey, pinnedAt: now, previousRelayKeyIds: previous,
    chain: chain.length ? chain : [{ relayKeyId: keyId, publicKey, signedByPrevious: null, signature: "" }],
    minimumAcceptedVersion: 1, ...(hostCertificate ? { hostCertificate } : {}),
  });
  if (!existing) {
    writeFileSync(join(home, "relay-pin.json"), JSON.stringify(pinFor(frame.relayKeyId, frame.relayPublicKey, [])) + "\n", { mode: 0o600 });
    return;
  }
  if (existing.pinnedRelayKeyId === frame.relayKeyId) {
    if (chain.length) writeFileSync(join(home, "relay-pin.json"), JSON.stringify({ ...existing, chain }) + "\n", { mode: 0o600 });
    return;
  }
  const entry = chain.find(e => e.relayKeyId === frame.relayKeyId);
  if (!entry) return;
  const trustedPrevious = new Set([existing.pinnedRelayKeyId, ...(existing.previousRelayKeyIds ?? [])]);
  if (!entry.signedByPrevious || !trustedPrevious.has(entry.signedByPrevious)) return;
  // Require remaining overlap of at least 24h for the old key before accepting the rotated key.
  const oldEntry = chain.find(e => e.relayKeyId === existing.pinnedRelayKeyId);
  if (oldEntry && typeof oldEntry.validUntil === "number" && oldEntry.validUntil - now < 24 * 3600_000) return;
  if (entry.validUntil !== undefined && entry.validUntil < now) return;
  const previous = Array.from(new Set([...(existing.previousRelayKeyIds ?? []), existing.pinnedRelayKeyId]));
  writeFileSync(join(home, "relay-pin.json"), JSON.stringify(pinFor(frame.relayKeyId, frame.relayPublicKey, previous, existing.hostCertificate)) + "\n", { mode: 0o600 });
}
