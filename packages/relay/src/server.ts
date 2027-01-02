import { createHash, randomBytes } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import WebSocket, { WebSocketServer } from "ws";
import {
  CONTRACT_VERSION, HOST_ID_HEADER, nowIso, randomId, ROOM_MANIFEST_FEATURES, ROOM_MANIFEST_LIMITS, ROOM_MANIFEST_POLICY,
  SESSION_COOKIE, uiMountFor, VERSION_HEADER,
  type AgentInfo, type EventFrame, type HostAccessInfo, type HostAccessRole, type HostConnectCode, type HostMember,
  type HostSignedBindingsSync, type HostSummary, type RoomManifest, type User,
} from "../../protocol/src/index.ts";
import { attachAcp } from "./acp.ts";
import { Auth } from "./auth.ts";
import {
  agentError, ApiError, asObject, badRequest, bearer, cookie, field, json, notFound, offline, RateLimits,
  readBody, rejectUpgrade, unauthorized,
} from "./http.ts";
import { Notifier } from "./notify.ts";
import { proxyHeaders, proxyHttp, proxyWs } from "./proxy.ts";
import { digest, equal, expires, isLive, Store, type Host, type HostBindingState, type StoredLeaderRun } from "./store.ts";
import { LeaderEngine, type LeaderStartResult, type LeaderTaskSpec } from "./leader.ts";
import { RelayLifecycle, type LeaderRunRecord } from "./lifecycle.ts";
import { canonicalJson, createHostCertificate, loadOrCreateRelayKeyRing, sha256Hex, signRelayPayload, verifyHostProof, verifyRelayPayload } from "./relayKeys.ts";
import { pruneHostFromRoom, Rooms } from "./rooms.ts";
import { Tasks } from "./tasks.ts";
import { Tunnel } from "./tunnel.ts";
import { PWA_ICON_SVG, PWA_MANIFEST, PWA_SW, WEB_CLIENT_HTML, WEB_CLIENT_JS } from "./webClient.ts";

export interface RelayOptions {
  port: number;
  host?: string;
  dataDir: string;
  publicUrl?: string;
  secret?: string;
  allowRegistration?: boolean | "first-user";
  notifier?: Notifier;
  apkPath?: string;
  downloadDir?: string;
  allowPublicApk?: boolean;
  /** Proxy peer IPs/CIDRs allowed to supply X-OSnova-deck-Client-IP when TRUST_PROXY=true. */
  trustedProxies?: string[];
  /** Override leader retry backoff base for tests. */
  leaderRetryBaseDelayMs?: number;
  logger?: ((message: string) => void) | { info?(message: string): void; error?(message: string): void };
}

interface UiRoute { tunnel: Tunnel; port: number; agentId: string; userId: string; hostId: string }
interface UiTicket extends UiRoute { launchPath: string; expiresAt: string }
interface HostPairingSession {
  sessionId: string;
  codeHash: string;
  pollSecretHash: string;
  hostMeta: { name: string; platform: string; version: string; agents: AgentInfo[] };
  expiresAt: string;
  status: "pending" | "approved";
  approved?: {
    hostId: string;
    hostToken: string;
    publicUrl: string;
    owner: { id: string; displayName: string };
  };
}
const MAX_HOST_PAIRING_SESSIONS = 200;
const HOST_CONNECT_TTL_MS = 600_000;
const VERSION = "1.0.0";
const APP_VERSION = process.env.APP_VERSION || "0.0.59";
const parsedVersionCode = Number(process.env.APP_VERSION_CODE);
const APP_VERSION_CODE = Number.isSafeInteger(parsedVersionCode) && parsedVersionCode > 0 ? parsedVersionCode : 59;
const GITHUB_REPO = "anton911vh-a11y/osnova-deck";
const DEFAULT_TRUSTED_PROXIES = ["127.0.0.1", "::1"];
const PAIR_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const UI_PATH = /^\/ui\/([\w-]+)(\/.*)?$/;
const HOST_PATH = /^\/v1\/hosts\/([\w-]+)(?:\/(.*))?$/;
const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function unwrapList(raw: unknown, field: string): unknown[] {
  if (Array.isArray(raw)) return raw;
  const obj = asObject(raw);
  return Array.isArray(obj[field]) ? obj[field] as unknown[] : [];
}

function safeSourceLabel(raw: string): string {
  const cleaned = raw
    .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .slice(0, 64);
  return cleaned || "member";
}

function safeKnowledgeFilename(title: string | undefined, explicit: string | undefined): string {
  const source = (explicit?.trim() || title?.trim() || "").replace(/[/\\]/g, "-");
  if (!source) return `note-${Date.now()}.md`;
  let cleaned = source
    .replace(/[^\p{L}\p{N}._ -]+/gu, "-")
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/[^\p{L}\p{N}]+$/u, "")
    .slice(0, 100);
  if (!cleaned || cleaned === "index.json") cleaned = `note-${Date.now()}`;
  if (!explicit?.trim() && !/\.(md|txt)$/i.test(cleaned)) cleaned += ".md";
  return cleaned;
}

function newCode() {
  const value = Array.from(randomBytes(8), byte => PAIR_ALPHABET[byte & 31]).join("");
  return value.slice(0, 4) + "-" + value.slice(4);
}

const MAX_AGENTS_PER_HOST = 128;
const MAX_KNOWLEDGE_CONTENT_CHARS = 512_000;

function clampQueryLimit(search: string, fallback = 100, max = 500): number {
  const raw = new URLSearchParams(search).get("limit");
  if (raw === null || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, Math.trunc(parsed)));
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(filePath);
    stream.on("data", chunk => hash.update(chunk));
    stream.once("error", reject);
    stream.once("end", () => resolve(hash.digest("hex")));
  });
}

function agents(value: unknown): AgentInfo[] {
  if (!Array.isArray(value) || value.length > MAX_AGENTS_PER_HOST) throw badRequest("Invalid agents");
  return value.map(entry => {
    const item = asObject(entry);
    const kind = item.kind;
    if (kind !== "acp" && kind !== "exec") throw badRequest("Invalid agent kind");
    const capabilities = asObject(item.capabilities);
    const status = item.status;
    return {
      ...item, id: field(item, "id", 256), name: field(item, "name", 256), kind,
      status: status === "running" || status === "error" || status === "starting" ? status : "stopped",
      builtin: item.builtin === true,
      capabilities: { ...capabilities, acp: capabilities.acp === undefined ? kind === "acp" : capabilities.acp === true, webUi: capabilities.webUi === true },
    };
  });
}

function parseTarget(req: IncomingMessage) {
  const target = req.url ?? "/";
  if (!target.startsWith("/") || target.startsWith("//")) throw badRequest("Invalid request target");
  const separator = target.indexOf("?");
  return separator < 0
    ? { pathname: target, search: "" }
    : { pathname: target.slice(0, separator), search: target.slice(separator) };
}

function publicOrigin(input: string) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) throw new Error("PUBLIC_URL must be an HTTP(S) origin");
  return url;
}

function normalizedIp(raw: string): string {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("[") && value.includes("]")) value = value.slice(1, value.indexOf("]"));
  if (value.startsWith("::ffff:") && value.includes(".")) value = value.slice(7);
  return value.split("%")[0];
}

function ipv4Parts(ip: string): number[] | undefined {
  const parts = ip.split(".");
  if (parts.length !== 4) return undefined;
  const nums = parts.map(part => /^\d{1,3}$/.test(part) ? Number(part) : NaN);
  return nums.every(num => Number.isInteger(num) && num >= 0 && num <= 255) ? nums : undefined;
}

