import WebSocket, { type RawData } from "ws";
import { isTunnelFrame, randomId, type EventFrame, type HelloFrame, type TunnelFrame } from "../../protocol/src/index.ts";
import { agentError, ApiError, offline } from "./http.ts";

export const BUFFER_LIMIT = 4 * 1024 * 1024;
type Receiver = (frame: TunnelFrame | undefined) => void;

export interface TunnelCloseInfo {
  code: number;
  reason: string;
  uptimeMs: number;
  timedOut: boolean;
}

export function bytes(data: RawData): Buffer {
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export function closePeer(ws: WebSocket, code?: number, reason = "") {
  const validCode = code !== undefined && (
    (code >= 1000 && code <= 1014 && ![1004, 1005, 1006].includes(code)) || (code >= 3000 && code <= 4999)
  );
  ws.close(validCode ? code : 1011, Buffer.byteLength(reason) <= 123 ? reason : "");
}

export class Tunnel {
  private receivers = new Map<string, Receiver>();
  private paused = new Set<string>();
  private helloReceived = false;
  private lastActivity = Date.now();
  private connectedAt = Date.now();
  private timedOut = false;
  private signCommand?: (cmd: string, payload: unknown, id: string) => Record<string, unknown> | undefined;
  private heartbeat: NodeJS.Timeout;
  private helloTimeout: NodeJS.Timeout;
  lastSeen = new Date().toISOString();

  constructor(
    readonly ws: WebSocket,
    onHello: (frame: HelloFrame) => void,
    onEvent: (frame: EventFrame) => void,
    onClose: (info: TunnelCloseInfo) => void,
    onError: (error: unknown) => void,
    options: { heartbeatMs?: number; idleTimeoutMs?: number; signCommand?: (cmd: string, payload: unknown, id: string) => Record<string, unknown> | undefined } = {},
  ) {
    const heartbeatMs = options.heartbeatMs ?? 25_000;
    const idleTimeoutMs = options.idleTimeoutMs ?? 90_000;
    this.signCommand = options.signCommand;
    const touch = () => {
      this.lastActivity = Date.now();
      this.lastSeen = new Date().toISOString();
    };
    this.helloTimeout = setTimeout(() => ws.terminate(), 10_000);
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastActivity > idleTimeoutMs) {
        this.timedOut = true;
        ws.terminate();
        return;
      }
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.ping(); } catch { /* ignore send errors; close handler will clean up */ }
      }
      this.send({ type: "ping", t: Date.now() });
    }, heartbeatMs);

    ws.on("pong", touch);
    ws.on("ping", touch);
    ws.on("message", (raw, binary) => {
      try {
        const value: unknown = binary ? null : JSON.parse(bytes(raw).toString());
        if (!isTunnelFrame(value)) return ws.close(1002, "Invalid tunnel frame");
        touch();
        if (!this.helloReceived) {
          if (value.type !== "hello") return ws.close(1002, "Expected hello");
          onHello(value);
          this.helloReceived = true;
          this.connectedAt = Date.now();
          clearTimeout(this.helloTimeout);
          return;
        }
        if (value.type === "pong") return;
        if (value.type === "ping") this.send({ type: "pong", t: value.t });
        if (value.type === "event") onEvent(value);
        const id = "streamId" in value ? value.streamId : "channelId" in value ? value.channelId : value.id;
        if (id) this.receivers.get(id)?.(value);
      } catch (error) {
        onError(error);
        ws.close(1002, "Tunnel frame rejected");
      }
    });
    ws.once("close", (code, reasonBuf) => {
      clearInterval(this.heartbeat);
      clearTimeout(this.helloTimeout);
      for (const receive of this.receivers.values()) receive(undefined);
      this.receivers.clear();
      this.paused.clear();
      onClose({
        code,
        reason: reasonBuf.toString("utf8"),
        uptimeMs: Math.max(0, Date.now() - this.connectedAt),
        timedOut: this.timedOut,
      });
    });
  }

  get online() { return this.helloReceived && this.ws.readyState === WebSocket.OPEN; }

  send(frame: TunnelFrame, callback?: (error?: Error) => void) {
    if (this.ws.readyState !== WebSocket.OPEN) {
      callback?.(offline());
      return;
    }
    this.ws.send(JSON.stringify(frame), callback);
  }

  receive(id: string, handler: Receiver) { this.receivers.set(id, handler); }

  finish(id: string) {
    this.receivers.delete(id);
    this.resume(id);
  }

  pause(id: string) {
    this.paused.add(id);
    this.ws.pause();
  }

  resume(id: string) {
    if (this.paused.delete(id) && this.paused.size === 0 && this.ws.readyState === WebSocket.OPEN) this.ws.resume();
  }

  command(cmd: string, payload: unknown) {
    return new Promise<unknown>((resolve, reject) => {
      if (!this.online) return reject(offline());
      const id = randomId("c");
      const finish = () => {
        clearTimeout(timeout);
        this.finish(id);
      };
      const timeout = setTimeout(() => {
        finish();
        reject(new ApiError(504, "agent-error", "Host command timed out"));
      }, 10_000);
      this.receive(id, frame => {
        if (frame && frame.type !== "cmd.result") return;
        finish();
        if (!frame) return reject(offline());
        if (frame.ok) return resolve(frame.payload);
        const details = frame.error;
        reject(new ApiError(details?.code === "agent-not-running" ? 409 : 502, "agent-error",
          details?.message || "Host command failed", details));
      });
      const envelope = this.signCommand?.(cmd, payload, id);
      this.send({ type: "cmd", id, cmd, payload, ...(envelope ? { envelope: envelope as never } : {}) }, error => {
        if (error) {
          finish();
          reject(offline());
        }
      });
    });
  }
}
