import { createPublicKey, verify } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { canonicalJson, hashResultCore, loadOrCreateHostIdentity, newReceiptId, sha256Hex, signHostPayload, signRunReceipt, verifyHostPayload, verifyRunReceipt } from "../src/roomCrypto.ts";

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "osnova-deck-crypto-test-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

it("creates a persistent 0600 Ed25519 host identity and signs canonical payloads", async () => {
  const identity = await loadOrCreateHostIdentity(home);
  expect(identity.keyId).toMatch(/^hk-[a-f0-9]{16}$/);
  expect((await stat(join(home, "host-identity.json"))).mode & 0o777).toBe(0o600);
  const again = await loadOrCreateHostIdentity(home);
  expect(again).toEqual(identity);
  const payload = { z: 1, a: { b: "привет", c: [1, 2] } };
  const signature = signHostPayload(identity, payload);
  expect(verifyHostPayload(identity.publicKey, payload, signature)).toBe(true);
  expect(verifyHostPayload(identity.publicKey, { ...payload, z: 2 }, signature)).toBe(false);
  const stored = JSON.parse(await readFile(join(home, "host-identity.json"), "utf8"));
  expect(stored).toMatchObject({ version: 1, keyId: identity.keyId });
});

it("signs and verifies run receipts and detects tampering or expiry", async () => {
  const identity = await loadOrCreateHostIdentity(home);
  const now = Date.now();
  const fields = {
    receiptId: newReceiptId(), phase: "finish" as const, roomId: "room_1", taskId: "rtask-000001", purpose: "task" as const,
    hostId: "h1", agentId: "codex", actorId: "agent:h1:codex", promptSha256: sha256Hex("prompt"),
    resultSha256: sha256Hex("result"), startReceiptId: "rcpt-start", issuedAt: now, expiresAt: now + 60_000,
  };
  const receipt = signRunReceipt(identity, fields);
  expect(receipt.keyId).toBe(identity.keyId);
  expect(verifyRunReceipt(receipt, identity.publicKey)).toBeNull();
  expect(verifyRunReceipt({ ...receipt, resultSha256: sha256Hex("tampered") }, identity.publicKey)).toMatch(/signature/i);
  const expired = signRunReceipt(identity, { ...fields, issuedAt: now - 900_000, expiresAt: now - 600_000 });
  expect(verifyRunReceipt(expired, identity.publicKey)).toMatch(/expired/i);
  expect(verifyRunReceipt(receipt, identity.publicKey, { now: now + 600_000 })).toMatch(/expired/i);
  const other = await loadOrCreateHostIdentity(join(home, "other"));
  expect(verifyRunReceipt(receipt, other.publicKey)).toMatch(/signature/i);
});

it("canonicalizes nested objects and excludes receipt ids from resultCore hashes", () => {
  expect(canonicalJson({ b: 1, a: [ { z: 2, y: 1 } ] })).toBe('{"a":[{"y":1,"z":2}],"b":1}');
  const base = { taskId: "rtask-000001", version: 1, summary: "ok" };
  expect(hashResultCore(base)).toBe(hashResultCore({ ...base, runReceiptId: "rcpt-1", receiptId: "rcpt-2" }));
  expect(hashResultCore(base)).not.toBe(hashResultCore({ ...base, summary: "changed" }));
});

it("matches every JSON JCS vector from docs/test-vectors/jcs-v1.json", async () => {
  const doc = JSON.parse(await readFile(new URL("../../../docs/test-vectors/jcs-v1.json", import.meta.url), "utf8")) as {
    vectors: Array<{ name: string; canonical?: string; inputJson?: string; sha256?: string }>;
  };
  let checked = 0;
  for (const vector of doc.vectors) {
    let value: unknown;
    try {
      value = JSON.parse(vector.inputJson ?? vector.canonical ?? "");
    } catch {
      continue; // prompt-template vectors are text, not JSON
    }
    const canonical = canonicalJson(value);
    if (vector.canonical) expect(canonical, vector.name).toBe(vector.canonical);
    if (vector.sha256) expect(sha256Hex(canonical), vector.name).toBe(vector.sha256);
    checked += 1;
  }
  expect(checked).toBeGreaterThanOrEqual(15);
});

it("enforces JCS negative rules and omits undefined object keys", () => {
  expect(() => canonicalJson({ a: Number.NaN })).toThrow(/non-finite-number/);
  expect(() => canonicalJson({ a: Number.POSITIVE_INFINITY })).toThrow(/non-finite-number/);
  expect(canonicalJson({ a: 1, b: 2, c: undefined })).toBe("{\"a\":1,\"b\":2}");
  expect(canonicalJson({ b: { d: 3, c: 2 }, a: 1 })).toBe("{\"a\":1,\"b\":{\"c\":2,\"d\":3}}");
});

it("verifies the shared ed25519-test-key vector", async () => {
  const doc = JSON.parse(await readFile(new URL("../../../docs/test-vectors/jcs-v1.json", import.meta.url), "utf8"));
  const vector = JSON.parse(doc.vectors.find((item: { name: string }) => item.name === "ed25519-test-key").canonical);
  const key = createPublicKey({ key: Buffer.from(vector.publicKeySpkiBase64, "base64"), format: "der", type: "spki" });
  expect(verify(null, Buffer.from(vector.message, "utf8"), key, Buffer.from(vector.signatureBase64, "base64"))).toBe(true);
});
