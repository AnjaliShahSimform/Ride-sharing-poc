import type { Request, Response } from "express";
import { env } from "../../config/env";
import { addConnection, type SseEvent, type StreamConnection } from "./hub";

// How long the browser's EventSource waits before reconnecting by itself.
const RETRY_MS = 5000;
// setTimeout runs its callback immediately for delays above this (2^31 - 1 ms).
const MAX_TIMER_MS = 2_147_483_647;

// Field names and ids are single-line by definition; strip anything that could end the line.
function oneLine(value: string): string {
  return value.replace(/[\r\n]/g, "");
}

// Frames an event for the wire. Every line of `data` gets its own `data:` prefix, so a
// payload that contains a newline can never end the event early or smuggle in a field.
export function formatSseEvent(e: SseEvent): string {
  let out = `event: ${oneLine(e.event)}\n`;
  if (e.id !== undefined) out += `id: ${oneLine(e.id)}\n`;
  for (const line of e.data.split(/\r\n|\r|\n/)) out += `data: ${line}\n`;
  return `${out}\n`;
}

// GET /api/notifications/stream (behind requireAuth). Holds the response open as a
// Server-Sent Events stream and registers it with the hub; the stream ends on client
// disconnect, when the access token expires, on eviction by a newer stream, or when the
// hub closes it (shutdown / broken socket). Every one of those goes through close().
export function streamHandler(req: Request, res: Response): void {
  // The client may have gone away while the request sat in the async middleware
  // (limiters): writing headers now would only surface as a noisy error.
  if (res.destroyed || req.socket?.destroyed) return;
  const user = req.user!;

  res.status(200);
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  // A long-lived response must not be cut by the socket's idle timeout.
  req.socket.setTimeout(0);
  res.flushHeaders();

  let closed = false;
  let removeFromHub: () => void = () => {};
  let heartbeat: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;

  // The single exit path. Idempotent, so the hub may call it after it has already
  // unregistered this connection, and a client disconnect may race with an expiry.
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    clearTimeout(expiry);
    removeFromHub();
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  const write = (chunk: string): void => {
    // Throwing tells the hub this connection is dead so it drops and closes it.
    if (closed || res.writableEnded || res.destroyed) throw new Error("stream closed");
    res.write(chunk);
  };

  const conn: StreamConnection = {
    send: (e) => write(formatSseEvent(e)),
    close,
  };

  // A reset socket surfaces as an 'error' on the response; the 'close' below does the cleanup.
  res.on("error", () => {});
  res.on("close", close);

  write(`retry: ${RETRY_MS}\n\n`);
  write(": connected\n\n");

  removeFromHub = addConnection(user.sub, conn);

  heartbeat = setInterval(() => {
    try {
      write(": ping\n\n");
    } catch {
      close();
    }
  }, env.SSE_HEARTBEAT_MS);

  // End when the JWT does: EventSource can't refresh a cookie, so the client reconnects
  // (through the normal refresh flow) after this. A token without `exp` can't happen via
  // signToken; if one ever did, fail closed and end the stream at once rather than let it
  // outlive any credential.
  const msLeft = user.exp !== undefined ? user.exp * 1000 - Date.now() : 0;
  expiry = setTimeout(close, Math.min(Math.max(msLeft, 0), MAX_TIMER_MS));
}
