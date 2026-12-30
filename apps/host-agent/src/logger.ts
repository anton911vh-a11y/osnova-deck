import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "@osnova-deck/acp-bridge";

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const ROTATE_CHECK_INTERVAL = 200;

function formatMeta(meta: unknown): string {
  if (meta === undefined || meta === null) return "";
  if (meta instanceof Error) return meta.message;
  if (typeof meta === "string") return meta;
  try {
    return JSON.stringify(meta);
  } catch {
    return String(meta);
  }
}

export function createLogger(home: string, secrets: string[] = []): Logger {
  const dir = join(home, "logs");
  const logFile = join(dir, "host.log");
  let dirReady = false;
  let writes = 0;

  function maybeRotate(): void {
    try {
      const { size } = statSync(logFile);
      if (size >= MAX_LOG_BYTES) {
        renameSync(logFile, logFile + ".1");
      }
    } catch {
      // File may not exist yet.
    }
  }

  function write(level: string, message: string, meta?: unknown): void {
    const extra = formatMeta(meta);
    const combined = extra ? `${message} (${extra})` : message;
    let safe = combined.replace(/[\r\n]+/g, " ");
    for (const secret of secrets) if (secret) safe = safe.replaceAll(secret, "[redacted]");
    try {
      if (!dirReady) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        dirReady = true;
        maybeRotate();
      } else if (++writes >= ROTATE_CHECK_INTERVAL) {
        writes = 0;
        maybeRotate();
      }
      appendFileSync(logFile, `${new Date().toISOString()} ${level} ${safe}\n`, { mode: 0o600 });
    } catch {
      dirReady = false;
      // Logging failures must not interrupt the daemon.
    }
  }
  return {
    debug: () => {},
    info: (message, meta) => write("INFO", message, meta),
    warn: (message, meta) => write("WARN", message, meta),
    error: (message, meta) => write("ERROR", message, meta),
  };
}
