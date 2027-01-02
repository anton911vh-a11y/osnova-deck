import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
const Ajv2020 = (createRequire(import.meta.url)("ajv/dist/2020.js") as unknown) as new (opts: Record<string, unknown>) => { compile: (schema: unknown) => (data: unknown) => boolean };
import { expect, it } from "vitest";

const schema = JSON.parse(await readFile(new URL("../../../docs/schemas/room-v8.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true });
const compiled = new Map<string, ReturnType<typeof ajv.compile>>();

function valid(schemaName: string, data: unknown): boolean {
  let check = compiled.get(schemaName);
  if (!check) { check = ajv.compile(schema.definitions[schemaName]); compiled.set(schemaName, check); }
  return Boolean(check(data));
}

const manifest = {
  schemaVersion: 2, manifestVersion: 1, policyVersion: 1, protocolMin: 2, roomId: "room_abc",
  policy: { reviewMode: "off", allowSameHarnessReview: false, allowOwnerConflictOverride: false, requireSecondOwnerForConflictOverride: true },
  features: { review: false, knowledgeVersions: false, dependencies: false, writeScopes: false, artifacts: false, capabilityAuth: false },
  limits: { maxKnowledgeChars: 512000, maxKnowledgeBytes: 2097152, maxTaskPromptChars: 512000, maxReviewPromptChars: 120000, maxReviewPackageBytes: 196608, maxBundleBytes: 196608, maxArtifactParts: 4, maxRawBytes: 131072, maxReportBytes: 65536, maxLogBytes: 131072, maxDiffBytes: 131072, maxArtifactBytes: 262144, maxReviewOutputChars: 24000, maxSummaryChars: 8000, maxLogChars: 20000, maxAcceptanceCriteria: 20, maxRounds: 2, maxSubtaskCount: 32 },
};

it("validates the room-v8.json Manifest schema and rejects unknown keys", () => {
  expect(valid("Manifest", manifest)).toBe(true);
  expect(valid("Manifest", { ...manifest, policy: { ...manifest.policy, bogus: true } })).toBe(false);
});

it("validates SignedSnapshot keys oneOf branch and rejects a malformed payload", () => {
  const snapshot = {
    schemaVersion: 1, kind: "keys", relayKeyId: "rk-1", issuedAt: 1760000000000, expiresAt: 1760086400000,
    payload: { schemaVersion: 1, generatedAt: 1760000000000, relayKeyId: "rk-1", previousRelayKeyIds: [], keys: [{ hostId: "h_room", keyId: "hk_room_1", algorithm: "ed25519", publicKey: "PUB", validFrom: 1760000000000, validUntil: 1790000000000, status: "active" }] },
    signature: "base64sig",
  };
  expect(valid("SignedSnapshot", snapshot)).toBe(true);
  expect(valid("SignedSnapshot", { ...snapshot, payload: { schemaVersion: 1 } })).toBe(false);
});

it("validates RunReceipt start and rejects finish without startReceiptId", () => {
  const base = { schemaVersion: "receipt.v1", receiptId: "rcpt-1", roomId: "room_abc", taskId: "rtask-000001", purpose: "task", hostId: "h", agentId: "a", actorId: "agent:h:a", grantId: "grant-1", leaseId: "lease-1", promptSha256: "d".repeat(64), issuedAt: 1760000000000, expiresAt: 1760000300000, nonce: "n", keyId: "hk", signature: "base64sig" };
  expect(valid("RunReceipt", { ...base, phase: "start" })).toBe(true);
  expect(valid("RunReceipt", { ...base, phase: "finish", coreType: "result", resultSha256: "e".repeat(64), artifactChecksums: {}, rawOutputSha256: null })).toBe(false);
});

it("validates ApprovalGrant and RoomStreamEventV2", () => {
  const grant = { approvalId: "aprv-1", requestId: "apreq-1", requesterId: "user:a", approverId: "user:b", scope: "policy", roomId: "room_abc", payloadHash: "f".repeat(64), grantedAt: 1760000000000, expiresAt: 1760000600000, usedAt: null, status: "approved" };
  expect(valid("ApprovalGrant", grant)).toBe(true);
  const event = { protocol: 2, type: "message.created", roomId: "room_abc", at: "2027-01-02T00:00:00.000Z", eventId: "ev-1", seq: 1, legacy: true };
  expect(valid("RoomStreamEventV2", event)).toBe(true);
});
