import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { buildReviewBundle } from "../src/roomBundle.ts";
import { canonicalJson, sha256Hex } from "../src/roomCrypto.ts";

const base = {
  taskId: "rtask-000001", title: "Review me", prompt: "Do the work", acceptance: ["AC-1"],
  resultCore: { taskId: "rtask-000001", version: 1, origin: "agent", producedBy: "agent:h:a", authors: ["agent:h:a"], baseTaskVersion: 4, workspaceFingerprint: "git:abc:tree:def", environment: {}, summary: "ok", artifacts: [], changes: {}, checks: [], openQuestions: [], contextRefs: [], reproducibility: {} } as Record<string, unknown>,
  artifacts: [], knowledgeRefs: [], resultVersion: 1, taskVersion: 4,
};

it("builds a single-part bundle with the normative bundleSha256 formula", () => {
  const built = buildReviewBundle({ ...base, maxBundleBytes: 196608, maxArtifactParts: 4, maxReviewPackageBytes: 196608 });
  expect(built.parts).toHaveLength(1);
  const expected = sha256Hex("osnova-review-bundle-v1\n" + built.parts.map(p => p.partSha256 + "\n").join(""));
  expect(built.bundleSha256).toBe(expected);
  const part = built.parts[0].part as { data: string };
  expect(Buffer.from(part.data, "base64").toString("utf8")).toBe(canonicalJson(built.bundle));
  expect(built.bundleRef).toBe("artifacts/rtask-000001/review-v1.bundle.part00.json");
});

it("splits into multiple base64 parts and reconstructs exactly", () => {
  const built = buildReviewBundle({ ...base, resultCore: { ...base.resultCore, summary: "x".repeat(500) }, maxBundleBytes: 300, maxArtifactParts: 64, maxReviewPackageBytes: 100000 });
  expect(built.parts.length).toBeGreaterThan(1);
  const reconstructed = Buffer.concat(built.parts.map(p => Buffer.from((p.part as { data: string }).data, "base64"))).toString("utf8");
  expect(reconstructed).toBe(canonicalJson(built.bundle));
  expect(JSON.parse(reconstructed)).toEqual(built.bundle);
  const expected = sha256Hex("osnova-review-bundle-v1\n" + built.parts.map(p => p.partSha256 + "\n").join(""));
  expect(built.bundleSha256).toBe(expected);
});

it("matches the shared bundle-multipart vector (reconstruction + bundleSha256)", async () => {
  const doc = JSON.parse(await readFile(new URL("../../../docs/test-vectors/jcs-v1.json", import.meta.url), "utf8"));
  const vector = JSON.parse(doc.vectors.find((v: { name: string }) => v.name === "bundle-multipart").canonical);
  const decoded = vector.parts.map((p: { data: string }) => Buffer.from(p.data, "base64"));
  const reconstructed = Buffer.concat(decoded).toString("utf8");
  expect(Buffer.from(reconstructed, "utf8").toString("base64")).toBe(vector.bundleBytesBase64);
  const formula = sha256Hex("osnova-review-bundle-v1\n" + vector.parts.map((p: { partSha256: string }) => p.partSha256 + "\n").join(""));
  expect(formula).toBe(vector.bundleSha256);
});
