import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { canonicalJson, loadOrCreateHostIdentity, sha256Hex, signHostPayload } from "../src/roomCrypto.ts";
import { acceptHelloRelayKey, readRelayPin, verifyCommandEnvelope } from "../src/relayPin.ts";

async function makeChain() {
  const oldHome = await mkdtemp(join(tmpdir(), "relay-old-"));
  const newHome = await mkdtemp(join(tmpdir(), "relay-new-"));
  const oldKey = await loadOrCreateHostIdentity(oldHome);
  const newKey = await loadOrCreateHostIdentity(newHome);
  const now = Date.now();
  const oldEntry = { relayKeyId: oldKey.keyId, publicKey: oldKey.publicKey, signedByPrevious: null, signature: "", validFrom: now - 1000, validUntil: now + 48 * 3600_000 };
  const body = { relayKeyId: newKey.keyId, publicKey: newKey.publicKey, signedByPrevious: oldKey.keyId, validFrom: now, validUntil: now + 365 * 24 * 3600_000 };
  const newEntry = { ...body, signature: signHostPayload(oldKey, body) };
  return { oldHome, newHome, oldEntry, newEntry, oldKey, newKey };
}

it("pins the first relay key and accepts a rotated key only via a signed previous chain", async () => {
  const home = await mkdtemp(join(tmpdir(), "relay-pin-"));
  try {
    const { oldEntry, newEntry, oldKey, newKey } = await makeChain();
    acceptHelloRelayKey(home, { relayKeyId: oldKey.keyId, relayPublicKey: oldKey.publicKey, relayKeyChain: [oldEntry] });
    expect(readRelayPin(home)?.pinnedRelayKeyId).toBe(oldKey.keyId);
    acceptHelloRelayKey(home, { relayKeyId: newKey.keyId, relayPublicKey: newKey.publicKey, relayKeyChain: [oldEntry, newEntry] });
    const pin = readRelayPin(home);
    expect(pin?.pinnedRelayKeyId).toBe(newKey.keyId);
    expect(pin?.previousRelayKeyIds).toContain(oldKey.keyId);
    expect(pin?.chain?.length).toBe(2);
  } finally { await rm(home, { recursive: true, force: true }); }
});

it("rejects a tampered rotation chain and leaves the pin unchanged", async () => {
  const home = await mkdtemp(join(tmpdir(), "relay-pin-bad-"));
  try {
    const { oldEntry, newEntry, oldKey, newKey } = await makeChain();
    acceptHelloRelayKey(home, { relayKeyId: oldKey.keyId, relayPublicKey: oldKey.publicKey, relayKeyChain: [oldEntry] });
    const tampered = { ...newEntry, publicKey: "AAAA" };
    acceptHelloRelayKey(home, { relayKeyId: newKey.keyId, relayPublicKey: newKey.publicKey, relayKeyChain: [oldEntry, tampered] });
    expect(readRelayPin(home)?.pinnedRelayKeyId).toBe(oldKey.keyId);
  } finally { await rm(home, { recursive: true, force: true }); }
});

it("verifies relay-signed command envelopes: valid, tampered, replay and expired", async () => {
  const { oldEntry, newEntry, oldKey, newKey } = await makeChain();
  const pin = { pinnedRelayKeyId: newKey.keyId, relayPublicKey: newKey.publicKey, pinnedAt: Date.now(), previousRelayKeyIds: [oldKey.keyId], chain: [oldEntry, newEntry] };
  const payload = { roomId: "room_1", x: 1 };
  const now = Date.now();
  const body = { commandId: "c1", roomId: "room_1", actor: { kind: "service", id: "relay" }, issuedAt: now, expiresAt: now + 60_000, nonce: "n1", consentEpoch: 0, payloadSha256: sha256Hex(canonicalJson(payload)), relayKeyId: newKey.keyId };
  const envelope = { ...body, signature: signHostPayload(newKey, body) };
  const seen = new Map<string, number>();
  expect(verifyCommandEnvelope(pin, envelope, payload, seen)).toBe(true);
  expect(verifyCommandEnvelope(pin, envelope, payload, seen)).toBe(false); // replay nonce
  expect(verifyCommandEnvelope(pin, envelope, { roomId: "room_1", x: 2 }, new Map())).toBe(false); // payload hash mismatch
  const oldBody = { ...body, nonce: "n2", relayKeyId: oldKey.keyId };
  expect(verifyCommandEnvelope(pin, { ...oldBody, signature: signHostPayload(oldKey, oldBody) }, payload, new Map())).toBe(true); // previous key during overlap
  const expiredBody = { ...body, nonce: "n3", issuedAt: now - 120_000, expiresAt: now - 60_000 };
  expect(verifyCommandEnvelope(pin, { ...expiredBody, signature: signHostPayload(newKey, expiredBody) }, payload, new Map())).toBe(false);
  expect(verifyCommandEnvelope(undefined, undefined, payload, new Map())).toBe(true); // legacy host without pin
});

