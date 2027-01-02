import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, readdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { basename, join, resolve, sep } from "node:path";
import {
  ROOM_MANIFEST_FEATURES, ROOM_MANIFEST_LIMITS, ROOM_MANIFEST_POLICY, ROOM_PROTOCOL_VERSION,
  type AgentInfo, type RoomEvent, type RoomKnowledgeDocument, type RoomKnowledgeEntry, type RoomManifest, type RoomManifestFeatures, type RoomManifestPatch,
  type RoomManifestLimits, type RoomManifestPolicy, type RoomMessage,
} from "@osnova-deck/protocol";
import { HostError, record, string, optionalString } from "./util.ts";
import { canonicalJson, loadOrCreateHostIdentity, sha256Hex, signHostPayload, verifyHostPayload, verifyRunReceipt, type SignedRunReceipt } from "./roomCrypto.ts";
import { renderReviewPrompt, renderReworkBlock } from "./roomPrompts.ts";
import { buildReviewBundle } from "./roomBundle.ts";

const TTL_LOCK = 300_000;
const MIN_LEASE_MS = 30_000;
const MAX_LEASE_MS = 1_800_000;
const DEFAULT_LEASE_MS = 300_000;
const ARTIFACT_LIMITS: Record<string, number> = {
  log: 131_072,
  report: 65_536,
  raw: 131_072,
  bundle: 196_608,
  "bundle-part": 196_608,
};
const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const TASK_ID_PATTERN = /^rtask-\d{6}$/;
const SAFE_NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}._ -]{0,127}$/u;
const MAX_MESSAGE_TEXT = 16_000;
const APPROVAL_SCOPES = new Set(["policy", "override_review", "override_resolve"]);

/** Deep-merge a manifest patch into the current manifest, returning only the changed sections with all keys (JCS order at serialization). */
function canonicalManifestPatch(current: RoomManifest, rawPatch: Record<string, unknown>): RoomManifestPatch {
  const patch: RoomManifestPatch = {};
  if (rawPatch.policy !== undefined) {
    const input = record(rawPatch.policy);
    const merged: RoomManifestPolicy = { ...current.policy };
    for (const [key, value] of Object.entries(input)) {
      if (!MANIFEST_POLICY_KEYS.has(key)) throw new HostError("bad-request", `Unknown policy field: ${key}`);
      if (key === "reviewMode") {
        if (value !== "off" && value !== "advisory" && value !== "required") throw new HostError("bad-request", "Invalid reviewMode");
        merged.reviewMode = value;
      } else {
        if (typeof value !== "boolean") throw new HostError("bad-request", `Invalid policy field: ${key}`);
        (merged as unknown as Record<string, unknown>)[key] = value;
      }
    }
    patch.policy = merged;
  }
  if (rawPatch.features !== undefined) {
    const input = record(rawPatch.features);
    const merged: RoomManifestFeatures = { ...current.features };
    for (const [key, value] of Object.entries(input)) {
      if (!MANIFEST_FEATURE_KEYS.has(key)) throw new HostError("bad-request", `Unknown feature: ${key}`);
      if (typeof value !== "boolean") throw new HostError("bad-request", `Invalid feature: ${key}`);
      (merged as unknown as Record<string, unknown>)[key] = value;
    }
    patch.features = merged;
  }
  if (rawPatch.limits !== undefined) {
    const input = record(rawPatch.limits);
    const merged: RoomManifestLimits = { ...current.limits };
    for (const [key, value] of Object.entries(input)) {
      if (!MANIFEST_LIMIT_KEYS.has(key)) throw new HostError("bad-request", `Unknown limit: ${key}`);
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1) throw new HostError("bad-request", `Invalid limit: ${key}`);
      (merged as unknown as Record<string, unknown>)[key] = value;
    }
    if (merged.maxRounds < 1 || merged.maxRounds > 5) throw new HostError("bad-request", "maxRounds must be between 1 and 5");
    patch.limits = merged;
  }
  return patch;
}

function policyApprovalPayloadHash(roomId: string, baseManifestVersion: number, manifestPatch: RoomManifestPatch): string {
  return sha256Hex(canonicalJson({ scope: "policy", roomId, baseManifestVersion, manifestPatch }));
}

function overrideReviewPayloadHash(roomId: string, taskId: string, taskVersion: number, verdict: string, reason: string): string {
  return sha256Hex(canonicalJson({ scope: "override_review", roomId, taskId, taskVersion, verdict, reason }));
}

