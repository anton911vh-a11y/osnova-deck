import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { loadOrCreateHostIdentity, signHostPayload } from "../src/roomCrypto.ts";
import { acceptHelloRelayKey, readRelayPin } from "../src/relayPin.ts";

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
