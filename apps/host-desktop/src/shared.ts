import type { AgentCapabilities, AgentInfo, HostAccessInfo, HostConnectCode, HostMember } from "@osnova-deck/protocol";

export type { HostAccessInfo, HostConnectCode, HostMember };

export type TunnelState = "online" | "connecting" | "offline" | "stopped" | "starting";

export type AgentCapabilitiesView = Partial<AgentCapabilities>;

export interface AgentView extends Omit<AgentInfo, "kind" | "status" | "builtin" | "capabilities"> {
  kind: string;
  status: string;
  capabilities?: AgentCapabilitiesView;
}

export interface HostConfigView {
  relayUrl: string;
  hostId: string;
  hostName: string;
  version: string;
  pairedAt: string;
  allowedWorkspaces: string[];
}

export interface DaemonView {
  running: boolean;
  owned: boolean;
  pid: number | null;
  tunnel: TunnelState;
  lastExitCode: number | null;
  lastExitAt: string | null;
  restartAt: string | null;
  error: string | null;
}

export interface DesktopPrefs {
  autoStart: boolean;
  minimizeToTray: boolean;
  /** Prevent system suspension while the Host is running (screen may still sleep). */
  keepAwake: boolean;
}

export interface PairLink {
  relay: string;
  code: string;
  name?: string;
}

export interface DesktopState {
  paired: boolean;
  appVersion: string;
  hostVersion: string;
  platform: string;
  machineName: string;
  home: string;
  config: HostConfigView | null;
  daemon: DaemonView;
  agents: AgentView[];
  logs: string[];
  prefs: DesktopPrefs;
  deepLink: PairLink | null;
  busy: string | null;
  lastError: string | null;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
}

export interface PairInput {
  relay: string;
  code: string;
  name: string;
}

export interface SettingsInput {
  autoStart?: boolean;
  minimizeToTray?: boolean;
  keepAwake?: boolean;
}

export interface AccessResult {
  ok: boolean;
  access?: HostAccessInfo;
  error?: string;
}

export interface ConnectCodeResult {
  ok: boolean;
  connect?: HostConnectCode;
  error?: string;
}

export interface QrPairingStartInput {
  relay: string;
  name: string;
}

export interface QrPairingSessionView {
  sessionId: string;
  code: string;
  expiresAt: string;
  connectUrl: string;
  deepLink: string;
  relay: string;
  hostName: string;
}

export interface QrPairingStartResult {
  ok: boolean;
  session?: QrPairingSessionView;
  error?: string;
}

export interface QrPairingPollResult {
  ok: boolean;
  status?: "pending" | "approved" | "expired";
  ownerName?: string;
  error?: string;
}

export interface OSnovaDeckBridge {
  getState(): Promise<DesktopState>;
  onState(callback: (state: DesktopState) => void): () => void;
  onNavigate(callback: (view: string) => void): () => void;
  pair(input: PairInput): Promise<ActionResult>;
  unpair(): Promise<ActionResult>;
  rescan(): Promise<ActionResult>;
  updateHostName(name: string): Promise<ActionResult>;
  addWorkspace(): Promise<ActionResult>;
  removeWorkspace(path: string): Promise<ActionResult>;
  updateSettings(settings: SettingsInput): Promise<ActionResult>;
  clearDeepLink(): Promise<ActionResult>;
  openLogsFolder(): Promise<ActionResult>;
  copyText(text: string): Promise<ActionResult>;
  openExternal(url: string): Promise<ActionResult>;
  getAccess(): Promise<AccessResult>;
  setMultiUser(enabled: boolean): Promise<AccessResult>;
  removeMember(userId: string): Promise<AccessResult>;
  createConnectCode(): Promise<ConnectCodeResult>;
  startQrPairing(input: QrPairingStartInput): Promise<QrPairingStartResult>;
  pollQrPairing(): Promise<QrPairingPollResult>;
  cancelQrPairing(): Promise<ActionResult>;
  quit(): Promise<void>;
}