function matchesProxy(remote: string, rule: string): boolean {
  const peer = normalizedIp(remote);
  const normalizedRule = normalizedIp(rule);
  if (!peer || !normalizedRule) return false;
  if (!normalizedRule.includes("/")) return peer === normalizedRule;
  const [network, bitsRaw] = normalizedRule.split("/");
  const bits = Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const peerParts = ipv4Parts(peer);
  const networkParts = ipv4Parts(network);
  if (!peerParts || !networkParts) return false;
  const toNumber = (parts: number[]) => ((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0;
  if (bits === 0) return true;
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (toNumber(peerParts) & mask) === (toNumber(networkParts) & mask);
}

function isTrustedProxy(remote: string | undefined, rules: string[]): boolean {
  if (!remote) return false;
  return rules.some(rule => matchesProxy(remote, rule));
}

function parseTrustedProxies(value: string | undefined): string[] {
  const entries = (value ?? "").split(",").map(item => item.trim()).filter(Boolean);
  return entries.length ? entries : DEFAULT_TRUSTED_PROXIES;
}

function leaderTaskInput(task: Record<string, unknown>, overrides: Record<string, unknown>): LeaderTaskSpec | undefined {
  const id = typeof task.taskId === "string" ? task.taskId
    : typeof task.id === "string" ? task.id
    : typeof overrides.taskId === "string" ? overrides.taskId : "";
  if (!id) return undefined;
  const title = (typeof task.title === "string" && task.title.trim() ? task.title
    : typeof overrides.title === "string" && overrides.title.trim() ? overrides.title
    : typeof task.prompt === "string" && task.prompt.trim() ? task.prompt
    : typeof overrides.prompt === "string" ? overrides.prompt : "").trim();
  if (!title) return undefined;
  const prompt = typeof task.prompt === "string" && task.prompt.trim() ? task.prompt
    : typeof overrides.prompt === "string" && overrides.prompt.trim() ? overrides.prompt : undefined;
  const assignee = typeof task.assignee === "string" && task.assignee.trim() ? task.assignee.trim()
    : typeof overrides.assignee === "string" && overrides.assignee.trim() ? overrides.assignee.trim() : undefined;
  const maxAttempts = typeof overrides.maxAttempts === "number" && Number.isFinite(overrides.maxAttempts)
    ? overrides.maxAttempts
    : typeof task.maxAttempts === "number" && Number.isFinite(task.maxAttempts) ? task.maxAttempts : undefined;
  const subtasks = overrides.subtasks !== undefined ? overrides.subtasks : task.subtasks;
  return { id, title, prompt, subtasks, maxAttempts, assignee };
}

export async function createRelayServer(options: RelayOptions) {
  const bindHost = options.host ?? "127.0.0.1";
  const trustedProxies = options.trustedProxies ?? parseTrustedProxies(process.env.TRUSTED_PROXIES);
  let origin = options.publicUrl ? publicOrigin(options.publicUrl) : undefined;
  const store = new Store(options.dataDir, options.secret);
  const lifecycle = new RelayLifecycle(join(options.dataDir, "relay-data"));
  const relayRing = loadOrCreateRelayKeyRing(options.dataDir);
  const tasks = new Tasks(store);
  const rooms = new Rooms(store, id => Boolean(tunnels.get(id)?.online));
  const limits = new RateLimits();
  const notifier = options.notifier ?? new Notifier();
  const tunnels = new Map<string, Tunnel>();
  const helloNonces = new Map<string, number>();
  const tickets = new Map<string, UiTicket>();
  const uiRoutes = new Map<string, UiRoute>();
  const appSockets = new Map<WebSocket, string>();
  const hostSockets = new Map<WebSocket, { hostId: string; userId: string }>();
  const hostPairingSessions = new Map<string, HostPairingSession>();
  const roomSockets = new Map<string, Map<WebSocket, string>>();
  const connections = new Set<import("node:net").Socket>();
  let apkHashCache: { path: string; mtimeMs: number; size: number; sha256: string } | undefined;
  const broadcastRoom = (roomId: string, type: string, detail?: Record<string, unknown>) => {
    const clients = roomSockets.get(roomId);
    if (!clients?.size) return;
    const payload = JSON.stringify({ type, roomId, at: nowIso(), ...(detail ? { detail } : {}) });
    for (const ws of clients.keys()) {
      if (ws.readyState === WebSocket.OPEN) ws.send(payload);
    }
  };
  const revokeRoomSockets = (roomId: string, shouldRevoke: (userId: string) => boolean, reason = "Room access revoked") => {
    const clients = roomSockets.get(roomId);
    if (!clients) return;
    for (const [ws, uid] of [...clients.entries()]) {
      if (shouldRevoke(uid)) {
        clients.delete(ws);
        ws.close(1008, reason);
      }
    }
    if (!clients.size) roomSockets.delete(roomId);
  };
  const requests = new Set<Promise<void>>();
  const wsServer = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  let auth: Auth;
  const mountKey = (sessionId: string, hostId: string) => sessionId + "/" + hostId;
  const log = (message: string, error = false) => {
    if (typeof options.logger === "function") options.logger(message);
    else if (error) options.logger?.error?.(message);
    else options.logger?.info?.(message);
  };
  const errorFor = (error: unknown) => {
    if (error instanceof ApiError) return error;
    log("Relay request failed", true);
    return new ApiError(500, "internal", "Internal relay error");
  };
  const access = (userId: string, id: string): { host: Host; role: HostAccessRole } => {
    const host = store.snapshot.hosts.find(row => row.id === id);
    if (!host) throw notFound();
    if (host.ownerId === userId) return { host, role: "owner" };
    if (host.multiUser === true && (host.members ?? []).some(member => member.userId === userId)) {
      return { host, role: "collaborator" };
    }
    throw notFound();
  };
  const owns = (ownerId: string, id: string) => {
    const { host, role } = access(ownerId, id);
    if (role !== "owner") throw new ApiError(403, "forbidden", "Только владелец компьютера может выполнить это действие");
    return host;
  };
  const authenticateHost = (req: IncomingMessage): Host => {
    const token = bearer(req);
    const hostId = req.headers[HOST_ID_HEADER];
    if (typeof hostId !== "string" || !hostId || !token) throw unauthorized();
    const host = store.snapshot.hosts.find(row => row.id === hostId);
    if (!host || !equal(host.hostTokenHash, digest(token))) throw unauthorized();
    return host;
  };
  const revokeHostSessions = (hostId: string, shouldRevoke: (userId: string) => boolean) => {
    for (const [ws, info] of hostSockets) {
      if (info.hostId === hostId && shouldRevoke(info.userId)) {
        ws.close(1008, "Host access revoked");
      }
    }
    for (const [key, route] of uiRoutes) {
      if (route.hostId === hostId && shouldRevoke(route.userId)) uiRoutes.delete(key);
    }
    for (const [key, ticket] of tickets) {
      if (ticket.hostId === hostId && shouldRevoke(ticket.userId)) tickets.delete(key);
    }
  };
  const connected = (id: string) => {
    const tunnel = tunnels.get(id);
    if (!tunnel?.online) throw offline();
    return tunnel;
  };
  const visibleMembers = (host: Host, includeEmails: boolean, selfUserId?: string): HostMember[] =>
    (host.members ?? []).map(member => ({
      userId: member.userId,
      displayName: member.displayName,
      email: includeEmails || member.userId === selfUserId ? member.email : "",
      role: "collaborator",
      addedAt: member.addedAt,
    }));
  const summary = (host: Host, viewerUserId?: string): HostSummary => {
    const tunnel = tunnels.get(host.id);
    const owner = store.snapshot.users.find(u => u.id === host.ownerId);
    const isOwner = !viewerUserId || host.ownerId === viewerUserId;
    return {
      id: host.id, name: host.name, platform: host.platform, version: host.version,
      pairedAt: host.pairedAt, lastSeen: tunnel?.lastSeen ?? host.lastSeen, agents: host.agents,
      online: tunnel?.online ?? false,
      ownerId: host.ownerId,
      ownerName: owner?.displayName || owner?.email || "",
      ...(viewerUserId ? { accessRole: (isOwner ? "owner" : "collaborator") as HostAccessRole } : {}),
      multiUser: Boolean(host.multiUser),
      members: visibleMembers(host, isOwner, viewerUserId),
    };
  };
  const accessInfoFor = (host: Host, viewer: "owner" | "collaborator" | "host", viewerUserId?: string): HostAccessInfo => {
    const owner = store.snapshot.users.find(u => u.id === host.ownerId);
    const includeEmails = viewer !== "collaborator";
    return {
      hostId: host.id,
      hostName: host.name,
      ownerId: host.ownerId,
      ownerName: owner?.displayName || owner?.email || "",
      ...(includeEmails && owner?.email ? { ownerEmail: owner.email } : {}),
      multiUser: Boolean(host.multiUser),
      members: visibleMembers(host, includeEmails, viewerUserId),
      ...(viewer !== "host" ? { accessRole: viewer } : {}),
    };
  };
  const issueConnectCode = (host: Host, createdBy: string): HostConnectCode => {
    const expiresAt = expires(HOST_CONNECT_TTL_MS);
    const code = store.update(data => {
      data.hostConnectCodes = data.hostConnectCodes.filter(row => !row.revoked && isLive(row.expiresAt) && row.hostId !== host.id);
      let candidate: string;
      do { candidate = newCode(); } while (data.hostConnectCodes.some(row => row.codeHash === digest(candidate)));
      data.hostConnectCodes.push({
        codeHash: digest(candidate),
        hostId: host.id,
        createdBy,
        createdAt: nowIso(),
        expiresAt,
        revoked: false,
      });
      return candidate;
    });
    const connectUrl = `${origin!.origin}/connect?code=${encodeURIComponent(code)}`;
    const deepLink = `osnova-deck://connect?relay=${encodeURIComponent(origin!.origin)}&code=${encodeURIComponent(code)}&host=${encodeURIComponent(host.id)}`;
    return {
      hostId: host.id,
      hostName: host.name,
      code,
      expiresAt,
      multiUser: Boolean(host.multiUser),
      connectUrl,
      deepLink,
    };
  };
  const taskFor = (id: string, userId: string) => {
    const task = tasks.get(decodeURIComponent(id));
    if (!task) throw notFound();
    const { role } = access(userId, task.hostId);
    if (role === "collaborator" && task.createdBy !== userId) throw notFound();
    return task;
  };
  const command = (hostId: string, cmd: string, payload: unknown) => {
    const tunnel = connected(hostId);
    log(`Host ${hostId} command ${cmd}`);
    return tunnel.command(cmd, payload);
  };
  // Relay-signed command envelope (§16.1): Ed25519 over the canonical envelope body with payloadSha256/TTL/nonce.
  const signTunnelCommand = (cmd: string, payload: unknown, id: string): Record<string, unknown> => {
    const now = Date.now();
    const roomId = payload && typeof payload === "object" && typeof (payload as { roomId?: unknown }).roomId === "string" ? String((payload as { roomId: string }).roomId) : "";
    const body = {
      commandId: id, roomId, actor: { kind: "service", id: "relay", role: "service", scopes: ["delegate_execution", "delegate_review"] },
      issuedAt: now, expiresAt: now + 60_000, nonce: randomBytes(16).toString("hex"), consentEpoch: 0,
      payloadSha256: sha256Hex(canonicalJson(payload ?? null)), relayKeyId: relayRing.current.keyId,
    };
    return { ...body, signature: signRelayPayload(relayRing.current, body) };
  };
  // Durable lifecycle mirror: keep `leader-runs.json` (stable runId/opIds) in sync with
  // the leader engine's active runs, and renew each active lease at TTL/3 (design §19.3/§21.4).
  const LIFECYCLE_LEASE_TTL_MS = 60_000;
  const mirrorLeaderRuns = (runs: StoredLeaderRun[]): void => {
    const active = new Set<string>();
    for (const run of runs) {
      if (!run || typeof run.roomId !== "string" || typeof run.parentTaskId !== "string") continue;
      active.add(RelayLifecycle.runKey(run.roomId, run.parentTaskId));
      const existing = lifecycle.getRun(run.roomId, run.parentTaskId);
      const runId = existing?.runId ?? randomId("run");
      const usedOpIds = existing?.usedOpIds ?? { create: {}, start: {}, submit: {}, review: {} };
      const children: Record<string, import("./lifecycle.ts").ChildRunRecord> = {};
      for (const sub of run.subtasks ?? []) {
        const subId = sub?.roomTaskId ?? sub?.relayTaskId;
        if (!subId) continue;
        children[subId] = existing?.children?.[subId] ?? { runId, finishReceipt: null, artifactRefs: [] };
      }
      const firstSub = run.subtasks?.[0];
      lifecycle.upsertRun({
        roomId: run.roomId,
        parentTaskId: run.parentTaskId,
        runId,
        leaderId: run.leaderId,
        phase: run.finalized ? "finalized" : "executing",
        ...(firstSub?.plan?.hostId ? { hostId: firstSub.plan.hostId } : {}),
        ...(firstSub?.relayTaskId ? { relayTaskId: firstSub.relayTaskId } : {}),
        children,
        usedOpIds,
        ...(run.requestedBy ? { requestedBy: run.requestedBy } : {}),
        updatedAt: nowIso(),
      });
    }
    for (const run of lifecycle.listRuns()) {
      if (!active.has(RelayLifecycle.runKey(run.roomId, run.parentTaskId))) {
        lifecycle.stopWatchdog(RelayLifecycle.runKey(run.roomId, run.parentTaskId));
        lifecycle.removeRun(run.roomId, run.parentTaskId);
      }
    }
  };
  const syncLeaderWatchdogs = (): void => {
    const active = new Set<string>();
    for (const run of lifecycle.listRuns()) {
      if (run.phase === "finalized") continue;
      const id = RelayLifecycle.runKey(run.roomId, run.parentTaskId);
      active.add(id);
      if (lifecycle.hasWatchdog(id)) continue;
      lifecycle.startWatchdog(id, LIFECYCLE_LEASE_TTL_MS, () => {
        const room = store.snapshot.rooms.find(r => r.id === run.roomId);
        const roomHost = room && store.snapshot.hosts.find(h => h.id === room.hostId);
        if (!roomHost || !tunnels.get(roomHost.id)?.online) return;
        void command(roomHost.id, "rooms.tasks.heartbeat", { roomId: run.roomId, taskId: run.parentTaskId }).catch(() => undefined);
      });
    }
    for (const id of lifecycle.listWatchdogIds()) {
      if (!active.has(id)) lifecycle.stopWatchdog(id);
    }
  };
  const leader = new LeaderEngine({
    room: roomId => store.snapshot.rooms.find(room => room.id === roomId),
    hosts: () => store.snapshot.hosts.map(host => ({
      id: host.id,
      name: host.name,
      ownerId: host.ownerId,
      online: Boolean(tunnels.get(host.id)?.online),
      agents: host.agents,
    })),
    roomCommand: (roomId, cmd, payload) => {
      const room = store.snapshot.rooms.find(row => row.id === roomId);
      if (!room) throw new ApiError(404, "not-found", "Комната не найдена");
      const roomHost = store.snapshot.hosts.find(row => row.id === room.hostId);
      if (!roomHost) throw new ApiError(403, "forbidden", "Компьютер комнаты недоступен");
      return command(room.hostId, cmd, { ...payload, roomId });
    },
    createTask: async (hostId, agentId, prompt, cwd, model) => {
      const host = store.snapshot.hosts.find(row => row.id === hostId);
      if (!host) throw agentError("Компьютер исполнителя не найден");
      return tasks.create(hostId, agentId, connected(hostId), prompt, cwd, model);
    },
    cancelTask: async (hostId, taskId) => {
      const task = tasks.get(taskId);
      if (!task || task.status !== "running") return;
      try { await command(hostId, "task.cancel", { taskId }); } catch { /* host offline or already done */ }
    },
    onRoomEvent: (roomId, type, detail) => broadcastRoom(roomId, type, detail),
    taskStatus: (_hostId, taskId) => tasks.get(taskId)?.status,
    taskOutput: (hostId, taskId) => tasks.output(hostId, taskId),
    loadRuns: () => store.snapshot.leaderRuns,
    saveRuns: runs => {
      try {
        store.update(data => { data.leaderRuns = runs as StoredLeaderRun[]; });
      } catch (error) {
        log(`Leader state persist failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
      try {
        mirrorLeaderRuns(runs as StoredLeaderRun[]);
        syncLeaderWatchdogs();
      } catch (error) {
        log(`Leader lifecycle mirror failed: ${error instanceof Error ? error.message : String(error)}`, true);
      }
    },
    notifyHostOwner: input => {
      const host = store.snapshot.hosts.find(row => row.id === input.hostId);
      if (host && host.ownerId !== input.ownerId) return;
      const room = store.snapshot.rooms.find(row => row.id === input.roomId);
      const actor = store.snapshot.users.find(user => user.id === input.requestedBy);
      const who = actor?.displayName || actor?.email || "Участник комнаты";
      notifier.notify({
        hostName: host?.name ?? input.hostName ?? input.hostId,
        kind: "task",
        title: `Запущена задача в комнате «${room?.name ?? input.roomId}»`,
        body: `${who} запустил задачу «${input.subtaskTitle || input.taskTitle}» на вашем компьютере`,
      });
    },
    retryBaseDelayMs: options.leaderRetryBaseDelayMs,
    log: (message, error) => log(message, error),
  });
  tasks.onFinished = (hostId, taskId, status) => {
    void leader.onTaskFinished(hostId, taskId, status)
      .catch(error => log(`Leader task finished hook failed: ${error instanceof Error ? error.message : String(error)}`, true));
  };
  const sameOrigin = (req: IncomingMessage) => {
    if (req.headers.origin !== origin!.origin) throw new ApiError(403, "forbidden", "Origin does not match the relay");
  };
  const uiSession = (req: IncomingMessage) => auth.authenticate(cookie(req, SESSION_COOKIE), "cookie");

  function updateAgents(hostId: string, value: unknown) {
    const agentList = agents(value);
    store.update(data => {
      const host = data.hosts.find(row => row.id === hostId);
      if (host) {
        host.agents = agentList;
        host.lastSeen = nowIso();
      }
    });
  }

  function hostEvent(hostId: string, frame: EventFrame) {
    const payload = asObject(frame.payload);
    const hostName = store.snapshot.hosts.find(row => row.id === hostId)?.name ?? hostId;
    switch (frame.topic) {
      case "agents.changed":
        if (Array.isArray(payload.agents) || Array.isArray(frame.payload)) {
          updateAgents(hostId, payload.agents ?? frame.payload);
        } else {
          void command(hostId, "agents.list", {}).then(result => {
            updateAgents(hostId, asObject(result).agents);
          }).catch(() => log(`Host ${hostId} agent refresh failed`, true));
        }
        break;
      case "task.output":
      case "task.status":
      case "task.finished": {
        const terminalStatus = tasks.event(hostId, frame.topic, payload);
        if (terminalStatus === "done" || terminalStatus === "error") {
          notifier.notify({
            hostName,
            kind: terminalStatus === "error" ? "error" : "done",
            title: terminalStatus === "error" ? "Задача завершилась с ошибкой" : "Задача завершена",
          });
        }
        break;
      }
      case "agent.notification": {
        const kind = payload.kind === "error" || payload.kind === "permission" ? payload.kind : "done";
        const title = typeof payload.title === "string" && payload.title ? payload.title : "Событие агента";
        const body = typeof payload.body === "string" ? payload.body : undefined;
        notifier.notify({ hostName, kind, title, body });
        break;
      }
      case "permission.pending":
        log(`Host ${hostId} reported a pending permission`);
        notifier.notify({ hostName, kind: "permission", title: "Требуется разрешение", body: typeof payload.title === "string" ? payload.title : undefined });
        break;
      case "host.error":
        log(`Host ${hostId} reported an error`, true);
        notifier.notify({ hostName, kind: "error", title: "Ошибка хоста", body: typeof payload.message === "string" ? payload.message : undefined });
        break;
    }
  }

  async function uiRequest(req: IncomingMessage, res: ServerResponse, path: RegExpExecArray, search: string) {
    const { user, sessionId } = uiSession(req);
    const { host } = access(user.id, path[1]);
    const hostId = host.id;
    const mount = uiMountFor(hostId);
    const suffix = path[2];
    const tunnel = connected(hostId);
    const secure = origin!.protocol === "https:";
    if (!suffix && req.method === "GET") {
      res.setHeader("Location", mount + search);
      return json(res, 303);
    }
    if (suffix === "/enter" && req.method === "GET") {
      const id = digest(new URLSearchParams(search).get("ticket") ?? "");
      const ticket = tickets.get(id);
      if (!ticket || ticket.userId !== user.id || ticket.hostId !== hostId || !isLive(ticket.expiresAt) ||
          ticket.tunnel !== tunnel) throw notFound();
      tickets.delete(id);
      const headers = { host: origin!.host, "x-osnova-deck-port": String(ticket.port) };
      return proxyHttp({ tunnel, req, res, path: ticket.launchPath, headers, mount, secure, exchange: () => {
        uiRoutes.set(mountKey(sessionId, hostId), { tunnel, port: ticket.port, agentId: ticket.agentId, userId: user.id, hostId });
      } });
    }
    if (MUTATING.has(req.method ?? "")) sameOrigin(req);
    const route = uiRoutes.get(mountKey(sessionId, hostId));
    if (!route || route.tunnel !== tunnel || !suffix) throw notFound();
    return proxyHttp({ tunnel, req, res, path: suffix + search,
      headers: proxyHeaders(req, origin!.host, route.port), mount, secure });
  }

  async function claim(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    const code = field(body, "code", 32).trim().toUpperCase();
    const meta = asObject(body.host);
    const hostToken = randomBytes(32).toString("hex");
    const hostName = field(meta, "name", 256).trim();
    const hostPlatform = field(meta, "platform", 256);
    const keyId = typeof body.keyId === "string" && body.keyId.trim() ? body.keyId.trim() : typeof meta.keyId === "string" ? meta.keyId : undefined;
    const hostPublicKey = typeof body.hostPublicKey === "string" && body.hostPublicKey.trim() ? body.hostPublicKey.trim() : typeof meta.hostPublicKey === "string" ? meta.hostPublicKey : undefined;
    const proof = typeof body.proof === "string" ? body.proof : undefined;
    const nonce = typeof body.nonce === "string" ? body.nonce : undefined;
    let certificate: ReturnType<typeof createHostCertificate> | undefined;
    if (keyId || hostPublicKey || proof) {
      if (!keyId || !hostPublicKey || !proof || !nonce) throw new ApiError(400, "bad-request", "PoP requires keyId, hostPublicKey, proof and nonce");
      const ok = verifyHostProof(hostPublicKey, proof, { codeHash: digest(code), hostPublicKey, keyId, nonce, hostName, platform: hostPlatform });
      if (!ok) throw new ApiError(403, "invalid-proof", "Host proof-of-possession verification failed");
    }
    const hostInfo = {
      id: randomId("h"), name: hostName, platform: hostPlatform,
      version: field(meta, "version", 128), agents: agents(meta.agents), hostTokenHash: digest(hostToken),
      pairedAt: nowIso(), lastSeen: null, multiUser: false, members: [] as HostMember[],
      ...(keyId ? { keyId } : {}), ...(hostPublicKey ? { publicKey: hostPublicKey } : {}),
    };
    if (keyId && hostPublicKey) certificate = createHostCertificate(relayRing.current, { hostId: hostInfo.id, keyId, hostPublicKey });
    const owner = store.update(data => {
      const pairing = data.pairingCodes.find(row => equal(row.code, digest(code)) && !row.used && isLive(row.expiresAt));
      if (!pairing) throw notFound();
      pairing.used = true;
      data.hosts.push({ ...hostInfo, ownerId: pairing.ownerId });
      return data.users.find(row => row.id === pairing.ownerId)!;
    });
    json(res, 200, { hostId: hostInfo.id, hostToken, publicUrl: origin!.origin,
      owner: { id: owner.id, displayName: owner.displayName },
      relayKeyId: relayRing.current.keyId, relayPublicKey: relayRing.current.publicKey,
      ...(certificate ? { hostCertificate: certificate } : {}) });
  }

  async function startHostPairingSession(req: IncomingMessage, res: ServerResponse) {
    const body = await readBody(req);
    const meta = asObject(body.host);
    const name = field(meta, "name", 256).trim();
    if (!name) throw badRequest("Invalid host name");
    const hostMeta = {
      name,
      platform: field(meta, "platform", 256),
      version: field(meta, "version", 128),
      agents: agents(meta.agents),
    };
    for (const [id, sess] of hostPairingSessions) {
      if (!isLive(sess.expiresAt)) hostPairingSessions.delete(id);
    }
    if (hostPairingSessions.size >= MAX_HOST_PAIRING_SESSIONS) {
      const oldestKey = hostPairingSessions.keys().next().value;
      if (oldestKey) hostPairingSessions.delete(oldestKey);
    }
    const sessionId = randomId("hps");
    const pollSecret = randomBytes(32).toString("hex");
    let code: string;
    do {
      code = newCode();
    } while ([...hostPairingSessions.values()].some(row => row.codeHash === digest(code)));
    const expiresAt = expires(HOST_CONNECT_TTL_MS);
    hostPairingSessions.set(sessionId, {
      sessionId,
      codeHash: digest(code),
      pollSecretHash: digest(pollSecret),
      hostMeta,
      expiresAt,
      status: "pending",
    });
    const connectUrl = `${origin!.origin}/connect?pair=${encodeURIComponent(code)}`;
    const deepLink = `osnova-deck://connect?relay=${encodeURIComponent(origin!.origin)}&pair=${encodeURIComponent(code)}`;
    json(res, 201, { sessionId, code, pollSecret, expiresAt, connectUrl, deepLink });
  }

  async function pollHostPairingSession(req: IncomingMessage, res: ServerResponse, sessionId: string) {
    const body = await readBody(req);
    const pollSecret = field(body, "pollSecret", 256).trim();
    const session = hostPairingSessions.get(sessionId);
    if (!session || !equal(session.pollSecretHash, digest(pollSecret))) throw notFound();
    if (!isLive(session.expiresAt)) {
      hostPairingSessions.delete(sessionId);
      return json(res, 200, { status: "expired" });
    }
    if (session.status === "approved" && session.approved) {
      const payload = session.approved;
      hostPairingSessions.delete(sessionId);
      return json(res, 200, { status: "approved", ...payload });
    }
    return json(res, 200, { status: "pending" });
  }

  async function approveHostPairingSession(req: IncomingMessage, res: ServerResponse, user: User) {
    const body = await readBody(req);
    const code = field(body, "code", 32).trim().toUpperCase();
    const codeHash = digest(code);
    let session: HostPairingSession | undefined;
    for (const candidate of hostPairingSessions.values()) {
      if (candidate.status === "pending" && isLive(candidate.expiresAt) && equal(candidate.codeHash, codeHash)) {
        session = candidate;
        break;
      }
    }
    if (!session) throw new ApiError(404, "invalid-code", "Код привязки не найден или истёк");
    const hostToken = randomBytes(32).toString("hex");
    const hostRecord: Host = {
      id: randomId("h"),
      ownerId: user.id,
      name: session.hostMeta.name,
      platform: session.hostMeta.platform,
      version: session.hostMeta.version,
      agents: session.hostMeta.agents,
      hostTokenHash: digest(hostToken),
      pairedAt: nowIso(),
      lastSeen: null,
      multiUser: body.multiUser === true,
      members: [],
    };
    store.update(data => {
      data.hosts.push(hostRecord);
    });
    session.status = "approved";
    session.approved = {
      hostId: hostRecord.id,
      hostToken,
      publicUrl: origin!.origin,
      owner: { id: user.id, displayName: user.displayName },
    };
    return json(res, 200, { host: summary(hostRecord, user.id) });
  }

  async function bootstrap(req: IncomingMessage, res: ServerResponse, host: Host, actingUserId: string) {
    const agentId = field(await readBody(req), "agentId", 256);
    const tunnel = connected(host.id);
    const result = asObject(await command(host.id, "ui.bootstrap", { agentId }));
    const { port, tokenUrl, publicPath } = result;
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535 ||
        typeof tokenUrl !== "string") throw agentError("Host returned invalid Web UI bootstrap data");
    let launch: URL;
    try {
      launch = new URL(tokenUrl, origin);
      if (!["http:", "https:"].includes(launch.protocol)) throw new Error();
    } catch {
      throw agentError("Host returned an invalid Web UI launch URL");
    }
    const mount = uiMountFor(host.id);
    const prefix = launch.pathname.startsWith(mount) ? mount
      : typeof publicPath === "string" && publicPath.startsWith("/") && publicPath.endsWith("/") &&
        launch.pathname.startsWith(publicPath) ? publicPath : "/";
    const ticket = randomId("tk", 24);
    const expiresAt = expires(60_000);
    tickets.set(digest(ticket), {
      userId: actingUserId, hostId: host.id, agentId, port, tunnel, expiresAt,
      launchPath: "/" + launch.pathname.slice(prefix.length) + launch.search,
    });
    json(res, 200, { enterPath: mount + "enter?ticket=" + ticket, expiresAt });
  }

  async function hostSelfRequest(req: IncomingMessage, res: ServerResponse, host: Host, pathname: string) {
    const method = req.method;
    if (pathname === "/v1/host/access") {
      if (method === "GET") return json(res, 200, { access: accessInfoFor(host, "host") });
      if (method === "PATCH") {
        const body = await readBody(req);
        if (typeof body.multiUser !== "boolean") throw badRequest("multiUser must be a boolean");
        const nextMultiUser = body.multiUser;
        const updated = store.update(data => {
          const row = data.hosts.find(item => item.id === host.id);
          if (!row) throw notFound();
          row.multiUser = nextMultiUser;
          return row;
        });
        if (!nextMultiUser) revokeHostSessions(host.id, uid => uid !== host.ownerId);
        return json(res, 200, { access: accessInfoFor(updated, "host") });
      }
    }
    if (pathname === "/v1/host/connect-code" && method === "POST") {
      limits.check(`host-connect-code:${host.id}`, 20, 60_000);
      return json(res, 201, issueConnectCode(host, "host"));
    }
    const memberDel = /^\/v1\/host\/access\/members\/([^/]+)$/.exec(pathname);
    if (memberDel && method === "DELETE") {
      const targetUserId = decodeURIComponent(memberDel[1]);
      const updated = store.update(data => {
        const row = data.hosts.find(item => item.id === host.id);
        if (!row) throw notFound();
        row.members = (row.members ?? []).filter(member => member.userId !== targetUserId);
        return row;
      });
      revokeHostSessions(host.id, uid => uid === targetUserId);
      return json(res, 200, { access: accessInfoFor(updated, "host") });
    }
    throw notFound();
  }

  /** host→relay `POST /v1/hosts/me/bindings` (HostSignedBindingsSync with revision anti-replay, design §18.4/§19.5). */
  async function hostBindingsSync(req: IncomingMessage, res: ServerResponse, host: Host) {
    const body = asObject(await readBody(req));
    if (body?.schemaVersion !== 1 || body.kind !== "bindings.sync") throw badRequest("Invalid bindings sync payload");
    const payload = asObject(body.payload);
    const roomId = typeof payload.roomId === "string" && payload.roomId ? payload.roomId : undefined;
    if (!roomId) throw badRequest("Missing roomId");
    const revision = typeof body.revision === "number" && Number.isSafeInteger(body.revision) && body.revision > 0
      ? body.revision
      : (typeof payload.revision === "number" && Number.isSafeInteger(payload.revision) && payload.revision > 0 ? payload.revision : 0);
    if (revision <= 0) throw badRequest("Invalid revision");
    const accessValue = payload.access;
    if (accessValue !== "readwrite" && accessValue !== "readonly" && accessValue !== "none") throw badRequest("Invalid access");
    // Anti-replay: monotonic revision per (hostId, roomId). Reject stale/replayed revisions (design §18.4).
    const lastRevision = host.bindings?.[roomId]?.lastRevision ?? 0;
    if (revision <= lastRevision) throw new ApiError(409, "stale-binding", "Устаревший или повторный revision привязки");
    const state: HostBindingState = {
      roomId,
      lastRevision: revision,
      access: accessValue,
      canRunTests: payload.canRunTests === true,
      gitCommit: typeof payload.gitCommit === "string" ? payload.gitCommit : "",
      dirtyDigest: typeof payload.dirtyDigest === "string" ? payload.dirtyDigest : "",
      bindingFingerprint: typeof payload.bindingFingerprint === "string" ? payload.bindingFingerprint : "",
      ...(payload.removed === true ? { removed: true } : {}),
      updatedAt: nowIso(),
    };
    store.update(data => {
      const row = data.hosts.find(item => item.id === host.id);
      if (!row) throw notFound();
      row.bindings ??= {};
      row.bindings[roomId] = state;
    });
    // removed/access:none terminate the host's participation immediately until a greater revision (design §18.4).
    broadcastRoom(roomId, "binding.updated", { hostId: host.id, roomId, access: accessValue, revision });
    return json(res, 200, { ok: true, hostId: host.id, roomId, revision, access: accessValue });
  }

  async function hostRequest(
    req: IncomingMessage, res: ServerResponse, actingUser: User, host: Host, role: HostAccessRole, suffix: string | undefined, search = "",
  ) {
    const method = req.method;
    const requireOwner = () => {
      if (role !== "owner") throw new ApiError(403, "forbidden", "Только владелец компьютера может выполнить это действие");
    };
    if (!suffix) {
      if (method === "GET") return json(res, 200, { host: summary(host, actingUser.id) });
      if (method === "PATCH") {
        requireOwner();
        const body = await readBody(req);
        const hasName = body.name !== undefined;
        const hasMultiUser = body.multiUser !== undefined;
        if (!hasName && !hasMultiUser) throw badRequest("Укажите name или multiUser");
        const nextName = hasName ? field(body, "name", 256).trim() : undefined;
        if (hasName && !nextName) throw badRequest("Имя компьютера не может быть пустым");
        if (hasMultiUser && typeof body.multiUser !== "boolean") throw badRequest("multiUser must be a boolean");
        const updated = store.update(data => {
          const row = data.hosts.find(item => item.id === host.id);
          if (!row) throw notFound();
          if (nextName !== undefined) row.name = nextName;
          if (hasMultiUser) row.multiUser = body.multiUser as boolean;
          return row;
        });
        if (hasMultiUser && body.multiUser === false) revokeHostSessions(host.id, uid => uid !== host.ownerId);
        return json(res, 200, { host: summary(updated, actingUser.id) });
      }
      if (method === "DELETE") {
        requireOwner();
        leader.purgeHost(host.id);
        store.update(data => {
          data.hosts = data.hosts.filter(row => row.id !== host.id);
          data.hostConnectCodes = data.hostConnectCodes.filter(row => row.hostId !== host.id);
          data.tasks = data.tasks.filter(row => row.hostId !== host.id);
          for (const room of data.rooms) {
            pruneHostFromRoom(room, host.id);
          }
        });
        revokeHostSessions(host.id, () => true);
        tunnels.get(host.id)?.ws.terminate();
        tasks.prune();
        return json(res, 204);
      }
    }
    if (suffix === "access") {
      if (method === "GET") return json(res, 200, { access: accessInfoFor(host, role, actingUser.id) });
      if (method === "PATCH") {
        requireOwner();
        const body = await readBody(req);
        if (typeof body.multiUser !== "boolean") throw badRequest("multiUser must be a boolean");
        const nextMultiUser = body.multiUser;
        const updated = store.update(data => {
          const row = data.hosts.find(item => item.id === host.id);
          if (!row) throw notFound();
          row.multiUser = nextMultiUser;
          return row;
        });
        if (!nextMultiUser) revokeHostSessions(host.id, uid => uid !== host.ownerId);
        return json(res, 200, { access: accessInfoFor(updated, "owner", actingUser.id), host: summary(updated, actingUser.id) });
      }
    }
    if (suffix === "access/members" && method === "POST") {
      requireOwner();
      const body = await readBody(req);
      const rawTarget = field(body, "userId", 256).trim();
      const normalized = rawTarget.toLowerCase();
      const targetUser = store.snapshot.users.find(u => u.id === rawTarget)
        ?? store.snapshot.users.find(u => u.email.toLowerCase() === normalized);
      if (!targetUser) throw new ApiError(404, "not-found", "Пользователь с таким email или ID не найден");
      if (targetUser.id === host.ownerId) throw badRequest("Владелец компьютера уже имеет полный доступ");
      const updated = store.update(data => {
        const row = data.hosts.find(item => item.id === host.id);
        if (!row) throw notFound();
        row.members ??= [];
        if (!row.members.some(member => member.userId === targetUser.id)) {
          row.members.push({
            userId: targetUser.id,
            email: targetUser.email,
            displayName: targetUser.displayName,
            role: "collaborator",
            addedAt: nowIso(),
          });
        }
        if (body.enableMultiUser !== false) row.multiUser = true;
        return row;
      });
      return json(res, 200, { access: accessInfoFor(updated, "owner", actingUser.id), host: summary(updated, actingUser.id) });
    }
    const accessMemberMatch = /^access\/members\/([^/]+)$/.exec(suffix ?? "");
    if (accessMemberMatch && method === "DELETE") {
      const targetUserId = decodeURIComponent(accessMemberMatch[1]);
      const isSelf = targetUserId === actingUser.id || targetUserId === "me";
      if (role !== "owner" && !isSelf) {
        throw new ApiError(403, "forbidden", "Только владелец компьютера может отключать других пользователей");
      }
      const resolvedTargetId = targetUserId === "me" ? actingUser.id : targetUserId;
      if (resolvedTargetId === host.ownerId) throw badRequest("Нельзя удалить владельца компьютера");
      const updated = store.update(data => {
        const row = data.hosts.find(item => item.id === host.id);
        if (!row) throw notFound();
        row.members = (row.members ?? []).filter(member => member.userId !== resolvedTargetId);
        return row;
      });
      revokeHostSessions(host.id, uid => uid === resolvedTargetId);
      if (role !== "owner") return json(res, 204);
      return json(res, 200, { access: accessInfoFor(updated, "owner", actingUser.id), host: summary(updated, actingUser.id) });
    }
    if (suffix === "connect-code" && method === "POST") {
      requireOwner();
      limits.check(`connect-code:${actingUser.id}`, 20, 60_000);
      return json(res, 201, issueConnectCode(host, actingUser.id));
    }
    if (suffix === "ui/bootstrap" && method === "POST") return bootstrap(req, res, host, actingUser.id);
    if (suffix === "rescan" && method === "POST") {
      const result = await command(host.id, "agents.rescan", {});
      if (Array.isArray(asObject(result).agents)) updateAgents(host.id, asObject(result).agents);
      return json(res, 200, result);
    }
    if (suffix === "workspaces") {
      if (method === "GET") return json(res, 200, await command(host.id, "workspaces.list", {}));
      if (method === "PATCH") {
        requireOwner();
        return json(res, 200, await command(host.id, "workspaces.update", await readBody(req)));
      }
    }
    if (suffix === "workspaces/browse" && method === "POST") {
      const body = await readBody(req);
      return json(res, 200, await command(host.id, "workspaces.browse", {
        ...body,
        ...(role !== "owner" ? { restrictToAllowed: true } : {}),
      }));
    }
    if (suffix === "logs" && method === "GET") {
      requireOwner();
      const rawLines = Number(new URLSearchParams(search).get("lines") || 200);
      const lines = Number.isFinite(rawLines) ? Math.max(10, Math.min(1000, Math.trunc(rawLines))) : 200;
      return json(res, 200, await command(host.id, "host.logs", { lines }));
    }
    if (suffix === "git" && method === "POST") {
      const body = await readBody(req);
      return json(res, 200, await command(host.id, "git.summary", { cwd: field(body, "cwd") }));
    }
    if (suffix === "agents") {
      if (method === "GET") {
        const result = await command(host.id, "agents.list", {});
        if (Array.isArray(asObject(result).agents)) updateAgents(host.id, asObject(result).agents);
        return json(res, 200, result);
      }
      if (method === "POST") {
        requireOwner();
        const body = await readBody(req);
        field(body, "name", 256);
        field(body, "command");
        if (body.kind !== "acp" && body.kind !== "exec") throw badRequest("Invalid agent kind");
        return json(res, 201, await command(host.id, "agents.add", body));
      }
    }
    const match = /^agents\/([^/]+)(?:\/(start|stop|tasks))?$/.exec(suffix ?? "");
    if (match) {
      const agentId = decodeURIComponent(match[1]);
      switch (match[2]) {
        case "tasks":
          if (method === "POST") {
            const body = await readBody(req);
            const { prompt } = body;
            if (typeof prompt !== "string") throw badRequest("Invalid prompt");
            const cwd = body.cwd === undefined ? undefined : field(body, "cwd");
            log(`Host ${host.id} command task.create`);
            return json(res, 201, await tasks.create(host.id, agentId, connected(host.id), prompt, cwd, undefined, actingUser.id));
          }
          break;
        case "start":
          if (method === "POST") return json(res, 202, await command(host.id, "agent.start", { agentId }));
          break;
        case "stop":
          if (method === "POST") {
            requireOwner();
            return json(res, 202, await command(host.id, "agent.stop", { agentId }));
          }
          break;
        default:
          if (method === "PATCH") {
            requireOwner();
            const patch = await readBody(req);
            return json(res, 200, await command(host.id, "agents.update", { agentId, patch }));
          }
          if (method === "DELETE") {
            requireOwner();
            await command(host.id, "agents.remove", { agentId });
            return json(res, 204);
          }
      }
    }
    throw notFound();
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname, search } = parseTarget(req);
    const method = req.method;
    const uiPath = UI_PATH.exec(pathname);
    if (uiPath) return uiRequest(req, res, uiPath, search);
    if (pathname === "/v1/healthz" && method === "GET") {
      return json(res, 200, { ok: true, name: "osnova-deck-relay", version: VERSION, appVersion: APP_VERSION, time: nowIso() });
    }
    if ((pathname === "/" || pathname === "/app" || pathname === "/connect") && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'self'");
      res.end(WEB_CLIENT_HTML);
      return;
    }
    if (pathname === "/app.js" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.end(WEB_CLIENT_JS);
      return;
    }
    if (pathname === "/manifest.webmanifest" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
      res.end(PWA_MANIFEST);
      return;
    }
    if (pathname === "/icon.svg" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("Content-Type", "image/svg+xml; charset=utf-8");
      res.end(PWA_ICON_SVG);
      return;
    }
    if (pathname === "/sw.js" && method === "GET") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/javascript; charset=utf-8");
      res.end(PWA_SW);
      return;
    }
    const downloadDir = options.downloadDir ?? (options.apkPath ? dirname(options.apkPath) : undefined);
    const requireDownloadAuth = () => {
      if (options.allowPublicApk) return;
      const token = bearer(req);
      if (token) auth.authenticate(token, "access");
      else auth.authenticate(cookie(req, SESSION_COOKIE), "cookie");
    };
    const serveDownload = async (
      filePath: string | undefined,
      contentType: string,
      attachmentName?: string,
      requireAuth = false,
    ) => {
      if (!filePath || !existsSync(filePath)) throw notFound();
      if (requireAuth) requireDownloadAuth();
      const info = await stat(filePath);
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", contentType);
      if (attachmentName) res.setHeader("Content-Disposition", `attachment; filename="${attachmentName}"`);
      res.setHeader("Content-Length", String(info.size));
      if (method === "HEAD") {
        res.end();
        return;
      }
      const stream = createReadStream(filePath);
      stream.on("error", () => res.destroy());
      res.once("close", () => stream.destroy());
      stream.pipe(res);
    };
    if (pathname === "/download/osnova-deck.apk" && (method === "GET" || method === "HEAD")) {
      return serveDownload(options.apkPath, "application/vnd.android.package-archive", "osnova-deck.apk", true);
    }
    if (pathname === "/download/install-windows.ps1" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "install-windows.ps1") : undefined, "text/plain; charset=utf-8", "install-windows.ps1");
    }
    if (pathname === "/download/osnova-deck-host-windows.zip" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "osnova-deck-host-windows.zip") : undefined, "application/zip", "osnova-deck-host-windows.zip");
    }
    if (pathname === "/download/install-linux.sh" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "install-linux.sh") : undefined, "text/x-shellscript; charset=utf-8", "install-linux.sh");
    }
    if (pathname === "/download/osnova-deck-host-linux.tar.gz" && (method === "GET" || method === "HEAD")) {
      return serveDownload(downloadDir ? join(downloadDir, "osnova-deck-host-linux.tar.gz") : undefined, "application/gzip", "osnova-deck-host-linux.tar.gz");
    }
    if (pathname === "/download/version.json" && (method === "GET" || method === "HEAD")) {
      const manifestPath = downloadDir ? join(downloadDir, "version.json") : undefined;
      let payloadText: string;
      if (manifestPath && existsSync(manifestPath)) {
        payloadText = await readFile(manifestPath, "utf8");
      } else {
        const apkStat = options.apkPath && existsSync(options.apkPath) ? await stat(options.apkPath).catch(() => undefined) : undefined;
        let apkSha256: string | null = null;
        if (apkStat && options.apkPath) {
          if (apkHashCache && apkHashCache.path === options.apkPath &&
              apkHashCache.mtimeMs === apkStat.mtimeMs && apkHashCache.size === apkStat.size) {
            apkSha256 = apkHashCache.sha256;
          } else {
            apkSha256 = await sha256File(options.apkPath).catch(() => null);
            if (apkSha256) {
              apkHashCache = { path: options.apkPath, mtimeMs: apkStat.mtimeMs, size: apkStat.size, sha256: apkSha256 };
            }
          }
        }
        payloadText = JSON.stringify({
          appVersion: APP_VERSION,
          versionCode: APP_VERSION_CODE,
          tag: `v${APP_VERSION}`,
          githubRepo: GITHUB_REPO,
          apkUrl: `${origin!.origin}/download/osnova-deck.apk`,
          apkSize: apkStat?.size ?? null,
          apkSha256,
          windowsInstallerUrl: `${origin!.origin}/download/install-windows.ps1`,
          windowsBundleUrl: `${origin!.origin}/download/osnova-deck-host-windows.zip`,
          linuxInstallerUrl: `${origin!.origin}/download/install-linux.sh`,
          linuxBundleUrl: `${origin!.origin}/download/osnova-deck-host-linux.tar.gz`,
        });
      }
      const bytes = Buffer.from(payloadText, "utf8");
      res.statusCode = 200;
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Length", String(bytes.length));
      if (method === "HEAD") {
        res.end();
        return;
      }
      res.end(bytes);
      return;
    }

    // Use the peer unless a trusted reverse proxy explicitly supplies its overwritten client-IP header.
    const rawFwd = process.env.TRUST_PROXY === "true" && isTrustedProxy(req.socket.remoteAddress, trustedProxies)
      ? req.headers["x-osnova-deck-client-ip"]
      : undefined;
    const ip = (typeof rawFwd === "string" ? rawFwd.split(",")[0].trim() : "") || req.socket.remoteAddress || "";
    if (method === "POST") {
      if (pathname === "/v1/auth/register" || pathname === "/v1/auth/login") {
        const register = pathname.endsWith("/register");
        limits.check(`auth:${ip}`, 10, 60_000);
        const body = await readBody(req);
        const reply = await (register ? auth.register(body) : auth.login(body));
        res.setHeader("Set-Cookie", reply.cookie);
        return json(res, register ? 201 : 200, reply.body);
      }
      if (pathname === "/v1/auth/refresh") {
        limits.check(`refresh:${ip}`, 30, 60_000);
        const result = auth.refresh(field(await readBody(req), "refreshToken", 2048));
        res.setHeader("Set-Cookie", result.cookie);
        return json(res, 200, result.credentials);
      }
      if (pathname === "/v1/pairing/claim") {
        limits.check(`claim:${ip}`, 10, 60_000);
        return claim(req, res);
      }
      if (pathname === "/v1/pairing/host-sessions") {
        limits.check(`host-pair-start:${ip}`, 10, 60_000);
        return startHostPairingSession(req, res);
      }
      const hostPairPoll = /^\/v1\/pairing\/host-sessions\/([^/]+)\/poll$/.exec(pathname);
      if (hostPairPoll) {
        limits.check(`host-pair-poll:${ip}`, 60, 60_000);
        return pollHostPairingSession(req, res, decodeURIComponent(hostPairPoll[1]));
      }
    }
    if (pathname === "/v1/host/access" || pathname === "/v1/host/connect-code" || pathname.startsWith("/v1/host/access/")) {
      const authedHost = authenticateHost(req);
      return hostSelfRequest(req, res, authedHost, pathname);
    }
    if (pathname === "/v1/hosts/me/bindings" && method === "POST") {
      const authedHost = authenticateHost(req);
      return hostBindingsSync(req, res, authedHost);
    }
    if (!pathname.startsWith("/v1/")) throw notFound();
    const { user, sessionId } = auth.authenticate(bearer(req), "access");
    if (pathname === "/v1/auth/logout" && method === "POST") {
      auth.logout(sessionId);
      for (const [ws, id] of appSockets) if (id === sessionId) ws.close(1008, "Session revoked");
      for (const key of uiRoutes.keys()) if (key.startsWith(sessionId + "/")) uiRoutes.delete(key);
      res.setHeader("Set-Cookie", auth.clearCookie());
      return json(res, 204);
    }
    if (pathname === "/v1/me" && method === "GET") return json(res, 200, { user });
    if (pathname === "/v1/admin/users" || pathname.startsWith("/v1/admin/users/")) {
      if (user.role !== "admin") throw new ApiError(403, "forbidden", "Admin access required");
      if (pathname === "/v1/admin/users") {
        if (method === "GET") return json(res, 200, { users: auth.listUsers() });
        if (method === "POST") {
          const created = await auth.createUserByAdmin(await readBody(req));
          return json(res, 201, created);
        }
      }
      const adminUserPath = /^\/v1\/admin\/users\/([^/]+)(\/password)?$/.exec(pathname);
      if (adminUserPath) {
        const targetId = decodeURIComponent(adminUserPath[1]);
        if (adminUserPath[2] === "/password" && method === "POST") {
          const updated = await auth.resetUserPassword(targetId, await readBody(req));
          const revoked = new Set(updated.revokedSessionIds);
          for (const [ws, id] of appSockets) if (revoked.has(id)) ws.close(1008, "Password reset");
          for (const key of uiRoutes.keys()) {
            const sid = key.split("/")[0];
            if (revoked.has(sid)) uiRoutes.delete(key);
          }
          return json(res, 200, { user: updated.user, password: updated.password });
        }
        if (!adminUserPath[2] && method === "DELETE") {
          const { removedSessionIds, removedHostIds, removedRoomIds } = auth.deleteUser(targetId, user.id);
          const removedSessions = new Set(removedSessionIds);
          for (const [ws, id] of appSockets) if (removedSessions.has(id)) ws.close(1008, "Account deleted");
          for (const [ws, info] of hostSockets) if (info.userId === targetId) ws.close(1008, "Account deleted");
          for (const key of uiRoutes.keys()) {
            const sid = key.split("/")[0];
            if (removedSessions.has(sid)) uiRoutes.delete(key);
          }
          for (const [key, ticket] of tickets) {
            if (ticket.userId === targetId) tickets.delete(key);
          }
          for (const hostId of removedHostIds) {
            leader.purgeHost(hostId);
            revokeHostSessions(hostId, () => true);
            tunnels.get(hostId)?.ws.terminate();
          }
          for (const roomId of removedRoomIds) {
            leader.purgeRoom(roomId);
            revokeRoomSockets(roomId, () => true, "Room deleted");
          }
          for (const roomId of [...roomSockets.keys()]) revokeRoomSockets(roomId, uid => uid === targetId, "Account deleted");
          tasks.prune();
          return json(res, 204);
        }
      }
      throw notFound();
    }
    if (pathname === "/v1/hosts" && method === "GET") {
      return json(res, 200, {
        hosts: store.snapshot.hosts
          .filter(row => row.ownerId === user.id || (row.multiUser === true && (row.members ?? []).some(m => m.userId === user.id)))
          .map(row => summary(row, user.id)),
      });
    }
    if (pathname === "/v1/hosts/connect" && method === "POST") {
      limits.check(`host-connect:${ip}`, 10, 60_000);
      const body = await readBody(req);
      const code = field(body, "code", 32).trim().toUpperCase();
      const requestedHostId = typeof body.hostId === "string" && body.hostId.trim() ? body.hostId.trim() : undefined;
      const codeHash = digest(code);
      const record = store.snapshot.hostConnectCodes.find(row =>
        !row.revoked && isLive(row.expiresAt) && equal(row.codeHash, codeHash));
      if (!record || (requestedHostId && record.hostId !== requestedHostId)) {
        throw new ApiError(404, "invalid-code", "Код подключения не найден или истёк");
      }
      const targetHost = store.snapshot.hosts.find(row => row.id === record.hostId);
      if (!targetHost) throw new ApiError(404, "invalid-code", "Компьютер больше не привязан");
      if (targetHost.ownerId === user.id) {
        return json(res, 200, { host: summary(targetHost, user.id), role: "owner", alreadyMember: true });
      }
      if (!targetHost.multiUser) {
        throw new ApiError(
          403,
          "multi-user-disabled",
          "На этом компьютере выключен многопользовательский режим. Включите его в приложении OSnova-deck Host.",
        );
      }
      let alreadyMember = false;
      const updatedHost = store.update(data => {
        const row = data.hosts.find(item => item.id === targetHost.id);
        if (!row) throw notFound();
        row.members ??= [];
        alreadyMember = row.members.some(member => member.userId === user.id);
        if (!alreadyMember) {
          row.members.push({
            userId: user.id,
            email: user.email,
            displayName: user.displayName,
            role: "collaborator",
            addedAt: nowIso(),
          });
        }
        return row;
      });
      return json(res, 200, { host: summary(updatedHost, user.id), role: "collaborator", alreadyMember });
    }
    if (pathname === "/v1/pairing/host-sessions/approve" && method === "POST") {
      limits.check(`host-pair-approve:${user.id}`, 10, 60_000);
      return approveHostPairingSession(req, res, user);
    }
    if (pathname === "/v1/pairing/codes" && method === "POST") {
      limits.check(`codes:${user.id}`, 10, 60_000);
      const expiresAt = expires(600_000);
      const code = store.update(data => {
        data.pairingCodes = data.pairingCodes.filter(row => isLive(row.expiresAt) && !row.used);
        let candidate: string;
        do { candidate = newCode(); } while (data.pairingCodes.some(row => row.code === digest(candidate)));
        data.pairingCodes.push({ code: digest(candidate), ownerId: user.id, createdAt: nowIso(), expiresAt, used: false });
        return candidate;
      });
      return json(res, 201, { code, expiresAt, hostCommandHint: `osnova-deck-host pair ${code} --relay ${origin!.origin}` });
    }
    const hostPath = HOST_PATH.exec(pathname);
    if (hostPath) {
      const { host, role } = access(user.id, hostPath[1]);
      return hostRequest(req, res, user, host, role, hostPath[2], search);
    }

    const legacyRoomManifest = (roomId: string): RoomManifest => ({
      schemaVersion: 1, protocolMin: 1, roomId, version: 0, createdAt: 0, updatedAt: 0,
      policy: { ...ROOM_MANIFEST_POLICY }, features: { ...ROOM_MANIFEST_FEATURES }, limits: { ...ROOM_MANIFEST_LIMITS },
    });
    const roomService = (roomId: string) => {
      const room = rooms.get(roomId, user.id);
      const roomHost = store.snapshot.hosts.find(row => row.id === room.hostId);
      if (!roomHost || roomHost.ownerId !== room.ownerId) {
        throw new ApiError(403, "forbidden", "Компьютер комнаты недоступен");
      }
      const tunnel = connected(room.hostId);
      // Комнатные команды к хосту scoped к roomId.
      const roomCommand = (cmd: string, payload: unknown) =>
        tunnel.command(cmd, { ...(asObject(payload) ?? {}), roomId: room.id });
      return { room, roomCommand };
    };

    // Rooms: коллаборативное единое пространство
    if (pathname === "/v1/rooms" && method === "GET") {
      return json(res, 200, { rooms: rooms.list(user.id) });
    }
    if (pathname === "/v1/rooms" && method === "POST") {
      return json(res, 201, { room: rooms.create(user.id, await readBody(req), user.displayName, user.email) });
    }
    if (pathname === "/v1/rooms/invitations" && method === "GET") {
      return json(res, 200, { invitations: rooms.invitations(user.id) });
    }
    const roomPath = /^\/v1\/rooms\/([^/]+)(?:\/(.*))?$/.exec(pathname);
    if (roomPath) {
      const roomId = decodeURIComponent(roomPath[1]);
      const suffix = roomPath[2];
      if (!suffix) {
        if (method === "GET") {
          const room = rooms.get(roomId, user.id);
          const online = Boolean(tunnels.get(room.hostId)?.online);
          const manifest = room.manifest ?? legacyRoomManifest(room.id);
          return json(res, 200, {
            room,
            manifest,
            protocolMin: manifest.protocolMin,
            policyStale: !online || !room.manifest,
          });
        }
        if (method === "PATCH") {
          const room = rooms.rename(roomId, user.id, await readBody(req));
          broadcastRoom(roomId, "room.updated");
          return json(res, 200, { room });
        }
        if (method === "DELETE") {
          leader.purgeRoom(roomId);
          rooms.remove(roomId, user.id);
          revokeRoomSockets(roomId, () => true, "Room deleted");
          return json(res, 204);
        }
        throw notFound();
      }
      if (suffix === "policy") {
        if (method === "GET") {
          const { room, roomCommand } = roomService(roomId);
          let manifest = room.manifest;
          let exists = Boolean(room.manifest);
          let policyStale = !manifest;
          try {
            const raw = asObject(await roomCommand("rooms.manifest.get", {}));
            const nextManifest = raw?.manifest as RoomManifest | undefined;
            if (nextManifest && typeof nextManifest === "object") {
              manifest = nextManifest;
              exists = raw?.exists === true;
              policyStale = false;
              rooms.cacheManifest(roomId, nextManifest);
            }
          } catch {
            policyStale = true;
          }
          if (!manifest) {
            manifest = legacyRoomManifest(room.id);
            exists = false;
            policyStale = true;
          }
          return json(res, 200, { manifest, exists, policyStale, protocolMin: manifest.protocolMin });
        }
        if (method === "PATCH") {
          const room = rooms.assertAdmin(roomId, user.id);
          const { roomCommand } = roomService(roomId);
          const body = asObject(await readBody(req)) ?? {};
          let baseManifest = room.manifest;
          if (body.expectedVersion === undefined) {
            try {
              const raw = asObject(await roomCommand("rooms.manifest.get", {}));
              if (raw?.manifest) baseManifest = raw.manifest as RoomManifest;
            } catch { /* the set below will report the host failure */ }
          }
          const expectedVersion = typeof body.expectedVersion === "number" ? body.expectedVersion : (baseManifest?.version ?? 0);
          const directPatch = { policy: body.policy, features: body.features, limits: body.limits };
          const manifestPatch = asObject(body.manifestPatch) ?? Object.fromEntries(Object.entries(directPatch).filter(([, value]) => value !== undefined));
          const opId = typeof body.opId === "string" && body.opId.trim() ? body.opId : randomId("op");
          const rawResult = asObject(await roomCommand("rooms.manifest.set", { manifestPatch, expectedVersion, opId }));
          const manifest = rawResult?.manifest as RoomManifest | undefined;
          if (!manifest) throw new ApiError(500, "internal", "Host returned no manifest");
          rooms.cacheManifest(roomId, manifest);
          broadcastRoom(roomId, "policy.updated", { version: manifest.version });
          return json(res, 200, { manifest, policyStale: false });
        }
        throw notFound();
      }
      // ---- Manifest read/write (design §17.7/§18.7) ----
      if (suffix === "manifest") {
        const { roomCommand } = roomService(roomId);
        if (method === "GET") {
          let manifest: RoomManifest | undefined;
          let exists = false;
          let policyStale = true;
          try {
            const raw = asObject(await roomCommand("rooms.manifest.get", {}));
            const nextManifest = raw?.manifest as RoomManifest | undefined;
            if (nextManifest && typeof nextManifest === "object") {
              manifest = nextManifest;
              exists = raw?.exists === true;
              policyStale = false;
              rooms.cacheManifest(roomId, nextManifest);
            }
          } catch {
            policyStale = true;
          }
          if (!manifest) {
            manifest = legacyRoomManifest(roomId);
            exists = false;
            policyStale = true;
          }
          return json(res, 200, { manifest, exists, policyStale, protocolMin: manifest.protocolMin });
        }
        if (method === "POST") {
          rooms.assertAdmin(roomId, user.id);
          const body = asObject(await readBody(req)) ?? {};
          const opId = typeof body.opId === "string" && body.opId.trim() ? body.opId : randomId("op");
          const rawResult = asObject(await roomCommand("rooms.manifest.set", { ...body, opId }));
          const manifest = rawResult?.manifest as RoomManifest | undefined;
          if (!manifest) throw new ApiError(500, "internal", "Host returned no manifest");
          rooms.cacheManifest(roomId, manifest);
          broadcastRoom(roomId, "policy.updated", { version: manifest.version });
          return json(res, 200, { manifest, policyStale: false });
        }
        throw notFound();
      }
      // ---- Approvals (design §17.5/§18.1) ----
      const approvalGrantMatch = /^approvals\/([^/]+)\/grant$/.exec(suffix);
      if (approvalGrantMatch) {
        if (method !== "POST") throw notFound();
        rooms.assertAdmin(roomId, user.id);
        const { roomCommand } = roomService(roomId);
        const body = asObject(await readBody(req)) ?? {};
        const result = asObject(await roomCommand("rooms.approvals.grant", {
          ...body, requestId: decodeURIComponent(approvalGrantMatch[1]),
        }));
        broadcastRoom(roomId, "approval.granted", { requestId: result.requestId, approvalId: result.approvalId });
        return json(res, 200, result);
      }
      if (suffix === "approvals") {
        if (method !== "POST") throw notFound();
        rooms.assertAdmin(roomId, user.id);
        const { roomCommand } = roomService(roomId);
        const body = asObject(await readBody(req)) ?? {};
        const result = asObject(await roomCommand("rooms.approvals.request", body));
        broadcastRoom(roomId, "approval.requested", { requestId: result.requestId });
        return json(res, 201, result);
      }
      const approvalRequestMatch = /^approval-requests\/([^/]+)$/.exec(suffix);
      if (approvalRequestMatch && method === "GET") {
        rooms.get(roomId, user.id);
        const { roomCommand } = roomService(roomId);
        return json(res, 200, await roomCommand("rooms.approvals.get", { requestId: decodeURIComponent(approvalRequestMatch[1]) }));
      }
      const approvalGrantGet = /^approval-grants\/([^/]+)$/.exec(suffix);
      if (approvalGrantGet && method === "GET") {
        rooms.get(roomId, user.id);
        const { roomCommand } = roomService(roomId);
        return json(res, 200, await roomCommand("rooms.approvals.get", { approvalId: decodeURIComponent(approvalGrantGet[1]) }));
      }
      // ---- Relay→host bindings push (design §18.4/§18.7) ----
      if (suffix === "bindings/sync" && method === "POST") {
        rooms.assertCanDispatch(roomId, user.id);
        const { roomCommand } = roomService(roomId);
        const body = asObject(await readBody(req)) ?? {};
        return json(res, 200, await roomCommand("rooms.bindings.sync", body));
      }
      if (suffix === "join" && method === "POST") {
        const room = rooms.join(roomId, user.id, user.displayName, user.email);
        broadcastRoom(roomId, "member.updated", { userId: user.id });
        return json(res, 200, { room });
      }
      if (suffix === "invitations/decline" && method === "POST") {
        rooms.declineInvitation(roomId, user.id);
        return json(res, 204);
      }
      const hostConsentPath = /^hosts\/([^/]+)\/enable$/.exec(suffix);
      if (hostConsentPath) {
        const targetHostId = decodeURIComponent(hostConsentPath[1]);
        if (method === "POST") {
          rooms.enableHost(roomId, user.id, targetHostId);
          broadcastRoom(roomId, "team.updated", { hostId: targetHostId });
          return json(res, 200, { ok: true, room: rooms.get(roomId, user.id) });
        }
        if (method === "DELETE") {
          rooms.disableHost(roomId, user.id, targetHostId);
          broadcastRoom(roomId, "team.updated", { hostId: targetHostId });
          return json(res, 200, { ok: true, room: rooms.get(roomId, user.id) });
        }
      }
      if (suffix === "agents" && method === "GET") {
        const { roomCommand } = roomService(roomId);
        return json(res, 200, { agents: unwrapList(await roomCommand("rooms.agents.list", {}), "agents") });
      }
      if (suffix === "agents/sync" && method === "POST") {
        rooms.assertCanDispatch(roomId, user.id);
        const { room, roomCommand } = roomService(roomId);
        const roomHost = store.snapshot.hosts.find(row => row.id === room.hostId);
        const synced = await roomCommand("rooms.agents.sync", { roomId: room.id, agents: roomHost?.agents ?? [] });
        broadcastRoom(roomId, "team.updated");
        return json(res, 200, { agents: unwrapList(synced, "agents") });
      }
      if (suffix === "leave" && method === "POST") {
        rooms.leave(roomId, user.id);
        revokeRoomSockets(roomId, uid => uid === user.id, "Left room");
        broadcastRoom(roomId, "member.updated", { userId: user.id });
        return json(res, 204);
      }
      if (suffix === "members" && method === "POST") {
        rooms.invite(roomId, user.id, await readBody(req));
        broadcastRoom(roomId, "member.updated");
        return json(res, 200, { ok: true });
      }
      const memberPath = /^members\/([^/]+)$/.exec(suffix);
      if (memberPath) {
        const targetUserId = decodeURIComponent(memberPath[1]);
        if (method === "PATCH") {
          const body = await readBody(req);
          const room = rooms.setMemberRole(roomId, user.id, targetUserId, body.role);
          broadcastRoom(roomId, "member.updated", { userId: targetUserId });
          return json(res, 200, { room });
        }
        if (method === "DELETE") {
          rooms.removeMember(roomId, user.id, targetUserId);
          revokeRoomSockets(roomId, uid => uid === targetUserId, "Removed from room");
          broadcastRoom(roomId, "member.updated", { userId: targetUserId });
          return json(res, 204);
        }
      }
      if (suffix === "team") {
        if (method === "GET") return json(res, 200, { team: rooms.getTeam(roomId, user.id) });
        if (method === "POST") {
          const team = rooms.updateTeam(roomId, user.id, await readBody(req));
          // Keep the host-side room registry in sync when the room computer is online.
          try {
            const { roomCommand } = roomService(roomId);
            void roomCommand("rooms.team.set", { team }).catch(() => undefined);
          } catch { /* host offline or not bound */ }
          broadcastRoom(roomId, "team.updated");
          return json(res, 200, { team });
        }
      }
      if (suffix === "catalog" && method === "GET") {
        return json(res, 200, { catalog: rooms.catalog(roomId, user.id) });
      }
      if (suffix === "messages") {
        const { room, roomCommand } = roomService(roomId);
        if (method === "GET") {
          const limit = clampQueryLimit(search, 100, 500);
          return json(res, 200, { messages: unwrapList(await roomCommand("rooms.messages.list", { limit }), "messages") });
        }
        if (method === "POST") {
          const body = await readBody(req);
          const text = field(body, "text", 16_000).trim();
          if (!text) throw badRequest("Введите текст сообщения");
          const canDispatch = rooms.canDispatch(roomId, user.id);
          if (body.triggerLeader === true && !canDispatch) {
            throw new ApiError(403, "forbidden", "Только владелец или администратор комнаты может запускать лидера");
          }
          const member = room.members.find(item => item.userId === user.id);
          const message = await roomCommand("rooms.messages.post", {
            authorId: user.id,
            authorName: user.displayName || user.email,
            authorRole: member?.role ?? "member",
            kind: "user",
            text,
            ...(typeof body.taskId === "string" && body.taskId.trim() ? { taskId: body.taskId.trim() } : {}),
          });
          broadcastRoom(roomId, "message.created");
          const mentionsLeader = /^@(?:лидер|leader)\b/i.test(text);
          const mentionMatch = /^@([a-zA-Z0-9._-]+)\b/.exec(text);
          const teamAgents = (room.team?.members ?? []).filter(item => item.kind === "agent" && item.agentId);
          const mentionedAgent = !mentionsLeader && mentionMatch
            ? teamAgents.find(item => item.agentId?.toLowerCase() === mentionMatch[1].toLowerCase())
            : undefined;
          const explicitAssignee = typeof body.assignee === "string" && body.assignee.trim() ? body.assignee.trim() : undefined;
          const shouldDispatch = (body.triggerLeader === true || mentionsLeader || Boolean(mentionedAgent) || Boolean(explicitAssignee)) && canDispatch;
          if (shouldDispatch) {
            const taskPrompt = mentionsLeader
              ? text.replace(/^@(?:лидер|leader)\s*[:,]?\s*/i, "").trim() || text
              : mentionedAgent
                ? text.replace(/^@[a-zA-Z0-9._-]+\s*[:,]?\s*/, "").trim() || text
                : text;
            const taskTitle = taskPrompt.split(/\r?\n/)[0].slice(0, 120) || taskPrompt.slice(0, 120);
            const targetAssignee = explicitAssignee ?? mentionedAgent?.id;
            const created = asObject(await roomCommand("rooms.tasks.create", {
              title: taskTitle,
              prompt: taskPrompt,
              ...(targetAssignee ? { assignee: targetAssignee } : {}),
              createdBy: `user:${user.id}`,
              createdByName: user.displayName || user.email,
            }));
            broadcastRoom(roomId, "task.updated", { taskId: created.taskId });
            const input = leaderTaskInput(created, { title: taskTitle, prompt: taskPrompt, ...(targetAssignee ? { assignee: targetAssignee } : {}) });
            if (input) {
              try {
                const leaderResult = await leader.start(room, { ...input, requestedBy: user.id });
                return json(res, 201, { message, task: created, leader: leaderResult });
              } catch (error) {
                if (error instanceof ApiError) throw error;
                log(`Leader start from message failed: ${error instanceof Error ? error.message : String(error)}`, true);
              }
            }
            return json(res, 201, { message, task: created });
          }
          return json(res, 201, { message });
        }
      }
      if (suffix === "events" && method === "GET") {
        const { roomCommand } = roomService(roomId);
        const limit = clampQueryLimit(search, 100, 500);
        return json(res, 200, { events: unwrapList(await roomCommand("rooms.events.list", { limit }), "events") });
      }
      if (suffix === "tasks" && method === "GET") {
        const { roomCommand } = roomService(roomId);
        return json(res, 200, { tasks: unwrapList(await roomCommand("rooms.tasks.list", {}), "tasks") });
      }
      if (suffix === "tasks" && method === "POST") {
        const { room, roomCommand } = roomService(roomId);
        const body = await readBody(req);
        const canDispatch = rooms.canDispatch(roomId, user.id);
        if (body.dispatch === true && !canDispatch) rooms.assertCanDispatch(roomId, user.id);
        const shouldDispatch = body.dispatch === true || (body.dispatch === undefined && canDispatch);
        const created = asObject(await roomCommand("rooms.tasks.create", {
          ...body,
          createdBy: `user:${user.id}`,
          createdByName: user.displayName || user.email,
        }));
        broadcastRoom(roomId, "task.updated", { taskId: created.taskId });
        if (typeof created.taskId === "string" && created.taskId && shouldDispatch) {
          const input = leaderTaskInput(created, body);
          if (input) {
            try {
              const result = await leader.start(room, { ...input, requestedBy: user.id });
              return json(res, 201, { ...created, leader: result });
            } catch (error) {
              if (error instanceof ApiError) throw error;
              log(`Leader start failed: ${error instanceof Error ? error.message : String(error)}`, true);
            }
          }
        }
        return json(res, 201, created);
      }
      if (suffix === "knowledge") {
        const { roomCommand } = roomService(roomId);
        if (method === "GET") {
          return json(res, 200, { entries: unwrapList(await roomCommand("rooms.knowledge.list", {}), "entries") });
        }
        if (method === "POST") {
          const body = await readBody(req);
          if (body.content !== undefined && typeof body.content !== "string") throw badRequest("Invalid content");
          const content = typeof body.content === "string" ? body.content : "";
          if (content.length > MAX_KNOWLEDGE_CONTENT_CHARS) throw badRequest("Текст заметки превышает допустимый размер");
          if (body.title !== undefined && (typeof body.title !== "string" || body.title.length > 256)) {
            throw badRequest("Invalid title");
          }
          if (body.filename !== undefined && (typeof body.filename !== "string" || body.filename.length > 128)) {
            throw badRequest("Invalid filename");
          }
          const title = typeof body.title === "string" && body.title.trim() ? body.title.trim() : undefined;
          const explicitFile = typeof body.filename === "string" && body.filename.trim() ? body.filename.trim() : undefined;
          if (!content.trim() && !title) throw badRequest("Укажите заголовок или текст заметки");
          const filename = safeKnowledgeFilename(title, explicitFile);
          const source = safeSourceLabel(user.displayName || user.email || user.id);
          if (!rooms.canDispatch(roomId, user.id)) {
            if (/^rtask-\d{6}(?:-summary)?\.md$/i.test(filename)) {
              throw new ApiError(403, "forbidden", "Только владелец или администратор комнаты может менять артефакты задач");
            }
            const existingEntries = unwrapList(await roomCommand("rooms.knowledge.list", {}), "entries");
            const existing = existingEntries.map(asObject).find(entry => entry.filename === filename || entry.path === `knowledge/${filename}`);
            if (existing && typeof existing.source === "string" && existing.source !== source) {
              throw new ApiError(403, "forbidden", "Только автор заметки или администратор комнаты может перезаписать этот файл");
            }
          }
          const result = await roomCommand("rooms.knowledge.publish", {
            filename,
            ...(title ? { title } : {}),
            content,
            source,
          });
          broadcastRoom(roomId, "knowledge.updated", { filename });
          return json(res, 201, result);
        }
      }
      if (suffix && suffix.startsWith("knowledge/")) {
        const fileMatch = /^knowledge\/([^/]+)$/.exec(suffix);
        if (!fileMatch) throw notFound();
        const filename = decodeURIComponent(fileMatch[1]);
        const { roomCommand } = roomService(roomId);
        if (method === "GET") {
          const document = await roomCommand("rooms.knowledge.read", { filename });
          return json(res, 200, { document });
        }
        if (method === "DELETE") {
          rooms.assertCanDispatch(roomId, user.id);
          const result = await roomCommand("rooms.knowledge.delete", {
            filename,
            source: safeSourceLabel(user.displayName || user.email || user.id),
          });
          broadcastRoom(roomId, "knowledge.updated", { filename });
          return json(res, 200, result);
        }
        throw notFound();
      }
      if (suffix && suffix.startsWith("tasks/")) {
        const taskPath = /^tasks\/([^/]+)(?:\/(.+))?$/.exec(suffix);
        if (!taskPath) throw notFound();
        const taskId = decodeURIComponent(taskPath[1]);
        const action = taskPath[2];
        const { room, roomCommand } = roomService(roomId);
        if (!action && method === "GET") {
          const task = await roomCommand("rooms.tasks.get", { taskId });
          if (!task || typeof asObject(task).id !== "string") throw notFound();
          const active = leader.activeRelayTask(roomId, taskId);
          const output = active ? tasks.output(active.hostId, active.relayTaskId) : "";
          return json(res, 200, {
            task,
            ...(active ? { relayTaskId: active.relayTaskId } : {}),
            ...(output ? { output } : {}),
          });
        }
        if ((action === "dispatch" || action === "retry") && method === "POST") {
          rooms.assertCanDispatch(roomId, user.id);
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const task = asObject(await roomCommand("rooms.tasks.get", { taskId }));
          if (typeof task.id !== "string" || !task.id) throw notFound();
          const input = leaderTaskInput(task, body);
          if (!input) throw badRequest("Invalid task");
          const result = await leader.start(room, { ...input, requestedBy: user.id });
          if (!result.started) {
            const message = result.reason === "no-executors"
              ? "В команде комнаты нет исполнителей, способных запускать задачи"
              : result.reason === "already-running"
                ? "Задача уже выполняется лидером"
                : `Движок лидера не запущен: ${result.reason ?? "неизвестная причина"}`;
            throw new ApiError(409, "conflict", message);
          }
          broadcastRoom(roomId, "task.updated", { taskId });
          return json(res, 200, result);
        }
        if (action === "cancel" && method === "POST") {
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const canDispatch = rooms.canDispatch(roomId, user.id);
          const userActor = `user:${user.id}`;
          if (!canDispatch) {
            if (leader.isRunning(roomId, taskId)) {
              throw new ApiError(403, "forbidden", "Только владелец или администратор комнаты может отменить задачу лидера");
            }
            const task = asObject(await roomCommand("rooms.tasks.get", { taskId }));
            if (typeof task.id !== "string" || !task.id) throw notFound();
            if (task.createdBy !== userActor && task.assignee !== userActor) {
              throw new ApiError(403, "forbidden", "Недостаточно прав для отмены этой задачи");
            }
          }
          const cancelledLeader = await leader.cancel(roomId, taskId);
          if (cancelledLeader) return json(res, 200, { ok: true, taskId, status: "cancelled" });
          const result = await roomCommand("rooms.tasks.cancel", {
            taskId,
            agentId: userActor,
            assigneeName: user.displayName || user.email,
            ...(typeof body.summary === "string" ? { summary: body.summary } : {}),
          });
          broadcastRoom(roomId, "task.updated", { taskId, status: "cancelled" });
          return json(res, 200, result);
        }
        if (action === "claim" && method === "POST") {
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const canDispatch = rooms.canDispatch(roomId, user.id);
          const agentId = canDispatch && typeof body.agentId === "string" && body.agentId.trim()
            ? body.agentId.trim()
            : `user:${user.id}`;
          const assigneeName = canDispatch && typeof body.assigneeName === "string" && body.assigneeName.trim()
            ? body.assigneeName.trim()
            : (user.displayName || user.email);
          const result = await roomCommand("rooms.tasks.claim", { taskId, agentId, assigneeName });
          broadcastRoom(roomId, "task.updated", { taskId });
          return json(res, 200, result);
        }
        if (action === "finish" && method === "POST") {
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          const canDispatch = rooms.canDispatch(roomId, user.id);
          const userActor = `user:${user.id}`;
          if (!canDispatch) {
            const task = asObject(await roomCommand("rooms.tasks.get", { taskId }));
            if (typeof task.id !== "string" || !task.id) throw notFound();
            if (task.createdBy !== userActor && task.assignee !== userActor) {
              throw new ApiError(403, "forbidden", "Недостаточно прав для завершения этой задачи");
            }
          }
          const agentId = canDispatch && typeof body.agentId === "string" && body.agentId.trim()
            ? body.agentId.trim()
            : userActor;
          const assigneeName = canDispatch && typeof body.assigneeName === "string" && body.assigneeName.trim()
            ? body.assigneeName.trim()
            : (user.displayName || user.email);
          const result = await roomCommand("rooms.tasks.finish", { ...body, taskId, agentId, assigneeName });
          broadcastRoom(roomId, "task.updated", { taskId });
          return json(res, 200, result);
        }
        if (action === "start" && method === "POST") {
          rooms.assertCanDispatch(roomId, user.id);
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          return json(res, 200, await roomCommand("rooms.tasks.start", { ...body, taskId }));
        }
        const reviewAction = /^reviews\/([^/]+)\/(start|heartbeat|release)$/.exec(action ?? "");
        if (reviewAction && method === "POST") {
          rooms.assertCanDispatch(roomId, user.id);
          const assignmentId = decodeURIComponent(reviewAction[1]);
          const op = reviewAction[2];
          const cmd = op === "start" ? "rooms.reviews.start" : op === "heartbeat" ? "rooms.reviews.heartbeat" : "rooms.reviews.release";
          const body = asObject(await readBody(req).catch(() => ({}))) ?? {};
          return json(res, 200, await roomCommand(cmd, { ...body, taskId, assignmentId }));
        }
        throw notFound();
      }
    }
    const taskPath = /^\/v1\/tasks\/([^/]+)(\/cancel)?$/.exec(pathname);
    if (taskPath) {
      const task = taskFor(taskPath[1], user.id);
      if (!taskPath[2] && method === "GET") return json(res, 200, { task });
      if (taskPath[2] && method === "POST") {
        if (task.status === "running") await command(task.hostId, "task.cancel", { taskId: task.id });
        return json(res, 202);
      }
    }
    throw notFound();
  }

  const server = createServer((req, res) => {
    const request = handle(req, res).catch(error => {
      if (res.destroyed) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      const failure = errorFor(error instanceof URIError ? badRequest("Invalid path encoding") : error);
      if (!req.complete) {
        res.setHeader("Connection", "close");
        req.resume();
      }
      res.removeHeader("Set-Cookie");
      res.removeHeader("Location");
      json(res, failure.status, failure.body);
    });
    requests.add(request);
    const finished = () => requests.delete(request);
    void request.then(finished, finished);
  });
  server.on("connection", socket => {
    connections.add(socket);
    socket.once("close", () => connections.delete(socket));
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const upgrade = (
      attach: (ws: WebSocket) => void,
      sessionId?: string,
      hostBinding?: { hostId: string; userId: string },
    ) => {
      wsServer.handleUpgrade(req, socket, head, ws => {
        ws.on("error", () => ws.terminate());
        if (sessionId) {
          appSockets.set(ws, sessionId);
          let lastActivity = Date.now();
          const touch = () => { lastActivity = Date.now(); };
          ws.on("pong", touch);
          ws.on("ping", touch);
          ws.on("message", touch);
          const pingTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) {
              clearInterval(pingTimer);
              return;
            }
            if (Date.now() - lastActivity > 90_000) {
              clearInterval(pingTimer);
              ws.terminate();
              return;
            }
            try { ws.ping(); } catch { ws.terminate(); }
          }, 25_000);
          pingTimer.unref();
          ws.once("close", () => {
            clearInterval(pingTimer);
            appSockets.delete(ws);
          });
        }
        if (hostBinding) {
          hostSockets.set(ws, hostBinding);
          ws.once("close", () => hostSockets.delete(ws));
        }
        try {
          attach(ws);
        } catch {
          closeInternal(ws);
        }
      });
    };
    try {
      const { pathname, search } = parseTarget(req);
      if (pathname === "/v1/tunnel") {
        if (req.headers[VERSION_HEADER] !== String(CONTRACT_VERSION)) {
          throw new ApiError(400, "unsupported-version", "Tunnel protocol version 1 required");
        }
        const token = bearer(req);
        const host = store.snapshot.hosts.find(row => row.id === req.headers[HOST_ID_HEADER]);
        if (!host || !token || !equal(host.hostTokenHash, digest(token))) throw unauthorized();
        upgrade(ws => {
          const tunnel = new Tunnel(ws, frame => {
            const hello = asObject(frame.host);
            if (frame.hostId !== host.id || !store.snapshot.hosts.some(row => row.id === host.id)) {
              throw unauthorized();
            }
            if (host.publicKey) {
              const signed = frame as unknown as { keyId?: unknown; timestamp?: unknown; nonce?: unknown; signature?: unknown };
              if (signed.keyId !== host.keyId || typeof signed.timestamp !== "number" || typeof signed.nonce !== "string" || typeof signed.signature !== "string") throw unauthorized();
              if (Math.abs(Date.now() - signed.timestamp) > 5 * 60_000) throw unauthorized();
              const body = { hostId: frame.hostId, keyId: signed.keyId, nonce: signed.nonce, timestamp: signed.timestamp, hostInfo: frame.host };
              if (!verifyRelayPayload(host.publicKey, body, signed.signature)) throw unauthorized();
              const nonceKey = host.id + ":" + signed.nonce;
              if (helloNonces.has(nonceKey)) throw unauthorized();
              helloNonces.set(nonceKey, Date.now() + 10 * 60_000);
              if (helloNonces.size > 5000) for (const [key, exp] of helloNonces) if (exp < Date.now()) helloNonces.delete(key);
            }
            const platform = field(hello, "platform", 256);
            const version = field(asObject(frame), "version", 128);
            const agentList = agents(hello.agents);
            store.update(data => {
              const target = data.hosts.find(row => row.id === host.id);
              if (!target) throw unauthorized();
              Object.assign(target, { platform, version, agents: agentList, lastSeen: nowIso() });
            });
            tunnels.get(host.id)?.ws.terminate();
            tunnels.set(host.id, tunnel);
            tunnel.send({
              type: "hello-ok", publicUrl: origin!.origin, relayHost: origin!.host,
              uiMountBase: uiMountFor(host.id), serverTime: nowIso(),
              relayKeyId: relayRing.current.keyId, relayPublicKey: relayRing.current.publicKey, relayKeyChain: relayRing.chain,
            });
            log(`Host ${host.id} connected`);
            setImmediate(() => {
              if (tunnels.get(host.id) === tunnel) leader.onHostConnected(host.id);
            });
          }, frame => {
            if (tunnels.get(host.id) === tunnel) hostEvent(host.id, frame);
          }, info => {
            if (tunnels.get(host.id) === tunnel) {
              tunnels.delete(host.id);
              try {
                store.update(data => {
                  const row = data.hosts.find(item => item.id === host.id);
                  if (row) row.lastSeen = nowIso();
                }, { deferred: true });
              } catch {
                log(`Host ${host.id} last-seen update failed`, true);
              }
              const why = info.timedOut ? "heartbeat-timeout" : (info.reason || "closed");
              log(`Host ${host.id} disconnected (code=${info.code}, reason=${why}, uptime=${Math.round(info.uptimeMs / 1000)}s)`);
            }
            for (const [key, route] of uiRoutes) if (route.tunnel === tunnel) uiRoutes.delete(key);
            for (const [key, ticket] of tickets) if (ticket.tunnel === tunnel) tickets.delete(key);
          }, () => log(`Host ${host.id} sent a rejected tunnel frame`, true), {
            signCommand: (cmd, payload, id) => signTunnelCommand(cmd, payload, id),
          });
        });
        return;
      }
      const ui = UI_PATH.exec(pathname);
      if (ui) {
        const { sessionId, user } = uiSession(req);
        const { host } = access(user.id, ui[1]);
        sameOrigin(req);
        const tunnel = connected(host.id);
        const route = uiRoutes.get(mountKey(sessionId, host.id));
        if (!ui[2] || !route || route.tunnel !== tunnel) throw notFound();
        upgrade(ws => proxyWs(ws, tunnel, ui[2] + search, proxyHeaders(req, origin!.host, route.port, true)), sessionId, { hostId: host.id, userId: user.id });
        return;
      }
      const acp = /^\/v1\/acp\/([\w-]+)\/([^/]+)$/.exec(pathname);
      const stream = /^\/v1\/tasks\/([^/]+)\/stream$/.exec(pathname);
      const roomStream = /^\/v1\/rooms\/([^/]+)\/stream$/.exec(pathname);
      if (!acp && !stream && !roomStream) throw notFound();
      const accessToken = bearer(req);
      const sessionAuth = accessToken
        ? auth.authenticate(accessToken, "access")
        : (() => {
            const sessionCookie = cookie(req, SESSION_COOKIE);
            if (!sessionCookie) throw unauthorized();
            sameOrigin(req);
            return auth.authenticate(sessionCookie, "cookie");
          })();
      const { user, sessionId } = sessionAuth;
      if (acp) {
        const { host } = access(user.id, acp[1]);
        const tunnel = connected(host.id);
        const agentId = decodeURIComponent(acp[2]);
        upgrade(ws => attachAcp(ws, tunnel, agentId), sessionId, { hostId: host.id, userId: user.id });
      } else if (roomStream) {
        const roomId = decodeURIComponent(roomStream[1]);
        rooms.get(roomId, user.id);
        upgrade(ws => {
          let clients = roomSockets.get(roomId);
          if (!clients) {
            clients = new Map();
            roomSockets.set(roomId, clients);
          }
          clients.set(ws, user.id);
          ws.once("close", () => {
            clients?.delete(ws);
            if (clients && !clients.size) roomSockets.delete(roomId);
          });
          ws.send(JSON.stringify({ type: "connected", roomId, at: nowIso() }));
        }, sessionId);
      } else {
        const task = taskFor(stream![1], user.id);
        upgrade(ws => tasks.attach(task, ws), sessionId, { hostId: task.hostId, userId: user.id });
      }
    } catch (error) {
      rejectUpgrade(socket, errorFor(error instanceof URIError ? badRequest("Invalid path encoding") : error));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, bindHost, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const port = (server.address() as AddressInfo).port;
  const urlHost = bindHost === "0.0.0.0" ? "127.0.0.1" : bindHost === "::" ? "[::1]" :
    bindHost.includes(":") ? "[" + bindHost + "]" : bindHost;
  const url = `http://${urlHost}:${port}`;
  if (!origin && bindHost !== "127.0.0.1" && bindHost !== "::1" && bindHost !== "localhost") {
    log("PUBLIC_URL is not set while binding to a non-loopback address; Secure cookies and origin checks will use " +
      "the local URL. Set PUBLIC_URL to the external HTTPS origin.", true);
  }
  origin ??= publicOrigin(url);
  auth = new Auth(store, origin.protocol === "https:", options.allowRegistration ?? true);
  const maintenance = setInterval(() => {
    limits.sweep();
    for (const [id, ticket] of tickets) if (!isLive(ticket.expiresAt)) tickets.delete(id);
    for (const [id, sess] of hostPairingSessions) if (!isLive(sess.expiresAt)) hostPairingSessions.delete(id);
    for (const key of uiRoutes.keys()) {
      const sessionId = key.slice(0, key.indexOf("/"));
      if (!store.snapshot.sessions.some(row => row.id === sessionId && !row.revoked && isLive(row.expiresAt))) uiRoutes.delete(key);
    }
    const snapshot = store.snapshot;
    if (snapshot.sessions.some(row => row.revoked || !isLive(row.expiresAt)) ||
        snapshot.pairingCodes.some(row => row.used || !isLive(row.expiresAt)) ||
        snapshot.hostConnectCodes.some(row => row.revoked || !isLive(row.expiresAt))) {
      try {
        store.update(storeData => {
          storeData.sessions = storeData.sessions.filter(row => !row.revoked && isLive(row.expiresAt));
          storeData.pairingCodes = storeData.pairingCodes.filter(row => !row.used && isLive(row.expiresAt));
          storeData.hostConnectCodes = storeData.hostConnectCodes.filter(row => !row.revoked && isLive(row.expiresAt));
        });
      } catch {
        log("Expired session cleanup failed", true);
      }
    }
    try { tasks.flush(); } catch { log("Task byte-count update failed", true); }
  }, 30_000);
  maintenance.unref();

  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= (async () => {
      clearInterval(maintenance);
      leader.shutdown();
      lifecycle.close();
      const httpClosed = new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });
      const wsClosed = new Promise<void>((resolve, reject) => {
        wsServer.close(error => error ? reject(error) : resolve());
      });
      for (const ws of wsServer.clients) ws.terminate();
      for (const socket of connections) socket.destroy();
      await Promise.all([httpClosed, wsClosed]);
      await Promise.allSettled(requests);
      tasks.flush();
      store.flush();
    })();
  }

  return { server, httpServer: server, port, url, close };
}

function closeInternal(ws: WebSocket) {
  ws.close(1011, "Internal relay error");
}
