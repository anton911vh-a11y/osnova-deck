import { contextBridge, ipcRenderer } from "electron";
import type {
  AccessResult, ActionResult, ConnectCodeResult, DesktopState, OSnovaDeckBridge, PairInput,
  QrPairingPollResult, QrPairingStartInput, QrPairingStartResult, SettingsInput,
} from "./shared.ts";

const bridge: OSnovaDeckBridge = {
  getState: () => ipcRenderer.invoke("state:get") as Promise<DesktopState>,
  onState: callback => {
    const listener = (_event: Electron.IpcRendererEvent, state: DesktopState) => callback(state);
    ipcRenderer.on("state", listener);
    return () => ipcRenderer.removeListener("state", listener);
  },
  onNavigate: callback => {
    const listener = (_event: Electron.IpcRendererEvent, view: string) => callback(view);
    ipcRenderer.on("navigate", listener);
    return () => ipcRenderer.removeListener("navigate", listener);
  },
  pair: (input: PairInput) => ipcRenderer.invoke("host:pair", input) as Promise<ActionResult>,
  unpair: () => ipcRenderer.invoke("host:unpair") as Promise<ActionResult>,
  rescan: () => ipcRenderer.invoke("host:rescan") as Promise<ActionResult>,
  updateHostName: (name: string) => ipcRenderer.invoke("host:rename", name) as Promise<ActionResult>,
  addWorkspace: () => ipcRenderer.invoke("workspace:add") as Promise<ActionResult>,
  removeWorkspace: (path: string) => ipcRenderer.invoke("workspace:remove", path) as Promise<ActionResult>,
  updateSettings: (settings: SettingsInput) => ipcRenderer.invoke("settings:update", settings) as Promise<ActionResult>,
  clearDeepLink: () => ipcRenderer.invoke("deeplink:clear") as Promise<ActionResult>,
  openLogsFolder: () => ipcRenderer.invoke("logs:open-folder") as Promise<ActionResult>,
  copyText: (text: string) => ipcRenderer.invoke("clipboard:write", text) as Promise<ActionResult>,
  openExternal: (url: string) => ipcRenderer.invoke("app:open-external", url) as Promise<ActionResult>,
  getAccess: () => ipcRenderer.invoke("host:access-get") as Promise<AccessResult>,
  setMultiUser: (enabled: boolean) => ipcRenderer.invoke("host:access-multi-user", enabled) as Promise<AccessResult>,
  removeMember: (userId: string) => ipcRenderer.invoke("host:access-remove-member", userId) as Promise<ActionResult>,
  createConnectCode: () => ipcRenderer.invoke("host:connect-code") as Promise<ConnectCodeResult>,
  startQrPairing: (input: QrPairingStartInput) => ipcRenderer.invoke("host:qr-pair-start", input) as Promise<QrPairingStartResult>,
  pollQrPairing: () => ipcRenderer.invoke("host:qr-pair-poll") as Promise<QrPairingPollResult>,
  cancelQrPairing: () => ipcRenderer.invoke("host:qr-pair-cancel") as Promise<ActionResult>,
  quit: () => ipcRenderer.invoke("app:quit") as Promise<void>,
};

contextBridge.exposeInMainWorld("osnovaDeck", bridge);
