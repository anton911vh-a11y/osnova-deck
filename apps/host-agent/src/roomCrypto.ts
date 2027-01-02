import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** Deterministic RFC 8785-style JSON canonicalization for signed payloads. */
export function canonicalJson(value: unknown): string {
  const stack = new Set<object>();
  const encode = (item: unknown): string => {
    if (item === null) return "null";
    const kind = typeof item;
    if (kind === "number") {
      if (!Number.isFinite(item)) throw new Error("non-finite-number");
      return JSON.stringify(item);
    }
    if (kind === "boolean" || kind === "string") return JSON.stringify(item);
    if (kind !== "object") throw new Error("unserializable-json-value");
    const object = item as object;
    if (stack.has(object)) throw new Error("cyclic-json-value");
    stack.add(object);
    try {
      if (Array.isArray(item)) return "[" + item.map(entry => entry === undefined ? "null" : encode(entry)).join(",") + "]";
      const record = item as Record<string, unknown>;
      return "{" + Object.keys(record).filter(key => record[key] !== undefined).sort()
        .map(key => JSON.stringify(key) + ":" + encode(record[key])).join(",") + "}";
    } finally {
      stack.delete(object);
    }
  };
  return encode(value);
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export interface HostIdentity {
  keyId: string;
  publicKey: string;
  privateKey: string;
}

/** File: ~/.osnova-deck/host-identity.json (0600). */
export async function loadOrCreateHostIdentity(home: string): Promise<HostIdentity> {
  const path = join(home, "host-identity.json");
  try {
    const stored = JSON.parse(await readFile(path, "utf8")) as Partial<HostIdentity>;
    if (typeof stored.keyId === "string" && typeof stored.publicKey === "string" && typeof stored.privateKey === "string") {
      return { keyId: stored.keyId, publicKey: stored.publicKey, privateKey: stored.privateKey };
    }
  } catch { /* generate below */ }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const priv = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const identity: HostIdentity = { keyId: "hk-" + sha256Hex(Buffer.from(pub, "base64")).slice(0, 16), publicKey: pub, privateKey: priv };
  await mkdir(home, { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ version: 1, ...identity, createdAt: Date.now() }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  return identity;
}

export function signHostPayload(identity: HostIdentity, payload: unknown): string {
  const key = createPrivateKey({ key: Buffer.from(identity.privateKey, "base64"), format: "der", type: "pkcs8" });
  return sign(null, Buffer.from(canonicalJson(payload), "utf8"), key).toString("base64");
}

export function verifyHostPayload(publicKey: string, payload: unknown, signature: string): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(canonicalJson(payload), "utf8"), key, Buffer.from(signature, "base64"));
  } catch { return false; }
}

export interface RunReceiptFields {
  schemaVersion?: "receipt.v1";
  receiptId: string;
  phase: "start" | "finish";
  startReceiptId?: string;
  roomId: string;
  taskId: string;
  purpose: "task" | "review";
  hostId: string;
  agentId: string;
  actorId: string;
  keyId?: string;
  promptSha256: string;
  assignmentId?: string;
  bundleSha256?: string;
  taskVersion?: number;
  resultVersion?: number;
  grantId?: string;
  coreType?: "result" | "review";
  artifactChecksums?: Record<string, string>;
  resultSha256?: string;
  outputSha256?: string;
  rawOutputSha256?: string | null;
  reviewRound?: number;
  executionGrantId?: string;
  leaseId?: string;
  nonce?: string;
  issuedAt: number;
  expiresAt: number;
}

export interface SignedRunReceipt extends RunReceiptFields { keyId: string; nonce: string; signature: string }

export function newReceiptId(prefix = "rcpt"): string { return `${prefix}-${randomUUID()}`; }

export function signRunReceipt(identity: HostIdentity, fields: RunReceiptFields): SignedRunReceipt {
  const payload: RunReceiptFields & { keyId: string; nonce: string } = {
    ...fields, schemaVersion: fields.schemaVersion ?? "receipt.v1", keyId: fields.keyId ?? identity.keyId, nonce: fields.nonce ?? randomUUID(),
  };
  return { ...payload, signature: signHostPayload(identity, payload) };
}

export function verifyRunReceipt(receipt: SignedRunReceipt, publicKey: string, options: { now?: number; maxSkewMs?: number } = {}): string | null {
  if (!receipt || typeof receipt !== "object" || typeof receipt.signature !== "string") return "Receipt is missing a signature";
  const { signature, ...payload } = receipt;
  if (!verifyHostPayload(publicKey, payload, signature)) return "Receipt signature mismatch";
  const now = options.now ?? Date.now();
  const skew = options.maxSkewMs ?? 5 * 60_000;
  if (typeof payload.issuedAt !== "number" || typeof payload.expiresAt !== "number") return "Receipt timestamps missing";
  if (payload.issuedAt > now + skew) return "Receipt issuedAt is in the future";
  if (payload.expiresAt < now - skew) return "Receipt expired";
  if (payload.expiresAt <= payload.issuedAt) return "Receipt expiry is invalid";
  return null;
}

export function hashResultCore(result: Record<string, unknown>): string {
  const core = { ...result };
  delete core.runReceiptId;
  delete core.receiptId;
  return sha256Hex(canonicalJson(core));
}
