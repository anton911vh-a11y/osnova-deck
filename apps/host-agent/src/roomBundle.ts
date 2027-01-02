import { canonicalJson, sha256Hex } from "./roomCrypto.ts";

export interface ReviewBundleInput {
  taskId: string;
  title: string;
  prompt?: string;
  acceptance?: unknown[];
  resultCore: Record<string, unknown>;
  artifacts: unknown[];
  knowledgeRefs: unknown[];
  resultVersion: number;
  taskVersion: number;
  workspaceMode?: string;
  maxBundleBytes: number;
  maxArtifactParts: number;
  maxReviewPackageBytes: number;
}

export interface ReviewBundlePart { name: string; part: Record<string, unknown>; partSha256: string }

export interface ReviewBundle {
  bundle: Record<string, unknown>;
  bundleBytes: Buffer;
  parts: ReviewBundlePart[];
  bundleSha256: string;
  bundleRef: string;
}

const BUNDLE_MAGIC = "osnova-review-bundle-v1";

/** Split bundle bytes into base64-decodable chunks (each decoded length a multiple of 3) bounded by maxBundleBytes per encoded part. */
function splitBundleBytes(bundleBytes: Buffer, maxBundleBytes: number, maxParts: number): Buffer[] {
  const overhead = 256; // conservative JSON header/field overhead for a part object
  const rawBudget = maxBundleBytes - overhead;
  const maxDecoded = Math.max(3, Math.floor(rawBudget / 4) * 3);
  if (bundleBytes.length <= maxDecoded) return [bundleBytes];
  const chunks: Buffer[] = [];
  let offset = 0;
  while (offset < bundleBytes.length) {
    if (chunks.length >= maxParts) throw new Error("review package exceeds maxArtifactParts");
    const end = Math.min(offset + maxDecoded, bundleBytes.length);
    chunks.push(bundleBytes.subarray(offset, end));
    offset = end;
  }
  return chunks;
}

export function buildReviewBundle(input: ReviewBundleInput): ReviewBundle {
  const bundle: Record<string, unknown> = {
    task: { id: input.taskId, title: input.title, spec: input.prompt ?? input.title, acceptance: input.acceptance ?? [] },
    result: input.resultCore,
    base: { taskVersion: input.taskVersion, workspaceMode: input.workspaceMode ?? "unknown" },
    artifacts: input.artifacts,
    knowledgeRefs: input.knowledgeRefs,
  };
  const bundleBytes = Buffer.from(canonicalJson(bundle), "utf8");
  if (bundleBytes.length > input.maxReviewPackageBytes) throw new Error("review_package_too_large");
  const chunks = splitBundleBytes(bundleBytes, input.maxBundleBytes, input.maxArtifactParts);
  const parts = chunks.map((chunk, index) => {
    const part = { schemaVersion: "bundle-part.v1", index, total: chunks.length, encoding: "base64", data: chunk.toString("base64") };
    const name = `review-v${input.resultVersion}.bundle.part${String(index).padStart(2, "0")}.json`;
    return { name, part, partSha256: sha256Hex(canonicalJson(part)) };
  });
  const bundleSha256 = sha256Hex(BUNDLE_MAGIC + "\n" + parts.map(p => p.partSha256 + "\n").join(""));
  return { bundle, bundleBytes, parts, bundleSha256, bundleRef: `artifacts/${input.taskId}/${parts[0].name}` };
}