function overrideResolvePayloadHash(roomId: string, taskId: string, taskVersion: number, reason: string): string {
  return sha256Hex(canonicalJson({ scope: "override_resolve", roomId, taskId, taskVersion, reason }));
}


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
  private readonly home: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    home: string,
    readonly roomId: string,
  ) {
    if (!ROOM_ID_PATTERN.test(roomId)) throw new HostError("bad-request", "Invalid roomId");
    this.home = home;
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
      return text.split(/\r?\n/).filter(line => line.trim()).flatMap(line => {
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
  async claimTask(payload: Record<string, unknown>): Promise<{ ok: boolean; taskId: string; attempts?: number; lease?: Record<string, unknown>; taskVersion?: number; reason?: string; dependencies?: string[]; holder?: string; grant?: Record<string, unknown>; prompt?: string; promptSha256?: string }> {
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
      const promptTemplate = String(base.prompt ?? base.title ?? "");
      let effectivePrompt = promptTemplate;
      const reviewState = base.review && typeof base.review === "object" ? base.review as Record<string, unknown> : undefined;
      if (reviewState?.state === "changes_requested") {
        const reviewIndex = await this.readReviewIndex(taskId);
        const lastReview = reviewIndex.reviews[reviewIndex.reviews.length - 1];
        if (lastReview) {
          effectivePrompt = promptTemplate + renderReworkBlock({
            criteria: Array.isArray(lastReview.criteria) ? lastReview.criteria : [],
            findings: Array.isArray(lastReview.findings) ? lastReview.findings : [],
            reviewId: String(lastReview.id ?? ""),
            reviewSha256: String(lastReview.reviewCoreSha256 ?? ""),
            summary: String(lastReview.summary ?? ""),
          });
        }
      }
      const promptSha256 = createHash("sha256").update(effectivePrompt, "utf8").digest("hex");
      const dispatchPromptSha256 = promptSha256;
      const rawTtl = payload.ttlMs === undefined ? DEFAULT_LEASE_MS : payload.ttlMs;
      if (typeof rawTtl !== "number" || !Number.isInteger(rawTtl) || rawTtl < MIN_LEASE_MS || rawTtl > MAX_LEASE_MS) {
        await this.releaseLock(`task-${taskId}`);
        throw new HostError("bad-request", "ttlMs out of range");
      }
      const now = Date.now();
      const grantId = `grant-${randomUUID()}`;
      const lease = {
        id: `lease-${randomUUID()}`,
        kind: payload.leaseKind === "orchestration" ? "orchestration" : "execution",
        holder: agentId,
        attempt: attempts,
        ttlMs: rawTtl,
        expiresAt: now + rawTtl,
        heartbeatBy: "agent",
        startedAt: now,
        promptSha256,
        grantId,
      };
      const hostIdentity = await loadOrCreateHostIdentity(this.home);
      const actorMatch = /^agent:([^:]+):(.+)$/.exec(agentId);
      const grantHostId = actorMatch ? actorMatch[1] : agentId;
      const grantAgentId = actorMatch ? actorMatch[2] : agentId;
      const grantBody = {
        schemaVersion: "grant.v1", kind: "execution", grantId, roomId: this.roomId, taskId,
        leaseId: lease.id, actorId: agentId, hostId: grantHostId, agentId: grantAgentId,
        promptSha256, issuedAt: now, expiresAt: lease.expiresAt, nonce: randomUUID(), keyId: hostIdentity.keyId,
      };
      const grant = { ...grantBody, signature: signHostPayload(hostIdentity, grantBody) };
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
      await this.appendEvent("task.claimed", assigneeName ?? agentId, taskId, { attempts, assignee: agentId, leaseId: lease.id, grantId, expiresAt: lease.expiresAt });
      return { ok: true, taskId, attempts, lease, taskVersion, grant, prompt: effectivePrompt, promptSha256 };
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

  private async readKeySnapshot(): Promise<Array<Record<string, unknown>>> {
    const doc = await this.readJson<{ keys?: unknown }>(this.path("agents", "keys.json"));
    return Array.isArray(doc?.keys) ? doc.keys.filter((key): key is Record<string, unknown> => Boolean(key) && typeof key === "object") : [];
  }

  /** relay delivers the room's host public-key snapshot (legacy unsigned or relay-signed SignedSnapshot<keys>). */
  async syncKeys(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const snapshot = payload.snapshot !== undefined ? record(payload.snapshot) : undefined;
      const keys: Array<Record<string, unknown>> = [];
      const meta: Record<string, unknown> = {};
      if (snapshot && typeof snapshot.signature === "string" && snapshot.kind === "keys") {
        let relayPublicKey = optionalString(payload.relayPublicKey, "relayPublicKey");
        if (!relayPublicKey) {
          const pin = await this.readJson<{
            pinnedRelayKeyId?: string; relayPublicKey?: string; previousRelayKeyIds?: string[];
            chain?: Array<{ relayKeyId: string; publicKey: string }>;
          }>(join(this.home, "relay-pin.json"));
          const snapshotKeyId = typeof snapshot.relayKeyId === "string" ? snapshot.relayKeyId : "";
          if (pin?.relayPublicKey) {
            if (!snapshotKeyId || pin.pinnedRelayKeyId === snapshotKeyId) {
              relayPublicKey = pin.relayPublicKey;
            } else {
              const chained = pin.chain?.find(entry => entry.relayKeyId === snapshotKeyId);
              if (chained && (pin.previousRelayKeyIds ?? []).includes(snapshotKeyId)) relayPublicKey = chained.publicKey;
              else throw new HostError("forbidden", "relay key mismatch");
            }
          }
        }
        if (!relayPublicKey) throw new HostError("forbidden", "relayPublicKey required to verify key snapshot");
        const { signature, ...body } = snapshot;
        if (!verifyHostPayload(relayPublicKey, body, signature)) throw new HostError("forbidden", "key snapshot signature mismatch");
        const payloadObj = record(snapshot.payload);
        const rawKeys = payloadObj.keys;
        if (!Array.isArray(rawKeys)) throw new HostError("bad-request", "keys snapshot must contain keys[]");
        for (const raw of rawKeys) {
          const key = record(raw);
          keys.push({ ...key, hostId: string(key.hostId, "key.hostId"), keyId: string(key.keyId, "key.keyId"), publicKey: string(key.publicKey, "key.publicKey") });
        }
        const generatedAt = typeof payloadObj.generatedAt === "number" ? payloadObj.generatedAt : Date.now();
        await this.writeJsonAtomic(this.path("agents", "keys.json"), { generatedAt, keys });
        const snapshotHash = sha256Hex(canonicalJson(body));
        await this.writeJsonAtomic(join(this.home, "key-cache.json"), {
          relayKeyId: snapshot.relayKeyId, snapshotHash, issuedAt: snapshot.issuedAt, expiresAt: snapshot.expiresAt, previousRelayKeyIds: [], keys,
        });
        meta.relayKeyId = snapshot.relayKeyId;
        meta.snapshotHash = snapshotHash;
        meta.generatedAt = generatedAt;
      } else {
        const source = snapshot ?? payload;
        const rawKeys = source.keys;
        if (!Array.isArray(rawKeys)) throw new HostError("bad-request", "keys snapshot must contain keys[]");
        for (const raw of rawKeys) {
          const key = record(raw);
          keys.push({ ...key, hostId: string(key.hostId, "key.hostId"), keyId: string(key.keyId, "key.keyId"), publicKey: string(key.publicKey, "key.publicKey") });
        }
        await this.writeJsonAtomic(this.path("agents", "keys.json"), { generatedAt: Date.now(), keys });
      }
      return { ok: true, keys: keys.length, ...meta };
    });
  }

  private async publicKeyFor(actorId: string, keyId?: string): Promise<string | undefined> {
    const match = /^agent:([^:]+):/.exec(actorId);
    const hostId = match ? match[1] : actorId;
    const keys = await this.readKeySnapshot();
    const candidates = keys.filter(key => key.hostId === hostId && key.status !== "revoked");
    const found = (keyId ? candidates.find(key => key.keyId === keyId) : candidates.find(key => key.status === "active" || key.status === undefined)) ?? candidates[0];
    return typeof found?.publicKey === "string" ? found.publicKey : undefined;
  }

  private async recordStartReceipt(receipt: SignedRunReceipt): Promise<void> {
    await mkdir(this.path("meta"), { recursive: true });
    await appendFile(this.path("meta", "receipts.jsonl"), JSON.stringify(receipt) + "\n");
  }

  private async findStoredStartReceipt(taskId: string, leaseId: string): Promise<SignedRunReceipt | undefined> {
    try {
      const text = await readFile(this.path("meta", "receipts.jsonl"), "utf8");
      let found: SignedRunReceipt | undefined;
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const receipt = JSON.parse(line) as SignedRunReceipt;
          if (receipt.phase === "start" && receipt.taskId === taskId && receipt.leaseId === leaseId) found = receipt;
        } catch { /* skip malformed line */ }
      }
      return found;
    } catch { return undefined; }
  }

  /** rooms.tasks.start: verify the executor's signed start receipt and persist its ID on the lease. */
  async startTask(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const leaseId = string(payload.leaseId, "leaseId");
      const grantId = optionalString(payload.grantId, "grantId");
      const start = payload.startReceipt as SignedRunReceipt | undefined;
      if (!start || typeof start !== "object") throw new HostError("bad-request", "startReceipt is required");
      const base = await this.loadBaseTask(taskId);
      if (base.status !== "in_progress") throw new HostError("conflict", "Task is not in progress");
      const lease = base.lease && typeof base.lease === "object" ? base.lease as Record<string, unknown> : undefined;
      if (!lease || lease.id !== leaseId) throw new HostError("conflict", "Lease mismatch");
      if (lease.startReceiptId === start.receiptId) return { ok: true, startReceiptId: start.receiptId, expiresAt: lease.expiresAt };
      if (lease.startReceiptId) throw new HostError("conflict", "Start receipt already recorded");
      const expectedGrantId = typeof lease.grantId === "string" ? lease.grantId : undefined;
      if (!grantId || !expectedGrantId || grantId !== expectedGrantId) throw new HostError("conflict", "Grant mismatch");
      if (start.grantId !== expectedGrantId) throw new HostError("conflict", "Start receipt grant mismatch");
      if (start.leaseId !== leaseId) throw new HostError("conflict", "Start receipt lease mismatch");
      if (start.phase !== "start" || start.purpose !== "task") throw new HostError("bad-request", "Invalid start receipt phase/purpose");
      if (start.roomId !== this.roomId || start.taskId !== taskId) throw new HostError("forbidden", "Start receipt is bound to another room/task");
      if (start.actorId !== String(lease.holder ?? "")) throw new HostError("forbidden", "Start receipt actor mismatch");
      if (start.promptSha256 !== String(lease.promptSha256 ?? "")) throw new HostError("conflict", "Start receipt prompt hash mismatch");
      const publicKey = await this.publicKeyFor(start.actorId, start.keyId);
      if (!publicKey) throw new HostError("forbidden", "Unknown host key for start receipt");
      const invalid = verifyRunReceipt(start, publicKey);
      if (invalid) throw new HostError("forbidden", "start receipt: " + invalid);
      await this.recordStartReceipt(start);
      const now = Date.now();
      const updatedLease = { ...lease, startReceiptId: start.receiptId, startedAt: now };
      const updated = { ...base, lease: updatedLease, version: (typeof base.version === "number" ? base.version : 0) + 1, updatedAt: now };
      await this.writeTaskRecord(updated);
      await this.appendEvent("task.started", start.actorId, taskId, { leaseId, startReceiptId: start.receiptId, grantId });
      return { ok: true, startReceiptId: start.receiptId, expiresAt: lease.expiresAt };
    });
  }

  /** rooms.reviews.heartbeat: extend an active review lease. */
  async heartbeatReview(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const assignmentId = string(payload.assignmentId, "assignmentId");
      const leaseId = optionalString(payload.leaseId, "leaseId");
      const assignment = await this.readJson<Record<string, unknown>>(this.path("assignments", taskId, assignmentId + ".json"));
      if (!assignment || assignment.status !== "active") throw new HostError("conflict", "Assignment is not active");
      const lease = assignment.reviewLease && typeof assignment.reviewLease === "object" ? assignment.reviewLease as Record<string, unknown> : undefined;
      if (!lease) throw new HostError("conflict", "Review lease missing");
      if (leaseId && lease.leaseId !== leaseId) throw new HostError("conflict", "Review lease mismatch");
      if (typeof lease.expiresAt === "number" && lease.expiresAt < Date.now()) throw new HostError("conflict", "Review lease expired");
      const ttlMs = payload.ttlMs === undefined ? (typeof lease.ttlMs === "number" ? lease.ttlMs : 600_000) : payload.ttlMs;
      if (typeof ttlMs !== "number" || !Number.isInteger(ttlMs) || ttlMs < 30_000 || ttlMs > 1_800_000) throw new HostError("bad-request", "ttlMs out of range");
      const now = Date.now();
      const nextLease = { ...lease, ttlMs, expiresAt: now + ttlMs, heartbeatAt: now };
      await this.writeJsonAtomic(this.path("assignments", taskId, assignmentId + ".json"), { ...assignment, reviewLease: nextLease, expiresAt: nextLease.expiresAt });
      const base = await this.loadBaseTask(taskId);
      if (base.review && typeof base.review === "object") {
        const review = base.review as Record<string, unknown>;
        await this.writeTaskRecord({ ...base, review: { ...review, reviewLease: nextLease, expiresAt: nextLease.expiresAt } });
      }
      return { ok: true, taskId, assignmentId, lease: nextLease, expiresAt: nextLease.expiresAt };
    });
  }

  /** rooms.reviews.release: release an active review lease and its assignment. */
  async releaseReview(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const assignmentId = string(payload.assignmentId, "assignmentId");
      const assignment = await this.readJson<Record<string, unknown>>(this.path("assignments", taskId, assignmentId + ".json"));
      if (!assignment || assignment.status === "released") throw new HostError("conflict", "Assignment is not active");
      const now = Date.now();
      const lease = assignment.reviewLease && typeof assignment.reviewLease === "object" ? assignment.reviewLease as Record<string, unknown> : undefined;
      await this.writeJsonAtomic(this.path("assignments", taskId, assignmentId + ".json"), {
        ...assignment, status: "released", releasedAt: now,
        ...(lease ? { reviewLease: { ...lease, status: "released" } } : {}),
      });
      const base = await this.loadBaseTask(taskId);
      if (base.review && typeof base.review === "object") {
        const review = base.review as Record<string, unknown>;
        await this.writeTaskRecord({ ...base, review: { ...review, reviewLease: lease ? { ...lease, status: "released" } : review.reviewLease } });
      }
      await this.releaseLock(`review-${taskId}`);
      await this.appendEvent("review.released", String(lease?.holder ?? assignment.reviewer ?? "system"), taskId, { assignmentId });
      return { ok: true, taskId, assignmentId, released: true };
    });
  }

  /** rooms.reviews.sweep: expire stale review leases (lazy / command-driven). */
  async sweepReviews(payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = optionalString(payload.taskId, "taskId");
      const tasks = taskId ? [assertTaskId(taskId)] : await this.listTaskIds();
      const expired: string[] = [];
      const now = Date.now();
      for (const id of tasks) {
        let entries: string[];
        try { entries = await readdir(this.path("assignments", id)); } catch { continue; }
        for (const file of entries) {
          if (!file.endsWith(".json")) continue;
          const assignment = await this.readJson<Record<string, unknown>>(this.path("assignments", id, file));
          if (!assignment || assignment.status !== "active") continue;
          const lease = assignment.reviewLease as Record<string, unknown> | undefined;
          if (!lease || typeof lease.expiresAt !== "number" || lease.expiresAt >= now) continue;
          await this.writeJsonAtomic(this.path("assignments", id, file), { ...assignment, status: "expired", reviewLease: { ...lease, status: "expired" } });
          await this.releaseLock(`review-${id}`);
          expired.push(String(assignment.assignmentId));
        }
      }
      return { ok: true, expired };
    });
  }

  private async listTaskIds(): Promise<string[]> {
    try {
      const files = await readdir(this.path("tasks"));
      return files.filter(f => /^rtask-\d{6}\.json$/.test(f)).map(f => f.slice(0, -5));
    } catch { return []; }
  }

  /** rooms.reviews.start: validate the reviewer start receipt against its assignment and reviewLease. */
  async startReview(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const assignmentId = string(payload.assignmentId, "assignmentId");
      const leaseId = optionalString(payload.leaseId, "leaseId");
      const grantId = optionalString(payload.grantId, "grantId");
      const start = payload.startReceipt as SignedRunReceipt | undefined;
      if (!start || typeof start !== "object") throw new HostError("bad-request", "startReceipt is required");
      const base = await this.loadBaseTask(taskId);
      if (base.status !== "in_review") throw new HostError("conflict", "Task is not awaiting review");
      const assignment = await this.readJson<Record<string, unknown>>(this.path("assignments", taskId, assignmentId + ".json"));
      if (!assignment || assignment.status !== "active") throw new HostError("conflict", "Assignment is not active");
      if (assignment.startReceiptId === start.receiptId) return { ok: true, startReceiptId: start.receiptId, expiresAt: assignment.expiresAt };
      if (assignment.startReceiptId) throw new HostError("conflict", "Start receipt already recorded");
      const reviewLease = assignment.reviewLease && typeof assignment.reviewLease === "object" ? assignment.reviewLease as Record<string, unknown> : undefined;
      if (!reviewLease) throw new HostError("conflict", "Review lease missing");
      if (leaseId && leaseId !== reviewLease.leaseId) throw new HostError("conflict", "Review lease mismatch");
      if (grantId && grantId !== reviewLease.grantId) throw new HostError("conflict", "Review grant mismatch");
      if (start.grantId !== reviewLease.grantId || start.leaseId !== reviewLease.leaseId) throw new HostError("conflict", "Review start receipt lease/grant mismatch");
      if (start.phase !== "start" || start.purpose !== "review") throw new HostError("bad-request", "Invalid review start receipt phase/purpose");
      if (start.roomId !== this.roomId || start.taskId !== taskId) throw new HostError("forbidden", "Start receipt is bound to another room/task");
      if (start.actorId !== assignment.reviewer) throw new HostError("forbidden", "Start receipt actor mismatch");
      if (start.assignmentId !== assignmentId) throw new HostError("conflict", "Start receipt assignment mismatch");
      if (start.bundleSha256 !== assignment.bundleSha256) throw new HostError("conflict", "Start receipt bundle mismatch");
      if (start.taskVersion !== assignment.taskVersion || start.resultVersion !== assignment.resultVersion) throw new HostError("conflict", "Start receipt version mismatch");
      if (start.promptSha256 !== assignment.promptSha256) throw new HostError("conflict", "Start receipt prompt hash mismatch");
      const publicKey = await this.publicKeyFor(start.actorId, start.keyId);
      if (!publicKey) throw new HostError("forbidden", "Unknown host key for review start receipt");
      const invalid = verifyRunReceipt(start, publicKey);
      if (invalid) throw new HostError("forbidden", "review start receipt: " + invalid);
      await this.recordStartReceipt(start);
      await this.writeJsonAtomic(this.path("assignments", taskId, assignmentId + ".json"), { ...assignment, startReceiptId: start.receiptId, reviewLease: { ...reviewLease, startReceiptId: start.receiptId } });
      await this.appendEvent("review.started", start.actorId, taskId, { assignmentId, leaseId: reviewLease.leaseId, startReceiptId: start.receiptId });
      return { ok: true, startReceiptId: start.receiptId, expiresAt: assignment.expiresAt };
    });
  }

  /** With capabilityAuth enabled, submit requires a stored start receipt plus a signed finish receipt. */
  private async verifyTaskReceipts(
    payload: Record<string, unknown>, base: Record<string, unknown>, resultCore: Record<string, unknown>, resultSha256: string, manifest: RoomManifest,
  ): Promise<{ runReceiptId?: string; startReceiptId?: string }> {
    if (!manifest.features.capabilityAuth) {
      return { ...(typeof payload.runReceiptId === "string" ? { runReceiptId: payload.runReceiptId } : {}) };
    }
    const lease = base.lease && typeof base.lease === "object" ? base.lease as Record<string, unknown> : undefined;
    const leaseId = String(lease?.id ?? "");
    const storedStartId = typeof lease?.startReceiptId === "string" ? lease.startReceiptId : "";
    if (!storedStartId) throw new HostError("conflict", "start-required");
    const start = (payload.startReceipt as SignedRunReceipt | undefined) ?? await this.findStoredStartReceipt(String(base.id), leaseId);
    const finish = (payload.runReceipt ?? payload.finishReceipt) as SignedRunReceipt | undefined;
    if (!start || typeof start !== "object" || !finish || typeof finish !== "object") {
      throw new HostError("forbidden", "Signed start/finish run receipts are required");
    }
    if (start.receiptId !== storedStartId) throw new HostError("conflict", "Start receipt mismatch");
    const actorId = String(resultCore.producedBy ?? base.assignee ?? "");
    const publicKey = await this.publicKeyFor(actorId, finish.keyId);
    if (!publicKey) throw new HostError("forbidden", "Unknown host key for run receipts");
    const expectedPromptSha256 = String(lease?.promptSha256 ?? base.dispatchPromptSha256 ?? "");
    const expectedGrantId = typeof lease?.grantId === "string" ? lease.grantId : undefined;
    for (const [label, receipt] of [["start", start], ["finish", finish]] as const) {
      const invalid = verifyRunReceipt(receipt, publicKey);
      if (invalid) throw new HostError("forbidden", label + " receipt: " + invalid);
      if (receipt.roomId !== this.roomId || receipt.taskId !== base.id) throw new HostError("forbidden", label + " receipt is bound to another room/task");
      if (receipt.actorId !== actorId) throw new HostError("forbidden", label + " receipt actor mismatch");
      if (receipt.purpose !== "task") throw new HostError("forbidden", label + " receipt purpose mismatch");
      if (receipt.promptSha256 !== expectedPromptSha256) throw new HostError("conflict", label + " receipt prompt hash mismatch");
      if (receipt.leaseId !== leaseId) throw new HostError("conflict", label + " receipt lease mismatch");
      if (!expectedGrantId || receipt.grantId !== expectedGrantId) throw new HostError("conflict", label + " receipt grant mismatch");
    }
    if (start.phase !== "start" || finish.phase !== "finish") throw new HostError("forbidden", "Receipt phase mismatch");
    if (finish.startReceiptId !== storedStartId) throw new HostError("conflict", "Finish receipt is not linked to start receipt");
    if (finish.resultSha256 !== resultSha256) throw new HostError("conflict", "Finish receipt result hash mismatch");
    if (finish.keyId !== start.keyId) throw new HostError("forbidden", "Receipt key mismatch");
    if (finish.coreType !== undefined && finish.coreType !== "result") throw new HostError("conflict", "Finish receipt core type mismatch");
    return { runReceiptId: finish.receiptId, startReceiptId: storedStartId };
  }

  private artifactPath(taskId: string, name: string): string {
    const safe = safeName(name, "name");
    const target = resolve(this.root, "artifacts", taskId, safe);
    const root = resolve(this.root, "artifacts") + sep;
    if (!target.startsWith(root)) throw new HostError("bad-request", "Invalid artifact path");
    return target;
  }

  /** Store a task/review artifact. capabilityAuth rooms require a signed finish receipt and never truncate; bundle is internal-only. */
  async storeArtifact(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const name = safeName(string(payload.name, "name"), "name");
      const kind = string(payload.kind ?? "report", "kind");
      if (!["log", "raw", "report"].includes(kind)) throw new HostError("forbidden", "Only log|raw|report artifacts may be stored");
      const manifest = (await this.getManifest()).manifest;
      const content = string(payload.content ?? "", "content", true);
      const bytes = Buffer.byteLength(content, "utf8");
      const limit = ARTIFACT_LIMITS[kind];
      const sha256 = createHash("sha256").update(content, "utf8").digest("hex");
      let truncated = false;
      let originalBytes: number | undefined;
      if (manifest.features.capabilityAuth) {
        if (bytes > limit) throw new HostError("payload-too-large", `Artifact exceeds ${kind} limit`);
        const finishReceipt = payload.finishReceipt as SignedRunReceipt | undefined;
        if (!finishReceipt || typeof finishReceipt !== "object") throw new HostError("forbidden", "finishReceipt is required");
        if (finishReceipt.roomId !== this.roomId || finishReceipt.taskId !== taskId) throw new HostError("forbidden", "finishReceipt is bound to another room/task");
        if (finishReceipt.phase !== "finish") throw new HostError("bad-request", "finishReceipt must be a finish receipt");
        const actorId = String(finishReceipt.actorId ?? "");
        const publicKey = await this.publicKeyFor(actorId, finishReceipt.keyId);
        if (!publicKey) throw new HostError("forbidden", "Unknown host key for finish receipt");
        const invalid = verifyRunReceipt(finishReceipt, publicKey);
        if (invalid) throw new HostError("forbidden", "finishReceipt: " + invalid);
        const checksums = finishReceipt.artifactChecksums ?? {};
        const expectedSha = kind === "raw" ? finishReceipt.rawOutputSha256 : (checksums[name] ?? finishReceipt.outputSha256);
        if (typeof expectedSha === "string" && expectedSha.toLowerCase() !== sha256) {
          throw new HostError("unprocessable", "Artifact sha256 does not match the finish receipt");
        }
      } else if (bytes > limit) {
        if (kind === "log" || kind === "raw") {
          const slice = Buffer.from(content, "utf8").subarray(0, limit).toString("utf8");
          truncated = true;
          originalBytes = bytes;
          // Legacy path truncates in place; store the truncated content.
        } else {
          throw new HostError("payload-too-large", `Artifact exceeds ${kind} limit`);
        }
      }
      const storedContent = truncated ? Buffer.from(content, "utf8").subarray(0, limit).toString("utf8") : content;
      const target = this.artifactPath(taskId, name);
      await mkdir(join(this.root, "artifacts", taskId), { recursive: true });
      const tmp = `${target}.tmp.${randomUUID()}`;
      await writeFile(tmp, storedContent, { encoding: "utf8", mode: 0o600 });
      await rename(tmp, target);
      const path = `artifacts/${taskId}/${name}`;
      return { path, sha256: createHash("sha256").update(storedContent, "utf8").digest("hex"), bytes: Buffer.byteLength(storedContent, "utf8"), truncated, ...(originalBytes !== undefined ? { originalBytes } : {}) };
    });
  }

  /** Read a bounded artifact stored under artifacts/<taskId>/<name>. */
  async readArtifact(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawPath = string(payload.path, "path");
    const match = /^artifacts\/(rtask-\d{6})\/([^/]+)$/.exec(rawPath);
    if (!match) throw new HostError("bad-request", "Invalid artifact path");
    const target = this.artifactPath(assertTaskId(match[1]), match[2]);
    let content: string;
    try { content = await readFile(target, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new HostError("not-found", "Artifact not found");
      throw error;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    return { path: rawPath, content, bytes, sha256: createHash("sha256").update(content, "utf8").digest("hex") };
  }

  private resolveResultPath(taskId: string, raw: string): string {
    if (!raw || raw.includes("\\") || raw.startsWith("/") || raw.includes("\0")) throw new HostError("bad-request", "Invalid artifact path");
    const parts = raw.split("/");
    if (parts.some(part => !part || part === "." || part === "..")) throw new HostError("bad-request", "Invalid artifact path");
    if (parts[0] === "artifacts") {
      if (parts.length !== 3 || parts[1] !== taskId) throw new HostError("bad-request", "Invalid artifact path");
      return this.artifactPath(taskId, parts[2]);
    }
    if (parts[0] === "knowledge" && parts.length === 2) {
      const safe = safeName(parts[1], "artifact path");
      const target = resolve(this.root, "knowledge", safe);
      if (!target.startsWith(resolve(this.root, "knowledge") + sep)) throw new HostError("bad-request", "Invalid artifact path");
      return target;
    }
    throw new HostError("bad-request", "Invalid artifact path");
  }

  /** Submit a task result (stage 1b: reviewMode=off -> done), verify artifacts and store the result file. */
  async submitTask(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const leaseId = optionalString(payload.leaseId, "leaseId");
      const agentIdInput = optionalString(payload.agentId, "agentId");
      const base = await this.loadBaseTask(taskId);
      if (base.status !== "in_progress") throw new HostError("conflict", "Task is not in progress");
      const lease = base.lease && typeof base.lease === "object" ? base.lease as Record<string, unknown> : undefined;
      if (!lease) throw new HostError("conflict", "Task has no active lease");
      if (leaseId && lease.id !== leaseId) throw new HostError("conflict", "Lease mismatch");
      if (agentIdInput && lease.holder !== agentIdInput) throw new HostError("conflict", "Lease holder mismatch");
      const agentId = agentIdInput ?? String(lease.holder ?? "system");
      const resultInput = record(payload.result ?? {});
      const artifactsInput = resultInput.artifacts === undefined ? [] : resultInput.artifacts;
      if (!Array.isArray(artifactsInput)) throw new HostError("bad-request", "Invalid result artifacts");
      const checkedArtifacts: Array<Record<string, unknown>> = [];
      for (const rawArtifact of artifactsInput) {
        const artifact = record(rawArtifact);
        const path = string(artifact.path, "artifact.path");
        const target = this.resolveResultPath(taskId, path);
        const actual = await readFile(target);
        const actualSha = createHash("sha256").update(actual).digest("hex");
        if (typeof artifact.sha256 === "string" && artifact.sha256.toLowerCase() !== actualSha) {
          throw new HostError("conflict", "Artifact sha256 mismatch");
        }
        if (typeof artifact.bytes === "number" && artifact.bytes !== actual.length) throw new HostError("conflict", "Artifact size mismatch");
        checkedArtifacts.push({ ...artifact, path, sha256: actualSha, bytes: actual.length });
      }
      const previousVersion = await this.readJson<{ version?: number }>(this.path("tasks", `${taskId}.result.json`))
        .then(previous => (typeof previous?.version === "number" ? previous.version : 0)).catch(() => 0);
      const resultVersion = previousVersion + 1;
      const producedBy = typeof resultInput.producedBy === "string" && resultInput.producedBy
        ? resultInput.producedBy : String(lease.holder ?? agentId);
      const authors = Array.isArray(resultInput.authors) ? resultInput.authors.filter((a): a is string => typeof a === "string") : [producedBy];
      const resultCore: Record<string, unknown> = {
        ...resultInput,
        artifacts: checkedArtifacts,
        origin: resultInput.origin === "orchestration" ? "orchestration" : "agent",
        producedBy,
        authors: authors.length ? authors : [producedBy],
        version: typeof resultInput.version === "number" ? resultInput.version : resultVersion,
        createdAt: typeof resultInput.createdAt === "number" ? resultInput.createdAt : Date.now(),
      };
      const resultSha256 = createHash("sha256").update(canonicalJson(resultCore), "utf8").digest("hex");
      const manifest = (await this.getManifest()).manifest;
      const receipts = await this.verifyTaskReceipts(payload, base, resultCore, resultSha256, manifest);
      const storedResult = { ...resultCore, ...(receipts.runReceiptId ? { runReceiptId: receipts.runReceiptId } : {}), ...(receipts.startReceiptId ? { startReceiptId: receipts.startReceiptId } : {}), resultSha256 };
      await this.writeJsonAtomic(this.path("tasks", `${taskId}.result.json`), storedResult);
      const now = Date.now();
      const nextVersion = (typeof base.version === "number" ? base.version : 0) + 1;
      const reviewRequired = manifest.policy.reviewMode === "required";
      const resultPointer = { path: `tasks/${taskId}.result.json`, version: resultVersion, sha256: resultSha256 };
      if (reviewRequired) {
        const built = buildReviewBundle({
          taskId, title: String(base.title ?? ""), prompt: typeof base.prompt === "string" ? base.prompt : undefined,
          acceptance: Array.isArray(base.acceptance) ? base.acceptance : [],
          resultCore, artifacts: checkedArtifacts,
          knowledgeRefs: Array.isArray(resultInput.knowledgeRefs) ? resultInput.knowledgeRefs : [],
          resultVersion, taskVersion: nextVersion,
          workspaceMode: typeof base.workspaceMode === "string" ? base.workspaceMode : undefined,
          maxBundleBytes: manifest.limits.maxBundleBytes,
          maxArtifactParts: manifest.limits.maxArtifactParts,
          maxReviewPackageBytes: manifest.limits.maxReviewPackageBytes,
        });
        await mkdir(join(this.root, "artifacts", taskId), { recursive: true });
        for (const part of built.parts) {
          await writeFile(this.artifactPath(taskId, part.name), canonicalJson(part.part), { encoding: "utf8", mode: 0o600 });
        }
        if (built.parts.length === 1) {
          await writeFile(this.artifactPath(taskId, `review-v${resultVersion}.bundle.json`), canonicalJson(built.bundle), { encoding: "utf8", mode: 0o600 });
        }
        const bundleSha256 = built.bundleSha256;
        const bundleParts = built.parts.map(part => part.name);
        const bundleRef = built.parts.length === 1 ? `artifacts/${taskId}/review-v${resultVersion}.bundle.json` : built.bundleRef;
        const artifactChecksums = Object.fromEntries(checkedArtifacts.map(artifact => [String(artifact.path), String(artifact.sha256)]));
        const priorReview = base.review && typeof base.review === "object" ? base.review as Record<string, unknown> : undefined;
        const review = {
          required: true,
          state: "pending",
          round: typeof priorReview?.round === "number" ? priorReview.round : 0,
          reassignedCount: 0,
          maxRounds: manifest.limits.maxRounds,
          resultVersion,
          taskVersion: nextVersion,
          bundleRef,
          bundleParts,
          bundleSha256,
          artifactChecksums,
          requestedAt: now,
          latestReviewId: typeof priorReview?.latestReviewId === "string" ? priorReview.latestReviewId : null,
        };
        const updated = {
          ...base, status: "in_review", outcome: null, finishedAt: null, lease: null,
          version: nextVersion, updatedAt: now, result: resultPointer, review,
          ...(typeof resultCore.summary === "string" ? { summary: resultCore.summary } : {}),
        };
        await this.writeTaskRecord(updated);
        await this.releaseLock(`task-${taskId}`);
        await this.appendEvent("task.submitted", agentId, taskId, { resultVersion, resultSha256 });
        await this.appendEvent("review.requested", agentId, taskId, { reviewRound: review.round, bundleSha256 });
        return { ok: true, taskId, status: "in_review", resultVersion, resultSha256, bundleRef: review.bundleRef, bundleSha256, result: storedResult };
      }
      const updated = {
        ...base,
        status: "done",
        outcome: "done",
        finishedAt: now,
        lease: null,
        version: nextVersion,
        updatedAt: now,
        result: resultPointer,
        ...(typeof resultCore.summary === "string" ? { summary: resultCore.summary } : {}),
      };
      await this.writeTaskRecord(updated);
      await this.releaseLock(`task-${taskId}`);
      await this.appendEvent("task.submitted", agentId, taskId, { resultVersion, resultSha256 });
      await this.appendEvent("task.done", agentId, taskId, { outcome: "done", resultVersion });
      return { ok: true, taskId, status: "done", resultVersion, resultSha256, result: storedResult };
    });
  }

  private reviewerHostOf(reviewer: string): string | null {
    const match = /^agent:([^:]+):/.exec(reviewer);
    return match ? match[1] : null;
  }

  private async readReviewIndex(taskId: string): Promise<{ reviews: Array<Record<string, unknown>> }> {
    const index = await this.readJson<{ reviews?: Array<Record<string, unknown>> }>(this.path("reviews", taskId, "index.json"));
    return { reviews: Array.isArray(index?.reviews) ? index.reviews : [] };
  }

  /** Assign an independent agent reviewer (reviewMode=required) and return the saved review bundle. */
  async claimReview(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const reviewer = string(payload.reviewer, "reviewer");
      const base = await this.loadBaseTask(taskId);
      if (base.status !== "in_review") throw new HostError("conflict", "Task is not awaiting review");
      const review = base.review && typeof base.review === "object" ? base.review as Record<string, unknown> : undefined;
      if (!review || review.state !== "pending") throw new HostError("conflict", "Review is not pending");
      const resultMeta = base.result && typeof base.result === "object" ? base.result as Record<string, unknown> : {};
      const resultVersion = Number(resultMeta.version ?? 0);
      const storedResult = (await this.readJson<Record<string, unknown>>(this.path("tasks", `${taskId}.result.json`))) ?? {};
      const authors = Array.isArray(storedResult.authors) ? storedResult.authors : [];
      if (reviewer === base.assignee || reviewer === storedResult.producedBy || authors.includes(reviewer)) {
        throw new HostError("forbidden", "Reviewer must be independent from the author");
      }
      let activeAssignment = false;
      if (review.assignmentId) {
        const existing = await this.readJson<Record<string, unknown>>(this.path("assignments", taskId, `${review.assignmentId}.json`));
        activeAssignment = Boolean(existing && existing.status === "active");
      }
      if (review.assignmentId && activeAssignment && review.resultVersion === resultVersion && payload.reassign !== true) {
        throw new HostError("conflict", "Review is already assigned");
      }
      const previousRound = typeof review.round === "number" ? review.round : 0;
      const assignedResultVersion = typeof review.assignedResultVersion === "number" ? review.assignedResultVersion : undefined;
      const isNewResult = assignedResultVersion === undefined || assignedResultVersion !== resultVersion;
      const round = isNewResult ? Math.max(1, previousRound + 1) : previousRound;
      const reassignedCount = isNewResult ? 0 : (typeof review.reassignedCount === "number" ? review.reassignedCount : 0) + 1;
      if (!isNewResult && reassignedCount > 1) throw new HostError("conflict", "Reviewer reassignment limit reached");
      const rawTtl = payload.ttlMs === undefined ? 600_000 : payload.ttlMs;
      if (typeof rawTtl !== "number" || !Number.isInteger(rawTtl) || rawTtl < 30_000 || rawTtl > 1_800_000) {
        throw new HostError("bad-request", "ttlMs out of range");
      }
      const now = Date.now();
      const assignmentId = `rasg-${randomUUID()}`;
      const taskVersion = typeof base.version === "number" ? base.version : 0;
      const bundleRef = typeof review.bundleRef === "string" ? review.bundleRef : "";
      const bundleSha256 = typeof review.bundleSha256 === "string" ? review.bundleSha256 : "";
      const bundleParts = Array.isArray(review.bundleParts) ? review.bundleParts.map(String) : (bundleRef ? [bundleRef.split("/").pop() ?? bundleRef] : []);
      const promptMetadata = {
        artifactChecksums: (review.artifactChecksums ?? {}) as Record<string, string>,
        assignmentId,
        bundleRef,
        bundleParts,
        bundleSha256,
        resultVersion,
        taskVersion,
      };
      const { prompt, promptSha256 } = renderReviewPrompt(promptMetadata);
      const reviewLeaseId = `rlease-${randomUUID()}`;
      const reviewGrantId = `grant-${randomUUID()}`;
      const reviewLease = {
        leaseId: reviewLeaseId, grantId: reviewGrantId, assignmentId, taskId, holder: reviewer, handlerHostId: this.reviewerHostOf(reviewer),
        ttlMs: rawTtl, expiresAt: now + rawTtl, heartbeatBy: "agent", status: "active",
      };
      const assignment = {
        assignmentId,
        taskId,
        round,
        resultVersion,
        taskVersion,
        reviewer,
        reviewerHostId: this.reviewerHostOf(reviewer),
        artifactChecksums: review.artifactChecksums ?? {},
        bundleRef,
        bundleParts,
        bundleSha256,
        prompt,
        promptSha256,
        reviewLease,
        nonce: randomUUID(),
        issuedAt: now,
        expiresAt: now + rawTtl,
        status: "active",
      };
      await mkdir(this.path("assignments", taskId), { recursive: true });
      await this.writeJsonAtomic(this.path("assignments", taskId, `${assignment.assignmentId}.json`), assignment);
      await this.acquireLock(`review-${taskId}`, reviewer);
      const nextReview = {
        ...review, reviewer, state: "pending", round, reassignedCount,
        assignmentId: assignment.assignmentId, assignedResultVersion: resultVersion,
        resultVersion, taskVersion: assignment.taskVersion, reviewLease,
        issuedAt: now, expiresAt: assignment.expiresAt,
      };
      const updated = { ...base, review: nextReview, version: (typeof base.version === "number" ? base.version : 0) + 1, updatedAt: now };
      await this.writeTaskRecord(updated);
      const hostIdentity = await loadOrCreateHostIdentity(this.home);
      const grantBody = {
        schemaVersion: "grant.v1", kind: "review", grantId: reviewGrantId, roomId: this.roomId, taskId,
        assignmentId, leaseId: reviewLeaseId, reviewer, reviewerHostId: assignment.reviewerHostId,
        bundleRef, bundleParts, bundleSha256, taskVersion, resultVersion,
        artifactChecksums: assignment.artifactChecksums, promptSha256, issuedAt: now, expiresAt: now + rawTtl,
        nonce: randomUUID(), keyId: hostIdentity.keyId,
      };
      const grant = { ...grantBody, signature: signHostPayload(hostIdentity, grantBody) };
      await this.appendEvent("review.assigned", reviewer, taskId, { assignmentId: assignment.assignmentId, round, reassignedCount });
      let bundle: unknown = null;
      if (typeof review.bundleRef === "string") {
        try {
          const partNames = Array.isArray(review.bundleParts) && review.bundleParts.length > 1
            ? review.bundleParts.map(String)
            : [String(review.bundleRef)];
          if (partNames.length === 1) {
            bundle = JSON.parse(await readFile(this.resolveResultPath(taskId, partNames[0]), "utf8"));
          } else {
            const chunks: Buffer[] = [];
            for (const name of partNames) {
              const part = JSON.parse(await readFile(this.resolveResultPath(taskId, name), "utf8")) as { data?: string };
              chunks.push(Buffer.from(part.data ?? "", "base64"));
            }
            bundle = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          }
        } catch { bundle = null; }
      }
      return { ok: true, assignment, bundle, grant, prompt, promptSha256 };
    });
  }

  /** Record an agent/human review and apply the verdict to the task state machine. */
  async createReview(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const taskId = assertTaskId(string(payload.taskId, "taskId"));
      const reviewer = string(payload.reviewer, "reviewer");
      const base = await this.loadBaseTask(taskId);
      if (base.status !== "in_review") throw new HostError("conflict", "Task is not awaiting review");
      const review = base.review && typeof base.review === "object" ? base.review as Record<string, unknown> : undefined;
      if (!review) throw new HostError("conflict", "Review state missing");
      const assignmentId = optionalString(payload.assignmentId, "assignmentId") ?? String(review.assignmentId ?? "");
      if (!assignmentId || assignmentId !== review.assignmentId) throw new HostError("conflict", "Assignment mismatch");
      const assignment = await this.readJson<Record<string, unknown>>(this.path("assignments", taskId, `${assignmentId}.json`));
      if (!assignment || assignment.status === "revoked" || assignment.status === "expired") throw new HostError("conflict", "Assignment is not active");
      if (reviewer !== assignment.reviewer) throw new HostError("forbidden", "Reviewer does not match assignment");
      const resultMeta = base.result && typeof base.result === "object" ? base.result as Record<string, unknown> : {};
      const resultVersion = Number(resultMeta.version ?? 0);
      if (typeof payload.resultVersion === "number" && payload.resultVersion !== resultVersion) throw new HostError("conflict", "Result version mismatch");
      const verdict = string(payload.verdict, "verdict");
      if (!["approved", "changes_requested", "blocked"].includes(verdict)) throw new HostError("bad-request", "Invalid verdict");
      const criteria = Array.isArray(payload.criteria) ? payload.criteria.map(item => record(item)) : [];
      for (const criterion of criteria) {
        const status = criterion.status;
        if (!["pass", "fail", "unclear", "n/a"].includes(String(status))) throw new HostError("bad-request", "Invalid criterion status");
        if (status === "pass" && (typeof criterion.evidence !== "string" || !criterion.evidence.trim())) throw new HostError("bad-request", "Criterion pass requires evidence");
      }
      const findings = Array.isArray(payload.findings) ? payload.findings.map(item => record(item)) : [];
      if (verdict === "approved") {
        if (criteria.some(criterion => criterion.status !== "pass" && criterion.status !== "n/a")) throw new HostError("conflict", "Approved review requires all criteria pass or n/a");
        if (findings.some(finding => finding.severity === "blocker" || finding.severity === "major")) throw new HostError("conflict", "Approved review cannot contain blocker/major findings");
        const acceptance = Array.isArray(base.acceptance) ? base.acceptance as Array<Record<string, unknown>> : [];
        const passed = new Set(criteria.filter(criterion => criterion.status === "pass" || criterion.status === "n/a").map(criterion => String(criterion.id)));
        if (acceptance.some(criterion => !passed.has(String(criterion.id)))) throw new HostError("conflict", "Approved review must cover all acceptance criteria");
      }
      const summary = typeof payload.summary === "string" ? payload.summary : "";
      const checks = Array.isArray(payload.checks) ? payload.checks : [];
      const rawOutputSha256 = typeof payload.rawOutputSha256 === "string" ? payload.rawOutputSha256 : null;
      const reviewerKind = payload.reviewerKind === "human" ? "human" : "agent";
      const reviewCore = {
        taskId, reviewer, reviewerKind, assignmentId, taskVersion: assignment.taskVersion, resultVersion,
        artifactChecksums: assignment.artifactChecksums ?? review.artifactChecksums ?? {},
        bundleSha256: assignment.bundleSha256, verdict, summary, criteria, findings, checks,
        rawOutputSha256, reason: typeof payload.reason === "string" ? payload.reason : null,
        conflictOfInterest: payload.conflictOfInterest === true,
      };
      const reviewCoreSha256 = createHash("sha256").update(canonicalJson(reviewCore), "utf8").digest("hex");
      if (payload.approvalId) {
        const overrideReason = typeof payload.reason === "string" ? payload.reason : "";
        const hash = overrideReviewPayloadHash(this.roomId, taskId, Number(assignment.taskVersion), verdict, overrideReason);
        await this.consumeApproval("override_review", this.roomId, hash, { taskId, taskVersion: Number(assignment.taskVersion) });
      }
      const manifest = (await this.getManifest()).manifest;
      let reviewReceipts: { runReceiptId?: string; startReceiptId?: string } = {};
      if (manifest.features.capabilityAuth) {
        const storedStartId = typeof assignment.startReceiptId === "string" ? assignment.startReceiptId : "";
        if (!storedStartId) throw new HostError("conflict", "start-required");
        const reviewLease = assignment.reviewLease && typeof assignment.reviewLease === "object" ? assignment.reviewLease as Record<string, unknown> : undefined;
        const storedLeaseId = String(reviewLease?.leaseId ?? "");
        const start = (payload.startReceipt as SignedRunReceipt | undefined) ?? await this.findStoredStartReceipt(taskId, storedLeaseId);
        const finish = (payload.runReceipt ?? payload.finishReceipt) as SignedRunReceipt | undefined;
        if (!start || typeof start !== "object" || !finish || typeof finish !== "object") {
          throw new HostError("forbidden", "Signed start/finish review receipts are required");
        }
        if (start.receiptId !== storedStartId) throw new HostError("conflict", "Start receipt mismatch");
        const publicKey = await this.publicKeyFor(reviewer, finish.keyId);
        if (!publicKey) throw new HostError("forbidden", "Unknown host key for review receipts");
        for (const [label, receipt] of [["start", start], ["finish", finish]] as const) {
          const invalid = verifyRunReceipt(receipt, publicKey);
          if (invalid) throw new HostError("forbidden", label + " review receipt: " + invalid);
          if (receipt.roomId !== this.roomId || receipt.taskId !== taskId) throw new HostError("forbidden", label + " review receipt room/task mismatch");
          if (receipt.actorId !== reviewer) throw new HostError("forbidden", label + " review receipt actor mismatch");
          if (receipt.purpose !== "review") throw new HostError("forbidden", label + " review receipt purpose mismatch");
          if (receipt.promptSha256 !== String(assignment.promptSha256 ?? "")) throw new HostError("conflict", label + " review receipt prompt hash mismatch");
          if (receipt.assignmentId !== assignmentId) throw new HostError("conflict", label + " review receipt assignment mismatch");
          if (receipt.bundleSha256 !== assignment.bundleSha256) throw new HostError("conflict", label + " review receipt bundle hash mismatch");
          if (receipt.leaseId !== storedLeaseId) throw new HostError("conflict", label + " review receipt lease mismatch");
          if (receipt.grantId !== reviewLease?.grantId) throw new HostError("conflict", label + " review receipt grant mismatch");
        }
        if (start.phase !== "start" || finish.phase !== "finish") throw new HostError("forbidden", "Review receipt phase mismatch");
        if (finish.startReceiptId !== storedStartId) throw new HostError("conflict", "Finish review receipt is not linked to start receipt");
        if (finish.resultSha256 !== reviewCoreSha256) throw new HostError("conflict", "Finish review receipt result hash mismatch");
        if (finish.outputSha256 !== undefined && rawOutputSha256 !== null && finish.outputSha256 !== rawOutputSha256) throw new HostError("conflict", "Review receipt output hash mismatch");
        if (finish.keyId !== start.keyId) throw new HostError("forbidden", "Review receipt key mismatch");
        if (finish.coreType !== undefined && finish.coreType !== "review") throw new HostError("conflict", "Review receipt core type mismatch");
        reviewReceipts = { runReceiptId: finish.receiptId, startReceiptId: storedStartId };
      }
      const index = await this.readReviewIndex(taskId);
      const reviewId = `rev-${taskId}-${String(index.reviews.length + 1).padStart(2, "0")}`;
      const now = Date.now();
      const storedReview: Record<string, unknown> = {
        schemaVersion: 2, id: reviewId, taskId, reviewer, reviewerKind, assignmentId, bundleSha256: assignment.bundleSha256,
        createdAt: now, taskVersion: assignment.taskVersion, resultVersion, reviewCoreSha256,
        artifactChecksums: assignment.artifactChecksums ?? review.artifactChecksums ?? {},
        verdict, summary, criteria, findings, checks,
        rawOutputRef: payload.rawOutputRef ?? null, rawOutputSha256,
        ...reviewReceipts,
        ...(typeof payload.runReceiptId === "string" && !reviewReceipts.runReceiptId ? { runReceiptId: payload.runReceiptId } : {}),
        ...(typeof payload.reason === "string" ? { reason: payload.reason } : {}),
      };
      await mkdir(this.path("reviews", taskId), { recursive: true });
      await this.writeJsonAtomic(this.path("reviews", taskId, `${reviewId}.json`), storedReview);
      index.reviews.push({ id: reviewId, round: review.round ?? 1, verdict, createdAt: now, reviewer, resultVersion });
      await this.writeJsonAtomic(this.path("reviews", taskId, "index.json"), index);
      await this.writeJsonAtomic(this.path("assignments", taskId, `${assignmentId}.json`), { ...assignment, status: "used", usedAt: now });
      await this.releaseLock(`review-${taskId}`);
      const round = typeof review.round === "number" ? review.round : 1;
      const maxRounds = typeof review.maxRounds === "number" ? review.maxRounds : 2;
      let nextStatus: string;
      let blockedReason: string | null = null;
      let reviewState: string;
      if (verdict === "approved") {
        nextStatus = "done";
        reviewState = "approved";
      } else if (verdict === "changes_requested") {
        if (round < maxRounds) {
          nextStatus = "changes_requested";
          reviewState = "changes_requested";
        } else {
          nextStatus = "blocked";
          blockedReason = "rounds_exhausted";
          reviewState = "blocked";
        }
      } else {
        nextStatus = "blocked";
        blockedReason = typeof payload.blockedReason === "string" ? payload.blockedReason : "manual";
        reviewState = "blocked";
      }
      const nextReview = { ...review, state: reviewState, latestReviewId: reviewId, ...(blockedReason ? { blockedReason } : {}) };
      const updated = {
        ...base, status: nextStatus, review: nextReview,
        version: (typeof base.version === "number" ? base.version : 0) + 1, updatedAt: now,
        ...(nextStatus === "done" ? { outcome: "done", finishedAt: now } : {}),
        ...(blockedReason ? { blockedReason } : {}),
      };
      await this.writeTaskRecord(updated);
      await this.appendEvent("review.submitted", reviewer, taskId, { reviewId, verdict });
      await this.appendEvent(verdict === "approved" ? "task.approved" : verdict === "changes_requested" ? "task.changes_requested" : "task.blocked", reviewer, taskId, { reviewId, verdict });
      if (verdict === "approved") await this.appendEvent("task.done", reviewer, taskId, { outcome: "done", reviewId });
      return { ok: true, review: storedReview, status: nextStatus, reviewState, ...(blockedReason ? { blockedReason } : {}) };
    });
  }

  async listReviews(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const taskId = assertTaskId(string(payload.taskId, "taskId"));
    const index = await this.readReviewIndex(taskId);
    const task = await this.getTask({ taskId });
    const currentResultVersion = task?.result && typeof task.result === "object" ? Number((task.result as Record<string, unknown>).version ?? 0) : undefined;
    for (const entry of index.reviews) {
      if (currentResultVersion !== undefined && typeof entry.resultVersion === "number") entry.stale = entry.resultVersion !== currentResultVersion;
      else if (typeof entry.resultVersion === "number") entry.stale = false;
    }
    return { reviews: index.reviews };
  }

  async getReview(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const taskId = assertTaskId(string(payload.taskId, "taskId"));
    const reviewId = string(payload.reviewId, "reviewId");
    const review = await this.readJson<Record<string, unknown>>(this.path("reviews", taskId, `${reviewId}.json`));
    return review ?? null;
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
      const manifest = (await this.getManifest()).manifest;
      if (outcome === "done" && manifest.features.capabilityAuth && manifest.protocolMin >= 2) {
        throw new HostError("conflict", "use-submit");
      }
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
      await this.appendEvent("message.created", authorName, taskId, {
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
    const lines = await this.readAllLines(this.path("events", "events.jsonl"));
    const parsed = lines.flatMap((line, index) => {
      try {
        const event = JSON.parse(line) as RoomEvent;
        if (!event || typeof event.type !== "string" || typeof event.ts !== "number") return [];
        if ((event.seq === undefined || event.seq === 0) && !event.eventId) {
          event.eventId = "legacy-" + String(index + 1).padStart(6, "0");
        }
        return [event];
      } catch {
        return [];
      }
    });
    // Deduplicate by (seq, eventId).
    const seen = new Set<string>();
    const events: RoomEvent[] = [];
    for (const event of parsed) {
      const key = String(event.seq ?? 0) + ":" + (event.eventId ?? "");
      if (seen.has(key)) continue;
      seen.add(key);
      events.push(event);
    }
    const afterSeq = typeof payload.afterSeq === "number" && Number.isFinite(payload.afterSeq) ? payload.afterSeq : undefined;
    const afterTs = typeof payload.afterTs === "number" && Number.isFinite(payload.afterTs) ? payload.afterTs : undefined;
    const afterEventId = typeof payload.afterEventId === "string" ? payload.afterEventId : undefined;
    let filtered = events;
    if (afterSeq !== undefined) filtered = filtered.filter(event => (event.seq ?? 0) > afterSeq);
    if (afterTs !== undefined) {
      filtered = filtered.filter(event => event.ts > afterTs || (event.ts === afterTs && afterEventId !== undefined && (event.eventId ?? "") > afterEventId));
    }
    const ascending = payload.order === "asc" || (afterSeq !== undefined && payload.order === undefined);
    return ascending ? filtered.slice(0, limit) : filtered.slice(-limit).reverse();
  }

  private async readAllLines(file: string): Promise<string[]> {
    try {
      const text = await readFile(file, "utf8");
      return text.split(/\r?\n/);
    } catch { return []; }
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

  private approvalsPath(): string { return this.path("meta", "approvals.jsonl"); }

  private async readApprovalLines(): Promise<Array<Record<string, unknown>>> {
    try {
      const text = await readFile(this.approvalsPath(), "utf8");
      return text.split("\n").filter(line => line.trim()).flatMap(line => {
        try { const parsed = JSON.parse(line) as Record<string, unknown>; return parsed ? [parsed] : []; } catch { return []; }
      });
    } catch { return []; }
  }

  private async appendApprovalLine(line: Record<string, unknown>): Promise<void> {
    await mkdir(this.path("meta"), { recursive: true });
    await appendFile(this.approvalsPath(), JSON.stringify(line) + "\n");
  }

  /** rooms.approvals.request: create a pending approval request (scope policy|override_review|override_resolve). */
  async approveRequest(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const scope = string(payload.scope, "scope");
      if (!APPROVAL_SCOPES.has(scope)) throw new HostError("bad-request", "unknown-scope");
      const requesterId = string(payload.requesterId ?? payload.actorId ?? "", "requesterId");
      const payloadHash = string(payload.payloadHash, "payloadHash");
      const requestId = optionalString(payload.requestId, "requestId") ?? `apreq-${randomUUID()}`;
      if (!/^apreq-/.test(requestId)) throw new HostError("bad-request", "requestId must start with apreq-");
      const now = Date.now();
      const expiresAt = typeof payload.expiresAt === "number" && Number.isFinite(payload.expiresAt) ? payload.expiresAt : now + 600_000;
      const line: Record<string, unknown> = {
        kind: "request", requestId, roomId: this.roomId, scope, payloadHash, requesterId, createdAt: now, expiresAt, status: "pending", approvalId: null,
        ...(typeof payload.taskId === "string" ? { taskId: payload.taskId } : {}),
        ...(typeof payload.taskVersion === "number" ? { taskVersion: payload.taskVersion } : {}),
        ...(typeof payload.baseManifestVersion === "number" ? { baseManifestVersion: payload.baseManifestVersion } : {}),
      };
      await this.appendApprovalLine(line);
      await this.appendEvent("approval.requested", requesterId, undefined, { requestId, scope, payloadHash, expiresAt });
      return { requestId, payloadHash, expiresAt, status: "pending" };
    });
  }

  /** rooms.approvals.grant: approve a request as a different owner/admin. */
  async grantApproval(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.serialize(async () => {
      await this.ensure();
      const requestId = string(payload.requestId, "requestId");
      const payloadHash = string(payload.payloadHash, "payloadHash");
      const approverId = string(payload.approverId ?? payload.actorId ?? "", "approverId");
      const lines = await this.readApprovalLines();
      const request = lines.find(line => line.kind === "request" && line.requestId === requestId);
      if (!request) throw new HostError("not-found", "Unknown approval request");
      if (request.payloadHash !== payloadHash) throw new HostError("conflict", "approval payloadHash mismatch");
      if (request.requesterId === approverId) throw new HostError("forbidden", "Requester cannot approve their own request");
      const now = Date.now();
      if (typeof request.expiresAt === "number" && request.expiresAt < now) throw new HostError("conflict", "approval request expired");
      const alreadyGranted = lines.some(line => line.kind === "grant" && line.requestId === requestId);
      if (alreadyGranted || request.status !== "pending") throw new HostError("conflict", "approval already granted");
      const approvalId = `aprv-${randomUUID()}`;
      const grant: Record<string, unknown> = {
        kind: "grant", approvalId, requestId, requesterId: request.requesterId, approverId, scope: request.scope,
        roomId: this.roomId, payloadHash, grantedAt: now, expiresAt: request.expiresAt, usedAt: null, status: "approved",
        ...(request.taskId !== undefined ? { taskId: request.taskId } : {}),
        ...(request.taskVersion !== undefined ? { taskVersion: request.taskVersion } : {}),
        ...(request.baseManifestVersion !== undefined ? { targetManifestVersion: request.baseManifestVersion } : {}),
      };
      await this.appendApprovalLine(grant);
      await this.appendEvent("approval.granted", approverId, undefined, { approvalId, requestId, scope: request.scope, payloadHash });
      return { approvalId, requestId, status: "approved", expiresAt: request.expiresAt };
    });
  }

  /** rooms.approvals.get: read a request (pending has no approvalId) or a grant. */
  async getApproval(payload: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const requestId = optionalString(payload.requestId, "requestId");
    const approvalId = optionalString(payload.approvalId, "approvalId");
    const lines = await this.readApprovalLines();
    if (approvalId) return lines.find(line => line.kind === "grant" && line.approvalId === approvalId) ?? null;
    if (requestId) {
      const request = lines.find(line => line.kind === "request" && line.requestId === requestId);
      if (!request) return null;
      const grant = lines.find(line => line.kind === "grant" && line.requestId === requestId);
      return { ...request, ...(grant ? { approvalId: grant.approvalId, status: "approved" } : {}) };
    }
    return null;
  }

  /** Consume an approved grant for a scope/payload hash, marking usedAt atomically (append-only). */
  private async consumeApproval(
    scope: string, roomId: string, payloadHash: string,
    match: { taskId?: string; taskVersion?: number; baseManifestVersion?: number } = {},
  ): Promise<Record<string, unknown>> {
    const lines = await this.readApprovalLines();
    const usedIds = new Set(lines.filter(line => line.kind === "use").map(line => String(line.approvalId)));
    const now = Date.now();
    const grant = lines.find(line => line.kind === "grant" && line.scope === scope && line.roomId === roomId &&
      line.payloadHash === payloadHash && line.status === "approved" && !usedIds.has(String(line.approvalId)));
    if (!grant) throw new HostError("conflict", "approval-mismatch");
    if (grant.approverId === grant.requesterId) throw new HostError("forbidden", "approval approver is the requester");
    if (typeof grant.expiresAt === "number" && grant.expiresAt < now) throw new HostError("conflict", "approval expired");
    if (match.taskId !== undefined && grant.taskId !== match.taskId) throw new HostError("conflict", "approval-mismatch");
    if (match.taskVersion !== undefined && grant.taskVersion !== match.taskVersion) throw new HostError("conflict", "approval-mismatch");
    if (match.baseManifestVersion !== undefined && grant.targetManifestVersion !== match.baseManifestVersion) throw new HostError("conflict", "approval-mismatch");
    await this.appendApprovalLine({ kind: "use", approvalId: grant.approvalId, usedAt: now });
    await this.appendEvent("approval.used", String(grant.approverId ?? "system"), undefined, { approvalId: grant.approvalId, scope });
    return { ...grant, usedAt: now, status: "used" };
  }

  async setManifest(payload: Record<string, unknown>): Promise<{ manifest: RoomManifest }> {
    return this.serialize(async () => {
      await this.ensure();
      const current = await this.getManifest();
      const expectedVersion = payload.expectedVersion;
      if (typeof expectedVersion !== "number" || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
        throw new HostError("bad-request", "expectedVersion is required");
      }
      if (expectedVersion !== current.manifest.version) throw new HostError("conflict", "manifest version conflict");
      const rawPatch = record(payload.manifestPatch ?? payload.patch ?? {});
      for (const key of Object.keys(rawPatch)) {
        if (!["policy", "features", "limits"].includes(key)) throw new HostError("bad-request", `Unknown manifest section: ${key}`);
      }
      const manifestPatch = canonicalManifestPatch(current.manifest, rawPatch);
      const next: RoomManifest = {
        ...current.manifest,
        policy: (manifestPatch.policy ?? current.manifest.policy) as RoomManifestPolicy,
        features: (manifestPatch.features ?? current.manifest.features) as RoomManifestFeatures,
        limits: (manifestPatch.limits ?? current.manifest.limits) as RoomManifestLimits,
      };
      const reviewMode = next.policy.reviewMode;
      if (reviewMode !== "off") {
        if (!next.features.review || !next.features.capabilityAuth || !next.features.artifacts || next.protocolMin < 2) {
          throw new HostError("conflict", "config-invalid");
        }
      }
      if (next.features.review && (!next.features.capabilityAuth || !next.features.artifacts)) {
        throw new HostError("conflict", "config-invalid");
      }
      for (const [key, value] of Object.entries(next.features)) {
        if (value && !SUPPORTED_MANIFEST_FEATURES[key as keyof RoomManifestFeatures]) {
          throw new HostError("conflict", "feature-disabled");
        }
      }
      if (next.features.capabilityAuth && next.protocolMin < 2) throw new HostError("conflict", "config-invalid");
      const prevPolicy = current.manifest.policy;
      const protectedFlagsChanged = next.policy.allowSameHarnessReview !== prevPolicy.allowSameHarnessReview ||
        next.policy.allowOwnerConflictOverride !== prevPolicy.allowOwnerConflictOverride;
      if (protectedFlagsChanged) {
        const payloadHash = policyApprovalPayloadHash(this.roomId, current.manifest.version, manifestPatch);
        const approvalId = optionalString(payload.approvalId, "approvalId");
        if (!approvalId) throw new HostError("forbidden", "approvalId required for protected policy flags");
        await this.consumeApproval("policy", this.roomId, payloadHash, { baseManifestVersion: current.manifest.version });
      }
      if (!current.exists) {
        next.schemaVersion = typeof payload.schemaVersion === "number" ? payload.schemaVersion : 1;
        next.protocolMin = typeof payload.protocolMin === "number" ? payload.protocolMin : 1;
        next.roomId = this.roomId;
        next.createdAt = Date.now();
        next.policyVersion = 1;
      }
      next.version = current.manifest.version + 1;
      next.manifestVersion = next.version;
      next.policyVersion = (typeof current.manifest.policyVersion === "number" ? current.manifest.policyVersion : 1) + (manifestPatch.policy ? 1 : 0);
      next.updatedAt = Date.now();
      next.updatedBy = optionalString(payload.updatedBy ?? payload.actorId, "updatedBy") ?? "system";
      await this.writeJsonAtomic(this.path("manifest.json"), next);
      await mkdir(this.path("meta"), { recursive: true });
      await appendFile(this.path("meta", "policy-history.jsonl"), JSON.stringify({
        version: next.version, policyVersion: next.policyVersion, updatedBy: next.updatedBy, updatedAt: next.updatedAt, patch: manifestPatch,
      }) + "\n");
      await this.appendEvent("policy.updated", next.updatedBy, undefined, {
        version: next.version, policyVersion: next.policyVersion, policy: next.policy, features: next.features, limits: next.limits,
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
    const mutating = /^(tasks\.(create|claim|start|finish|cancel|release|submit)|reviews\.(claim|start|create|release)|knowledge\.(publish|delete)|messages\.post|team\.set|agents\.sync|manifest\.set|artifacts\.store|keys\.sync|approvals\.(request|grant))$/.test(name);
    const opId = typeof payload.opId === "string" && payload.opId.trim() ? payload.opId.trim() : undefined;
    if (mutating && !opId) throw new HostError("bad-request", "opId-required");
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
      case "tasks.start": return this.startTask(payload);
      case "tasks.submit": return this.submitTask(payload);
      case "reviews.claim": return this.claimReview(payload);
      case "reviews.start": return this.startReview(payload);
      case "reviews.heartbeat": return this.heartbeatReview(payload);
      case "reviews.release": return this.releaseReview(payload);
      case "reviews.sweep": return this.sweepReviews(payload);
      case "reviews.create": return this.createReview(payload);
      case "reviews.list": return this.listReviews(payload);
      case "reviews.get": return this.getReview(payload);
      case "approvals.request": return this.approveRequest(payload);
      case "approvals.grant": return this.grantApproval(payload);
      case "approvals.get": return this.getApproval(payload);
      case "artifacts.store": return this.storeArtifact(payload);
      case "artifacts.read": return this.readArtifact(payload);
      case "keys.sync": return this.syncKeys(payload);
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