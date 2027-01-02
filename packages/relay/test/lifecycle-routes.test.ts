import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { AuthResponse, PairingClaimResponse, PairingCode, TunnelFrame } from "../../protocol/src/index.ts";
import { createRelayServer, type RelayOptions } from "../src/server.ts";

const loginData = { email: "OWNER@example.com", password: "example password", displayName: "Owner" };
const meta = { name: "Test Mac", platform: "darwin-arm64", version: "1.0.0", agents: [{ id: "dsh", name: "DSH", kind: "acp", capabilities: { acp: true }, status: "running" }] };
const cleanup: Array<() => Promise<void>> = [];

afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

const body = <T>(res: Response) => res.json() as Promise<T>;
const authorization = (token: string) => ({ Authorization: "Bearer " + token });

async function setup(options: Partial<RelayOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "osnova-routes-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const relay = await createRelayServer({ port: 0, dataDir: dir, ...options });
  cleanup.push(relay.close);
  const api = (path: string, method = "GET", data?: unknown, token?: string, headers?: Record<string, string>) =>
    fetch(relay.url + path, {
      method, body: data === undefined ? undefined : JSON.stringify(data),
      headers: { ...(data === undefined ? {} : { "Content-Type": "application/json" }),
        ...(token ? { Authorization: "Bearer " + token } : {}), ...headers },
    });
  const register = async () => {
    const res = await api("/v1/auth/register", "POST", loginData);
    expect(res.status).toBe(201);
    return body<AuthResponse>(res);
  };
  const pair = async (token: string) => {
    const code = await body<PairingCode>(await api("/v1/pairing/codes", "POST", undefined, token));
    const res = await api("/v1/pairing/claim", "POST", { code: code.code, host: meta });
    expect(res.status).toBe(200);
    return body<PairingClaimResponse>(res);
  };
  return { relay, dir, api, register, pair };
}

type Env = Awaited<ReturnType<typeof setup>>;

function connect(env: Env, host: PairingClaimResponse) {
  const ws = new WebSocket(env.relay.url.replace(/^http/, "ws") + "/v1/tunnel", undefined, {
    headers: { ...authorization(host.hostToken), "X-OSnova-deck-Host-Id": host.hostId, "X-OSnova-deck-Version": "1" },
  });
  ws.on("error", () => {});
  cleanup.push(async () => {
    if (ws.readyState === WebSocket.CLOSED) return;
    const closed = new Promise<void>(resolve => ws.once("close", () => resolve()));
    ws.terminate();
    await closed;
  });
  return ws;
}

/** Connects a fake room host that records every command and replies with `handler(cmd, payload)`. */
async function fakeRoomHost(env: Env, host: PairingClaimResponse, handler: (cmd: string, payload: Record<string, unknown>) => Record<string, unknown>) {
  const ws = connect(env, host);
  const seen: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
  const send = (frame: TunnelFrame) => ws.send(JSON.stringify(frame));
  const asRecord = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  const hello = new Promise<TunnelFrame>(resolve => {
    ws.on("message", data => {
      const frame = JSON.parse(data.toString()) as TunnelFrame;
      if (frame.type === "hello-ok") { resolve(frame); return; }
      if (frame.type === "ping") { send({ type: "pong", t: frame.t }); return; }
      if (frame.type === "cmd") {
        seen.push({ cmd: frame.cmd, payload: asRecord(frame.payload) });
        send({ type: "cmd.result", id: frame.id, ok: true, payload: handler(frame.cmd, asRecord(frame.payload)) });
      }
    });
  });
  await once(ws, "open");
  send({ type: "hello", hostId: host.hostId, version: meta.version,
    host: { ...meta, agents: [{ id: "dsh", name: "DSH", kind: "acp", status: "running", builtin: true }], allowedWorkspaces: [] } });
  await hello;
  return { ws, seen, send };
}

