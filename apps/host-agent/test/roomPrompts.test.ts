import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { renderReviewPrompt, renderReworkBlock } from "../src/roomPrompts.ts";
import { sha256Hex } from "../src/roomCrypto.ts";

const vectors = JSON.parse(await readFile(new URL("../../../docs/test-vectors/prompt-v5.json", import.meta.url), "utf8"));

it("renders REVIEW_TEMPLATE_v5 exactly as the shared prompt vectors", () => {
  const vector = vectors.vectors.find((item: { name: string }) => item.name === "review-template-example");
  const rendered = renderReviewPrompt(vector.assignment);
  expect(rendered.prompt).toBe(vector.prompt);
  expect(rendered.promptSha256).toBe(sha256Hex(vector.prompt));
  expect(rendered.promptSha256).toBe(vector.sha256);
});

it("renders the canonical REWORK_BLOCK suffix as the shared vector", () => {
  const vector = vectors.vectors.find((item: { name: string }) => item.name === "rework-block-example");
  const block = renderReworkBlock({
    criteria: [], findings: [], reviewId: "rev-rtask-000001-01",
    reviewSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", summary: "fix",
  });
  expect(block).toBe(vector.effectivePromptSuffix);
  expect(sha256Hex(block)).toBe(vector.sha256);
});
