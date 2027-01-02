import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { hostname, release } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { HOST_ID_HEADER, nowIso, type PairingClaimRequest } from "@osnova-deck/protocol";
import { encodeQrMatrix } from "@osnova-deck/protocol/qr";
import { discoverAgents, AgentRegistry } from "./agentRegistry.ts";
import { osnovaDeckHome, defaultWorkspaces, loadConfig, readJson, removeConfig, saveConfig, type HostConfig } from "./config.ts";
import { installService, uninstallService } from "./service.ts";
import { loadOrCreateHostIdentity, sha256Hex, signHostPayload } from "./roomCrypto.ts";
import { HostError, record, relayOrigin, string } from "./util.ts";

export function detectPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  osRelease: string = release(),
  macProductVersion?: string,
  linuxPrettyName?: string,
): string {
  const base = `${platform}-${arch}`;
  let label = "";
  if (platform === "darwin") {
    let ver = macProductVersion?.trim();
    if (ver === undefined) {
      const res = spawnSync("sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2_000 });
      ver = res.status === 0 ? res.stdout.trim() : "";
    }
    label = ver ? `macOS ${ver}` : "macOS";
  } else if (platform === "win32") {
    const match = /^10\.0\.(\d+)/.exec(osRelease.trim());
    if (match) {
      const build = Number(match[1]);
      label = build >= 22000 ? "Windows 11" : "Windows 10";
    } else if (/^\d+/.test(osRelease.trim())) {
      label = `Windows ${osRelease.trim()}`;
    } else {
      label = "Windows";
    }
  } else if (platform === "linux") {
    let pretty = linuxPrettyName?.trim();
    if (pretty === undefined) {
      try {
        const raw = readFileSync("/etc/os-release", "utf8");
        const m = /^PRETTY_NAME=(?:"([^"]+)"|'([^']+)'|(\S+))/m.exec(raw);
        pretty = (m?.[1] ?? m?.[2] ?? m?.[3] ?? "").trim();
      } catch {
        pretty = "";
      }
    }
    label = pretty || (osRelease ? `Linux ${osRelease}` : "Linux");
  }
  const full = label ? `${base} · ${label}` : base;
  return full.length > 80 ? full.slice(0, 80).trimEnd() : full;
}

export const PLATFORM = detectPlatform();
const VERSION = "0.0.59";

const usage = `osnova-deck-host pair <CODE> --relay <URL> [--name <NAME>]
osnova-deck-host run
osnova-deck-host status
osnova-deck-host qr
osnova-deck-host access
osnova-deck-host multi-user <on|off>
osnova-deck-host kick <USER_ID>
osnova-deck-host unpair
osnova-deck-host install-service [--start]
osnova-deck-host uninstall-service`;