describe("relay approvals, start and bindings routes", () => {
  it("proxies approval request/grant and serves approval-requests/grants", async () => {
    const env = await setup();
    const owner = await env.register();
    const roomHost = await env.pair(owner.accessToken);
    let approvalId = "ap-1";
    const seenApproval = { requestPayload: null as unknown, grantPayload: null as unknown, getPayload: null as unknown };
    await fakeRoomHost(env, roomHost, (cmd, payload) => {
      if (cmd === "rooms.approvals.request") {
        seenApproval.requestPayload = payload;
        return { requestId: "apreq-000001", payloadHash: "hash-1", expiresAt: new Date(Date.now() + 600000).toISOString(), status: "pending" };
      }
      if (cmd === "rooms.approvals.grant") {
        seenApproval.grantPayload = payload;
        return { approvalId, requestId: payload.requestId, status: "approved" };
      }
      if (cmd === "rooms.approvals.get") {
        seenApproval.getPayload = payload;
        if (payload.requestId) return { requestId: payload.requestId, status: "granted" };
        if (payload.approvalId) return { approvalId: payload.approvalId, status: "approved" };
        return {};
      }
      return {};
    });
    const created = await env.api("/v1/rooms", "POST", { name: "Approvals room", projectPath: "/work", hostIds: [roomHost.hostId] }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;

    const req = await env.api(`/v1/rooms/${roomId}/approvals`, "POST", { scope: "policy", payloadHash: "hash-1" }, owner.accessToken);
    expect(req.status).toBe(201);
    const reqBody = await body<{ requestId: string }>(req);
    expect(reqBody.requestId).toBe("apreq-000001");
    expect(seenApproval.requestPayload).toMatchObject({ scope: "policy", payloadHash: "hash-1" });

    const grant = await env.api(`/v1/rooms/${roomId}/approvals/apreq-000001/grant`, "POST", { payloadHash: "hash-1" }, owner.accessToken);
    expect(grant.status).toBe(200);
    expect(await body<{ approvalId: string }>(grant)).toEqual({ approvalId: "ap-1", requestId: "apreq-000001", status: "approved" });
    expect(seenApproval.grantPayload).toMatchObject({ requestId: "apreq-000001" });

    const getReq = await env.api(`/v1/rooms/${roomId}/approval-requests/apreq-000001`, "GET", undefined, owner.accessToken);
    expect(getReq.status).toBe(200);
    expect(seenApproval.getPayload).toMatchObject({ requestId: "apreq-000001" });

    const getGrant = await env.api(`/v1/rooms/${roomId}/approval-grants/ap-1`, "GET", undefined, owner.accessToken);
    expect(getGrant.status).toBe(200);
    expect(seenApproval.getPayload).toMatchObject({ approvalId: "ap-1" });
  });

  it("proxies task/review start, heartbeat and release commands", async () => {
    const env = await setup();
    const owner = await env.register();
    const roomHost = await env.pair(owner.accessToken);
    const calls: Array<{ cmd: string; payload: Record<string, unknown> }> = [];
    await fakeRoomHost(env, roomHost, (cmd, payload) => {
      calls.push({ cmd, payload });
      return { ok: true };
    });
    const created = await env.api("/v1/rooms", "POST", { name: "Start room", projectPath: "/work", hostIds: [roomHost.hostId] }, owner.accessToken);
    const roomId = (await body<{ room: { id: string } }>(created)).room.id;

    const start = await env.api(`/v1/rooms/${roomId}/tasks/rtask-000001/start`, "POST", { grant: { grantId: "g1" } }, owner.accessToken);
    expect(start.status).toBe(200);
    expect(calls[0]).toMatchObject({ cmd: "rooms.tasks.start", payload: { taskId: "rtask-000001" } });

    const reviewStart = await env.api(`/v1/rooms/${roomId}/tasks/rtask-000001/reviews/asg-1/start`, "POST", {}, owner.accessToken);
    expect(reviewStart.status).toBe(200);
    expect(calls[1]).toMatchObject({ cmd: "rooms.reviews.start", payload: { taskId: "rtask-000001", assignmentId: "asg-1" } });

    const heartbeat = await env.api(`/v1/rooms/${roomId}/tasks/rtask-000001/reviews/asg-1/heartbeat`, "POST", {}, owner.accessToken);
    expect(heartbeat.status).toBe(200);
    expect(calls[2]).toMatchObject({ cmd: "rooms.reviews.heartbeat", payload: { taskId: "rtask-000001", assignmentId: "asg-1" } });

    const release = await env.api(`/v1/rooms/${roomId}/tasks/rtask-000001/reviews/asg-1/release`, "POST", {}, owner.accessToken);
    expect(release.status).toBe(200);
    expect(calls[3]).toMatchObject({ cmd: "rooms.reviews.release", payload: { taskId: "rtask-000001", assignmentId: "asg-1" } });
  });

  it("enforces revision anti-replay on host bindings sync", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const hostHeaders = { "X-OSnova-deck-Host-Id": host.hostId } as Record<string, string>;
    const binding = (revision: number, access = "readwrite", removed = false) => ({
      schemaVersion: 1, kind: "bindings.sync", hostId: host.hostId, keyId: "k1", revision,
      issuedAt: Date.now(), expiresAt: Date.now() + 60_000, nonce: "n" + revision,
      payload: { revision, roomId: "room-x", access, canRunTests: true, gitCommit: "abc", dirtyDigest: "dd", bindingFingerprint: "abc:dd", ...(removed ? { removed: true } : {}) },
      signature: "sig",
    });
    const post = (data: unknown) => env.api("/v1/hosts/me/bindings", "POST", data, host.hostToken, hostHeaders);

    const first = await post(binding(1));
    expect(first.status).toBe(200);
    expect(await body<{ revision: number }>(first)).toMatchObject({ revision: 1, access: "readwrite" });

    // Replaying the same revision is rejected (409 stale-binding).
    expect((await post(binding(1))).status).toBe(409);
    // Advancing to revision 2 succeeds...
    expect((await post(binding(2))).status).toBe(200);
    // ...and an older revision is rejected as stale.
    expect((await post(binding(1))).status).toBe(409);

    // removal/access:none is terminal for its revision...
    const removed = await post(binding(3, "none", true));
    expect(removed.status).toBe(200);
    expect((await post(binding(3, "none", true))).status).toBe(409);
    // ...until a greater revision re-enables the binding.
    const reenabled = await post(binding(4, "readwrite"));
    expect(reenabled.status).toBe(200);
    expect((await post(binding(4, "readwrite"))).status).toBe(409);
  });

  it("rejects malformed bindings sync payloads", async () => {
    const env = await setup();
    const owner = await env.register();
    const host = await env.pair(owner.accessToken);
    const hostHeaders = { "X-OSnova-deck-Host-Id": host.hostId } as Record<string, string>;
    const post = (data: unknown) => env.api("/v1/hosts/me/bindings", "POST", data, host.hostToken, hostHeaders);
    expect((await post({ schemaVersion: 1, kind: "wrong" })).status).toBe(400);
    expect((await post({ schemaVersion: 1, kind: "bindings.sync", revision: 1, payload: {} })).status).toBe(400);
    expect((await post({ schemaVersion: 1, kind: "bindings.sync", revision: 1, payload: { roomId: "room-x", access: "bogus" } })).status).toBe(400);
  });
});