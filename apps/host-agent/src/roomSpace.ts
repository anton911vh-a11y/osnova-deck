import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import {
  ROOM_MANIFEST_FEATURES, ROOM_MANIFEST_LIMITS, ROOM_MANIFEST_POLICY, ROOM_PROTOCOL_VERSION,
  type AgentInfo, type RoomEvent, type RoomKnowledgeDocument, type RoomKnowledgeEntry, type RoomManifest, type RoomManifestFeatures,
  type RoomManifestLimits, type RoomManifestPolicy, type RoomMessage,
} from "@osnova-deck/protocol";
import { HostError, record, string, optionalString } from "./util.ts";

const TTL_LOCK = 300_000;
const MIN_LEASE_MS = 30_000;
const MAX_LEASE_MS = 1_800_000;
const DEFAULT_LEASE_MS = 300_000;
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_PATTERN = /^rtask-\d{6}$/;
const SAFE_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,127}$/u;
const MAX_MESSAGE_TEXT = 16_000;

/** Features this host implementation can actually enforce. Enable them only after the corresponding logic lands. */
const SUPPORTED_MANIFEST_FEATURES: RoomManifestFeatures = {
  review: false, knowledgeVersions: false, dependencies: false, writeScopes: false, artifacts: false, capabilityAuth: false,
};
const MANIFEST_POLICY_KEYS = new Set(["reviewMode", "allowSameHarnessReview", "allowOwnerConflictOverride", "requireSecondOwnerForConflictOverride"]);
const MANIFEST_FEATURE_KEYS = new Set(Object.keys(ROOM_MANIFEST_FEATURES));
const MANIFEST_LIMIT_KEYS = new Set(Object.keys(ROOM_MANIFEST_LIMITS));

