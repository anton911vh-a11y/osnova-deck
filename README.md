# OSnova-deck

**Self-hosted remote control and collaborative workspace for AI coding agents.**  
Start a coding session on your computer, then monitor progress, steer agents, review diffs, approve permissions, or collaborate in shared rooms from your phone, browser, or another desktop — even when your machines sit behind NAT.

[Direct Downloads](#download-installers) · [How to Use](#how-to-use-osnova-deck) · [Try Locally](#try-it-locally) · [Self-hosting](#self-hosting) · [Architecture](#architecture) · [Contributing](#contributing) · [Announcement](https://github.com/anton911vh-a11y/osnova-deck/discussions/4) · [Русский](README.ru.md)

---

## Download Installers

Direct one-click downloads from the latest release ([**v0.0.56**](https://github.com/anton911vh-a11y/osnova-deck/releases/latest)):

| Application | What it is for | Direct Download Links |
| --- | --- | --- |
| **OSnova-deck Host** | Runs in the system tray **on each computer where your AI coding agents are installed** (Codex, Claude Code, OpenCode, Antigravity, DeepSeek Harness). Bundles its own runtime — no separate Node.js install needed. | **macOS (Apple Silicon M1–M4):** [OSnova-deck-Host-0.0.56-mac-arm64.dmg](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Host-0.0.56-mac-arm64.dmg)<br>**macOS (Intel):** [OSnova-deck-Host-0.0.56-mac-x64.dmg](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Host-0.0.56-mac-x64.dmg)<br>**Windows (64-bit):** [OSnova-deck-Host-Setup-0.0.56-x64.exe](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Host-Setup-0.0.56-x64.exe)<br>**Linux (64-bit):** [AppImage](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Host-0.0.56-x86_64.AppImage) · [Debian / Ubuntu `.deb`](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Host-0.0.56-amd64.deb) |
| **OSnova-deck Desktop** | Full desktop control center **for any Mac, Windows, or Linux computer you want to work from** — manage remote hosts, chat with agents, inspect diffs/checkpoints, preview ports, and collaborate in Rooms. | **macOS (Apple Silicon M1–M4):** [OSnova-deck-Desktop-0.0.56-mac-arm64.dmg](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Desktop-0.0.56-mac-arm64.dmg)<br>**macOS (Intel):** [OSnova-deck-Desktop-0.0.56-mac-x64.dmg](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Desktop-0.0.56-mac-x64.dmg)<br>**Windows (64-bit):** [OSnova-deck-Desktop-Setup-0.0.56-x64.exe](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Desktop-Setup-0.0.56-x64.exe)<br>**Linux (64-bit):** [AppImage](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Desktop-0.0.56-x86_64.AppImage) · [Debian / Ubuntu `.deb`](https://github.com/anton911vh-a11y/osnova-deck/releases/download/v0.0.56/OSnova-deck-Desktop-0.0.56-amd64.deb) |
| **OSnova-deck for Android** | Native mobile app to monitor sessions, send prompts, attach screenshots, approve permissions, and run Room commands from anywhere. | **Android 8.0+ APK:** [osnova-deck.apk (Latest)](https://github.com/anton911vh-a11y/osnova-deck/releases/latest/download/osnova-deck.apk) |

> Browse all versions, checksums, `.zip` archives, and release notes on the [**GitHub Releases**](https://github.com/anton911vh-a11y/osnova-deck/releases/latest) page. *(Upgrading from AgentDeck? Update Relay, Host, Desktop, and Android together so all devices use `OSnova-deck` headers and the new heartbeat stability fixes.)*

### About the Installers & First-Launch Tips

- **Which app do I install where?**
  - Install **OSnova-deck Host** on the machine that actually has your code repositories and AI coding tools (`codex`, `claude`, `opencode`, `antigravity`, `dsh`).
  - Install **OSnova-deck Desktop** on your laptop or second computer, and **OSnova-deck for Android** on your phone. *(You can also install both Host and Desktop on the same machine if you want a unified UI for all your local and remote agents!)*
- **macOS (`.dmg`):** Open the `.dmg` and drag the app into **Applications**. Because builds are open-source and ad-hoc signed without Apple notarization, macOS Gatekeeper may show a warning on the very first launch — open it via **Right-click → Open**, or run once in Terminal:
  ```bash
  xattr -dr com.apple.quarantine "/Applications/OSnova-deck Host.app"
  xattr -dr com.apple.quarantine "/Applications/OSnova-deck Desktop.app"
  ```
- **Windows (`Setup-x64.exe`):** Standard per-user NSIS installer — **no Administrator privileges required**. Creates Start Menu and Desktop shortcuts (and registers background tray autostart for OSnova-deck Host). If Windows SmartScreen warns about an unrecognized publisher on first run, click **More info → Run anyway**.
- **Linux (`.AppImage` & `.deb`):**
  - **Portable AppImage:** Run `chmod +x OSnova-deck-*.AppImage` and launch it directly on any modern x86_64 Linux distro.
  - **Ubuntu / Debian `.deb`:** Install with `sudo apt install ./OSnova-deck-Host-0.0.56-amd64.deb` (or `OSnova-deck-Desktop-0.0.56-amd64.deb`).
- **Android (`osnova-deck.apk`):** Download `osnova-deck.apk` on your phone and allow *Install unknown apps* when prompted. Future updates can be checked and installed directly from inside the app (**Settings → Check for updates**).
- **Safe in-place updates:** Both **OSnova-deck Host** and **OSnova-deck Desktop** use independent auto-update channels (`host` and `desktop`). Installing a new version over an existing one preserves all your paired computers, `~/.osnova-deck` settings, workspace allowlists, and saved server profiles.

---

## Demo

[![Codex responds to a question in the OSnova-deck web chat](docs/media/osnova-deck-codex-web-demo.gif)](docs/media/osnova-deck-codex-web-demo.mp4)

A real **Codex** session running on a paired Host machine, streaming live replies through a self-hosted Relay into the OSnova-deck web client. Click the preview to open the full video.

### Local host pairing

![Local OSnova-deck demo showing a healthy Relay, successful pairing, and the host coming online](docs/media/osnova-deck-local-demo.gif)

Verified local run showing a healthy Relay, one-time pairing code claim, and the Host coming online. Follow [Try it locally](#try-it-locally) to reproduce it in two minutes.

---

## How to Use OSnova-deck

OSnova-deck works in three simple layers: your **Relay Server** (the private bridge), **OSnova-deck Host** (running on your dev computers), and **OSnova-deck Desktop / Android / Web** (the apps you control everything from).

### 1. Using OSnova-deck Host (on the computer with your coding agents)

1. **Prepare your coding agents:** Make sure at least one supported tool (**Codex**, **Claude Code**, **OpenCode**, **Antigravity**, **DeepSeek Harness**, or **MultiTool**) is installed and signed in on that computer.
2. **Pair via QR code (recommended) or pairing code:**
   - **Host-initiated QR pairing:** Open **OSnova-deck Host**, enter your **Relay URL** and **Computer Name**, and click **Show QR Code**. Scan it with the **OSnova-deck Android** camera (or open the link in Desktop/Web) to approve pairing — the computer connects automatically.
   - **Classic one-time code:** In Desktop, Android, or Web UI, click **Computers → + Add Computer** to get a 10-minute pairing code (or clickable `osnova-deck://pair?...` link) and enter it in the **Code from app** tab of OSnova-deck Host.
3. **Share one computer with multiple users (Multi-User Mode):** Toggle **Multi-user mode** on the Host dashboard (or in **Access & QR** in Desktop/Android/Web, or via `osnova-deck-host multi-user on`) to let teammates connect using their own accounts. Each collaborator can work with allowed folders and chats, while owner-only actions (logs, deleting agents/host, changing workspaces, revoking members) stay protected. Removing a user immediately closes their active WebSocket and Web UI sessions.
4. **Choose Allowed Folders (Workspaces):** In the **Overview** or **Settings** tab of OSnova-deck Host, add the project directories that remote agents are allowed to access. Agents are strictly sandboxed to those folders and cannot browse outside them.
5. **Let it run in the system tray:** You can close the OSnova-deck Host window at any time — it stays running quietly in your **system tray / menu bar**:
   - **Green icon:** Connected to Relay and ready.
   - **Yellow icon:** Connecting / reconnecting.
   - **Gray icon:** Offline or unpaired.
   - Right-click the tray icon anytime to see agent statuses, **Rescan Agents** after installing a new tool, view logs, or toggle **Launch at Login**.

### 2. Using OSnova-deck Desktop (on Mac, Windows, or Linux)

1. **Sign in to your Relay:**
   - Launch **OSnova-deck Desktop**, enter your **Relay Server URL**, optionally click **Check Server** to verify health, and sign in (or switch to **Register** if creating the first account on a new Relay — the first user automatically becomes the server administrator).
   - You can connect to multiple Relay servers and switch between saved profiles anytime in **Settings** (tokens are encrypted via your OS keychain / credential store).
2. **Manage Computers (`Computers` tab):**
   - See every paired machine, its OS, online status, and discovered agents.
   - Click **Folders** to edit allowed project directories remotely, **Ports** to see running local dev servers (`localhost:3000`, `:5173`, etc.) and open a secure preview, **Logs** to inspect redacted host logs, **Rescan** to detect newly installed agents, or **+ Custom Agent** to register any custom CLI/ACP command.
3. **Work with AI Agents (`Chats` tab):**
   - Select your **Computer** and **Agent** at the top of the left sidebar, search threads, or click the **New Chat (`✎`)** icon to start a fresh conversation in a project folder.
   - Type in the bottom floating composer (`Enter` to send, `Shift+Enter` for a new line), attach files or images with the paperclip button, and switch models right from the pill selector.
   - Expand **Agent Steps** to inspect reasoning and shell/tool executions, or hover any assistant reply to **Quote into context** or **Fork** the thread from that point.
   - Toggle permission mode in the bottom-right corner between **With confirmation** (remote Allow / Allow All / Deny cards appear whenever the agent wants to run an action) and **Full access** (auto-approve).
   - Use the topbar developer tools inside any project chat:
     - **⑂ Git:** Create hidden **Checkpoints** (snapshots your working tree without touching `git status` or `.git/index`), view **Turn Diff**, safely **Rollback**, spin up isolated **Git Worktrees**, or run 1-click **Commit**, **Push**, **Create PR**, and **👁 Watch PR** (background CI/conflict auto-repair).
     - **⇄ Handoff:** Package the conversation within a token budget (stripping heavy thinking traces) and hand it off to a different agent on the same machine (for example, plan in Claude Code → execute in Codex).
     - **Guest 24h:** Generate a temporary 24-hour read-only link (`/guest/...`) for a client or teammate. If a guest sends a message, it waits in your moderation queue until you click **Approve** or **Dismiss**, and you can click **Stop sharing** to revoke access immediately.
4. **Collaborate in Shared Projects (`Rooms` tab) & Run CLI Jobs (`Tasks` tab):**
   - **Rooms:** Create a room linked to a project folder, invite teammates (server admins see a searchable list of registered users; you can also invite by email/ID), configure your multi-agent team in **Configure Team**, and run work straight from the room chat by mentioning `@leader` or `@<agentId>` (e.g. `@codex fix failing tests`).
   - **Tasks:** Pick any CLI agent and folder to launch a standalone background task with live streaming `stdout`/`stderr` output and local run history.

### 3. Using OSnova-deck for Android

1. **Install & Connect to a Relay:**
   - Install [`osnova-deck.apk`](https://github.com/anton911vh-a11y/osnova-deck/releases/latest/download/osnova-deck.apk) and open the app.
   - **Option A — Existing Relay:** Enter your Relay URL (`https://...`) and sign in or register. Self-signed TLS certificates are supported via built-in SHA-256 certificate pinning.
   - **Option B — Deploy a Relay to a clean VPS from your phone:** Use the built-in **SSH VPS Installer** on the welcome/settings screen — enter your VPS IP and SSH credentials, and the app automatically installs and starts `osnova-deck-relay` with TLS on a dedicated port without disturbing existing websites on ports `80` or `443`.
2. **Pair Your Computers:**
   - Open **Computers → + Add Computer** to generate a one-time pairing code, copy one-line install commands for Linux/Windows/macOS, or pair an **OSnova-deck Host** desktop app.
3. **Chat, Attach Photos & Approve Permissions on the Go:**
   - Open any paired computer and tap an agent to read live streaming replies, inspect collapsible **Agent Steps**, switch models, or send screenshots and files from your phone.
   - When an agent asks for permission to run a command or edit files, you receive a notification — tap it to jump straight into the chat and **Allow** or **Deny**. Permission requests stay alive for up to 24 hours, so your agent never crashes if your phone was in your pocket.
   - If a chat is already open on your desktop in exclusive mode, you can read it live or tap **Take over** / **Continue in a fork** right from Android.
4. **Team Rooms & One-Tap Updates:**
   - Open **Rooms** to chat with your team and trigger agents via `@leader` or `@<agentId>` mentions.
   - Open **Settings** anytime to switch servers, manage users (if you are the Relay admin), or update the Android app to the latest release.

---

## Why OSnova-deck?

Most AI coding tools tie you to one terminal on one desk. OSnova-deck connects all of your computers and coding agents to your own Relay server so you can:

- **Control multiple agents from one place:** Works with **Codex**, **Claude Code**, **OpenCode**, **Antigravity**, **DeepSeek Harness (DSH)**, **MultiTool**, and custom CLI/ACP agents.
- **Stay behind NAT safely:** Your Host opens an outbound WSS tunnel to your Relay — no inbound port forwarding, VPN hacks, or exposing your dev machine to the internet.
- **Keep full ownership of your data:** Run the Relay on your own VPS or home server with strict workspace allowlists, `scrypt` password hashing, OS-keyring session storage, and per-user host isolation.

---

## Key Features

### Unified Agent Chat & Desktop Workspace
- **Cross-agent chat UI** with full conversation history, clean streaming Markdown, collapsible agent activity steps (*thinking + tool calls*), model picker, file/screenshot attachments, message quoting, and conversation branching/forking.
- **Modern Desktop client** ([Electron](apps/client-desktop) and lightweight native [Rust/Tauri](rust/osnova-deck-client-tauri) shell) featuring a streamlined project/thread sidebar, slim breadcrumb header, centered hero empty state, and a floating pill composer with live token estimates.
- **Remote permission approvals** with 5 policy modes (*Plan*, *Always ask*, *Basic*, *Project-scoped*, *Allow all*), up to 24-hour wait times, and instant sync across devices.
- **Quota awareness & auto-continue:** Tracks usage windows, warns before hitting limits, and supports scheduling automatic continuation after reset.

### Developer Workflow Tools (Host + Desktop)
- **Local dev-port preview:** Auto-discovers listening dev servers (`localhost:3000`, `:5173`, etc. on ports `>= 1024`) and manages an allowlisted loopback proxy so you can preview running apps securely.
- **Isolated Git Worktrees & Hidden Checkpoints:** Create parallel `git worktree` branches without disturbing your main checkout, capture hidden working-tree snapshots (`refs/osnova-deck/checkpoints/*` via a temporary `GIT_INDEX_FILE` — your `git status` and index stay untouched), inspect **Turn Diff**, and **Rollback** safely with automatic `pre-rollback` backups.
- **Portable Cross-Harness Handoffs:** Compress a conversation into a token-budgeted handoff packet (stripping heavy reasoning traces and image blobs) to seamlessly continue work from one agent to another (e.g., Claude Code ⇄ Codex ⇄ DeepSeek Harness).
- **1-Click Git, Pull Requests & PR Watch:** Commit, push, create GitHub PRs, inspect CI/review status, and enable background **Babysit PR** watching that wakes an agent automatically on CI failures, merge conflicts, or requested changes.

### Collaborative Rooms & Guest Links
- **Shared Rooms:** Bring multiple people, computers, and agents together on a single project. Use `@leader` or `@<agentId>` mentions directly in room chat to dispatch work without manually juggling task boards. Server admins can invite registered users from a built-in directory picker.
- **24-hour Moderated Guest Links:** Share a read-only link (`/guest/<token>`) to a room or thread with no terminal or filesystem access. Guest messages arrive in an owner pre-moderation queue (`202 Accepted`) before ever reaching the agent or chat, and links can be revoked instantly.

### Multi-Host, Mobile & Self-Hosting
- **QR-code pairing & quick phone connect:** Host-initiated reverse QR pairing during onboarding, live connect QR codes with rotation in Host/Desktop/Android/CLI (`osnova-deck-host qr`), plus a built-in Camera2 + ZXing QR scanner in Android and manual 8-character code fallback everywhere.
- **Multi-user mode for shared computers:** Let multiple users connect to the same computer under their own accounts with `owner` vs `collaborator` permissions, server-admin user picker in Desktop and Android, and instant session revocation when a member is removed or multi-user mode is turned off.
- **Multi-host & multi-server:** Pair any number of macOS, Windows, and Linux machines, browse allowed workspaces, inspect redacted logs, and switch between multiple Relay profiles.
- **Android & Web/PWA clients:** Native Kotlin + Jetpack Compose Android app plus a responsive browser/PWA UI served directly by the Relay.
- **One-server admin model:** The first registered account becomes the Relay administrator and can manage users even when public registration is disabled.
- **Full native Rust stack:** Alongside the Node.js/TypeScript implementation, OSnova-deck includes compact native Rust crates for the Relay, Host daemon, Host Tauri app, and Client Tauri app.

---

## Architecture

```text
Android / Web / Desktop Clients  ⇄  Relay Server (TLS, self-hosted)  ⇄  Host Agent (macOS / Windows / Linux)  ⇄  Coding Agents (Codex, Claude, DSH, OpenCode, Antigravity, …)
```

| Component | Path | Description |
| --- | --- | --- |
| **Relay (Node.js)** | [`packages/relay`](packages/relay) | Auth & admin user directory, pairing, WSS tunnel, Web UI reverse proxy, Rooms, and Web/PWA |
| **Relay (Rust)** | [`rust/osnova-deck-relay`](rust/osnova-deck-relay) | Compact `axum` + `tokio` Relay with guest links, moderation, and Git/port command forwarding |
| **Host Agent (Node.js)** | [`apps/host-agent`](apps/host-agent) | Background daemon discovering agents, running ACP/CLI sessions, and tunneling over WSS |
| **Host Agent (Rust)** | [`rust/osnova-deck-host`](rust/osnova-deck-host) | Native host daemon with port discovery, git worktrees, hidden checkpoints, handoffs, and PR watcher |
| **Desktop Client** | [`apps/client-desktop`](apps/client-desktop) · [`rust/osnova-deck-client-tauri`](rust/osnova-deck-client-tauri) | Shared desktop UI powered by Electron or Tauri v2 (`DesktopBridge` IPC) |
| **Host Desktop** | [`apps/host-desktop`](apps/host-desktop) · [`rust/osnova-deck-host-tauri`](rust/osnova-deck-host-tauri) | Tray app and GUI for pairing, daemon supervision, workspaces, and logs |
| **ACP Bridge** | [`packages/acp-bridge`](packages/acp-bridge) | Multi-client JSON-RPC 2.0 ACP hub and permission policy engine |
| **Android Client** | [`android/`](android) | Native Kotlin + Jetpack Compose mobile client |

---

## Try it locally

Install **Node.js 22+**, then run from the repository root:

```bash
npm ci
npm run dev:relay
```

Quick check that the Relay is up (expect `"ok":true`, `"name":"osnova-deck-relay"`, and the current `appVersion`):

```bash
curl -fsS http://127.0.0.1:8787/v1/healthz
```

If `curl` reports `Connection refused`, wait for the Relay to finish starting or check the first terminal for `npm ci` / port 8787 errors.

In a second terminal at the repository root, run the following in Bash. It creates the first account (the Relay administrator) and prints a one-time host pairing code. Use a new password of at least 12 characters.

```bash
read -r -s -p 'Local OSnova-deck password: ' OSNOVA_DECK_PASSWORD
printf '\n'
OSNOVA_DECK_PASSWORD="$OSNOVA_DECK_PASSWORD" node --input-type=module <<'JS'
const base = "http://127.0.0.1:8787";
async function post(path, body, token) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(base + path, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error?.message ?? `HTTP ${response.status}`);
  return result;
}
const { accessToken } = await post("/v1/auth/register", {
  email: "local@example.test",
  displayName: "Local admin",
  password: process.env.OSNOVA_DECK_PASSWORD,
});
const { code } = await post("/v1/pairing/codes", {}, accessToken);
console.log("Pairing code:", code);
JS
unset OSNOVA_DECK_PASSWORD
```

Replace `YOUR_PAIRING_CODE` with the printed code, then pair and start the host:

```bash
npm exec osnova-deck-host -- pair YOUR_PAIRING_CODE --relay http://127.0.0.1:8787
npm exec osnova-deck-host -- run
```

Open [the local web client](http://127.0.0.1:8787/) and sign in as `local@example.test` with the password you entered. Select the paired computer. To start a chat, install and sign in to a supported coding agent on the host.

> To build or run the native Rust/Tauri components, see [`rust/`](rust) and install a stable Rust toolchain (`rustc` / `cargo`).

---

## Self-hosting

1. Deploy your Relay with TLS using [Docker Compose + Caddy](deploy/README.md) or [nginx + systemd](deploy/README-single-server.md).
2. Install **OSnova-deck Host** on each computer that runs coding agents and pair it with your Relay (see the [Host setup guide](docs/HOST_DESKTOP.md)).
3. Connect from a browser, **OSnova-deck Desktop** ([Desktop guide](docs/CLIENT_DESKTOP.md)), or **Android** ([Android build guide](docs/ANDROID_BUILD.md)). Prebuilt installers and APKs are published on [GitHub Releases](https://github.com/anton911vh-a11y/osnova-deck/releases).

---

## Security Model

- Outbound-only WSS tunnel from Host to Relay (no open inbound ports required on dev machines).
- One-time pairing codes and per-host cryptographic tokens.
- Strict workspace directory allowlists and secret redaction in host logs.
- `scrypt` password hashing, refresh-token rotation, and OS keyring storage in the Tauri desktop client.
- 24-hour capability-gated guest links with owner pre-moderation and instant revocation.

---

## Documentation

- [System Specification](docs/SPEC.md)
- [Protocol Reference](docs/PROTOCOL.md)
- [Chat Architecture](docs/CHATS.md)
- [Desktop Client Guide](docs/CLIENT_DESKTOP.md)
- [Host Desktop Guide](docs/HOST_DESKTOP.md)
- [Android Build Guide](docs/ANDROID_BUILD.md)

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) to set up a local checkout, run checks, and open your first pull request. Browse [good first issues](https://github.com/anton911vh-a11y/osnova-deck/labels/good%20first%20issue) for a place to start.

## License

OSnova-deck is released under the [MIT License](LICENSE).
