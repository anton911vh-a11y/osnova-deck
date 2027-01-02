/**
 * OSnova-deck shared wire contract v1.
 * See docs/PROTOCOL.md for the authoritative description.
 */
import { randomBytes } from "node:crypto";

export const CONTRACT_VERSION = 1 as const;
export const ACP_PROTOCOL_VERSION = 1 as const;

export const SESSION_COOKIE = "od_sess";
export const HOST_ID_HEADER = "x-osnova-deck-host-id";
export const VERSION_HEADER = "x-osnova-deck-version";
export const UI_COOKIE_PREFIX = "od_ui_";

export type IsoDate = string;

/* ------------------------------------------------------------------ */
/* REST DTOs                                                           */
/* ------------------------------------------------------------------ */

export type UserRole = "admin" | "user";

export interface User {
  id: string;
  email: string;
  displayName: string;
  role?: UserRole;
  createdAt: IsoDate;
}

export interface AdminUserSummary extends User {
  role: UserRole;
  hostCount: number;
}

export interface AuthResponse {
  user: User;
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

export type AgentKind = "acp" | "exec";
export type AgentStatus = "running" | "stopped" | "starting" | "error";

export interface AgentCapabilities {
  acp: boolean;
  webUi: boolean;
  remoteControl?: boolean;
  /** Agent exposes the unified chat API (x/chats/* over the ACP channel). */
  chat?: boolean;
  /** Agent can run one-shot exec tasks. */
  exec?: boolean;
}

export interface AgentInfo {
  id: string;
  name: string;
  kind: AgentKind;
  status: AgentStatus;
  builtin: boolean;
  version?: string;
  lastError?: string | null;
  capabilities: AgentCapabilities;
  cwd?: string;
  allowedWorkspaces?: string[];
  command?: string;
  args?: string[];
}

/** Agent description used during pairing (before the host is known). */
export type AgentInfoLite = Pick<AgentInfo, "id" | "name" | "kind" | "version" | "capabilities">;

export interface AgentConfig {
  name: string;
  kind: AgentKind;
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export type HostAccessRole = "owner" | "collaborator";

export interface HostMember {
  userId: string;
  email: string;
  displayName: string;
  role: "collaborator";
  addedAt: IsoDate;
}

export interface HostSummary {
  id: string;
  name: string;
  platform: string;
  version: string;
  online: boolean;
  lastSeen?: IsoDate | null;
  pairedAt: IsoDate;
  agents: AgentInfo[];
  ownerId?: string;
  ownerName?: string;
  accessRole?: HostAccessRole;
  multiUser?: boolean;
  members?: HostMember[];
}

export interface HostConnectCode {
  hostId: string;
  hostName: string;
  code: string;
  expiresAt: IsoDate;
  multiUser: boolean;
  connectUrl: string;
  deepLink: string;
}

export interface HostAccessInfo {
  hostId: string;
  hostName: string;
  ownerId: string;
  ownerName: string;
  ownerEmail?: string;
  multiUser: boolean;
  members: HostMember[];
  accessRole?: HostAccessRole;
}

export interface HostPairingSessionStartResponse {
  sessionId: string;
  code: string;
  pollSecret: string;
  expiresAt: IsoDate;
  connectUrl: string;
  deepLink: string;
}

export interface HostPairingSessionPollResponse {
  status: "pending" | "approved" | "expired";
  hostId?: string;
  hostToken?: string;
  publicUrl?: string;
  owner?: { id: string; displayName: string };
}

export interface HostInfo {
  name: string;
  platform: string;
  version: string;
  agents: AgentInfo[];
  allowedWorkspaces: string[];
}

export interface PairingCode {
  code: string;
  expiresAt: IsoDate;
  hostCommandHint: string;
}

export interface PairingClaimRequest {
  code: string;
  host: {
    name: string;
    platform: string;
    version: string;
    agents: AgentInfoLite[];
  };
  /** Ed25519 PoP key bootstrap (§16.1). */
  keyId?: string;
  hostPublicKey?: string;
  nonce?: string;
  proof?: string;
}

export interface PairingClaimResponse {
  hostId: string;
  hostToken: string;
  publicUrl: string;
  owner: { id: string; displayName: string };
  relayKeyId?: string;
  relayPublicKey?: string;
  hostCertificate?: HostCertificate;
}

export interface HostCertificate {
  hostId: string;
  keyId: string;
  hostPublicKey: string;
  relayKeyId: string;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

/* ------------------------------------------------------------------ */
/* Unified chat API (custom x/chats/* JSON-RPC methods over the ACP WS)   */
/* ------------------------------------------------------------------ */

export type ChatSource = "dsh" | "antigravity" | "codex" | "claude" | "opencode" | "multitool" | "custom";
export type PermissionMode = "plan" | "ask_all" | "ask_major" | "project" | "full";

export interface ChatToolCall {
  id: string;
  name: string;
  /** Human-readable title shown in the UI. */
  title?: string;
  /** running | completed | failed | cancelled */
  status?: string;
  /** Short input summary (command, file, query). */
  input?: string;
  /** Tool output, truncated by the host. */
  output?: string;
}

export interface ChatImageAttachment {
  /** Base64-encoded image bytes (without data: prefix). */
  data: string;
  mimeType: string;
  name?: string;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system" | "tool";
  /** Main visible text. */
  text: string;
  /** Reasoning / thinking text, rendered collapsed. */
  thinking?: string;
  tools?: ChatToolCall[];
  images?: ChatImageAttachment[];
  at?: IsoDate;
}

export interface ChatSummary {
  id: string;
  title: string;
  preview?: string;
  cwd: string;
  updatedAt?: IsoDate;
  source: ChatSource;
  agentId: string;
  model?: string;
  /** Display name of the project/workspace this chat belongs to (Harness sidebar style). */
  project?: string;
  /** Absolute project/workspace path. */
  projectPath?: string;
  /** True for a main user chat (never a subagent/background chat). */
  main?: boolean;
  /** Stable project ordering hint (e.g. workspace recency). */
  order?: number;
}

export interface ChatListResult {
  chats: ChatSummary[];
}

export interface UsageLimitWindow {
  id?: string;
  group?: string;
  label: string;
  usedPercent: number;
  windowMinutes?: number;
  resetsAt?: IsoDate;
}

export interface QuotaAutoContinueInfo {
  enabled: boolean;
  scheduledAt?: IsoDate;
  sessionId?: string;
  attempts?: number;
  status?: "scheduled" | "resuming";
  reason?: string;
}

export interface AgentQuotaInfo {
  exhausted: boolean;
  warning?: boolean;
  warningMessage?: string;
  planType?: string;
  summary?: string;
  resetsAt?: IsoDate;
  windows: UsageLimitWindow[];
  creditsBalance?: string;
  autoContinue?: QuotaAutoContinueInfo;
}

export interface ChatOpenResult {
  sessionId: string;
  title?: string;
  cwd: string;
  messages: ChatMessage[];
  /** ACP/MCP-style config options (model, reasoning effort, mode...). */
  configOptions?: unknown[];
  models?: unknown;
  quota?: AgentQuotaInfo;
  /** True when only the newest part of a long history was returned. */
  truncated?: boolean;
  /** History is viewable but the session cannot accept prompts (e.g. opened in DSH desktop). */
  readOnly?: boolean;
  /** True when the desktop lock can be released remotely so the original chat can continue. */
  canTakeover?: boolean;
  /** True when a locked chat can be forked into a writable copy via x/chats/fork. */
  canFork?: boolean;
  /** True when full auto-approve is active for this session. */
  autoApprove?: boolean;
  /** Active permission policy for this session. */
  permissionMode?: PermissionMode;
  /** Human-readable explanation for readOnly mode. */
  notice?: string;
  /** Set when the chat is a fork created because the original was locked on the desktop. */
  forkedFrom?: string;
  /** Optional selected text quote carried into a newly branched chat. */
  seedQuote?: string;
}

export interface ChatBranchRequest {
  chatId: string;
  quote?: string;
  messageText?: string;
  messageRole?: string;
}

export interface WorkspaceBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface WorkspaceBrowseResult {
  path: string;
  parent?: string | null;
  entries: WorkspaceBrowseEntry[];
  roots: string[];
  drives?: string[];
}

export interface GitSummaryResult {
  branch: string;
  status: string;
  diffStat: string;
  diff: string;
  truncated: boolean;
  clean: boolean;
}

export interface HostLogsResult {
  lines: string[];
  path: string;
}

export interface SubagentModelRef {
  provider: string;
  model: string;
  label?: string;
}

export interface SubagentSettings {
  enabled: boolean;
  allowedModels: SubagentModelRef[];
  availableModels?: SubagentModelRef[];
}

export interface ChatNewRequest {
  cwd: string;
  model?: string;
}

export interface ChatNewResult {
  sessionId: string;
  cwd: string;
  configOptions?: unknown[];
  models?: unknown;
  quota?: AgentQuotaInfo;
  permissionMode?: PermissionMode;
  autoApprove?: boolean;
}

export interface UiBootstrapResponse {
  enterPath: string;
  expiresAt: IsoDate;
}

export interface TaskInfo {
  id: string;
  hostId: string;
  agentId: string;
  createdBy?: string;
  status: "running" | "done" | "error" | "cancelled";
  exitCode?: number | null;
  startedAt: IsoDate;
  finishedAt?: IsoDate | null;
  bytes?: number;
}

/* ------------------------------------------------------------------ */
/* Rooms (collaborative shared space)                                  */
/* ------------------------------------------------------------------ */

export type RoomRole = "owner" | "admin" | "member";
export type RoomTeamMode = "manual" | "auto";

export interface RoomMember {
  userId: string;
  displayName: string;
  email: string;
  role: RoomRole;
  joinedAt: IsoDate;
}

export interface RoomInvitation {
  userId: string;
  issuedBy: string;
  createdAt: IsoDate;
  expiresAt: IsoDate;
  used: boolean;
}

/** Incoming room invitation shown to the invited user. */
export interface RoomInvitationView {
  roomId: string;
  roomName: string;
  projectPath: string;
  ownerId: string;
  invitedBy: string;
  invitedByName?: string;
  createdAt: IsoDate;
  expiresAt: IsoDate;
}

export type RoomTeamActorKind = "user" | "host" | "agent";

/** A team participant: a room user, one of their computers, or a single harness on such a computer. */
export interface RoomTeamActor {
  /** Canonical id: `user:<userId>`, `host:<hostId>` or `agent:<hostId>:<agentId>`. */
  id: string;
  kind: RoomTeamActorKind;
  /** Human-readable label filled by the relay (user name, computer name, harness @ computer). */
  label?: string;
  /** Owner of the actor. For users it is the user themself; room membership is required. */
  userId?: string;
  /** Computer id for host/agent actors. */
  hostId?: string;
  /** Harness (host agent) id for agent actors. */
  agentId?: string;
  /** Model picked from the harness catalog. */
  model?: string;
  role?: "leader" | "member" | "expert";
  skills?: string[];
}

/** Known models per harness id. Used to offer model choices for team actors. */
export const HARNESS_MODEL_CATALOG: Record<string, { defaultModel?: string; models: string[] }> = {
  dsh: { defaultModel: "deepseek-v4.1-flash", models: ["deepseek-v4.1-flash", "deepseek-v4-pro", "deepseek-v4.1", "deepseek-flash"] },
  antigravity: { defaultModel: "claude-sonnet-4.6", models: ["claude-sonnet-4.6", "gpt-6.2-sol", "gpt-6.2-astra", "GLM-5.3-Flash"] },
  opencode: { defaultModel: "GLM-4.6", models: ["GLM-4.6", "GLM-5.3-Flash", "deepseek-v4.1-flash", "claude-sonnet-4.6"] },
  zcode: { defaultModel: "GLM-5.3-Flash", models: ["GLM-5.4", "GLM-5.3", "GLM-5.3-Flash", "GLM-5.1", "GLM-5", "GLM-4.7", "GLM-4.6"] },
  codex: { defaultModel: "gpt-6.2-sol", models: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6.1-terra"] },
  claude: { defaultModel: "claude-sonnet-4.6", models: ["claude-sonnet-4.6"] },
  gemini: { defaultModel: "gemini-2.5-pro", models: ["gemini-2.5-pro", "gemini-2.5-flash"] },
  multitool: { defaultModel: "GigaChat-4-Reasoning", models: ["GigaChat-4-Reasoning", "GigaChat 4", "GLM-5.3-Flash", "deepseek-v4.1-flash"] },
};

export function harnessModelCatalog(agentId: string): { defaultModel?: string; models: string[] } {
  const entry = HARNESS_MODEL_CATALOG[agentId];
  if (entry) return { ...entry, models: [...entry.models] };
  return { models: [] };
}

export interface RoomTeamCatalogAgent {
  id: string;
  name: string;
  kind: string;
  version?: string;
  models: string[];
  defaultModel?: string;
  canExecute?: boolean;
}

export interface RoomTeamCatalogHost {
  id: string;
  name: string;
  platform: string;
  version: string;
  online: boolean;
  consented?: boolean;
  ownerId: string;
  ownerName: string;
  agents: RoomTeamCatalogAgent[];
}

export interface RoomTeamCatalogUser {
  id: string;
  displayName: string;
  email: string;
  role: RoomRole;
  hosts: RoomTeamCatalogHost[];
}

/** Everything a room member may add to the room team: members, their computers and harnesses. */
export interface RoomTeamCatalog {
  roomId: string;
  users: RoomTeamCatalogUser[];
}

export interface RoomTeam {
  mode: RoomTeamMode;
  leader?: string;
  /** Selected team actors: users, their computers and individual harnesses with models. */
  members?: RoomTeamActor[];
  subordinates?: Array<string | { harness: string; ids?: string[] }>;
  experts?: Record<string, string>;
  autoFallback?: boolean;
}

export type RoomReviewMode = "off" | "advisory" | "required";

export interface RoomManifestPolicy {
  reviewMode: RoomReviewMode;
  allowSameHarnessReview: boolean;
  allowOwnerConflictOverride: boolean;
  requireSecondOwnerForConflictOverride: boolean;
}

export interface RoomManifestFeatures {
  review: boolean;
  knowledgeVersions: boolean;
  dependencies: boolean;
  writeScopes: boolean;
  artifacts: boolean;
  capabilityAuth: boolean;
}

export interface RoomManifestLimits {
  maxKnowledgeChars: number;
  maxKnowledgeBytes: number;
  maxTaskPromptChars: number;
  maxReviewPromptChars: number;
  maxReviewPackageBytes: number;
  maxBundleBytes: number;
  maxArtifactParts: number;
  maxRawBytes: number;
  maxReportBytes: number;
  maxLogBytes: number;
  maxDiffBytes: number;
  maxArtifactBytes: number;
  maxReviewOutputChars: number;
  maxSummaryChars: number;
  maxLogChars: number;
  maxAcceptanceCriteria: number;
  maxRounds: number;
  maxSubtaskCount: number;
}

/** Contract version for rooms that opt into the Harness space features (design v3.1). */
export const ROOM_PROTOCOL_VERSION = 2 as const;

export const ROOM_MANIFEST_LIMITS: RoomManifestLimits = {
  maxKnowledgeChars: 512000,
  maxKnowledgeBytes: 2097152,
  maxTaskPromptChars: 512000,
  maxReviewPromptChars: 120000,
  maxReviewPackageBytes: 196608,
  maxBundleBytes: 196608,
  maxArtifactParts: 4,
  maxRawBytes: 131072,
  maxReportBytes: 65536,
  maxLogBytes: 131072,
  maxDiffBytes: 131072,
  maxArtifactBytes: 262144,
  maxReviewOutputChars: 24000,
  maxSummaryChars: 8000,
  maxLogChars: 20000,
  maxAcceptanceCriteria: 20,
  maxRounds: 2,
  maxSubtaskCount: 32,
};

export const ROOM_MANIFEST_POLICY: RoomManifestPolicy = {
  reviewMode: "off",
  allowSameHarnessReview: false,
  allowOwnerConflictOverride: false,
  requireSecondOwnerForConflictOverride: true,
};

export const ROOM_MANIFEST_FEATURES: RoomManifestFeatures = {
  review: false,
  knowledgeVersions: false,
  dependencies: false,
  writeScopes: false,
  artifacts: false,
  capabilityAuth: false,
};

/**
 * Room manifest stored at `~/.osnova-deck/shared/rooms/<roomId>/manifest.json`.
 * Absent manifest means legacy schemaVersion 1 / reviewMode off.
 */
export interface RoomManifest {
  schemaVersion: number;
  protocolMin: number;
  roomId: string;
  version: number;
  /** v13 alias of `version`; written equal to `version`. */
  manifestVersion?: number;
  /** Policy mutation counter (starts at 1, increments on policy changes). */
  policyVersion?: number;
  updatedBy?: string;
  createdAt: number;
  updatedAt: number;
  policy: RoomManifestPolicy;
  features: RoomManifestFeatures;
  limits: RoomManifestLimits;
}

export interface RoomManifestPatch {
  policy?: Partial<RoomManifestPolicy>;
  features?: Partial<RoomManifestFeatures>;
  limits?: Partial<RoomManifestLimits>;
}

export interface RoomPolicyView {
  manifest: RoomManifest;
  manifestVersion?: number;
  policyVersion?: number;
  /** False when the manifest was read from a live room host; true when only a cached/legacy fallback is available. */
  policyStale: boolean;
  /** Whether manifest.json exists on the host / was ever cached. */
  exists: boolean;
  protocolMin: number;
}

export interface Room {
  id: string;
  name: string;
  projectPath: string;
  ownerId: string;
  hostId: string;
  members: RoomMember[];
  invitations: RoomInvitation[];
  /** Explicit consent of a computer owner to use their host in this room (hostId -> timestamp). */
  hostConsents?: Record<string, IsoDate>;
  team: RoomTeam;
  createdAt: IsoDate;
  /** Last manifest snapshot received from the room host (relay-side policy cache). */
  manifest?: RoomManifest;
  /** SHA-256 of the canonical manifest response, when known. */
  manifestHash?: string;
  manifestSyncedAt?: IsoDate;
}

export interface RoomTeamView extends RoomTeam {}

/** Room task stored in `<room>/tasks/queue.jsonl` and `<taskId>.json` on the room host. */
export interface RoomTask {
  id: string;
  title: string;
  prompt?: string;
  scope?: string;
  status?: "open" | "in_progress" | "done" | "error" | "cancelled" | string;
  createdAt?: number;
  assignee?: string | null;
  assigneeName?: string | null;
  model?: string | null;
  parentId?: string | null;
  createdBy?: string;
  createdByName?: string;
  attempts?: number;
  maxAttempts?: number;
  dependsOn?: string[];
  startedAt?: number;
  finishedAt?: number | null;
  outcome?: string | null;
  artifact?: string | null;
  summary?: string | null;
  relayTaskId?: string | null;
  [key: string]: unknown;
}

export interface RoomTaskView {
  id: string;
  title: string;
  prompt?: string;
  status: "open" | "in_progress" | "done" | "error" | "cancelled";
  assignee?: string | null;
  assigneeName?: string | null;
  model?: string | null;
  parentId?: string | null;
  attempts?: number;
  maxAttempts?: number;
  outcome?: string | null;
  summary?: string | null;
  artifact?: string | null;
  createdBy?: string;
  createdByName?: string;
  createdAt?: number;
  startedAt?: number;
  finishedAt?: number | null;
  relayTaskId?: string | null;
}

export interface RoomKnowledgeEntry {
  id: string;
  path: string;
  filename: string;
  updatedAt: number;
  source: string;
  title?: string;
  preview?: string;
  bytes?: number;
  version?: number;
  sha256?: string;
  actorId?: string;
  tags?: string[];
  taskId?: string;
}

export interface RoomKnowledgeDocument {
  filename: string;
  path: string;
  source: string;
  updatedAt: number;
  content: string;
  bytes: number;
  title?: string;
  version?: number;
  sha256?: string;
  actorId?: string;
}

export interface RoomMessage {
  id: string;
  authorId: string;
  authorName: string;
  authorRole?: string;
  kind: "user" | "agent" | "system";
  text: string;
  taskId?: string;
  createdAt: number;
}

export interface RoomEvent {
  ts: number;
  type: string;
  agent: string;
  taskId?: string;
  payload?: Record<string, unknown>;
  /** Monotonic room event sequence; legacy events written before v3.1 have no seq (treated as 0). */
  seq?: number;
  eventId?: string;
  actorKind?: "user" | "host" | "agent" | "service" | "system";
}

export interface RoomStreamEvent {
  type: string;
  roomId: string;
  at: IsoDate;
  detail?: Record<string, unknown>;
}

/** Subtask created by the leader engine for a room task. */
export interface RoomLeaderSubtask {
  taskId?: string;
  title: string;
  assignee: string;
  hostId?: string;
  agentId?: string;
  model?: string;
}

/** Result of `POST /v1/rooms/{roomId}/tasks/{taskId}/dispatch` or the `leader` field of task creation. */
export interface RoomLeaderStartResult {
  started: boolean;
  reason?: string;
  parentTaskId: string;
  subtasks?: RoomLeaderSubtask[];
}

export interface TranscriptEntry {
  seq: number;
  at: IsoDate;
  kind: "update" | "permission" | "user" | "assistant";
  payload: unknown;
}

/* ------------------------------------------------------------------ */
/* Tunnel frames (Relay <-> Host)                                      */
/* ------------------------------------------------------------------ */

export interface FrameBase {
  type: string;
  id?: string;
}

export interface HelloFrame extends FrameBase {
  type: "hello";
  hostId: string;
  version: string;
  host: HostInfo;
  /** Ed25519 host signature over JCS{hostId, keyId, nonce, timestamp, hostInfo} (§16.1). */
  keyId?: string;
  timestamp?: number;
  nonce?: string;
  signature?: string;
}
export interface HelloOkFrame extends FrameBase {
  type: "hello-ok";
  publicUrl: string;
  relayHost: string;
  uiMountBase: string;
  serverTime: IsoDate;
  relayKeyId?: string;
  relayPublicKey?: string;
  relayKeyChain?: Array<{ relayKeyId: string; publicKey: string; signedByPrevious: string | null; signature: string; validFrom?: number; validUntil?: number }>;
  keysSnapshot?: SignedSnapshot<Record<string, unknown>>;
}
export interface PingFrame extends FrameBase { type: "ping"; t: number }
export interface PongFrame extends FrameBase { type: "pong"; t: number }

export interface HttpOpenFrame extends FrameBase {
  type: "http.open";
  streamId: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  hasBody: boolean;
}
export interface HttpDataFrame extends FrameBase {
  type: "http.data";
  streamId: string;
  data: string; // base64
}
export interface HttpEndFrame extends FrameBase { type: "http.end"; streamId: string }
export interface HttpAbortFrame extends FrameBase { type: "http.abort"; streamId: string; reason?: string }
export interface HttpResponseFrame extends FrameBase {
  type: "http.response";
  streamId: string;
  status: number;
  headers: Record<string, string | string[]>;
  hasBody: boolean;
}
export interface HttpErrorFrame extends FrameBase {
  type: "http.error";
  streamId: string;
  code: string;
  message: string;
}

export interface WsOpenFrame extends FrameBase {
  type: "ws.open";
  streamId: string;
  path: string;
  headers: Record<string, string>;
}
export interface WsFrame extends FrameBase {
  type: "ws.frame";
  streamId: string;
  opcode: "text" | "binary";
  data: string; // base64
}
export interface WsCloseFrame extends FrameBase {
  type: "ws.close";
  streamId: string;
  code?: number;
  reason?: string;
}

export interface CmdFrame extends FrameBase {
  type: "cmd";
  id: string;
  cmd: string;
  payload?: unknown;
  /** Optional relay-signed command envelope (§16.1). */
  envelope?: CommandEnvelope;
}
export interface CmdResultFrame extends FrameBase {
  type: "cmd.result";
  id: string;
  ok: boolean;
  payload?: unknown;
  error?: { code: string; message: string; details?: unknown };
}

export interface AcpOpenFrame extends FrameBase { type: "acp.open"; channelId: string; agentId: string }
export interface AcpReadyFrame extends FrameBase { type: "acp.ready"; channelId: string }
export interface AcpErrorFrame extends FrameBase {
  type: "acp.error";
  channelId: string;
  error: { code: string; message: string };
}
export interface AcpFrameFrame extends FrameBase { type: "acp.frame"; channelId: string; data: string }
export interface AcpCloseFrame extends FrameBase { type: "acp.close"; channelId: string }

export interface EventFrame extends FrameBase {
  type: "event";
  topic: string;
  payload: unknown;
}

export type TunnelFrame =
  | HelloFrame | HelloOkFrame | PingFrame | PongFrame
  | HttpOpenFrame | HttpDataFrame | HttpEndFrame | HttpAbortFrame | HttpResponseFrame | HttpErrorFrame
  | WsOpenFrame | WsFrame | WsCloseFrame
  | CmdFrame | CmdResultFrame
  | AcpOpenFrame | AcpReadyFrame | AcpErrorFrame | AcpFrameFrame | AcpCloseFrame
  | EventFrame;

/* ------------------------------------------------------------------ */
/* ACP JSON-RPC (subset)                                               */
/* ------------------------------------------------------------------ */

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number | string;
  method: string;
  params?: unknown;
}
export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
  /** Notifications never carry an id; declared optional so generic JSON-RPC values type-check. */
  id?: undefined;
}
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}
export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string;
  result?: unknown;
  error?: JsonRpcErrorObject;
}
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface AcpInitializeResult {
  protocolVersion: number;
  agentInfo?: { name: string; version: string };
  agentCapabilities?: Record<string, unknown>;
  authMethods?: Array<{ id: string; name: string; description?: string }>;
}

