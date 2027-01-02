import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { AuthResponse, PairingCode } from "../../protocol/src/index.ts";
import { createRelayServer } from "../src/server.ts";
import { canonicalJson, loadOrCreateRelayKeyRing, rotateRelayKey, verifyRelayChain, verifyRelayPayload } from "../src/relayKeys.ts";

const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

async function issueCode(relayUrl: string, token: string): Promise<string> {
  const res = await fetch(relayUrl + "/v1/pairing/codes", { method: "POST", headers: { Authorization: "Bearer " + token } });
  expect(res.status).toBe(201);
  return (await res.json() as PairingCode).code;
}

it("verifies host PoP, stores host key and returns a relay-signed hostCertificate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "osnova-pop-"));
  const relay = await createRelayServer({ port: 0, dataDir: dir });
  try {
    const reg = await fetch(relay.url + "/v1/auth/register", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "pop@example.com", password: "example password", displayName: "Pop" }) });
    expect(reg.status).toBe(201);
    const token = (await reg.json() as AuthResponse).accessToken;
    const code = await issueCode(relay.url, token);
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const hostPublicKey = publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const keyId = "hk-pop-test";
    const nonce = "nonce-1";
    const hostName = "Pop Mac";
    const platform = "darwin-arm64";
    const proofBody = { codeHash: sha256(code), hostPublicKey, keyId, nonce, hostName, platform };
    const proof = sign(null, Buffer.from(canonicalJson(proofBody), "utf8"), privateKey).toString("base64");
    const res = await fetch(relay.url + "/v1/pairing/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, host: { name: hostName, platform, version: "1.0.0", agents: [] }, keyId, hostPublicKey, nonce, proof }) });
    expect(res.status).toBe(200);
    const claim = await res.json() as { relayKeyId: string; relayPublicKey: string; hostCertificate: { hostId: string; keyId: string; hostPublicKey: string; relayKeyId: string; issuedAt: number; expiresAt: number; signature: string } };
    expect(claim.relayKeyId).toMatch(/^rk-/);
    const { signature, ...certBody } = claim.hostCertificate;
    expect(verifyRelayPayload(claim.relayPublicKey, certBody, signature)).toBe(true);
    expect(certBody).toMatchObject({ keyId, hostPublicKey, relayKeyId: claim.relayKeyId });

    // A bad proof must be rejected.
    const code2 = await issueCode(relay.url, token);
    const bad = await fetch(relay.url + "/v1/pairing/claim", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code2, host: { name: hostName, platform, version: "1.0.0", agents: [] }, keyId, hostPublicKey, nonce, proof: "AAAA" }) });
    expect(bad.status).toBe(403);
  } finally {
    await relay.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("rotates the relay key with a verifiable previous-signed chain", async () => {
  const dir = await mkdtemp(join(tmpdir(), "osnova-rotate-"));
  try {
    const ring = loadOrCreateRelayKeyRing(dir);
    const rotated = rotateRelayKey(dir);
    expect(rotated.current.keyId).not.toBe(ring.current.keyId);
    expect(rotated.chain.length).toBe(2);
    expect(verifyRelayChain(rotated.chain)).toBe(true);
    expect(verifyRelayChain([...rotated.chain].reverse())).toBe(false);
    const reloaded = loadOrCreateRelayKeyRing(dir);
    expect(reloaded.current.keyId).toBe(rotated.current.keyId);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
