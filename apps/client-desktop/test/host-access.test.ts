import { beforeEach, expect, test, vi } from "vitest";

const api = {
  listHosts: vi.fn(async () => []),
  listAdminUsers: vi.fn(async () => [
    { id: "u_admin", email: "admin@example.com", displayName: "Admin", role: "admin", hostCount: 1 },
    { id: "u_existing", email: "bob@example.com", displayName: "Bob", role: "user", hostCount: 0 },
    { id: "u_alice", email: "alice@example.com", displayName: "Alice", role: "user", hostCount: 1 },
  ]),
  getHostAccess: vi.fn(async () => ({
    hostId: "h1",
    hostName: "Work Mac",
    ownerId: "u_admin",
    ownerName: "Admin",
    multiUser: true,
    members: [{ userId: "u_existing", email: "bob@example.com", displayName: "Bob", role: "collaborator", addedAt: "2026-12-27T00:00:00Z" }],
  })),
  createHostConnectCode: vi.fn(async () => ({
    hostId: "h1",
    hostName: "Work Mac",
    code: "7K4M-9Q2P",
    expiresAt: "2026-12-28T00:00:00Z",
    multiUser: true,
    connectUrl: "https://relay.example.com/connect?code=7K4M-9Q2P",
    deepLink: "osnova-deck://connect?relay=https%3A%2F%2Frelay.example.com&code=7K4M-9Q2P&host=h1",
  })),
  addHostMember: vi.fn(async (_hostId: string, userId: string) => ({
    access: {
      hostId: "h1",
      hostName: "Work Mac",
      ownerId: "u_admin",
      ownerName: "Admin",
      multiUser: true,
      members: [
        { userId: "u_existing", email: "bob@example.com", displayName: "Bob", role: "collaborator", addedAt: "2026-12-27T00:00:00Z" },
        { userId, email: "alice@example.com", displayName: "Alice", role: "collaborator", addedAt: "2026-12-28T00:00:00Z" },
      ],
    },
    host: { id: "h1" },
  })),
};

Object.defineProperty(globalThis, "window", {
  configurable: true,
  value: { osnovaDeck: api, confirm: () => true, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout },
});
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: { getElementById: () => null },
});

const { S } = await import("../src/renderer/state.ts");
const hosts = await import("../src/renderer/hosts.ts");
const modals = await import("../src/renderer/modals.ts");

beforeEach(() => {
  vi.clearAllMocks();
  S.auth = {
    authenticated: true,
    origin: "https://relay.example.com",
    user: { id: "u_admin", email: "admin@example.com", displayName: "Admin", role: "admin" },
    profiles: [],
  };
  S.hosts = [{
    id: "h1",
    name: "Work Mac",
    platform: "darwin",
    version: "0.0.45",
    online: true,
    pairedAt: "2026-12-27T00:00:00Z",
    agents: [],
    accessRole: "owner",
    multiUser: true,
  }];
  S.hostAccessModal = null;
});

test("host access modal loads registered server users for admins, filters them, and adds a selected user", async () => {
  hosts.openHostAccessModal("h1");
  for (let i = 0; i < 15 && (S.hostAccessModal?.loading || S.hostAccessModal?.loadingUsers); i++) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
  expect(api.listAdminUsers).toHaveBeenCalledTimes(1);
  expect(api.getHostAccess).toHaveBeenCalledWith("h1");

  const root = { innerHTML: "" };
  const prevGet = document.getElementById;
  document.getElementById = (id: string) => (id === "modal-root" ? (root as unknown as HTMLElement) : null);
  try {
    modals.renderModal();
    expect(root.innerHTML).toContain("Пользователи сервера");
    expect(root.innerHTML).toContain("Alice");
    expect(root.innerHTML).toContain('data-action="host-access-pick-user"');
    expect(root.innerHTML).toContain('data-user="u_alice"');
    // Already-connected collaborator and owner/self must not appear in pickable candidates.
    expect(root.innerHTML).not.toContain('data-user="u_admin"');
    expect(root.innerHTML).not.toContain('data-action="host-access-pick-user" data-user="u_existing"');

    hosts.setHostAccessUserQuery("zzz");
    modals.renderModal();
    expect(root.innerHTML).toContain("Никто не найден по запросу.");

    hosts.setHostAccessUserQuery("alice");
    modals.renderModal();
    expect(root.innerHTML).toContain("Alice");

    await hosts.addHostMemberById("u_alice", "Alice");
    expect(api.addHostMember).toHaveBeenCalledWith("h1", "u_alice");
    hosts.setHostAccessUserQuery("");
    modals.renderModal();
    expect(root.innerHTML).toContain("Все зарегистрированные пользователи уже имеют доступ.");
  } finally {
    document.getElementById = prevGet;
  }
});
