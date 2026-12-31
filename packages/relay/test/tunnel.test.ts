import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { Tunnel, type TunnelCloseInfo } from "../src/tunnel.ts";

const servers: WebSocketServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

describe("Relay Tunnel heartbeat", () => {
  it("stays online on non-pong activity and closes on idle timeout with metadata", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    servers.push(wss);
    await once(wss, "listening");
    const addr = wss.address() as { port: number };

    let closeInfo: TunnelCloseInfo | undefined;
    let pingsSeen = 0;

    wss.on("connection", ws => {
      new Tunnel(
        ws,
        () => {},
        () => {},
        info => { closeInfo = info; },
        () => {},
        { heartbeatMs: 40, idleTimeoutMs: 160 },
      );
    });

    // Disable autoPong so we can simulate a half-open dead peer after stopping manual pings.
    const client = new WebSocket(`ws://127.0.0.1:${addr.port}`, { autoPong: false });
    await once(client, "open");
    client.on("message", raw => {
      const msg = JSON.parse(raw.toString()) as { type: string };
      if (msg.type === "ping") pingsSeen++;
    });
    client.send(JSON.stringify({
      type: "hello",
      hostId: "h_test",
      version: "0.0.45",
      host: { name: "Test", platform: "darwin-arm64", version: "0.0.45", agents: [] },
    }));

    // Keep sending normal WS pings (no JSON pong!) longer than multiple heartbeatMs intervals.
    const keepAlive = setInterval(() => {
      if (client.readyState === WebSocket.OPEN) client.ping();
    }, 50);
    await new Promise(resolve => setTimeout(resolve, 260));
    clearInterval(keepAlive);

    expect(client.readyState).toBe(WebSocket.OPEN);
    expect(pingsSeen).toBeGreaterThanOrEqual(2);
    expect(closeInfo).toBeUndefined();

    // Stop all traffic and verify idle timeout terminates with timedOut: true.
    await once(client, "close");
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(closeInfo?.timedOut).toBe(true);
    expect(closeInfo?.uptimeMs).toBeGreaterThanOrEqual(200);
  });
});
