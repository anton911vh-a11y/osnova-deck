import { generateKeyPairSync, createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface RelayIdentity { keyId: string; publicKey: string; privateKey: string; }

/** Load or create the relay Ed25519 identity under <dataDir>/relay-data/relay-identity.json (0600). */
export function loadOrCreateRelayIdentity(dataDir: string): RelayIdentity {
  const dir = join(dataDir, "relay-data");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "relay-identity.json");
  try {
    const stored = JSON.parse(readFileSync(path, "utf8")) as Partial<RelayIdentity>;
    if (typeof stored.keyId === "string" && typeof stored.publicKey === "string" && typeof stored.privateKey === "string") {
      return { keyId: stored.keyId, publicKey: stored.publicKey, privateKey: stored.privateKey };
    }
  } catch { /* create below */ }
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const priv = privateKey.export({ type: "pkcs8", format: "der" }).toString("base64");
  const keyId = "rk-" + createHash("sha256").update(Buffer.from(pub, "base64")).digest("hex").slice(0, 16);
  const identity: RelayIdentity = { keyId, publicKey: pub, privateKey: priv };
  writeFileSync(path, JSON.stringify({ version: 1, ...identity, createdAt: Date.now() }, null, 2) + "\n", { mode: 0o600 });
  return identity;
}
