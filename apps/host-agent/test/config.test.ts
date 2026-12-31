import { mkdtempSync, mkdirSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTerminalQr } from "../src/cli.ts";
import { AgentRegistry } from "../src/agentRegistry.ts";
import { browseWorkspaces, readHostLogs } from "../src/hostTools.ts";
import { createLogger } from "../src/logger.ts";
import { osnovaDeckHome, configPath, defaultWorkspaces, loadAgentPrefs, loadConfig, removeConfig, saveConfig } from "../src/config.ts";
import { validateCwd } from "../src/util.ts";
import { serviceContents } from "../src/service.ts";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "osnova-deck-config-"));
  vi.stubEnv("OSNOVA_DECK_HOME", home);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe("config", () => {
  it("writes a private atomic config under OSNOVA_DECK_HOME and removes it idempotently", () => {
    const config = {
      hostId: "h_test", hostToken: "secret", hostName: "Test", version: "1.0.0",
      relayUrl: "https://relay.example", pairedAt: "2026-01-01T00:00:00.000Z",
      agents: [], allowedWorkspaces: [home],
    };
    expect(osnovaDeckHome()).toBe(home);
    expect(loadConfig()).toBeUndefined();
    saveConfig(config);
    saveConfig({ ...config, hostName: "Updated" });
    expect(loadConfig()).toEqual({ ...config, hostName: "Updated" });
    expect(statSync(configPath()).mode & 0o777).toBe(0o600);
    expect(readdirSync(home)).toEqual(["config.json"]);
    removeConfig();
    removeConfig();
    expect(loadConfig()).toBeUndefined();
  });

  it("uses workspace defaults when absent", () => {
    writeFileSync(configPath(), JSON.stringify({
      hostId: "h_test", hostToken: "secret", hostName: "Test", version: "1.0.0",
      relayUrl: "https://relay.example", pairedAt: "2026-01-01T00:00:00.000Z",
    }));
    expect(loadConfig()?.allowedWorkspaces).toEqual(defaultWorkspaces());
  });

  it("returns empty prefs instead of throwing when agent-prefs.json is corrupt", () => {
    writeFileSync(join(home, "agent-prefs.json"), "{ not valid json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(loadAgentPrefs(home)).toEqual({});
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("quotes service paths and preserves the OSnova-deck home", () => {
    const path = '/opt/agent & tools/node"$%/host.mjs';
    expect(serviceContents("darwin", path, home, home)).toContain("&amp; tools/node&quot;$%");
    const linux = serviceContents("linux", path, home, home);
    expect(linux).toContain('tools/node\\"$$%%/host.mjs');
    expect(linux).toContain(`Environment="OSNOVA_DECK_HOME=${home}"`);
  });
});

describe("cwd validation", () => {
  it("accepts descendants and checks resolved paths against directory boundaries", async () => {
    const root = join(home, "work");
    const nested = join(root, "nested");
    const sibling = root + "-sibling";
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling);
    symlinkSync(sibling, join(root, "escape"));
    symlinkSync(nested, join(home, "inside"));
    writeFileSync(join(root, "file"), "");
    const canonical = await validateCwd(nested, [root]);
    expect(await validateCwd(join(home, "inside"), [root])).toBe(canonical);
    expect(await validateCwd(root, [root])).toBe(canonical.slice(0, -"/nested".length));
    await expect(validateCwd(sibling, [root])).rejects.toMatchObject({ code: "forbidden" });
    await expect(validateCwd(join(root, "escape"), [root])).rejects.toMatchObject({ code: "forbidden" });
    await expect(validateCwd("relative", [root])).rejects.toMatchObject({ code: "bad-request" });
    await expect(validateCwd(join(root, "file"), [root])).rejects.toMatchObject({ code: "bad-request" });
    await expect(validateCwd(join(root, "missing"), [root])).rejects.toMatchObject({ code: "bad-request" });
  });

  it("renders a scannable Unicode half-block terminal QR with full quiet zone", () => {
    const qr = renderTerminalQr("https://relay.example.com/connect?code=7K4M-9Q2P");
    const lines = qr.split("\n");
    expect(lines.length).toBeGreaterThan(15);
    expect(lines[0]).toMatch(/^█+$/);
    expect(lines[lines.length - 1]).toMatch(/^█+$/);
    const width = lines[0].length;
    expect(lines.every(line => line.length === width)).toBe(true);
  });

  it("preserves zcode chat capability and custom acp chat capability when reloading customized agents from config.json", async () => {
    const fakeBin = join(home, "fake-agent-bin");
    writeFileSync(fakeBin, "#!/bin/sh\necho 1.2.3\n", { mode: 0o700 });
    const cfg = {
      hostId: "h_reg",
      hostToken: "secret",
      hostName: "RegTest",
      version: "0.0.45",
      relayUrl: "https://relay.example",
      pairedAt: "2026-01-01T00:00:00.000Z",
      allowedWorkspaces: [home],
      agents: [
        { id: "zcode", name: "ZCode", kind: "exec" as const, command: fakeBin, args: [], builtin: true, enabled: true },
        { id: "opencode", name: "OpenCode", kind: "acp" as const, command: fakeBin, args: ["acp"], builtin: true, enabled: true },
        { id: "my-acp", name: "My ACP", kind: "acp" as const, command: fakeBin, args: [], builtin: false, enabled: true },
      ],
    };
    saveConfig(cfg, home);
    const registry = new AgentRegistry(cfg, home, () => {});
    await registry.initialize();
    const list = registry.list();
    const zcode = list.find(a => a.id === "zcode");
    expect(zcode?.capabilities.chat).toBe(true);
    expect(zcode?.capabilities.exec).toBe(true);
    const opencode = list.find(a => a.id === "opencode");
    expect(opencode?.capabilities.acp).toBe(true);
    expect(opencode?.capabilities.chat).toBe(true);
    expect(opencode?.capabilities.webUi).toBe(false);
    const customAcp = list.find(a => a.id === "my-acp");
    expect(customAcp?.capabilities.acp).toBe(true);
    expect(customAcp?.capabilities.chat).toBe(true);
    expect(customAcp?.capabilities.webUi).toBe(false);
  });

  it("restricts collaborator workspace browsing, tail-reads large host logs cleanly, and logs metadata with secret redaction", async () => {
    const allowedRoot = join(home, "allowed");
    const subDir = join(allowedRoot, "project-a");
    const outsideDir = join(home, "outside-secret");
    mkdirSync(subDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    // Collaborator (restrictToAllowed = true) cannot escape allowedRoot
    await expect(browseWorkspaces([allowedRoot], outsideDir, true)).rejects.toThrow();
    const restrictedAtRoot = await browseWorkspaces([allowedRoot], allowedRoot, true);
    expect(restrictedAtRoot.parent).toBeNull();
    expect(restrictedAtRoot.entries.map(e => e.name)).toEqual(["project-a"]);

    // Owner (restrictToAllowed = false) can browse parent/outside directories
    const ownerBrowse = await browseWorkspaces([allowedRoot], home, false);
    expect(ownerBrowse.entries.map(e => e.name)).toEqual(["allowed", "outside-secret"]);

    // Logger records meta details and redacts secrets; readHostLogs tail-reads >128 KiB without partial leading line
    const logger = createLogger(home, ["TOP_SECRET_TOK"]);
    logger.warn("Connection warning", new Error("failed with TOP_SECRET_TOK"));
    const initialLogs = await readHostLogs(home, Number.NaN);
    expect(initialLogs.lines.at(-1)).toContain("Connection warning (failed with [redacted])");
    expect(initialLogs.lines.at(-1)).not.toContain("TOP_SECRET_TOK");

    const huge = Array.from({ length: 3500 }, (_, i) => `entry-${String(i).padStart(5, "0")}-${"z".repeat(48)}`).join("\n") + "\n";
    writeFileSync(join(home, "logs", "host.log"), huge);
    const tailed = await readHostLogs(home, 50);
    expect(tailed.lines).toHaveLength(50);
    expect(tailed.lines[0]).toMatch(/^entry-\d{5}-z+$/);
    expect(tailed.lines.at(-1)).toBe(`entry-03499-${"z".repeat(48)}`);
  });
});