export function renderTerminalQr(payload: string): string {
  const { size, modules } = encodeQrMatrix(payload);
  const margin = 4;
  const total = size + margin * 2;
  const dark = (x: number, y: number): boolean => {
    const mx = x - margin;
    const my = y - margin;
    if (mx < 0 || my < 0 || mx >= size || my >= size) return false;
    return modules[my * size + mx];
  };
  const lines: string[] = [];
  for (let y = 0; y < total; y += 2) {
    let line = "";
    for (let x = 0; x < total; x++) {
      const top = dark(x, y);
      const bot = y + 1 < total ? dark(x, y + 1) : false;
      // Invert for typical dark terminal backgrounds (light quiet zone = full block).
      line += top && bot ? " " : top && !bot ? "▄" : !top && bot ? "▀" : "█";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

async function hostSelfApi(
  config: HostConfig,
  method: string,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${config.hostToken}`,
    [HOST_ID_HEADER]: config.hostId,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  let response: Response;
  try {
    response = await fetch(new URL(path, config.relayUrl), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new HostError("host-offline", "Could not reach the relay server");
  }
  const text = await response.text();
  let parsed: Record<string, unknown> = {};
  if (text) {
    try {
      parsed = record(JSON.parse(text));
    } catch {
      parsed = {};
    }
  }
  if (!response.ok) {
    const errObj = parsed.error && typeof parsed.error === "object" ? parsed.error as Record<string, unknown> : {};
    const msg = typeof errObj.message === "string" && errObj.message ? errObj.message : `Relay request failed (HTTP ${response.status})`;
    throw new HostError("bad-request", msg);
  }
  return parsed;
}

export function daemonStatusPath(home: string): string {
  return join(home, "status.json");
}

export function isAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function pair(code: string, relay: string, name: string, home: string): Promise<HostConfig> {
  const relayUrl = relayOrigin(relay);
  const agents = (await discoverAgents()).map(({ info: { id, name, kind, version, capabilities } }) =>
    ({ id, name, kind, version, capabilities }));
  const identity = await loadOrCreateHostIdentity(home);
  const nonce = randomUUID();
  const hostPublicKey = identity.publicKey;
  const proof = signHostPayload(identity, {
    codeHash: sha256Hex(code), hostPublicKey, keyId: identity.keyId, nonce, hostName: name, platform: PLATFORM,
  });
  const body: PairingClaimRequest = {
    code, host: { name, version: VERSION, platform: PLATFORM, agents },
    keyId: identity.keyId, hostPublicKey, nonce, proof,
  };
  let response: Response;
  try {
    response = await fetch(new URL("/v1/pairing/claim", relayUrl), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new HostError("host-offline", "Could not reach the relay to claim the pairing code");
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new HostError("bad-request", `Pairing failed (HTTP ${response.status})`);
  }
  const claim = record(await response.json());
  if (typeof claim.relayKeyId === "string" && typeof claim.relayPublicKey === "string") {
    const certificate = claim.hostCertificate && typeof claim.hostCertificate === "object" ? claim.hostCertificate as Record<string, unknown> : undefined;
    writeFileSync(join(home, "relay-pin.json"), JSON.stringify({
      pinnedRelayKeyId: claim.relayKeyId, relayPublicKey: claim.relayPublicKey, pinnedAt: Date.now(), minimumAcceptedVersion: 1,
      previousRelayKeyIds: [], chain: [{ relayKeyId: claim.relayKeyId, publicKey: claim.relayPublicKey, signedByPrevious: null, signature: "" }],
      ...(certificate ? { hostCertificate: certificate } : {}),
    }, null, 2) + "\n", { mode: 0o600 });
  }
  const config: HostConfig = {
    relayUrl, hostId: string(claim.hostId, "hostId"), hostToken: string(claim.hostToken, "hostToken"),
    hostName: name, version: VERSION, allowedWorkspaces: defaultWorkspaces(), agents: [], pairedAt: nowIso(),
  };
  if (!/^[\w-]+$/.test(config.hostId) || !/^[\x21-\x7e]+$/.test(config.hostToken)) {
    throw new HostError("bad-request", "Relay returned invalid host credentials");
  }
  saveConfig(config, home);
  return config;
}

export async function cli(
  argv: string[], entrypoint: string, run: (config: HostConfig, home: string) => Promise<void>,
): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return;
  }
  const home = osnovaDeckHome();
  const output = (value: string) => process.stdout.write(value + "\n");
  if (!(command === "pair" || command === "install-service" || command === "multi-user" || command === "kick") && args.length) {
    throw new HostError("bad-request", usage);
  }
  switch (command) {
    case "pair": {
      let parsed;
      try {
        parsed = parseArgs({
          args, options: { relay: { type: "string" }, name: { type: "string" } }, allowPositionals: true,
        });
      } catch {
        throw new HostError("bad-request", usage);
      }
      const [code] = parsed.positionals;
      if (parsed.positionals.length !== 1 || !parsed.values.relay) throw new HostError("bad-request", usage);
      const name = string(parsed.values.name ?? hostname(), "host name").trim();
      const config = await pair(string(code, "pairing code").trim(), parsed.values.relay, name, home);
      output(config.hostId);
      break;
    }
    case "run": {
      const config = loadConfig(home);
      if (!config) throw new HostError("bad-request", "Host is not paired. Run osnova-deck-host pair first.");
      await run(config, home);
      break;
    }
    case "status": {
      const config = loadConfig(home);
      if (!config) { output("Host is not paired"); break; }
      const saved = readJson(daemonStatusPath(home));
      let snapshot: Record<string, unknown> | undefined;
      if (saved !== undefined) snapshot = record(saved);
      const running = snapshot?.hostId === config.hostId && isAlive(snapshot.pid);
      let agents = running && Array.isArray(snapshot?.agents) ? snapshot.agents : undefined;
      if (!agents) {
        const registry = new AgentRegistry(config, home, () => {});
        await registry.initialize();
        agents = registry.list();
      }
      const summary = agents.map(({ id, name, kind, status, version }) => ({ id, name, kind, status, version }));
      output(JSON.stringify({
        hostId: config.hostId, name: config.hostName, relayUrl: config.relayUrl, pairedAt: config.pairedAt,
        version: config.version, allowedWorkspaces: config.allowedWorkspaces,
        tunnel: running ? snapshot?.tunnel : "offline", agents: summary,
      }, null, 2).replaceAll(config.hostToken, "[redacted]"));
      break;
    }
    case "qr": {
      const config = loadConfig(home);
      if (!config) throw new HostError("bad-request", "Host is not paired. Run osnova-deck-host pair first.");
      const data = await hostSelfApi(config, "POST", "/v1/host/connect-code", {});
      const connectUrl = string(data.connectUrl, "connectUrl");
      const code = string(data.code, "code");
      const multi = data.multiUser === true ? "ON" : "OFF";
      output(renderTerminalQr(connectUrl));
      output(`\nCode: ${code}\nURL:  ${connectUrl}\nMulti-user mode: ${multi}`);
      break;
    }
    case "access": {
      const config = loadConfig(home);
      if (!config) throw new HostError("bad-request", "Host is not paired. Run osnova-deck-host pair first.");
      const data = await hostSelfApi(config, "GET", "/v1/host/access");
      output(JSON.stringify(data.access ?? data, null, 2));
      break;
    }
    case "multi-user": {
      if (args.length !== 1 || (args[0] !== "on" && args[0] !== "off")) {
        throw new HostError("bad-request", "Usage: osnova-deck-host multi-user <on|off>");
      }
      const config = loadConfig(home);
      if (!config) throw new HostError("bad-request", "Host is not paired. Run osnova-deck-host pair first.");
      const data = await hostSelfApi(config, "PATCH", "/v1/host/access", { multiUser: args[0] === "on" });
      output(JSON.stringify(data.access ?? data, null, 2));
      break;
    }
    case "kick": {
      if (args.length !== 1 || !args[0].trim()) {
        throw new HostError("bad-request", "Usage: osnova-deck-host kick <USER_ID>");
      }
      const config = loadConfig(home);
      if (!config) throw new HostError("bad-request", "Host is not paired. Run osnova-deck-host pair first.");
      const data = await hostSelfApi(config, "DELETE", `/v1/host/access/members/${encodeURIComponent(args[0].trim())}`);
      output(JSON.stringify(data.access ?? data, null, 2));
      break;
    }
    case "unpair":
      removeConfig(home);
      output("Local pairing removed");
      break;
    case "install-service":
      if (args.length > 1 || (args.length === 1 && args[0] !== "--start")) throw new HostError("bad-request", usage);
      if (args[0] === "--start" && !loadConfig(home)) throw new HostError("bad-request", "Pair the host before starting the service");
      output(installService(entrypoint, home, args[0] === "--start"));
      break;
    case "uninstall-service":
      uninstallService();
      output("Service removed");
      break;
    default:
      throw new HostError("bad-request", usage);
  }
}
