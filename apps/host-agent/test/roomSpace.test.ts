import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { RoomSpace } from "../src/roomSpace.ts";
import { canonicalJson, hashResultCore, loadOrCreateHostIdentity, newReceiptId, sha256Hex, signHostPayload, signRunReceipt, verifyHostPayload } from "../src/roomCrypto.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "osnova-deck-room-test-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

it("rejects traversal in room ids, task ids and knowledge paths and never writes outside the room", async () => {
  expect(() => new RoomSpace(home, "../escape")).toThrow(/roomId/i);
  expect(() => new RoomSpace(home, "room/escape")).toThrow(/roomId/i);
  expect(() => new RoomSpace(home, "room\\escape")).toThrow(/roomId/i);
  expect(() => new RoomSpace(home, "room_ok")).not.toThrow();

  const space = new RoomSpace(home, "room_ok");
  await expect(space.publishKnowledge({ filename: "../evil.md", content: "x" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.publishKnowledge({ filename: "note.md", source: "../escape", content: "x" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.publishKnowledge({ filename: "index.json", content: "{}" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.claimTask({ taskId: "../rtask-000001" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.finishTask({ taskId: "../../etc/passwd" })).rejects.toMatchObject({ code: "bad-request" });

  await expect(stat(join(home, "shared", "rooms", "evil.md"))).rejects.toThrow();
  await expect(stat(join(home, "evil.md"))).rejects.toThrow();
  await expect(stat(join(home, "shared", "rooms", "room_ok", "knowledge"))).rejects.toThrow();

  const created = await space.createTask({ title: "Do work" });
  expect(created.taskId).toMatch(/^rtask-\d{6}$/);
  await expect(space.claimTask({ taskId: created.taskId })).resolves.toMatchObject({ ok: true, taskId: created.taskId });
  await expect(space.finishTask({ taskId: created.taskId, outcome: "done" })).resolves.toMatchObject({ ok: true });
  await expect(space.publishKnowledge({ filename: "notes.md", content: "hello" })).resolves.toMatchObject({ file: "notes.md", source: "system" });
  expect(await readFile(join(home, "shared", "rooms", "room_ok", "knowledge", "notes.md"), "utf8")).toBe("hello");
});

it("stores leader subtask assignee/model, counts attempts and syncs queue status", async () => {
  const space = new RoomSpace(home, "room_tasks");
  const parent = await space.createTask({ title: "Починить сборку" });
  const created = await space.createTask({
    title: "Собрать APK", prompt: "Собери APK", assignee: "agent:h1:zcode", model: "GLM-5.4",
    parentId: parent.taskId, maxAttempts: 2, createdBy: "leader",
  });
  expect(created).toMatchObject({ assignee: "agent:h1:zcode", model: "GLM-5.4", maxAttempts: 2 });
  expect(parent.taskId).toBe("rtask-000001");
  expect(created.taskId).toBe("rtask-000002");
  expect(created.taskId).toMatch(/^rtask-\d{6}$/);

  // Claim increments attempts; the same holder may re-claim to retry, other agents cannot steal the lock.
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: true, attempts: 1 });
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: true, attempts: 2 });
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:codex" })).toMatchObject({ ok: false });

  const inProgress = await space.listTasks() as Array<Record<string, unknown>>;
  expect(inProgress.find(task => task.id === created.taskId)).toMatchObject({
    status: "in_progress", assignee: "agent:h1:zcode", model: "GLM-5.4", attempts: 2, parentId: parent.taskId,
  });

  expect(await space.finishTask({
    taskId: created.taskId, agentId: "agent:h1:zcode", outcome: "done",
    artifact: "knowledge/result.md", summary: "APK собран",
  })).toMatchObject({ ok: true, status: "done" });
  const done = await space.listTasks() as Array<Record<string, unknown>>;
  expect(done.find(task => task.id === created.taskId)).toMatchObject({
    status: "done", outcome: "done", artifact: "knowledge/result.md", summary: "APK собран",
  });
  expect(await space.getTask({ taskId: created.taskId })).toMatchObject({
    id: created.taskId, title: "Собрать APK", prompt: "Собери APK", status: "done",
  });

  const events = (await readFile(join(home, "shared", "rooms", "room_tasks", "events", "events.jsonl"), "utf8"))
    .trim().split("\n").map(line => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
  expect(events.find(event => event.type === "task.done")).toMatchObject({
    payload: { outcome: "done", artifact: "knowledge/result.md", summary: "APK собран" },
  });
  await expect(space.createTask({ title: "Bad", parentId: "../escape" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.getTask({ taskId: "rtask-999999" })).resolves.toBeNull();
});

it("recovers a stale task lock after its TTL and keeps fresh locks", async () => {
  const space = new RoomSpace(home, "room_locks");
  const created = await space.createTask({ title: "Retry me" });
  const lockDir = join(home, "shared", "rooms", "room_locks", "locks", `task-${created.taskId}.lock`);
  await mkdir(lockDir, { recursive: true });
  await writeFile(join(lockDir, "info"), JSON.stringify({ holder: "dead-agent", ts: Date.now(), ttl: 60_000 }));
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: false });
  await writeFile(join(lockDir, "info"), JSON.stringify({ holder: "dead-agent", ts: Date.now() - 120_000, ttl: 60_000 }));
  expect(await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:zcode" })).toMatchObject({ ok: true, attempts: 1 });
  expect(await space.finishTask({ taskId: created.taskId, agentId: "agent:h1:zcode", outcome: "done" })).toMatchObject({ ok: true });
  await expect(stat(lockDir)).rejects.toThrow();
});

it("syncs the agent catalog into an existing room registry without losing the team", async () => {
  const space = new RoomSpace(home, "room_catalog");
  await space.setTeam({ mode: "manual", leader: "agent:h1:zcode", subordinates: [], experts: {} });
  const catalog = await space.syncCatalog([
    { id: "zcode", name: "ZCode", kind: "exec", status: "stopped", capabilities: { exec: true } },
    { id: "dsh", name: "DeepSeek Harness", kind: "acp", status: "stopped", capabilities: ["acp", "chat"] },
  ] as unknown as Parameters<RoomSpace["syncCatalog"]>[0]);
  expect(catalog).toMatchObject([
    { id: "zcode", harness: "ZCode", capabilities: ["exec"] },
    { id: "dsh", harness: "DeepSeek Harness", capabilities: ["acp", "chat"] },
  ]);
  expect(await space.listAgents()).toHaveLength(2);
  expect(await space.getTeam()).toMatchObject({ mode: "manual", leader: "agent:h1:zcode" });
});

it("supports knowledge CRUD, cancelTask, room messages, events and serialized writes", async () => {
  const space = new RoomSpace(home, "room_full");
  await space.publishKnowledge({ filename: "spec.md", source: "alice", content: "# Spec\nDetailed design notes." });
  const list = await space.listKnowledge();
  expect(list).toHaveLength(1);
  expect(list[0]).toMatchObject({ filename: "spec.md", title: "Spec", source: "alice" });
  expect(list[0].preview).toContain("Detailed design notes");
  expect((list[0].bytes ?? 0)).toBeGreaterThan(10);

  const doc = await space.readKnowledge({ filename: "spec.md" });
  expect(doc.content).toBe("# Spec\nDetailed design notes.");
  await expect(space.readKnowledge({ filename: "../secret.md" })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.readKnowledge({ filename: "missing.md" })).rejects.toMatchObject({ code: "not-found" });

  await space.deleteKnowledge({ filename: "spec.md", source: "alice" });
  expect(await space.listKnowledge()).toEqual([]);

  const t = await space.createTask({ title: "Long task", createdBy: "user:u1", createdByName: "Alice" });
  await space.claimTask({ taskId: t.taskId, agentId: "user:u1", assigneeName: "Alice" });
  expect(await space.cancelTask({ taskId: t.taskId, agentId: "user:u1", summary: "Cancelled by user" }))
    .toMatchObject({ ok: true, status: "cancelled" });
  expect(await space.getTask({ taskId: t.taskId })).toMatchObject({ status: "cancelled", outcome: "cancelled" });

  await Promise.all([
    space.postMessage({ authorId: "u1", authorName: "Alice", kind: "user", text: "Hello room" }),
    space.postMessage({ authorId: "agent:h1:dsh", authorName: "Leader", kind: "agent", text: "On it", taskId: t.taskId }),
  ]);
  const messages = await space.listMessages({ limit: 10 });
  expect(messages).toHaveLength(2);
  const events = await space.listEvents({ limit: 20 });
  expect(events.some(ev => ev.type === "task.cancelled")).toBe(true);
  expect(events.some(ev => ev.type === "knowledge.deleted")).toBe(true);
  expect(events.some(ev => ev.type === "message.created")).toBe(true);
});

it("serves a conservative legacy manifest and persists validated policy updates", async () => {
  const space = new RoomSpace(home, "room_manifest");
  const legacy = await space.getManifest();
  expect(legacy.exists).toBe(false);
  expect(legacy.manifest).toMatchObject({ schemaVersion: 1, protocolMin: 1, version: 0, policy: { reviewMode: "off" } });

  const saved = await space.setManifest({
    manifestPatch: { policy: { requireSecondOwnerForConflictOverride: true }, limits: { maxRounds: 3 } },
    expectedVersion: 0,
    opId: "op-manifest-1",
  });
  expect(saved.manifest).toMatchObject({
    schemaVersion: 1, protocolMin: 1, version: 1, manifestVersion: 1, policyVersion: 2, roomId: "room_manifest",
    policy: { reviewMode: "off", requireSecondOwnerForConflictOverride: true }, limits: { maxRounds: 3 },
  });
  const stored = await space.getManifest();
  expect(stored.exists).toBe(true);
  expect(stored.manifest.version).toBe(1);

  await expect(space.setManifest({ manifestPatch: { policy: { reviewMode: "off" } }, expectedVersion: 0 }))
    .rejects.toMatchObject({ code: "conflict" });
  await expect(space.setManifest({ manifestPatch: { features: { review: true } }, expectedVersion: 1 }))
    .rejects.toMatchObject({ code: "conflict" });
  await expect(space.setManifest({ manifestPatch: { policy: { reviewMode: "required" } }, expectedVersion: 1 }))
    .rejects.toMatchObject({ code: "conflict" });
  await expect(space.setManifest({ manifestPatch: { limits: { maxRounds: 99 } }, expectedVersion: 1 }))
    .rejects.toMatchObject({ code: "bad-request" });
  await expect(space.setManifest({ manifestPatch: { unknown: true }, expectedVersion: 1 }))
    .rejects.toMatchObject({ code: "bad-request" });
  expect((await space.getManifest()).manifest.version).toBe(1);
});

it("records minimal knowledge provenance and _history on every publish", async () => {
  const space = new RoomSpace(home, "room_history");
  const first = await space.publishKnowledge({ filename: "plan.md", source: "alice", content: "first version" });
  expect(first).toMatchObject({ version: 1 });
  expect(first.sha256).toMatch(/^[a-f0-9]{64}$/);
  const second = await space.publishKnowledge({ filename: "plan.md", source: "bob", actorId: "agent:h1:bob", content: "second version" });
  expect(second.version).toBe(2);
  const listed = (await space.listKnowledge()).find(entry => entry.filename === "plan.md");
  expect(listed).toMatchObject({ version: 2, actorId: "agent:h1:bob", sha256: second.sha256, source: "bob" });
  const historyIndex = JSON.parse(await readFile(join(home, "shared", "rooms", "room_history", "knowledge", "_history", "index.json"), "utf8"));
  expect(historyIndex.entries[0].versions).toHaveLength(2);
  expect(historyIndex.entries[0].versions[0]).toMatchObject({ version: 1, actorId: "alice" });
  expect(historyIndex.entries[0].versions[1]).toMatchObject({ version: 2, actorId: "agent:h1:bob" });
  const archived = await readdir(join(home, "shared", "rooms", "room_history", "knowledge", "_history", "plan.md"));
  expect(archived).toHaveLength(2);
  expect(await readFile(join(home, "shared", "rooms", "room_history", "knowledge", "_drafts", "bob", "plan.md"), "utf8").catch(() => "")).toBe("");
});

it("assigns room event seq/eventId and makes mutations idempotent by opId", async () => {
  const space = new RoomSpace(home, "room_seq");
  const first = await space.dispatch("rooms.tasks.create", { title: "Once", opId: "op-create-1" });
  const replay = await space.dispatch("rooms.tasks.create", { title: "Once", opId: "op-create-1" });
  expect(replay).toEqual(first);
  expect(await space.listTasks()).toHaveLength(1);
  await expect(space.dispatch("rooms.tasks.create", { title: "Different", opId: "op-create-1" }))
    .rejects.toMatchObject({ code: "conflict" });
  await space.dispatch("rooms.tasks.create", { title: "Second", opId: "op-create-2" });
  const events = await space.listEvents({ order: "asc" });
  expect(events.map(event => event.seq)).toEqual([1, 2]);
  expect(events.every(event => typeof event.eventId === "string" && event.eventId.length > 0)).toBe(true);
  const after = await space.listEvents({ afterSeq: 1 });
  expect(after.map(event => event.seq)).toEqual([2]);
  const latest = await space.listEvents({ limit: 1 });
  expect(latest.map(event => event.seq)).toEqual([2]);
});

it("rejects Windows-reserved, trailing-dot and non-NFC knowledge names", async () => {
  const space = new RoomSpace(home, "room_names");
  for (const filename of ["CON.md", "con", "NUL.txt", "COM1.log", "name.", "name ", "e\u0301.md"]) {
    await expect(space.publishKnowledge({ filename, content: "x" })).rejects.toMatchObject({ code: "bad-request" });
  }
  await expect(space.publishKnowledge({ filename: "конспект.md", content: "x" })).resolves.toMatchObject({ version: 1 });
});

it("validates acceptance, dependsOn DAG and writeScope, and gates claims accordingly", async () => {
  const space = new RoomSpace(home, "room_planning");
  const taskA = await space.createTask({
    title: "A", prompt: "Do A", acceptance: ["first", { id: "X-2", kind: "executable", text: "run it" }], writeScope: ["src/"],
  });
  const taskB = await space.createTask({ title: "B", prompt: "After A", dependsOn: [taskA.taskId] });
  const createdA = await space.getTask({ taskId: taskA.taskId });
  expect(createdA?.acceptance).toEqual([
    { id: "AC-1", kind: "static", text: "first" },
    { id: "X-2", kind: "executable", text: "run it" },
  ]);
  await expect(space.createTask({ title: "Bad dep", dependsOn: ["rtask-999999"] })).rejects.toMatchObject({ code: "bad-request" });
  await expect(space.createTask({ title: "Bad scope", writeScope: ["/etc/passwd"] })).rejects.toMatchObject({ code: "bad-request" });

  expect(await space.claimTask({ taskId: taskB.taskId, agentId: "agent:h1:b" })).toMatchObject({ ok: false, reason: "dependencies" });
  expect(await space.claimTask({ taskId: taskA.taskId, agentId: "agent:h1:a" })).toMatchObject({ ok: true });
  const inProgressA = await space.getTask({ taskId: taskA.taskId });
  expect(inProgressA?.dispatchPromptSha256).toMatch(/^[a-f0-9]{64}$/);
  await space.finishTask({ taskId: taskA.taskId, agentId: "agent:h1:a", outcome: "done" });
  expect(await space.claimTask({ taskId: taskB.taskId, agentId: "agent:h1:b" })).toMatchObject({ ok: true });

  const taskC = await space.createTask({ title: "C", writeScope: ["src/"] });
  const taskD = await space.createTask({ title: "D", writeScope: ["src/sub"] });
  const taskE = await space.createTask({ title: "E", writeScope: ["docs/"] });
  const taskF = await space.createTask({ title: "F" });
  expect(await space.claimTask({ taskId: taskC.taskId, agentId: "agent:h1:c" })).toMatchObject({ ok: true });
  expect(await space.claimTask({ taskId: taskD.taskId, agentId: "agent:h1:d" })).toMatchObject({ ok: false, reason: "busy" });
  expect(await space.claimTask({ taskId: taskE.taskId, agentId: "agent:h1:e" })).toMatchObject({ ok: true });
  expect(await space.claimTask({ taskId: taskF.taskId, agentId: "agent:h1:f" })).toMatchObject({ ok: true });
});

it("manages execution leases with heartbeat, release and sweep", async () => {
  const space = new RoomSpace(home, "room_leases");
  const created = await space.createTask({ title: "Lease me" });
  const id = created.taskId;
  await expect(space.claimTask({ taskId: id, agentId: "agent:h1:a", ttlMs: 1000 })).rejects.toMatchObject({ code: "bad-request" });
  const claimed = await space.claimTask({ taskId: id, agentId: "agent:h1:a", ttlMs: 30_000 });
  expect(claimed.ok).toBe(true);
  expect(String(claimed.lease?.id)).toMatch(/^lease-/);
  const leaseId = String(claimed.lease?.id);
  const before = (await space.getTask({ taskId: id }))?.lease as Record<string, unknown>;
  const beat = await space.heartbeatTask({ taskId: id, leaseId, agentId: "agent:h1:a", ttlMs: 60_000 });
  expect(beat.ok).toBe(true);
  expect(Number((beat.lease as Record<string, unknown>).expiresAt)).toBeGreaterThan(Number(before.expiresAt));
  await expect(space.heartbeatTask({ taskId: id, leaseId: "lease-wrong" })).rejects.toMatchObject({ code: "conflict" });

  const released = await space.releaseTask({ taskId: id, leaseId, agentId: "agent:h1:a", outcome: "retry", reason: "try later" });
  expect(released).toMatchObject({ ok: true, status: "open" });
  expect((await space.getTask({ taskId: id }))?.lease).toBeNull();
  const reclaimed = await space.claimTask({ taskId: id, agentId: "agent:h1:a", ttlMs: 30_000 });
  expect(reclaimed.ok).toBe(true);

  const path = join(home, "shared", "rooms", "room_leases", "tasks", `${id}.json`);
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.lease.expiresAt = Date.now() - 1000;
  await writeFile(path, JSON.stringify(stored));
  const queuePath = join(home, "shared", "rooms", "room_leases", "tasks", "queue.jsonl");
  const rows = (await readFile(queuePath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  rows.find((row: Record<string, unknown>) => row.id === id).lease.expiresAt = stored.lease.expiresAt;
  await writeFile(queuePath, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const swept = await space.sweepTasks();
  expect(swept.released).toEqual([id]);
  const after = await space.getTask({ taskId: id });
  expect(after?.status).toBe("open");
  expect(after?.lease).toBeNull();
});

it("stores bounded artifacts and submits a task result with lease validation", async () => {
  const space = new RoomSpace(home, "room_submit");
  const created = await space.createTask({ title: "Submit me", prompt: "Do the work" });
  const id = created.taskId;
  const claimed = await space.claimTask({ taskId: id, agentId: "agent:h1:a" });
  const leaseId = String(claimed.lease?.id);

  await expect(space.storeArtifact({ taskId: id, name: "../escape.txt", kind: "report", content: "x" }))
    .rejects.toMatchObject({ code: "bad-request" });
  const artifact = await space.storeArtifact({ taskId: id, name: "report.md", kind: "report", content: "# Report\nDone." });
  expect(artifact).toMatchObject({ path: `artifacts/${id}/report.md`, bytes: 14, truncated: false });
  const read = await space.readArtifact({ path: artifact.path });
  expect(read).toMatchObject({ content: "# Report\nDone.", sha256: artifact.sha256 });
  await expect(space.storeArtifact({ taskId: id, name: "huge.log", kind: "report", content: "x".repeat(70_000) }))
    .rejects.toMatchObject({ code: "payload-too-large" });

  await expect(space.submitTask({ taskId: id, leaseId: "lease-wrong", result: { summary: "no" } }))
    .rejects.toMatchObject({ code: "conflict" });
  const submitted = await space.submitTask({
    taskId: id, leaseId, agentId: "agent:h1:a", runReceiptId: "rcpt-test-1",
    result: { summary: "Done", artifacts: [artifact], authors: ["agent:h1:a"] },
  });
  expect(submitted).toMatchObject({ ok: true, status: "done", resultVersion: 1 });
  const task = await space.getTask({ taskId: id });
  expect(task?.status).toBe("done");
  expect(task?.lease).toBeNull();
  expect(task?.result).toMatchObject({ path: `tasks/${id}.result.json`, version: 1 });
  const resultFile = JSON.parse(await readFile(join(home, "shared", "rooms", "room_submit", "tasks", `${id}.result.json`), "utf8"));
  expect(resultFile).toMatchObject({ summary: "Done", version: 1, producedBy: "agent:h1:a", runReceiptId: "rcpt-test-1" });
  await expect(space.submitTask({ taskId: id, result: { summary: "again" } })).rejects.toMatchObject({ code: "conflict" });
  await expect(stat(join(home, "shared", "rooms", "room_submit", "locks", `task-${id}.lock`))).rejects.toThrow();
});

it("runs the required review flow: in_review, assignment, approved and rework exhaustion", async () => {
  const roomId = "room_review";
  const space = new RoomSpace(home, roomId);
  await mkdir(join(home, "shared", "rooms", roomId), { recursive: true });
  await writeFile(join(home, "shared", "rooms", roomId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, protocolMin: 2, roomId, version: 1, createdAt: Date.now(), updatedAt: Date.now(),
    policy: { reviewMode: "required", allowSameHarnessReview: false, allowOwnerConflictOverride: false, requireSecondOwnerForConflictOverride: true },
    features: { review: true, knowledgeVersions: false, dependencies: false, writeScopes: false, artifacts: false, capabilityAuth: false },
    limits: { maxRounds: 2 },
  }));

  const makeTask = async (title: string, prompt: string) => {
    const created = await space.createTask({ title, prompt, acceptance: ["delivered"] });
    const claimed = await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:author" });
    const submitted = await space.submitTask({ taskId: created.taskId, leaseId: String(claimed.lease?.id), agentId: "agent:h1:author", result: { summary: "delivered", authors: ["agent:h1:author"] } });
    return { id: created.taskId, submitted };
  };

  const one = await makeTask("Review once", "Do one");
  expect(one.submitted).toMatchObject({ ok: true, status: "in_review", resultVersion: 1 });
  expect((await space.getTask({ taskId: one.id }))?.review).toMatchObject({ state: "pending", round: 0 });
  await expect(space.claimReview({ taskId: one.id, reviewer: "agent:h1:author" })).rejects.toMatchObject({ code: "forbidden" });
  const claimedOne = await space.claimReview({ taskId: one.id, reviewer: "agent:h2:reviewer" });
  expect(claimedOne.assignment).toMatchObject({ round: 1, reviewer: "agent:h2:reviewer", resultVersion: 1 });
  expect((await space.getTask({ taskId: one.id }))?.review).toMatchObject({ assignedResultVersion: 1, round: 1 });
  const firstPrompt = String((claimedOne.assignment as any).prompt);
  expect(firstPrompt).toContain("You are an independent reviewer.");
  expect((claimedOne.assignment as any).promptSha256).toBe(sha256Hex(firstPrompt));
  expect((claimedOne.assignment as any).promptSha256).not.toBe((claimedOne.assignment as any).bundleSha256);
  const reviewGrant = claimedOne.grant as Record<string, unknown>;
  const { signature: reviewGrantSig, ...reviewGrantBody } = reviewGrant;
  expect(verifyHostPayload((await loadOrCreateHostIdentity(home)).publicKey, reviewGrantBody, String(reviewGrantSig))).toBe(true);
  expect(reviewGrant).toMatchObject({ schemaVersion: "grant.v1", kind: "review", taskId: one.id, assignmentId: (claimedOne.assignment as any).assignmentId, reviewer: "agent:h2:reviewer", promptSha256: (claimedOne.assignment as any).promptSha256, leaseId: (claimedOne.assignment as any).reviewLease.leaseId });
  expect(claimedOne.bundle).toMatchObject({ task: { id: one.id } });
  await expect(space.createReview({ taskId: one.id, reviewer: "agent:h2:reviewer", assignmentId: String((claimedOne.assignment as any).assignmentId), verdict: "approved", criteria: [], summary: "ok" }))
    .rejects.toMatchObject({ code: "conflict" });
  const approved = await space.createReview({
    taskId: one.id, reviewer: "agent:h2:reviewer", assignmentId: String((claimedOne.assignment as any).assignmentId),
    verdict: "approved", summary: "looks good", criteria: [{ id: "AC-1", status: "pass", evidence: "report" }],
  });
  expect(approved).toMatchObject({ ok: true, status: "done", reviewState: "approved" });
  expect((await space.getTask({ taskId: one.id }))?.status).toBe("done");
  expect((await space.listReviews({ taskId: one.id })).reviews).toHaveLength(1);

  const two = await makeTask("Rework me", "Do two");
  const firstAssignment = await space.claimReview({ taskId: two.id, reviewer: "agent:h2:reviewer" });
  const firstReview = await space.createReview({
    taskId: two.id, reviewer: "agent:h2:reviewer", assignmentId: String((firstAssignment.assignment as any).assignmentId),
    verdict: "changes_requested", summary: "fix it", criteria: [{ id: "AC-1", status: "fail", evidence: "not yet" }],
  });
  expect(firstReview).toMatchObject({ status: "changes_requested", reviewState: "changes_requested" });
  const reclaimed = await space.claimTask({ taskId: two.id, agentId: "agent:h1:author" });
  expect(reclaimed.ok).toBe(true);
  expect(reclaimed.prompt).toContain("### REWORK");
  expect(reclaimed.prompt).toContain("<<<REWORK_JSON");
  expect(reclaimed.prompt).toContain('"reviewId":"rev-');
  expect(reclaimed.promptSha256).toBe(sha256Hex(String(reclaimed.prompt)));
  expect(reclaimed.promptSha256).not.toBe(sha256Hex("Do two"));
  const resubmitted = await space.submitTask({ taskId: two.id, leaseId: String(reclaimed.lease?.id), agentId: "agent:h1:author", result: { summary: "fixed", authors: ["agent:h1:author"] } });
  expect(resubmitted).toMatchObject({ status: "in_review", resultVersion: 2 });
  const secondAssignment = await space.claimReview({ taskId: two.id, reviewer: "agent:h2:reviewer" });
  expect(secondAssignment.assignment).toMatchObject({ round: 2, resultVersion: 2 });
  const blocked = await space.createReview({
    taskId: two.id, reviewer: "agent:h2:reviewer", assignmentId: String((secondAssignment.assignment as any).assignmentId),
    verdict: "changes_requested", summary: "still bad", criteria: [{ id: "AC-1", status: "fail", evidence: "no" }],
  });
  expect(blocked).toMatchObject({ status: "blocked", reviewState: "blocked", blockedReason: "rounds_exhausted" });
});

it("requires start lifecycle and signed finish receipts when capabilityAuth is enabled", async () => {
  const roomId = "room_receipts";
  const space = new RoomSpace(home, roomId);
  await mkdir(join(home, "shared", "rooms", roomId), { recursive: true });
  await writeFile(join(home, "shared", "rooms", roomId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, protocolMin: 2, roomId, version: 1, createdAt: Date.now(), updatedAt: Date.now(),
    policy: { reviewMode: "off", allowSameHarnessReview: false, allowOwnerConflictOverride: false, requireSecondOwnerForConflictOverride: true },
    features: { review: false, knowledgeVersions: false, dependencies: true, writeScopes: true, artifacts: true, capabilityAuth: true },
    limits: { maxRounds: 2 },
  }));
  const identity = await loadOrCreateHostIdentity(home);
  await space.syncKeys({ keys: [{ hostId: "h1", keyId: identity.keyId, publicKey: identity.publicKey, status: "active" }] });
  const created = await space.createTask({ title: "Signed task", prompt: "Do signed work" });
  const id = created.taskId;
  const claimed = await space.claimTask({ taskId: id, agentId: "agent:h1:author" });
  const leaseId = String((claimed.lease as Record<string, unknown>).id);
  const grantId = String((claimed.grant as Record<string, unknown>).grantId);
  const promptSha256 = String(claimed.promptSha256);
  const now = Date.now();
  const startReceipt = signRunReceipt(identity, {
    receiptId: newReceiptId("start"), phase: "start", roomId, taskId: id, purpose: "task", hostId: "h1", agentId: "author",
    actorId: "agent:h1:author", promptSha256, leaseId, grantId, issuedAt: now, expiresAt: now + 600_000,
  });
  const resultInput = {
    taskId: id, summary: "signed done", origin: "agent", producedBy: "agent:h1:author", authors: ["agent:h1:author"],
    version: 1, createdAt: 1760000000000, artifacts: [], baseTaskVersion: 1, workspaceFingerprint: "git:abc:tree:def",
    changes: { mode: "none" }, checks: [], contextRefs: [], environment: { toolchains: {} }, model: "m",
    openQuestions: [], reproducibility: { commands: [], environmentPinned: false },
  };
  const resultSha256 = hashResultCore(resultInput as Record<string, unknown>);
  const finishFields = {
    receiptId: newReceiptId("finish"), phase: "finish" as const, startReceiptId: startReceipt.receiptId,
    roomId, taskId: id, purpose: "task" as const, hostId: "h1", agentId: "author", actorId: "agent:h1:author",
    promptSha256, leaseId, grantId, coreType: "result" as const, resultSha256, issuedAt: now, expiresAt: now + 600_000,
  };
  const finishReceipt = signRunReceipt(identity, finishFields);
  const badReceipt = signRunReceipt(identity, { ...finishFields, resultSha256: sha256Hex("tampered") });
  await expect(space.submitTask({ taskId: id, leaseId, result: resultInput, runReceipt: finishReceipt }))
    .rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("start-required") });
  await expect(space.startTask({ taskId: id, leaseId, grantId: "wrong-grant", startReceipt }))
    .rejects.toMatchObject({ code: "conflict" });
  const started = await space.startTask({ taskId: id, leaseId, grantId, startReceipt });
  expect(started).toMatchObject({ ok: true, startReceiptId: startReceipt.receiptId });
  expect(await space.startTask({ taskId: id, leaseId, grantId, startReceipt })).toMatchObject({ ok: true, startReceiptId: startReceipt.receiptId });
  await expect(space.submitTask({ taskId: id, leaseId, result: resultInput, runReceipt: badReceipt }))
    .rejects.toMatchObject({ code: "conflict" });
  await expect(space.submitTask({ taskId: id, leaseId, result: resultInput }))
    .rejects.toMatchObject({ code: "forbidden" });
  const submitted = await space.submitTask({ taskId: id, leaseId, result: resultInput, runReceipt: finishReceipt });
  expect(submitted).toMatchObject({ ok: true, status: "done", resultVersion: 1, resultSha256 });
  const stored = JSON.parse(await readFile(join(home, "shared", "rooms", roomId, "tasks", `${id}.result.json`), "utf8"));
  expect(stored).toMatchObject({ runReceiptId: finishReceipt.receiptId, startReceiptId: startReceipt.receiptId, resultSha256 });
});
it("verifies stored review start receipts and signed finish receipts when capabilityAuth is enabled", async () => {
  const roomId = "room_signed_review";
  const space = new RoomSpace(home, roomId);
  await mkdir(join(home, "shared", "rooms", roomId), { recursive: true });
  await writeFile(join(home, "shared", "rooms", roomId, "manifest.json"), JSON.stringify({
    schemaVersion: 2, protocolMin: 2, roomId, version: 1, createdAt: Date.now(), updatedAt: Date.now(),
    policy: { reviewMode: "required", allowSameHarnessReview: false, allowOwnerConflictOverride: false, requireSecondOwnerForConflictOverride: true },
    features: { review: true, knowledgeVersions: false, dependencies: true, writeScopes: true, artifacts: true, capabilityAuth: true },
    limits: { maxRounds: 2 },
  }));
  const identity = await loadOrCreateHostIdentity(home);
  await space.syncKeys({ keys: [
    { hostId: "h1", keyId: identity.keyId, publicKey: identity.publicKey, status: "active" },
    { hostId: "h2", keyId: identity.keyId, publicKey: identity.publicKey, status: "active" },
  ] });
  const prompt = "Do signed review work";
  const created = await space.createTask({ title: "Signed review", prompt, acceptance: ["delivered"] });
  const id = created.taskId;
  const claimed = await space.claimTask({ taskId: id, agentId: "agent:h1:author" });
  const now = Date.now();
  const promptSha = String(claimed.promptSha256);
  const leaseId = String((claimed.lease as Record<string, unknown>).id);
  const grantId = String((claimed.grant as Record<string, unknown>).grantId);
  const taskStart = signRunReceipt(identity, {
    receiptId: newReceiptId("start"), phase: "start", roomId, taskId: id, purpose: "task", hostId: "h1", agentId: "author",
    actorId: "agent:h1:author", promptSha256: promptSha, leaseId, grantId, issuedAt: now, expiresAt: now + 600_000,
  });
  const resultInput = {
    taskId: id, summary: "delivered", origin: "agent", producedBy: "agent:h1:author", authors: ["agent:h1:author"],
    version: 1, createdAt: 1760000000000, artifacts: [], baseTaskVersion: 1, workspaceFingerprint: "git:abc:tree:def",
    changes: { mode: "none" }, checks: [], contextRefs: [], environment: { toolchains: {} }, model: "m",
    openQuestions: [], reproducibility: { commands: [], environmentPinned: false },
  };
  const resultSha = hashResultCore(resultInput as Record<string, unknown>);
  const taskFinish = signRunReceipt(identity, {
    receiptId: newReceiptId("finish"), phase: "finish", startReceiptId: taskStart.receiptId, roomId, taskId: id, purpose: "task",
    hostId: "h1", agentId: "author", actorId: "agent:h1:author", promptSha256: promptSha, leaseId, grantId,
    coreType: "result", resultSha256: resultSha, issuedAt: now, expiresAt: now + 600_000,
  });
  await space.startTask({ taskId: id, leaseId, grantId, startReceipt: taskStart });
  await space.submitTask({ taskId: id, leaseId, result: resultInput, runReceipt: taskFinish });
  const reviewer = "agent:h2:reviewer";
  const assigned = await space.claimReview({ taskId: id, reviewer });
  const assignment = assigned.assignment as Record<string, unknown>;
  const reviewLease = assignment.reviewLease as Record<string, unknown>;
  const reviewLeaseId = String(reviewLease.leaseId);
  const reviewGrantId = String(reviewLease.grantId);
  const criteria = [{ id: "AC-1", status: "pass", evidence: "checked" }];
  const reviewStart = signRunReceipt(identity, {
    receiptId: newReceiptId("start"), phase: "start", roomId, taskId: id, purpose: "review", hostId: "h2", agentId: "reviewer",
    actorId: reviewer, promptSha256: String(assignment.promptSha256), assignmentId: String(assignment.assignmentId),
    bundleSha256: String(assignment.bundleSha256), taskVersion: Number(assignment.taskVersion), resultVersion: 1,
    leaseId: reviewLeaseId, grantId: reviewGrantId, issuedAt: now, expiresAt: now + 600_000,
  });
  const reviewCore = {
    taskId: id, reviewer, reviewerKind: "agent", assignmentId: String(assignment.assignmentId),
    taskVersion: Number(assignment.taskVersion), resultVersion: 1, artifactChecksums: assignment.artifactChecksums ?? {},
    bundleSha256: String(assignment.bundleSha256), verdict: "approved", summary: "looks good", criteria, findings: [],
    checks: [], rawOutputSha256: null, reason: null, conflictOfInterest: false,
  };
  const reviewCoreSha = sha256Hex(canonicalJson(reviewCore));
  const reviewFinishFields = {
    receiptId: newReceiptId("finish"), phase: "finish" as const, startReceiptId: reviewStart.receiptId, roomId, taskId: id,
    purpose: "review" as const, hostId: "h2", agentId: "reviewer", actorId: reviewer, promptSha256: String(assignment.promptSha256),
    assignmentId: String(assignment.assignmentId), bundleSha256: String(assignment.bundleSha256),
    taskVersion: Number(assignment.taskVersion), resultVersion: 1, leaseId: reviewLeaseId, grantId: reviewGrantId,
    coreType: "review" as const, resultSha256: reviewCoreSha, rawOutputSha256: null, issuedAt: now, expiresAt: now + 600_000,
  };
  const badFinish = signRunReceipt(identity, { ...reviewFinishFields, resultSha256: sha256Hex("tampered") });
  await expect(space.createReview({
    taskId: id, reviewer, assignmentId: String(assignment.assignmentId), verdict: "approved", summary: "looks good", criteria, runReceipt: badFinish,
  })).rejects.toMatchObject({ code: "conflict", message: expect.stringContaining("start-required") });
  const started = await space.startReview({ taskId: id, assignmentId: String(assignment.assignmentId), leaseId: reviewLeaseId, grantId: reviewGrantId, startReceipt: reviewStart });
  expect(started).toMatchObject({ ok: true, startReceiptId: reviewStart.receiptId });
  await expect(space.createReview({
    taskId: id, reviewer, assignmentId: String(assignment.assignmentId), verdict: "approved", summary: "looks good", criteria, runReceipt: badFinish,
  })).rejects.toMatchObject({ code: "conflict" });
  const reviewFinish = signRunReceipt(identity, reviewFinishFields);
  const approved = await space.createReview({
    taskId: id, reviewer, assignmentId: String(assignment.assignmentId), verdict: "approved", summary: "looks good", criteria, runReceipt: reviewFinish,
  });
  expect(approved).toMatchObject({ ok: true, status: "done", reviewState: "approved" });
  const storedReview = await space.getReview({ taskId: id, reviewId: String((approved.review as Record<string, unknown>).id) });
  expect(storedReview).toMatchObject({ runReceiptId: reviewFinish.receiptId, reviewCoreSha256: reviewCoreSha });
});
it("claimTask returns a host-signed execution grant and leases its prompt hash", async () => {
  const space = new RoomSpace(home, "room_grant");
  const created = await space.createTask({ title: "Granted task", prompt: "Do granted work" });
  const claimed = await space.claimTask({ taskId: created.taskId, agentId: "agent:h1:codex" });
  expect(claimed.ok).toBe(true);
  const identity = await loadOrCreateHostIdentity(home);
  const grant = claimed.grant as Record<string, unknown>;
  const { signature, ...grantBody } = grant;
  expect(verifyHostPayload(identity.publicKey, grantBody, String(signature))).toBe(true);
  expect(grant).toMatchObject({
    schemaVersion: "grant.v1", kind: "execution", roomId: "room_grant", taskId: created.taskId,
    leaseId: (claimed.lease as Record<string, unknown>).id, actorId: "agent:h1:codex", hostId: "h1",
    agentId: "codex", promptSha256: claimed.promptSha256, keyId: identity.keyId,
  });
  expect(claimed.prompt).toBe("Do granted work");
  expect(claimed.promptSha256).toBe(sha256Hex("Do granted work"));
  expect((claimed.lease as Record<string, unknown>).promptSha256).toBe(claimed.promptSha256);
  expect((claimed.lease as Record<string, unknown>).grantId).toBe(grant.grantId);
  const tampered = { ...grantBody, promptSha256: sha256Hex("another prompt") };
  expect(verifyHostPayload(identity.publicKey, tampered, String(signature))).toBe(false);
});

it("issues, grants and atomically consumes approvals for protected policy flags", async () => {
  const roomId = "room_approvals";
  const space = new RoomSpace(home, roomId);
  await space.setManifest({ manifestPatch: { policy: { requireSecondOwnerForConflictOverride: false } }, expectedVersion: 0, opId: "op-ap-1" });
  // Old scopes are rejected.
  await expect(space.dispatch("rooms.approvals.request", { scope: "override", payloadHash: "x", requesterId: "user:owner1", opId: "op-ap-2" }))
    .rejects.toMatchObject({ message: expect.stringContaining("unknown-scope") });

  const patch = { policy: { reviewMode: "off", allowSameHarnessReview: true, allowOwnerConflictOverride: false, requireSecondOwnerForConflictOverride: false } };
  const payloadHash = sha256Hex(canonicalJson({ scope: "policy", roomId, baseManifestVersion: 1, manifestPatch: patch }));

  const request = await space.dispatch("rooms.approvals.request", { scope: "policy", payloadHash, requesterId: "user:owner1", baseManifestVersion: 1, opId: "op-ap-3" });
  expect(request).toMatchObject({ status: "pending" });
  expect(String((request as any).requestId)).toMatch(/^apreq-/);
  expect((request as any).approvalId).toBeUndefined();

  // Requester cannot grant their own request.
  await expect(space.dispatch("rooms.approvals.grant", { requestId: (request as any).requestId, payloadHash, approverId: "user:owner1", opId: "op-ap-4" }))
    .rejects.toMatchObject({ code: "forbidden" });

  const grant = await space.dispatch("rooms.approvals.grant", { requestId: (request as any).requestId, payloadHash, approverId: "user:owner2", opId: "op-ap-5" });
  expect(grant).toMatchObject({ status: "approved" });
  expect(String((grant as any).approvalId)).toMatch(/^aprv-/);

  const got = await space.getApproval({ requestId: (request as any).requestId });
  expect(got).toMatchObject({ approvalId: (grant as any).approvalId });

  // Consume via setManifest with the protected flag change.
  const saved = await space.setManifest({ manifestPatch: { policy: { allowSameHarnessReview: true } }, expectedVersion: 1, approvalId: (grant as any).approvalId, opId: "op-ap-6" });
  expect(saved.manifest.policy.allowSameHarnessReview).toBe(true);

  // Reuse is rejected.
  await expect(space.setManifest({ manifestPatch: { policy: { allowOwnerConflictOverride: true } }, expectedVersion: 2, approvalId: (grant as any).approvalId, opId: "op-ap-7" }))
    .rejects.toMatchObject({ code: "conflict" });
});

it("heartbeats, releases and sweeps review leases", async () => {
  const roomId = "room_leases";
  const space = new RoomSpace(home, roomId);
  const taskId = "rtask-000001";
  const dir = join(home, "shared", "rooms", roomId);
  await mkdir(join(dir, "tasks"), { recursive: true });
  await mkdir(join(dir, "assignments", taskId), { recursive: true });
  const now = Date.now();
  await writeFile(join(dir, "tasks", taskId + ".json"), JSON.stringify({ id: taskId, title: "T", version: 1, status: "in_review", review: { state: "pending", assignmentId: "rasg-1", round: 1, resultVersion: 1 } }));
  await writeFile(join(dir, "assignments", taskId, "rasg-1.json"), JSON.stringify({
    assignmentId: "rasg-1", taskId, reviewer: "agent:h2:r", status: "active", expiresAt: now + 60_000,
    reviewLease: { leaseId: "rlease-1", assignmentId: "rasg-1", taskId, holder: "agent:h2:r", handlerHostId: "h2", ttlMs: 60_000, expiresAt: now + 60_000, heartbeatBy: "agent", status: "active" },
  }));

  const hb = await space.heartbeatReview({ taskId, assignmentId: "rasg-1", ttlMs: 120_000 });
  expect(hb).toMatchObject({ ok: true });
  expect((hb as any).lease.expiresAt).toBeGreaterThan(now + 60_000);

  const rel = await space.releaseReview({ taskId, assignmentId: "rasg-1" });
  expect(rel).toMatchObject({ released: true });

  await writeFile(join(dir, "assignments", taskId, "rasg-2.json"), JSON.stringify({
    assignmentId: "rasg-2", taskId, reviewer: "agent:h2:r2", status: "active", expiresAt: now - 1000,
    reviewLease: { leaseId: "rlease-2", assignmentId: "rasg-2", taskId, holder: "agent:h2:r2", handlerHostId: "h2", ttlMs: 60_000, expiresAt: now - 1000, heartbeatBy: "agent", status: "active" },
  }));
  const sweep = await space.sweepReviews({ taskId });
  expect((sweep as any).expired).toContain("rasg-2");
});

it("verifies a relay-signed key snapshot and caches it", async () => {
  const space = new RoomSpace(home, "room_keys_signed");
  const relay = await loadOrCreateHostIdentity(home);
  const body = {
    schemaVersion: 1, kind: "keys", relayKeyId: "rk-1", issuedAt: Date.now(), expiresAt: Date.now() + 600_000,
    payload: { schemaVersion: 1, generatedAt: Date.now(), relayKeyId: "rk-1", previousRelayKeyIds: [], keys: [{ hostId: "h1", keyId: "hk-1", algorithm: "ed25519", publicKey: relay.publicKey, validFrom: 1, validUntil: 1, status: "active" }] },
  };
  const signature = signHostPayload(relay, body);
  const synced = await space.syncKeys({ snapshot: { ...body, signature }, relayPublicKey: relay.publicKey });
  expect(synced).toMatchObject({ ok: true, keys: 1, relayKeyId: "rk-1" });
  expect((synced as any).snapshotHash).toMatch(/^[a-f0-9]{64}$/);
  await expect(space.syncKeys({ snapshot: { ...body, signature } }))
    .rejects.toMatchObject({ code: "forbidden" }); // no relayPublicKey
  const tampered = { ...body, payload: { ...body.payload, keys: [{ hostId: "h1", keyId: "hk-1", algorithm: "ed25519", publicKey: relay.publicKey, validFrom: 1, validUntil: 1, status: "revoked" }] } };
  await expect(space.syncKeys({ snapshot: { ...tampered, signature }, relayPublicKey: relay.publicKey }))
    .rejects.toMatchObject({ code: "forbidden" });
});