export interface AcpContentBlock {
  type: "text" | "image" | "audio" | "resource_link" | "resource";
  text?: string;
  data?: string;
  mimeType?: string;
  uri?: string;
  name?: string;
  resource?: {
    uri: string;
    mimeType?: string;
    text?: string;
    blob?: string;
    name?: string;
  };
}

export interface AcpSessionUpdate {
  sessionId: string;
  update: {
    sessionUpdate: string;
    [key: string]: unknown;
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

export function nowIso(): IsoDate {
  return new Date().toISOString();
}

export function randomId(prefix: string, bytes = 12): string {
  return prefix + "_" + randomBytes(bytes).toString("base64url");
}

export function uiMountFor(hostId: string): string {
  return "/ui/" + hostId + "/";
}

export function isTunnelFrame(value: unknown): value is TunnelFrame {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}

export function parseJsonRpcLine(line: string): JsonRpcMessage | undefined {
  try {
    const value = JSON.parse(line) as JsonRpcMessage;
    if (value && (value as { jsonrpc?: string }).jsonrpc === "2.0") return value;
  } catch {
    // ignore malformed
  }
  return undefined;
}

export function jsonRpcResult(id: number | string, result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

export function jsonRpcError(id: number | string, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, data } };
}

export function isRequest(msg: JsonRpcMessage): msg is JsonRpcRequest {
  return typeof (msg as JsonRpcRequest).method === "string" && (msg as JsonRpcRequest).id !== undefined;
}

export function isNotification(msg: JsonRpcMessage): msg is JsonRpcNotification {
  return typeof (msg as JsonRpcNotification).method === "string" && (msg as JsonRpcNotification).id === undefined;
}

/* ------------------------------------------------------------------ */
/* Harness space v13 — signed primitives, approvals, snapshots, events */
/* ------------------------------------------------------------------ */

export type RunReceiptPhase = "start" | "finish";
export type RunReceiptPurpose = "task" | "review";
export type RunReceiptCoreType = "result" | "review";

/** Normative RunReceipt (receipt.v1): single schema for start/finish, task/review. */
export interface RunReceipt {
  schemaVersion: "receipt.v1";
  receiptId: string;
  phase: RunReceiptPhase;
  startReceiptId?: string | null;
  roomId: string;
  taskId: string;
  purpose: RunReceiptPurpose;
  hostId: string;
  agentId: string;
  actorId: string;
  grantId: string;
  leaseId: string;
  assignmentId?: string | null;
  bundleSha256?: string | null;
  taskVersion?: number | null;
  resultVersion?: number | null;
  promptSha256: string;
  coreType?: RunReceiptCoreType | null;
  resultSha256?: string | null;
  outputSha256?: string | null;
  artifactChecksums?: Record<string, string>;
  rawOutputSha256?: string | null;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  keyId: string;
  signature: string;
}

export interface ExecutionGrant {
  schemaVersion: "grant.v1";
  kind: "execution";
  grantId: string;
  roomId: string;
  taskId: string;
  leaseId: string;
  actorId: string;
  hostId: string;
  agentId: string;
  promptSha256: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  keyId: string;
  signature: string;
}

export interface ReviewGrant {
  schemaVersion: "grant.v1";
  kind: "review";
  grantId: string;
  roomId: string;
  taskId: string;
  assignmentId: string;
  leaseId: string;
  reviewer: string;
  reviewerHostId: string;
  bundleRef: string;
  bundleParts: string[];
  bundleSha256: string;
  taskVersion: number;
  resultVersion: number;
  artifactChecksums: Record<string, string>;
  promptSha256: string;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  keyId: string;
  signature: string;
}

/** Portable result core (resultSha256 = SHA256(JCS(resultCore))). No host-added fields or local paths. */
export interface ResultCore {
  taskId: string;
  version: number;
  origin: "agent" | "orchestration";
  producedBy: string;
  authors: string[];
  model?: string;
  baseTaskVersion: number;
  workspaceFingerprint?: string;
  environment: Record<string, unknown>;
  summary: string;
  artifacts: unknown[];
  changes: Record<string, unknown>;
  checks: unknown[];
  openQuestions: unknown[];
  contextRefs: unknown[];
  reproducibility: Record<string, unknown>;
}

/** Portable review core (reviewSha256 = SHA256(JCS(reviewCore))). */
export interface ReviewCore {
  taskId: string;
  reviewer: string;
  reviewerKind: "agent" | "human";
  assignmentId: string;
  taskVersion: number;
  resultVersion: number;
  artifactChecksums: Record<string, string>;
  bundleSha256: string;
  verdict: "approved" | "changes_requested" | "blocked";
  summary: string;
  criteria: unknown[];
  findings: unknown[];
  checks: unknown[];
  rawOutputSha256: string | null;
  reason: string | null;
  conflictOfInterest: boolean;
}

export interface ReviewLease {
  leaseId: string;
  grantId?: string;
  assignmentId: string;
  taskId: string;
  holder: string;
  handlerHostId: string | null;
  ttlMs: number;
  expiresAt: number;
  heartbeatBy: "relay" | "agent";
  status: "active" | "expired" | "released";
  startReceiptId?: string;
}

export type ApprovalScope = "policy" | "override_review" | "override_resolve";
export type ApprovalRequestStatus = "pending" | "approved" | "used" | "expired" | "cancelled";

export interface ApprovalRequest {
  requestId: string;
  roomId: string;
  scope: ApprovalScope;
  payloadHash: string;
  requesterId: string;
  taskId?: string;
  taskVersion?: number;
  assignmentId?: string;
  baseManifestVersion?: number;
  createdAt: number;
  expiresAt: number;
  status: ApprovalRequestStatus;
  approvalId?: string;
}

export interface ApprovalGrant {
  approvalId: string;
  requestId: string;
  requesterId: string;
  approverId: string;
  scope: ApprovalScope;
  roomId: string;
  taskId?: string;
  taskVersion?: number;
  targetManifestVersion?: number;
  payloadHash: string;
  expiresAt: number;
  grantedAt: number;
  usedAt?: number | null;
  status: "approved" | "used" | "expired" | "revoked";
}

export type SignedSnapshotKind = "keys" | "access" | "bindings";

export interface SignedSnapshot<T = Record<string, unknown>> {
  schemaVersion: 1;
  kind: SignedSnapshotKind;
  relayKeyId: string;
  issuedAt: number;
  expiresAt: number;
  payload: T;
  signature: string;
}

export interface WorkspaceBindingSummary {
  hostId: string;
  roomId: string;
  access: "readwrite" | "readonly" | "none";
  canRunTests: boolean;
  gitCommit: string;
  dirtyDigest: string;
  bindingFingerprint: string;
  revision: number;
  removed?: boolean;
}

export interface SignedBindingsSnapshot extends SignedSnapshot<{
  schemaVersion: number;
  roomId: string;
  generatedAt: number;
  lastRevision: number;
  bindings: WorkspaceBindingSummary[];
}> {}

export interface HostSignedBindingsSync {
  schemaVersion: 1;
  kind: "bindings.sync";
  hostId: string;
  keyId: string;
  revision: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  payload: {
    revision: number;
    roomId: string;
    access: "readwrite" | "readonly" | "none";
    canRunTests: boolean;
    gitCommit: string;
    dirtyDigest: string;
    bindingFingerprint: string;
    removed?: boolean;
  };
  signature: string;
}

export interface RelayPin {
  pinnedRelayKeyId: string;
  relayPublicKey: string;
  pinnedAt: number;
  validUntil?: number;
  chain: Array<{ relayKeyId: string; publicKey: string; signedByPrevious: string | null; signature: string }>;
  previousRelayKeyIds: string[];
  minimumAcceptedVersion: number;
}

export interface CommandEnvelope {
  commandId: string;
  roomId: string;
  actor: { id: string; kind: "user" | "host" | "agent" | "service"; role?: string; scopes?: string[]; userId?: string };
  consentEpoch?: number;
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  payloadSha256: string;
  relayKeyId: string;
  signature: string;
}

export interface RoomStreamEventV2 {
  protocol: 2;
  type: string;
  roomId: string;
  at: IsoDate;
  eventId: string;
  seq: number;
  taskId?: string;
  detail?: Record<string, unknown>;
  legacy?: boolean;
}
