import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createRelayServer } from "../../../packages/relay/src/server.ts";
import { HostController } from "../src/host.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it("stops the daemon before updating config so its final write cannot overwrite changes", async () => {
  const home = await mkdtemp(join(tmpdir(), "osnova-deck-host-controller-"));
  dirs.push(home);
  const configPath = join(home, "config.json");
  await writeFile(configPath, JSON.stringify({
    relayUrl: "https://relay.example.com:8444", hostId: "h1", hostToken: "token", hostName: "Old",
    version: "1.0.0", allowedWorkspaces: [home], agents: [], pairedAt: "2026-01-01T00:00:00.000Z",
  }));
  const entrypoint = join(home, "fake-entry.mjs");
  await writeFile(entrypoint, `import fs from "node:fs";
const file = process.env.OSNOVA_DECK_HOME + "/config.json";
process.on("SIGTERM", () => {
  try {
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    config.hostName = "DaemonWrite";
    fs.writeFileSync(file, JSON.stringify(config));
  } catch {}
  process.exit(0);
});
setInterval(() => {}, 1000);
`);
  const controller = new HostController({
    home, entrypoint, execPath: process.execPath, appVersion: "1.0.0", platform: process.platform,
  });
  try {
    controller.tick();
    await new Promise(resolve => setTimeout(resolve, 120));
    const result = await controller.updateHostName("Renamed");
    expect(result).toEqual({ ok: true });
    const saved = JSON.parse(await readFile(configPath, "utf8")) as { hostName: string };
    expect(saved.hostName).toBe("Renamed");
  } finally {
    await controller.shutdown();
  }
});

it("pairs via host-initiated QR session, generates connect QR codes, and manages multi-user collaborators", async () => {
  const home = await mkdtemp(join(tmpdir(), "osnova-deck-host-qr-"));
  const relayDir = await mkdtemp(join(tmpdir(), "osnova-deck-relay-qr-"));
  dirs.push(home, relayDir);
  const entrypoint = join(home, "fake-entry.mjs");
  await writeFile(entrypoint, "setInterval(() => {}, 1000);\n");

  const relay = await createRelayServer({ host: "127.0.0.1", port: 0, dataDir: relayDir, allowRegistration: true });
  const controller = new HostController({
    home, entrypoint, execPath: process.execPath, appVersion: "0.0.55", platform: process.platform,
  });

  const api = async (path: string, method: string, body?: unknown, token?: string) => {
    const headers: Record<string, string> = {};
    if (body !== undefined) headers["content-type"] = "application/json";
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(relay.url + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: res.status === 204 ? {} : await res.json() as Record<string, unknown> };
  };

  try {
    const ownerReg = await api("/v1/auth/register", "POST", {
      email: "owner@example.com", password: "correct horse battery staple", displayName: "Owner",
    });
    const guestReg = await api("/v1/auth/register", "POST", {
      email: "guest@example.com", password: "correct horse battery staple", displayName: "Guest",
    });
    const ownerToken = ownerReg.data.accessToken as string;
    const guestToken = guestReg.data.accessToken as string;
    const guestUserId = (guestReg.data.user as { id: string }).id;

    // 1. Start reverse QR pairing session from the PC Host app.
    const started = await controller.startQrPairing({ relay: relay.url, name: "Workstation" });
    expect(started.ok).toBe(true);
    expect(started.session?.code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(started.session?.connectUrl).toContain("/connect?pair=");

    // 2. Poll before approval -> pending.
    expect(await controller.pollQrPairing()).toEqual({ ok: true, status: "pending" });

    // 3. Owner approves the QR session from their phone.
    const approved = await api("/v1/pairing/host-sessions/approve", "POST", {
      code: started.session!.code, multiUser: false,
    }, ownerToken);
    expect(approved.status).toBe(200);

    // 4. PC Host polls again -> approved, saves config.json, becomes paired.
    const polled = await controller.pollQrPairing();
    expect(polled).toMatchObject({ ok: true, status: "approved", ownerName: "Owner" });
    expect(controller.getState().paired).toBe(true);
    expect(controller.getState().config?.hostName).toBe("Workstation");

    // 5. PC Host creates a QR connect code for phones.
    const qrRes = await controller.createConnectCode();
    expect(qrRes.ok).toBe(true);
    expect(qrRes.connect?.connectUrl).toContain("/connect?code=");
    expect(qrRes.connect?.multiUser).toBe(false);

    // 6. Guest cannot connect while multiUser is false.
    const denied = await api("/v1/hosts/connect", "POST", { code: qrRes.connect!.code }, guestToken);
    expect(denied.status).toBe(403);

    // 7. PC Host enables multi-user mode -> guest connects -> appears in access list.
    const enabled = await controller.setMultiUser(true);
    expect(enabled.ok).toBe(true);
    expect(enabled.access?.multiUser).toBe(true);

    const joined = await api("/v1/hosts/connect", "POST", { code: qrRes.connect!.code }, guestToken);
    expect(joined.status).toBe(200);

    const accessAfterJoin = await controller.getAccess();
    expect(accessAfterJoin.ok).toBe(true);
    expect(accessAfterJoin.access?.members).toHaveLength(1);
    expect(accessAfterJoin.access?.members[0].userId).toBe(guestUserId);

    // 8. PC Host kicks guest -> member list becomes empty.
    const kicked = await controller.removeMember(guestUserId);
    expect(kicked.ok).toBe(true);
    expect(kicked.access?.members).toHaveLength(0);

    // 9. PC Host disables multi-user mode cleanly.
    const disabled = await controller.setMultiUser(false);
    expect(disabled.ok).toBe(true);
    expect(disabled.access?.multiUser).toBe(false);

    // 10. Large log files (>128 KiB) are tail-read cleanly without partial leading lines.
    await mkdir(join(home, "logs"), { recursive: true });
    const bigLines = Array.from({ length: 4000 }, (_, i) => `line-${String(i).padStart(5, "0")}-${"x".repeat(48)}`).join("\n") + "\n";
    await writeFile(join(home, "logs", "host.log"), bigLines);
    const state = controller.getState();
    expect(state.logs).toHaveLength(220);
    expect(state.logs[0]).toMatch(/^line-\d{5}-x+$/);
    expect(state.logs.at(-1)).toBe(`line-03999-${"x".repeat(48)}`);
  } finally {
    await controller.shutdown();
    await relay.close();
  }
});