function extractTitleAndPreview(filename: string, content: string, explicitTitle?: string): { title: string; preview: string; bytes: number } {
  const bytes = Buffer.byteLength(content, "utf8");
  const lines = content.split(/\r?\n/);
  const heading = lines.find(line => /^#{1,3}\s+\S/.test(line))?.replace(/^#{1,3}\s+/, "").trim();
  const title = (explicitTitle?.trim() || heading || filename.replace(/\.md$/i, "")).slice(0, 160);
  const plain = content
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[`*_~>#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const preview = plain.length > 240 ? plain.slice(0, 237) + "…" : plain;
  return { title, preview, bytes };
}

function normalizeCapabilities(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map(item => item.trim().toLowerCase()))];
  }
  if (raw && typeof raw === "object") {
    const caps = raw as Record<string, unknown>;
    return [
      ...(caps.acp ? ["acp"] : []),
      ...(caps.webUi || caps.webui ? ["webui"] : []),
      ...(caps.exec ? ["exec"] : []),
      ...(caps.chat ? ["chat"] : []),
    ];
  }
  return [];
}

function clampLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(n)));
}

const WINDOWS_RESERVED_NAME = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

function safeName(value: string, field: string): string {
  if (!SAFE_NAME_PATTERN.test(value) || value === "." || value === ".." || basename(value) !== value) {
    throw new HostError("bad-request", `Invalid ${field}`);
  }
  if (value.normalize("NFC") !== value) throw new HostError("bad-request", `Invalid ${field}`);
  if (WINDOWS_RESERVED_NAME.test(value.split(".")[0]) || /[. ]$/.test(value)) {
    throw new HostError("bad-request", `Invalid ${field}`);
  }
  return value;
}

function assertTaskId(value: string): string {
  if (!TASK_ID_PATTERN.test(value)) throw new HostError("bad-request", "Invalid taskId");
  return value;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  const record = value as Record<string, unknown>;
  return "{" + Object.keys(record).sort().map(key => JSON.stringify(key) + ":" + canonicalJson(record[key])).join(",") + "}";
}

function actorKindOf(agent: string): "user" | "host" | "agent" | "service" | "system" {
  if (agent.startsWith("user:")) return "user";
  if (agent.startsWith("host:")) return "host";
  if (agent.startsWith("agent:")) return "agent";
  if (agent.startsWith("svc:")) return "service";
  return "system";
}

interface AcceptanceCriterion { id: string; kind: "static" | "executable"; text: string }

function normalizeAcceptance(raw: unknown): AcceptanceCriterion[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new HostError("bad-request", "Invalid acceptance");
  if (raw.length > 20) throw new HostError("bad-request", "Too many acceptance criteria");
  const out: AcceptanceCriterion[] = [];
  const ids = new Set<string>();
  raw.forEach((item, index) => {
    let id = `AC-${index + 1}`;
    let kind: "static" | "executable" = "static";
    let text = "";
    if (typeof item === "string") {
      text = item.trim();
    } else {
      const criterion = record(item);
      text = typeof criterion.text === "string" ? criterion.text.trim() : "";
      if (criterion.id !== undefined) id = string(criterion.id, "acceptance.id");
      if (criterion.kind !== undefined) {
        if (criterion.kind !== "static" && criterion.kind !== "executable") throw new HostError("bad-request", "Invalid acceptance kind");
        kind = criterion.kind;
      }
    }
    if (!text) throw new HostError("bad-request", "Empty acceptance criterion");
    if (ids.has(id)) throw new HostError("bad-request", "Duplicate acceptance id");
    ids.add(id);
    out.push({ id, kind, text });
  });
  return out;
}

function normalizeWriteScope(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new HostError("bad-request", "Invalid writeScope");
  if (raw.length > 64) throw new HostError("bad-request", "Too many writeScope entries");
  return raw.map(item => {
    const value = string(item, "writeScope");
    if (value.length > 512 || value.includes("\\") || value.startsWith("/") || /^[A-Za-z]:/.test(value)) {
      throw new HostError("bad-request", "Invalid writeScope path");
    }
    const parts = value.split("/").filter(Boolean);
    if (!parts.length || parts.some(part => part === "." || part === "..")) throw new HostError("bad-request", "Invalid writeScope path");
    return parts.join("/");
  });
}

/** Explicit advisory write scopes overlap only when one is an ancestor of the other; empty = read-only. */
function writeScopesOverlap(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  if (a.includes("**") || b.includes("**")) return true;
  return a.some(left => b.some(right => left === right || left.startsWith(right + "/") || right.startsWith(left + "/")));
}

function taskDependencyList(row: Record<string, unknown>): string[] {
  return Array.isArray(row.dependsOn) ? row.dependsOn.filter((item): item is string => typeof item === "string") : [];
}

function assertDependencyGraph(queue: Record<string, unknown>[], newId: string, dependsOn: string[]): void {
  const graph = new Map<string, string[]>();
  for (const row of queue) {
    const id = typeof row.id === "string" ? row.id : "";
    if (id) graph.set(id, taskDependencyList(row));
  }
  for (const dependency of dependsOn) {
    if (dependency === newId) throw new HostError("bad-request", "Task cannot depend on itself");
    if (!graph.has(dependency)) throw new HostError("bad-request", "Unknown dependency");
  }
  graph.set(newId, dependsOn);
  const state = new Map<string, number>();
  const visit = (id: string) => {
    const mark = state.get(id) ?? 0;
    if (mark === 1) throw new HostError("bad-request", "Task dependency cycle");
    if (mark === 2) return;
    state.set(id, 1);
    for (const dependency of graph.get(id) ?? []) visit(dependency);
    state.set(id, 2);
  };
  for (const id of graph.keys()) visit(id);
}

export interface RoomAgent {
  id: string;
  harness: string;
  model: string;
  kind: string;
  capabilities: string[];
  skills: string[];
  weight: number;
  expertOnly?: boolean;
}

interface RoomTeam {
  mode: "manual" | "auto";
  leader: string | null;
  subordinates: string[];
  experts: Record<string, string>;
  members?: Array<Record<string, unknown>>;
  autoFallback?: boolean;
}

export class RoomSpace {
  private readonly root: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    home: string,
    readonly roomId: string,
  ) {
    if (!ROOM_ID_PATTERN.test(roomId)) throw new HostError("bad-request", "Invalid roomId");
    this.root = join(home, "shared", "rooms", roomId);
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private path(...parts: string[]): string {
    return join(this.root, ...parts);
  }

  private async ensure(): Promise<void> {
    await mkdir(this.path("knowledge", "_drafts"), { recursive: true, mode: 0o700 });
    await mkdir(this.path("tasks"), { recursive: true });
    await mkdir(this.path("locks"), { recursive: true });
    await mkdir(this.path("agents"), { recursive: true });
    await mkdir(this.path("events"), { recursive: true });
    await mkdir(this.path("messages"), { recursive: true });
  }

  private async readJson<T>(file: string): Promise<T | null> {
    try { return JSON.parse(await readFile(file, "utf8")) as T; } catch { return null; }
  }

  private async writeJsonAtomic(file: string, value: unknown): Promise<void> {
    const tmp = `${file}.tmp.${randomUUID()}`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, file);
  }

  private async appendEvent(type: string, agent: string, taskId: string | undefined, payload: Record<string, unknown> = {}): Promise<void> {
    const metaDir = this.path("meta");
    await mkdir(metaDir, { recursive: true });
    const seqPath = join(metaDir, "seq.json");
    const state = await this.readJson<{ seq?: number }>(seqPath);
    const seq = (typeof state?.seq === "number" ? state.seq : 0) + 1;
    await this.writeJsonAtomic(seqPath, { seq });
    const line = JSON.stringify({
      seq, eventId: `ev-${randomUUID()}`, ts: Date.now(), type, agent, actorKind: actorKindOf(agent), taskId, payload,
    }) + "\n";
    await writeFile(this.path("events", "events.jsonl"), line, { flag: "a" });
  }

  private async acquireLock(resource: string, holder: string): Promise<boolean> {
    const lockDir = this.path("locks", `${resource}.lock`);
    const tryCreate = async (): Promise<boolean> => {
      try {
        await mkdir(lockDir);
        await writeFile(join(lockDir, "info"), JSON.stringify({ holder, ts: Date.now(), ttl: TTL_LOCK }));
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false;
        return false;
      }
    };
    if (await tryCreate()) return true;
    // Recover a lock left behind by a crashed process once its TTL expires.
    try {
      const info = JSON.parse(await readFile(join(lockDir, "info"), "utf8")) as { ts?: number; ttl?: number };
      const ts = Number(info.ts);
      const ttl = Number.isFinite(Number(info.ttl)) && Number(info.ttl) > 0 ? Number(info.ttl) : TTL_LOCK;
      if (!Number.isFinite(ts) || Date.now() - ts <= ttl) return false;
      await rm(lockDir, { recursive: true, force: true });
    } catch {
      // A lock being created right now has no info file yet; treat it as fresh.
      return false;
    }
    return tryCreate();
  }

  private async releaseLock(resource: string): Promise<void> {
    try { await rm(this.path("locks", `${resource}.lock`), { recursive: true, force: true }); } catch { /* ignore */ }
  }

  private async registry(): Promise<{ agents: RoomAgent[]; team: RoomTeam } | null> {
    return this.readJson(this.path("agents", "registry.json"));
  }

  private async writeRegistry(value: { agents: RoomAgent[]; team: RoomTeam }): Promise<void> {
    await this.writeJsonAtomic(this.path("agents", "registry.json"), value);
  }

  /** Обновить каталог агентов комнаты из состава host-агентов (capabilities/skills/weight). */
  async syncCatalog(agents: Array<AgentInfo | Record<string, unknown>>): Promise<RoomAgent[]> {
    return this.serialize(async () => {
      await this.ensure();
      const current = await this.registry();
      const catalog: RoomAgent[] = [];
      for (const raw of Array.isArray(agents) ? agents : []) {
        const a = raw as Record<string, unknown>;
        const id = typeof a.id === "string" ? a.id.trim() : "";
        if (!id) continue;
        const capabilities = normalizeCapabilities(a.capabilities);
        if (!capabilities.includes("acp") && !capabilities.includes("exec") && !capabilities.includes("chat")) continue;
        catalog.push({
          id,
          harness: typeof a.name === "string" && a.name.trim() ? a.name.trim() : id,
          model: typeof a.version === "string" && a.version.trim() ? a.version.trim() : id,
          kind: typeof a.kind === "string" && a.kind.trim() ? a.kind.trim() : "exec",
          capabilities,
          skills: [id],
          weight: 1,
        });
      }
      const team: RoomTeam = current?.team ?? { mode: "manual", leader: null, subordinates: [], experts: {} };
      await this.writeRegistry({ agents: catalog, team });
      return catalog;
    });
  }

  /** Записать команду комнаты (manual/auto), обновить экспертов при auto. */
  async setTeam(team: RoomTeam): Promise<RoomTeam> {
    return this.serialize(async () => {
      await this.ensure();
      const current = (await this.registry()) ?? { agents: [], team: {} as RoomTeam };
      const next: RoomTeam = {
        mode: team?.mode === "auto" ? "auto" : "manual",
        leader: team?.leader ?? null,
        subordinates: Array.isArray(team?.subordinates) ? team.subordinates : [],
        experts: team?.experts ?? {},
        ...(Array.isArray(team?.members) ? { members: team.members } : {}),
        ...(typeof team?.autoFallback === "boolean" ? { autoFallback: team.autoFallback } : {}),
      };
      if (next.mode === "auto") {
        const alive = current.agents.filter(a => !a.expertOnly);
        alive.sort((a, b) => (b.weight ?? 0) - (a.weight ?? 0) || (b.capabilities.length - a.capabilities.length) || a.id.localeCompare(b.id));
        const leader = alive[0];
        if (leader) {
          next.leader = leader.id;
          const experts: Record<string, string> = {};
          for (const a of alive) for (const s of a.skills || []) if (!experts[s] || a.id === leader.id) experts[s] = a.id;
          next.experts = experts;
          next.subordinates = alive.filter(a => a.id !== leader.id).map(a => a.id);
        }
        await this.appendEvent("team.auto_elected", next.leader ?? "system", undefined, { experts: next.experts });
      }
      current.team = next;
      await this.writeRegistry(current);
      await this.appendEvent("team.assigned", next.leader ?? "system", undefined, { mode: next.mode });
      return next;
    });
  }

  async getTeam(): Promise<RoomTeam> {
    return (await this.registry())?.team ?? { mode: "manual", leader: null, subordinates: [], experts: {} };
  }

  async listAgents(): Promise<RoomAgent[]> {
    return (await this.registry())?.agents ?? [];
  }

  private queuePath(): string {
    return this.path("tasks", "queue.jsonl");
  }

  private async readQueue(): Promise<Record<string, unknown>[]> {
    try {
      const text = await readFile(this.queuePath(), "utf8");
      return text.split("\n").filter(line => line.trim()).flatMap(line => {
        try {
          const parsed = JSON.parse(line) as unknown;
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? [parsed as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
    } catch {
      return [];
    }
  }

  private async writeQueue(records: Record<string, unknown>[]): Promise<void> {
    const file = this.queuePath();
    const tmp = `${file}.tmp.${randomUUID()}`;
    await writeFile(tmp, records.map(record => JSON.stringify(record)).join("\n") + (records.length ? "\n" : ""));
    await rename(tmp, file);
  }

  private async upsertQueue(record: Record<string, unknown>): Promise<void> {
    const records = await this.readQueue();
    const index = records.findIndex(row => row.id === record.id);
    if (index >= 0) records[index] = { ...records[index], ...record };
    else records.push(record);
    await this.writeQueue(records);
  }

  private nextTaskId(taken: Set<string>): string {
    let maxSeq = 0;
    for (const id of taken) {
      const match = /^rtask-(\d{6})$/.exec(id);
      if (match) {
        const value = Number(match[1]);
        if (value > maxSeq) maxSeq = value;
      }
    }
    let suffix = (maxSeq + 1) % 1_000_000;
    if (suffix === 0) suffix = 1;
    let id = `rtask-${String(suffix).padStart(6, "0")}`;
    while (taken.has(id)) {
      suffix = (suffix + 1) % 1_000_000;
      id = `rtask-${String(suffix).padStart(6, "0")}`;
    }
    return id;
  }

  /** Создать комнатную задачу (в том числе подзадачу лидера: assignee + model + parentId). */
  async createTask(payload: Record<string, unknown>): Promise<{ taskId: string; title: string; assignee: string | null; model: string | null; maxAttempts: number }> {
    return this.serialize(async () => {
      await this.ensure();
      const title = string(payload.title ?? payload.prompt, "title");
      const prompt = optionalString(payload.prompt, "prompt") ?? title;
      const assignee = optionalString(payload.assignee, "assignee") ?? null;
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      const model = optionalString(payload.model, "model") ?? null;
      const parentId = payload.parentId === undefined || payload.parentId === null
        ? null
        : assertTaskId(string(payload.parentId, "parentId"));
      const dependsOn = payload.dependsOn === undefined
        ? []
        : (Array.isArray(payload.dependsOn) ? payload.dependsOn.map(item => assertTaskId(string(item, "dependsOn"))) : (() => { throw new HostError("bad-request", "Invalid dependsOn"); })());
      const rawMaxAttempts = typeof payload.maxAttempts === "number" && Number.isInteger(payload.maxAttempts) ? payload.maxAttempts : 3;
      const maxAttempts = Math.max(1, Math.min(20, rawMaxAttempts));
      const acceptance = normalizeAcceptance(payload.acceptance);
      const writeScope = normalizeWriteScope(payload.writeScope);
      const workspaceModeRaw = payload.workspaceMode === undefined ? "room_host" : payload.workspaceMode;
      if (workspaceModeRaw !== "room_host" && workspaceModeRaw !== "bound" && workspaceModeRaw !== "snapshot") {
        throw new HostError("bad-request", "Invalid workspaceMode");
      }
      const priority = payload.priority === undefined ? "normal" : string(payload.priority, "priority");
      const createdBy = optionalString(payload.createdBy, "createdBy");
      const createdByName = optionalString(payload.createdByName, "createdByName");
      const queue = await this.readQueue();
      const id = this.nextTaskId(new Set(queue.map(row => typeof row.id === "string" ? row.id : "")));
      assertDependencyGraph(queue, id, dependsOn);
      const rec = {
        id, title, prompt, scope: "room", status: "open", createdAt: Date.now(),
        assignee, model, parentId, attempts: 0, maxAttempts, dependsOn,
        acceptance, priority, workspaceMode: workspaceModeRaw, version: 1,
        ...(writeScope !== undefined ? { writeScope } : {}),
        ...(assigneeName ? { assigneeName } : {}),
        ...(createdBy ? { createdBy } : {}),
        ...(createdByName ? { createdByName } : {}),
      };
      await writeFile(this.queuePath(), JSON.stringify(rec) + "\n", { flag: "a" });
      await this.writeJsonAtomic(this.path("tasks", `${id}.json`), { ...rec, spec: prompt, result: null });
      await this.appendEvent("task.created", createdByName ?? createdBy ?? "system", id, {
        title, ...(assignee ? { assignee } : {}), ...(model ? { model } : {}), ...(parentId ? { parentId } : {}),
      });
      return { taskId: id, title, assignee, model, maxAttempts };
    });
  }

  /** Взять задачу в работу (advisory lock). Повторный claim тем же исполнителем — новая попытка. */
  async claimTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; attempts?: number; lease?: Record<string, unknown>; taskVersion?: number; reason?: string; dependencies?: string[]; holder?: string }> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const agentId = optionalString(payload.agentId, "agentId") ?? "system";
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      await this.ensure();
      let ok = await this.acquireLock(`task-${taskId}`, agentId);
      if (!ok) {
        try {
          const info = JSON.parse(await readFile(this.path("locks", `task-${taskId}.lock`, "info"), "utf8")) as { holder?: string };
          ok = info.holder === agentId;
        } catch {
          ok = false;
        }
      }
      if (!ok) return { ok: false, taskId };
      const queue = await this.readQueue();
      const index = queue.findIndex(row => row.id === taskId);
      const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
      const base: Record<string, unknown> = { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
      const deps = taskDependencyList(base);
      if (deps.length) {
        const currentRows = await this.readQueue();
        const unmet: string[] = [];
        for (const dep of deps) {
          const row = currentRows.find(entry => entry.id === dep);
          const depMeta = row ?? (await this.readJson<Record<string, unknown>>(this.path("tasks", `${dep}.json`))) ?? {};
          if (depMeta.status !== "done") unmet.push(dep);
        }
        if (unmet.length) {
          await this.releaseLock(`task-${taskId}`);
          return { ok: false, taskId, reason: "dependencies", dependencies: unmet };
        }
      }
      const baseScope = Array.isArray(base.writeScope) ? base.writeScope.filter((item): item is string => typeof item === "string") : undefined;
      if (baseScope && baseScope.length) {
        const rows = await this.readQueue();
        const conflicts = rows.find(row => row.id !== taskId && row.status === "in_progress" &&
          Array.isArray(row.writeScope) && writeScopesOverlap(baseScope, (row.writeScope as unknown[]).filter((item): item is string => typeof item === "string")));
        if (conflicts) {
          await this.releaseLock(`task-${taskId}`);
          return { ok: false, taskId, reason: "busy", ...(typeof conflicts.assignee === "string" ? { holder: conflicts.assignee } : {}) };
        }
      }
      const attempts = (typeof base.attempts === "number" ? base.attempts : 0) + 1;
      const taskVersion = (typeof base.version === "number" ? base.version : 0) + 1;
      const dispatchPromptSha256 = createHash("sha256").update(String(base.prompt ?? base.title ?? ""), "utf8").digest("hex");
      const rawTtl = payload.ttlMs === undefined ? DEFAULT_LEASE_MS : payload.ttlMs;
      if (typeof rawTtl !== "number" || !Number.isInteger(rawTtl) || rawTtl < MIN_LEASE_MS || rawTtl > MAX_LEASE_MS) {
        await this.releaseLock(`task-${taskId}`);
        throw new HostError("bad-request", "ttlMs out of range");
      }
      const now = Date.now();
      const lease = {
        id: `lease-${randomUUID()}`,
        kind: payload.leaseKind === "orchestration" ? "orchestration" : "execution",
        holder: agentId,
        attempt: attempts,
        ttlMs: rawTtl,
        expiresAt: now + rawTtl,
        heartbeatBy: "agent",
        startedAt: now,
      };
      const updated = {
        ...base,
        status: "in_progress",
        assignee: agentId,
        ...(assigneeName ? { assigneeName } : {}),
        attempts,
        version: taskVersion,
        dispatchPromptSha256,
        lease,
        startedAt: typeof base.startedAt === "number" ? base.startedAt : now,
        updatedAt: now,
      };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...updated, spec: base.spec ?? base.prompt ?? base.title ?? taskId, result: base.result ?? null });
      await this.upsertQueue(updated);
      await this.appendEvent("task.claimed", assigneeName ?? agentId, taskId, { attempts, assignee: agentId, leaseId: lease.id, expiresAt: lease.expiresAt });
      return { ok: true, taskId, attempts, lease, taskVersion };
    });
  }

  private async loadBaseTask(taskId: string): Promise<Record<string, unknown>> {
    const queue = await this.readQueue();
    const index = queue.findIndex(row => row.id === taskId);
    const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
    return { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
  }

  private async writeTaskRecord(updated: Record<string, unknown>): Promise<void> {
    const { spec: existingSpec, result: existingResult, ...rest } = updated;
    await this.writeJsonAtomic(this.path("tasks", `${updated.id}.json`), {
      ...rest,
      spec: existingSpec ?? updated.spec ?? updated.prompt ?? updated.title ?? updated.id,
      result: existingResult ?? updated.result ?? null,
    });
    await this.upsertQueue(updated);
  }

  private async updateLockInfo(taskId: string, holder: string, ttlMs: number): Promise<void> {
    try {
      await writeFile(this.path("locks", `task-${taskId}.lock`, "info"), JSON.stringify({ holder, ts: Date.now(), ttl: ttlMs }));
    } catch { /* lock already released/swept */ }
  }

  /** Extend an active execution lease after checking holder and leaseId. */
  async heartbeatTask(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const leaseId = optionalString(payload.leaseId, "leaseId");
      const agentId = optionalString(payload.agentId, "agentId");
      const base = await this.loadBaseTask(taskId);
      const lease = base.lease && typeof base.lease === "object" ? base.lease as Record<string, unknown> : undefined;
      if (base.status !== "in_progress" || !lease) throw new HostError("conflict", "Task has no active lease");
      if (leaseId && lease.id !== leaseId) throw new HostError("conflict", "Lease mismatch");
      if (agentId && lease.holder !== agentId) throw new HostError("conflict", "Lease holder mismatch");
      if (typeof lease.expiresAt === "number" && lease.expiresAt < Date.now()) {
        throw new HostError("conflict", "Lease expired");
      }
      const ttlMs = payload.ttlMs === undefined ? (typeof lease.ttlMs === "number" ? lease.ttlMs : DEFAULT_LEASE_MS) : payload.ttlMs;
      if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs) || ttlMs < MIN_LEASE_MS || ttlMs > MAX_LEASE_MS) {
        throw new HostError("bad-request", "ttlMs out of range");
      }
      const now = Date.now();
      const updatedLease = { ...lease, ttlMs, expiresAt: now + ttlMs, heartbeatAt: now };
      const updated = { ...base, lease: updatedLease, version: (typeof base.version === "number" ? base.version : 0) + 1, updatedAt: now };
      await this.writeTaskRecord(updated);
      await this.updateLockInfo(taskId, String(lease.holder), ttlMs);
      return { ok: true, taskId, lease: updatedLease, taskVersion: updated.version };
    });
  }

  /** Release an execution lease: retry -> open (if attempts remain), otherwise error. */
  async releaseTask(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const leaseId = optionalString(payload.leaseId, "leaseId");
      const agentId = optionalString(payload.agentId, "agentId");
      const base = await this.loadBaseTask(taskId);
      const lease = base.lease && typeof base.lease === "object" ? base.lease as Record<string, unknown> : undefined;
      if (lease && leaseId && lease.id !== leaseId) throw new HostError("conflict", "Lease mismatch");
      if (lease && agentId && lease.holder !== agentId) throw new HostError("conflict", "Lease holder mismatch");
      const outcome = payload.outcome === "error" ? "error" : "retry";
      const attempts = typeof base.attempts === "number" ? base.attempts : 0;
      const maxAttempts = typeof base.maxAttempts === "number" ? base.maxAttempts : 3;
      const status = outcome === "error" || attempts >= maxAttempts ? "error" : "open";
      const now = Date.now();
      const updated = { ...base, status, outcome: status === "error" ? "error" : base.outcome ?? null, lease: null,
        version: (typeof base.version === "number" ? base.version : 0) + 1, updatedAt: now,
        ...(status === "error" ? { finishedAt: now } : {}), ...(payload.reason ? { summary: String(payload.reason) } : {}) };
      await this.writeTaskRecord(updated);
      await this.releaseLock(`task-${taskId}`);
      await this.appendEvent(status === "error" ? "task.error" : "task.released", agentId ?? String(lease?.holder ?? "system"), taskId, { outcome, reason: payload.reason ?? null });
      return { ok: true, taskId, status };
    });
  }

  /** Release expired execution leases; called lazily/manually until a background sweeper is wired. */
  async sweepTasks(): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      const queue = await this.readQueue();
      const now = Date.now();
      const released: string[] = [];
      for (const row of queue) {
        const id = typeof row.id === "string" ? row.id : "";
        if (!id || row.status !== "in_progress") continue;
        const base = await this.loadBaseTask(id);
        const lease = base.lease && typeof base.lease === "object" ? base.lease as Record<string, unknown> : undefined;
        if (!lease || typeof lease.expiresAt !== "number" || lease.expiresAt >= now) continue;
        const attempts = typeof base.attempts === "number" ? base.attempts : 0;
        const maxAttempts = typeof base.maxAttempts === "number" ? base.maxAttempts : 3;
        const status = attempts < maxAttempts ? "open" : "error";
        const updated = { ...base, status, lease: null, version: (typeof base.version === "number" ? base.version : 0) + 1,
          updatedAt: now, ...(status === "error" ? { finishedAt: now } : {}) };
        await this.writeTaskRecord(updated);
        await this.releaseLock(`task-${id}`);
        await this.appendEvent("task.stuck", String(lease.holder ?? "system"), id, { previousLeaseId: lease.id, status });
        released.push(id);
      }
      return { ok: true, released };
    });
  }

  /** Зафиксировать результат (сводку, артефакт) и снять блокировку. */
  async finishTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; status: string }> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      await this.ensure();
      const agentId = optionalString(payload.agentId, "agentId") ?? "system";
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      const outcome = string(payload.outcome ?? "done", "outcome");
      const artifact = optionalString(payload.artifact, "artifact");
      const summary = typeof payload.summary === "string" ? payload.summary : undefined;
      const status = outcome === "done" ? "done" : outcome === "cancelled" ? "cancelled" : "error";
      const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
      const queue = await this.readQueue();
      const index = queue.findIndex(row => row.id === taskId);
      const base: Record<string, unknown> = { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
      const updated = {
        ...base,
        status, outcome, finishedAt: Date.now(), artifact: artifact ?? null, lease: null,
        version: (typeof base.version === "number" ? base.version : 0) + 1,
        ...(assigneeName ? { assigneeName } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...updated, spec: base.spec ?? base.prompt ?? base.title ?? taskId, result: base.result ?? null });
      await this.upsertQueue(updated);
      await this.appendEvent(status === "cancelled" ? "task.cancelled" : "task.done", assigneeName ?? agentId, taskId, {
        outcome, ...(artifact ? { artifact } : {}), ...(summary ? { summary } : {}),
      });
      await this.releaseLock(`task-${taskId}`);
      return { ok: true, taskId, status };
    });
  }

  /** Отменить задачу и снять advisory lock. */
  async cancelTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; status: string }> {
    return this.serialize(async () => {
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      await this.ensure();
      const agentId = optionalString(payload.agentId, "agentId") ?? "system";
      const assigneeName = optionalString(payload.assigneeName, "assigneeName");
      const summary = typeof payload.summary === "string" && payload.summary.trim() ? payload.summary.trim() : "Задача отменена";
      const meta = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`))) ?? {};
      const queue = await this.readQueue();
      const index = queue.findIndex(row => row.id === taskId);
      const base: Record<string, unknown> = { ...meta, ...(index >= 0 ? queue[index] : {}), id: taskId };
      const updated = {
        ...base,
        status: "cancelled",
        outcome: "cancelled",
        finishedAt: Date.now(),
        summary, lease: null,
        version: (typeof base.version === "number" ? base.version : 0) + 1,
        ...(assigneeName ? { assigneeName } : {}),
      };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.json`),
        { ...updated, spec: base.spec ?? base.prompt ?? base.title ?? taskId, result: base.result ?? null });
      await this.upsertQueue(updated);
      await this.appendEvent("task.cancelled", assigneeName ?? agentId, taskId, { summary });
      await this.releaseLock(`task-${taskId}`);
      return { ok: true, taskId, status: "cancelled" };
    });
  }

  async getTask(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const taskId = assertTaskId(string(payload.taskId, "taskId"));
    const meta = await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.json`));
    const queue = await this.readQueue();
    const entry = queue.find(row => row.id === taskId);
    if (!meta && !entry) return null;
    return { ...(entry ?? {}), ...(meta ?? {}) };
  }

  async listTasks(): Promise<unknown[]> {
    return this.readQueue();
  }

  /** Опубликовать знание: черновик → rename в knowledge/, обновить index. */
  async publishKnowledge(payload: Record<string, unknown>): Promise<{ file: string; source: string; title: string; bytes: number; version: number; sha256: string }> {
    return this.serialize(async () => {
      const filename = safeName(string(payload.filename, "filename"), "filename");
      if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
      const source = safeName(optionalString(payload.source, "source") ?? "system", "source");
      const actorId = optionalString(payload.actorId, "actorId") ?? source;
      const content = string(payload.content ?? "", "content", true);
      const explicitTitle = optionalString(payload.title, "title");
      const taskId = optionalString(payload.taskId, "taskId");
      const knowledgeRoot = resolve(this.root, "knowledge");
      const draftDir = resolve(knowledgeRoot, "_drafts", source);
      const targetPath = resolve(knowledgeRoot, filename);
      if (!draftDir.startsWith(knowledgeRoot + sep) || !targetPath.startsWith(knowledgeRoot + sep)) {
        throw new HostError("bad-request", "Invalid knowledge path");
      }
      await this.ensure();
      await mkdir(draftDir, { recursive: true });
      let previousText: string | undefined;
      try { previousText = await readFile(targetPath, "utf8"); } catch { previousText = undefined; }
      const { title, preview, bytes } = extractTitleAndPreview(filename, content, explicitTitle);
      const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      const idx = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"))) ?? { entries: [] };
      const existingIndex = idx.entries.findIndex(e => e.path === `knowledge/${filename}`);
      const previousEntry = existingIndex >= 0 ? idx.entries[existingIndex] : undefined;
      const historyRoot = resolve(knowledgeRoot, "_history");
      const historyIndexPath = join(historyRoot, "index.json");
      const history = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(historyIndexPath)) ?? { entries: [] };
      if (!Array.isArray(history.entries)) history.entries = [];
      let historyEntry = history.entries.find(entry => entry.filename === filename);
      if (!historyEntry) {
        historyEntry = { filename, versions: [] };
        history.entries.push(historyEntry);
      }
      const versions = Array.isArray(historyEntry.versions) ? historyEntry.versions as Array<Record<string, unknown>> : [];
      historyEntry.versions = versions;
      const latestVersion = versions.reduce((max, version) => Math.max(max, typeof version.version === "number" ? version.version : 0), 0);
      const previousVersion = typeof previousEntry?.version === "number"
        ? previousEntry.version
        : (previousText !== undefined ? (latestVersion || 1) : latestVersion);
      const nextVersion = previousVersion + 1;
      const archiveVersion = async (version: number, text: string, meta: Record<string, unknown>) => {
        if (version < 1 || versions.some(entry => entry.version === version)) return;
        const dir = join(historyRoot, filename);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${version}-${Date.now()}.md`), text, { mode: 0o600 });
        versions.push({ version, ...meta });
      };
      if (previousText !== undefined) {
        const previousActor = typeof previousEntry?.actorId === "string" ? previousEntry.actorId : source;
        await archiveVersion(previousVersion, previousText, {
          sha256: createHash("sha256").update(previousText, "utf8").digest("hex"),
          bytes: Buffer.byteLength(previousText, "utf8"),
          actorId: previousActor,
          source: typeof previousEntry?.source === "string" ? previousEntry.source : source,
          updatedAt: typeof previousEntry?.updatedAt === "number" ? previousEntry.updatedAt : Date.now(),
          ...(typeof previousEntry?.taskId === "string" ? { taskId: previousEntry.taskId } : {}),
        });
      }
      const now = Date.now();
      await archiveVersion(nextVersion, content, {
        sha256, bytes, actorId, source, updatedAt: now, ...(taskId ? { taskId } : {}),
      });
      await mkdir(historyRoot, { recursive: true });
      await this.writeJsonAtomic(historyIndexPath, history);
      const entry: RoomKnowledgeEntry & Record<string, unknown> = {
        id: typeof previousEntry?.id === "string" ? previousEntry.id : `kb-${now}-${Math.floor(Math.random() * 1000)}`,
        path: `knowledge/${filename}`,
        filename,
        updatedAt: now,
        source,
        title,
        preview,
        bytes,
        version: nextVersion,
        sha256,
        actorId,
        ...(taskId ? { taskId } : {}),
      };
      if (existingIndex >= 0) idx.entries[existingIndex] = entry as unknown as Record<string, unknown>;
      else idx.entries.push(entry as unknown as Record<string, unknown>);
      await this.writeJsonAtomic(this.path("knowledge", "index.json"), idx);
      await writeFile(join(draftDir, filename), content, "utf8");
      await rename(join(draftDir, filename), targetPath);
      await this.appendEvent("knowledge.published", actorId, undefined, { filename, title, bytes, version: nextVersion, sha256 });
      return { file: filename, source, title, bytes, version: nextVersion, sha256 };
    });
  }

  async listKnowledge(): Promise<RoomKnowledgeEntry[]> {
    const entries = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json")))?.entries ?? [];
    const knowledgeRoot = resolve(this.root, "knowledge");
    const out: RoomKnowledgeEntry[] = [];
    for (const raw of entries) {
      const filename = typeof raw.filename === "string" ? raw.filename : "";
      let title = typeof raw.title === "string" ? raw.title : undefined;
      let preview = typeof raw.preview === "string" ? raw.preview : undefined;
      let bytes = typeof raw.bytes === "number" ? raw.bytes : undefined;
      if (filename && (preview === undefined || bytes === undefined || !title)) {
        try {
          const safe = safeName(filename, "filename");
          const targetPath = resolve(knowledgeRoot, safe);
          if (targetPath.startsWith(knowledgeRoot + sep)) {
            const content = await readFile(targetPath, "utf8");
            const meta = extractTitleAndPreview(safe, content, title);
            title = title || meta.title;
            preview = preview ?? meta.preview;
            bytes = bytes ?? meta.bytes;
          }
        } catch { /* legacy entry without file on disk */ }
      }
      out.push({
        id: typeof raw.id === "string" ? raw.id : `kb-${filename}`,
        path: typeof raw.path === "string" ? raw.path : `knowledge/${filename}`,
        filename,
        updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
        source: typeof raw.source === "string" ? raw.source : "system",
        ...(title ? { title } : {}),
        ...(preview !== undefined ? { preview } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(typeof raw.version === "number" ? { version: raw.version } : {}),
        ...(typeof raw.sha256 === "string" ? { sha256: raw.sha256 } : {}),
        ...(typeof raw.actorId === "string" ? { actorId: raw.actorId } : {}),
        ...(Array.isArray(raw.tags) ? { tags: raw.tags.filter((tag): tag is string => typeof tag === "string") } : {}),
        ...(typeof raw.taskId === "string" ? { taskId: raw.taskId } : {}),
      });
    }
    return out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  async readKnowledge(payload: Record<string, unknown>): Promise<RoomKnowledgeDocument> {
    const filename = safeName(string(payload.filename, "filename"), "filename");
    if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
    const knowledgeRoot = resolve(this.root, "knowledge");
    const targetPath = resolve(knowledgeRoot, filename);
    if (!targetPath.startsWith(knowledgeRoot + sep)) throw new HostError("bad-request", "Invalid knowledge path");
    let content: string;
    try {
      content = await readFile(targetPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HostError("not-found", "Knowledge document not found");
      throw error;
    }
    const idx = await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"));
    const existing = idx?.entries?.find(e => e.filename === filename || e.path === `knowledge/${filename}`);
    const meta = extractTitleAndPreview(filename, content, typeof existing?.title === "string" ? existing.title : undefined);
    return {
      filename,
      path: `knowledge/${filename}`,
      source: typeof existing?.source === "string" ? existing.source : "system",
      updatedAt: typeof existing?.updatedAt === "number" ? existing.updatedAt : Date.now(),
      content,
      bytes: meta.bytes,
      title: meta.title,
      ...(typeof existing?.version === "number" ? { version: existing.version } : {}),
      ...(typeof existing?.sha256 === "string" ? { sha256: existing.sha256 } : {}),
      ...(typeof existing?.actorId === "string" ? { actorId: existing.actorId } : {}),
    };
  }

  async deleteKnowledge(payload: Record<string, unknown>): Promise<{ ok: boolean; file: string }> {
    return this.serialize(async () => {
      const filename = safeName(string(payload.filename, "filename"), "filename");
      if (filename === "index.json") throw new HostError("bad-request", "Invalid filename");
      const actor = optionalString(payload.source, "source") ?? "system";
      const knowledgeRoot = resolve(this.root, "knowledge");
      const targetPath = resolve(knowledgeRoot, filename);
      if (!targetPath.startsWith(knowledgeRoot + sep)) throw new HostError("bad-request", "Invalid knowledge path");
      try {
        await unlink(targetPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const idx = (await this.readJson<{ entries: Array<Record<string, unknown>> }>(this.path("knowledge", "index.json"))) ?? { entries: [] };
      const filtered = idx.entries.filter(e => e.filename !== filename && e.path !== `knowledge/${filename}`);
      await this.writeJsonAtomic(this.path("knowledge", "index.json"), { entries: filtered });
      await this.appendEvent("knowledge.deleted", actor, undefined, { filename });
      return { ok: true, file: filename };
    });
  }

  private messagesPath(): string {
    return this.path("messages", "messages.jsonl");
  }

  async postMessage(payload: Record<string, unknown>): Promise<RoomMessage> {
    return this.serialize(async () => {
      await this.ensure();
      const text = string(payload.text, "text").trim();
      if (!text) throw new HostError("bad-request", "Message text is required");
      if (text.length > MAX_MESSAGE_TEXT) throw new HostError("bad-request", "Message text is too long");
      const authorId = optionalString(payload.authorId, "authorId") ?? "system";
      const authorName = optionalString(payload.authorName, "authorName") ?? authorId;
      const authorRole = optionalString(payload.authorRole, "authorRole");
      const rawKind = payload.kind;
      const kind: RoomMessage["kind"] = rawKind === "agent" || rawKind === "system" ? rawKind : "user";
      const taskIdRaw = optionalString(payload.taskId, "taskId");
      const taskId = taskIdRaw ? assertTaskId(taskIdRaw) : undefined;
      const message: RoomMessage = {
        id: `rmsg-${Date.now()}-${randomUUID().slice(0, 8)}`,
        authorId,
        authorName,
        ...(authorRole ? { authorRole } : {}),
        kind,
        text,
        ...(taskId ? { taskId } : {}),
        createdAt: Date.now(),
      };
      await writeFile(this.messagesPath(), JSON.stringify(message) + "\n", { flag: "a" });
      await this.appendEvent("message.posted", authorName, taskId, {
        kind, preview: text.length > 120 ? text.slice(0, 117) + "…" : text,
      });
      return message;
    });
  }

  private async readTailLines(file: string, maxBytes = 512 * 1024): Promise<string[]> {
    let fh;
    try {
      fh = await open(file, "r");
      const { size } = await fh.stat();
      if (size <= 0) return [];
      const len = Math.min(size, maxBytes);
      const offset = size - len;
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, offset);
      let text = buf.subarray(0, bytesRead).toString("utf8");
      if (offset > 0) {
        const nl = text.indexOf("\n");
        text = nl >= 0 ? text.slice(nl + 1) : "";
      }
      return text.split("\n").filter(line => line.trim());
    } catch {
      return [];
    } finally {
      await fh?.close().catch(() => {});
    }
  }

  async listMessages(payload: Record<string, unknown> = {}): Promise<RoomMessage[]> {
    const limit = clampLimit(payload.limit, 100, 200);
    const lines = await this.readTailLines(this.messagesPath(), 1024 * 1024);
    const messages = lines.flatMap(line => {
      try {
        const parsed = JSON.parse(line) as RoomMessage;
        return parsed && typeof parsed.id === "string" && typeof parsed.text === "string" ? [parsed] : [];
      } catch {
        return [];
      }
    });
    return messages.slice(-limit);
  }

  async listEvents(payload: Record<string, unknown> = {}): Promise<RoomEvent[]> {
    const limit = clampLimit(payload.limit, 100, 300);
    const lines = await this.readTailLines(this.path("events", "events.jsonl"), 512 * 1024);
    const events = lines.flatMap(line => {
      try {
        const parsed = JSON.parse(line) as RoomEvent;
        return parsed && typeof parsed.type === "string" && typeof parsed.ts === "number" ? [parsed] : [];
      } catch {
        return [];
      }
    });
    const afterSeq = typeof payload.afterSeq === "number" && Number.isFinite(payload.afterSeq) ? payload.afterSeq : undefined;
    const afterTs = typeof payload.afterTs === "number" && Number.isFinite(payload.afterTs) ? payload.afterTs : undefined;
    const afterEventId = typeof payload.afterEventId === "string" ? payload.afterEventId : undefined;
    let filtered = events;
    if (afterSeq !== undefined) filtered = filtered.filter(event => (event.seq ?? 0) > afterSeq);
    if (afterTs !== undefined) {
      filtered = filtered.filter(event => event.ts > afterTs || (event.ts === afterTs && Boolean(afterEventId) && event.eventId === afterEventId));
    }
    const ascending = payload.order === "asc" || (afterSeq !== undefined && payload.order === undefined);
    return ascending ? filtered.slice(0, limit) : filtered.slice(-limit).reverse();
  }

  /** A legacy room without manifest.json behaves exactly like v0.0.45 (reviewMode=off, schemaVersion=1). */
  private legacyManifest(): RoomManifest {
    return {
      schemaVersion: 1,
      protocolMin: 1,
      roomId: this.roomId,
      version: 0,
      createdAt: 0,
      updatedAt: 0,
      policy: { ...ROOM_MANIFEST_POLICY },
      features: { ...ROOM_MANIFEST_FEATURES },
      limits: { ...ROOM_MANIFEST_LIMITS },
    };
  }

  async getManifest(): Promise<{ manifest: RoomManifest; exists: boolean }> {
    const stored = await this.readJson<RoomManifest>(this.path("manifest.json"));
    if (!stored || typeof stored !== "object" || typeof stored.version !== "number") {
      return { manifest: this.legacyManifest(), exists: false };
    }
    return { manifest: stored, exists: true };
  }

  async setManifest(payload: Record<string, unknown>): Promise<{ manifest: RoomManifest }> {
    return this.serialize(async () => {
      await this.ensure();
      const current = await this.getManifest();
      const expectedVersion = payload.expectedVersion;
      if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
        throw new HostError("bad-request", "expectedVersion is required");
      }
      if (expectedVersion !== current.manifest.version) {
        throw new HostError("conflict", "manifest version conflict");
      }
      const rawPatch = record(payload.manifestPatch ?? payload.patch ?? {});
      for (const key of Object.keys(rawPatch)) {
        if (!["policy", "features", "limits"].includes(key)) throw new HostError("bad-request", `Unknown manifest section: ${key}`);
      }
      const next: RoomManifest = {
        ...current.manifest,
        policy: { ...current.manifest.policy },
        features: { ...current.manifest.features },
        limits: { ...current.manifest.limits },
      };
      if (rawPatch.policy !== undefined) {
        const patch = record(rawPatch.policy);
        for (const [key, value] of Object.entries(patch)) {
          if (!MANIFEST_POLICY_KEYS.has(key)) throw new HostError("bad-request", `Unknown policy field: ${key}`);
          if (key === "reviewMode") {
            if (value !== "off" && value !== "advisory" && value !== "required") throw new HostError("bad-request", "Invalid reviewMode");
            next.policy.reviewMode = value;
          } else {
            if (typeof value !== "boolean") throw new HostError("bad-request", `Invalid policy field: ${key}`);
            (next.policy as unknown as Record<string, unknown>)[key] = value;
          }
        }
      }
      if (rawPatch.features !== undefined) {
        const patch = record(rawPatch.features);
        for (const [key, value] of Object.entries(patch)) {
          if (!MANIFEST_FEATURE_KEYS.has(key)) throw new HostError("bad-request", `Unknown feature: ${key}`);
          if (typeof value !== "boolean") throw new HostError("bad-request", `Invalid feature: ${key}`);
          if (value && !SUPPORTED_MANIFEST_FEATURES[key as keyof RoomManifestFeatures]) {
            throw new HostError("conflict", `Host does not support feature: ${key}`);
          }
          (next.features as unknown as Record<string, unknown>)[key] = value;
        }
      }
      if (rawPatch.limits !== undefined) {
        const patch = record(rawPatch.limits);
        for (const [key, value] of Object.entries(patch)) {
          if (!MANIFEST_LIMIT_KEYS.has(key)) throw new HostError("bad-request", `Unknown limit: ${key}`);
          if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new HostError("bad-request", `Invalid limit: ${key}`);
          (next.limits as unknown as Record<string, unknown>)[key] = value;
        }
        if (next.limits.maxRounds < 1 || next.limits.maxRounds > 5) throw new HostError("bad-request", "maxRounds must be between 1 and 5");
      }
      if (next.policy.reviewMode !== "off" && !next.features.review) {
        throw new HostError("conflict", "reviewMode requires the review feature");
      }
      if (!current.exists) {
        next.schemaVersion = ROOM_PROTOCOL_VERSION;
        next.protocolMin = ROOM_PROTOCOL_VERSION;
        next.roomId = this.roomId;
        next.createdAt = Date.now();
      }
      next.version = current.manifest.version + 1;
      next.updatedAt = Date.now();
      await this.writeJsonAtomic(this.path("manifest.json"), next);
      const actorId = optionalString(payload.actorId, "actorId") ?? "system";
      await this.appendEvent("policy.updated", actorId, undefined, {
        version: next.version,
        policy: next.policy,
        features: next.features,
        limits: next.limits,
      });
      return { manifest: next };
    });
  }

  private async findOp(opId: string): Promise<Record<string, unknown> | undefined> {
    try {
      const text = await readFile(this.path("meta", "ops.jsonl"), "utf8");
      let found: Record<string, unknown> | undefined;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.opId === opId) found = row;
        } catch { /* skip malformed row */ }
      }
      return found;
    } catch { return undefined; }
  }

  private async recordOp(opId: string, command: string, payloadSha256: string, result: unknown): Promise<void> {
    await mkdir(this.path("meta"), { recursive: true });
    const line = JSON.stringify({ opId, command, payloadSha256, result: result ?? null, createdAt: Date.now() }) + "\n";
    await writeFile(this.path("meta", "ops.jsonl"), line, { flag: "a" });
  }

  /** Idempotent mutation wrapper: an opId replay returns the stored result; a different payload is a conflict. */
  async dispatch(cmd: string, payload: Record<string, unknown>): Promise<unknown> {
    const name = cmd.replace(/^rooms\./, "");
    const mutating = /^(tasks\.(create|claim|finish|cancel|heartbeat|release|sweep)|knowledge\.(publish|delete)|messages\.post|team\.set|agents\.sync|manifest\.set)$/.test(name);
    const opId = typeof payload.opId === "string" && payload.opId.trim() ? payload.opId.trim() : undefined;
    const payloadSha256 = opId ? createHash("sha256").update(canonicalJson({ ...payload, opId: undefined }), "utf8").digest("hex") : "";
    if (mutating && opId) {
      const previous = await this.findOp(opId);
      if (previous) {
        if (previous.payloadSha256 !== payloadSha256) throw new HostError("conflict", "opId was already used with a different payload");
        return previous.result;
      }
    }
    const result = await this.dispatchInner(cmd, payload);
    if (mutating && opId) await this.recordOp(opId, cmd, payloadSha256, result);
    return result;
  }

  private async dispatchInner(cmd: string, payload: Record<string, unknown>): Promise<unknown> {
    const name = cmd.replace(/^rooms\./, "");
    switch (name) {
      case "tasks.create": return this.createTask(payload);
      case "tasks.claim": return this.claimTask(payload);
      case "tasks.finish": return this.finishTask(payload);
      case "tasks.cancel": return this.cancelTask(payload);
      case "tasks.heartbeat": return this.heartbeatTask(payload);
      case "tasks.release": return this.releaseTask(payload);
      case "tasks.sweep": return this.sweepTasks();
      case "tasks.get": return this.getTask(payload);
      case "tasks.list": return this.listTasks();
      case "knowledge.list": return this.listKnowledge();
      case "knowledge.publish": return this.publishKnowledge(payload);
      case "knowledge.read": return this.readKnowledge(payload);
      case "knowledge.delete": return this.deleteKnowledge(payload);
      case "messages.list": return this.listMessages(payload);
      case "messages.post": return this.postMessage(payload);
      case "events.list": return this.listEvents(payload);
      case "team.get": return this.getTeam();
      case "team.set": return this.setTeam(payload.team as RoomTeam);
      case "agents.list": return this.listAgents();
      case "agents.sync": return this.syncCatalog(Array.isArray(payload.agents) ? payload.agents as Array<AgentInfo | Record<string, unknown>> : []);
      case "manifest.get": return this.getManifest();
      case "manifest.set": return this.setManifest(payload);
      default: throw new HostError("bad-request", `Unknown room command ${cmd}`);
    }
  }
}