import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RelayLifecycle, emptyUsedOpIds } from "../src/lifecycle.ts";
import type { LeaderRunRecord, OutboxRecord } from "../src/lifecycle.ts";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function tmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "osnova-lifecycle-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function makeRun(overrides: Partial<LeaderRunRecord> = {}): LeaderRunRecord {
  return {
    roomId: "room-1", parentTaskId: "rtask-000001", runId: "run_abc", leaderId: "agent:h1:zcode",
    phase: "executing", children: {}, usedOpIds: emptyUsedOpIds(), updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeOutbox(overrides: Partial<OutboxRecord> = {}): OutboxRecord {
  return {
    outboxId: "ob_1", runId: "run_abc", roomId: "room-1", taskId: "rtask-000001",
    parentTaskId: "rtask-000001", subtaskId: "rtask-000002", purpose: "task",
    artifactRefs: [], submitOrReviewOpId: "op_submit_1", createdAt: new Date().toISOString(), attempts: 0,
    ...overrides,
  };
}

describe("RelayLifecycle durable storage", () => {
  it("persists leader-runs.json with 0600 permissions", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    lc.upsertRun(makeRun());
    const info = await stat(join(dir, "leader-runs.json"));
    expect(info.mode & 0o777).toBe(0o600);
    lc.close();
  });

  it("restores runs, outbox and nonces from disk across restart", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    lc.upsertRun(makeRun());
    lc.enqueueOutbox(makeOutbox());
    lc.recordNonce("nonce-1", { roomId: "room-1", purpose: "grant" });

    const lc2 = new RelayLifecycle(dir); // simulate restart
    expect(lc2.getRun("room-1", "rtask-000001")?.runId).toBe("run_abc");
    expect(lc2.listOutbox()).toHaveLength(1);
    expect(lc2.listOutbox()[0].outboxId).toBe("ob_1");
    expect(lc2.hasNonce("nonce-1")).toBe(true);
    lc.close(); lc2.close();
  });

  it("reuses the same runId and opIds after restart", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    const run = lc.upsertRun(makeRun());
    const opId = lc.nextOpId(run, "submit", "rtask-000002");
    expect(lc.nextOpId(run, "submit", "rtask-000002")).toBe(opId); // idempotent in-session

    const lc2 = new RelayLifecycle(dir); // restart
    const restored = lc2.getRun("room-1", "rtask-000001")!;
    expect(restored.runId).toBe("run_abc"); // runId is never regenerated
    expect(lc2.nextOpId(restored, "submit", "rtask-000002")).toBe(opId); // same opId reused
    lc.close(); lc2.close();
  });

  it("recovers finishReceipt from outbox after a crash between artifacts.store and submit", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    const finishReceipt = { schemaVersion: "receipt.v1", receiptId: "r_1", phase: "finish", purpose: "task" };
    lc.enqueueOutbox(makeOutbox({ finishReceipt: finishReceipt as never }));
    lc.close(); // crash before submit removes the entry

    const lc2 = new RelayLifecycle(dir); // restart recovers the entry
    const entries = lc2.listOutboxFor("room-1", "rtask-000001", "rtask-000002");
    expect(entries).toHaveLength(1);
    expect(entries[0].finishReceipt).toEqual(finishReceipt);
    expect(entries[0].submitOrReviewOpId).toBe("op_submit_1");
    lc2.close();
  });

  it("restores multiple outbox entries across several subtasks", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    lc.enqueueOutbox(makeOutbox({ outboxId: "ob_1", subtaskId: "rtask-000002", finishReceipt: { receiptId: "r1" } as never }));
    lc.enqueueOutbox(makeOutbox({ outboxId: "ob_2", subtaskId: "rtask-000003", finishReceipt: { receiptId: "r2" } as never }));
    lc.enqueueOutbox(makeOutbox({ outboxId: "ob_3", subtaskId: "rtask-000003", finishReceipt: { receiptId: "r3" } as never }));
    lc.close();

    const lc2 = new RelayLifecycle(dir);
    expect(lc2.listOutbox()).toHaveLength(3);
    expect(lc2.listOutboxFor("room-1", "rtask-000001", "rtask-000003")).toHaveLength(2);
    lc2.close();
  });

  it("removes an outbox entry only after submit/reviews.create succeeds", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    lc.enqueueOutbox(makeOutbox());
    expect(lc.removeOutbox("ob_1")).toBe(true);
    expect(lc.listOutbox()).toHaveLength(0);
    const lc2 = new RelayLifecycle(dir);
    expect(lc2.listOutbox()).toHaveLength(0); // removal is durable
    lc.close(); lc2.close();
  });

  it("heartbeats a lease every TTL/3 and stops on demand", async () => {
    vi.useFakeTimers();
    try {
      const dir = await tmpDir();
      const lc = new RelayLifecycle(dir);
      let beats = 0;
      lc.startWatchdog("lease-1", 300, () => { beats += 1; });
      await vi.advanceTimersByTimeAsync(99);
      expect(beats).toBe(0);
      await vi.advanceTimersByTimeAsync(1); // 100ms == TTL/3
      expect(beats).toBe(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(beats).toBe(2);
      expect(lc.stopWatchdog("lease-1")).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(beats).toBe(2);
      lc.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("prunes expired nonces and keeps live ones", async () => {
    const dir = await tmpDir();
    const lc = new RelayLifecycle(dir);
    lc.recordNonce("n-old", { ttlMs: -1000 }); // already expired
    expect(lc.hasNonce("n-old")).toBe(false);
    lc.recordNonce("n-live", { ttlMs: 60_000 });
    expect(lc.hasNonce("n-live")).toBe(true);
    lc.close();
  });
});