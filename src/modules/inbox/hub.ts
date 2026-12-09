import type { NotificationItem } from "./types";

// In-process registry of open SSE streams, keyed by user. It knows nothing about HTTP:
// the stream endpoint wraps each response in a StreamConnection. Redis fan-out across
// processes lives elsewhere and simply calls deliver() on each web process.

export const MAX_STREAMS_PER_USER = 5;

export interface SseEvent {
  event: string;
  id?: string;
  data: string;
}

export interface StreamConnection {
  send(e: SseEvent): void;
  close(): void;
}

// A Set keeps insertion order, so the first entry is the oldest connection.
const connections = new Map<string, Set<StreamConnection>>();
// Set by closeAllConnections() at shutdown: a stream that arrives afterwards (its request
// was still in the auth/limiter middleware, or came in on a keep-alive socket) is closed at
// once instead of registering, so it cannot hold server.close() open.
let closing = false;

function unregister(userId: string, conn: StreamConnection): void {
  const set = connections.get(userId);
  if (!set) return;
  set.delete(conn);
  // Never leave an empty entry behind (it would leak one Map slot per user ever seen).
  if (set.size === 0) connections.delete(userId);
}

// A connection that is broken must not stop the caller from finishing its loop.
function closeQuietly(conn: StreamConnection): void {
  try {
    conn.close();
  } catch {
    // already closed or socket gone; nothing left to clean up
  }
}

function evict(userId: string, conn: StreamConnection): void {
  // Unregister first so the evicted stream can never be picked for a delivery
  // that happens while it is being torn down.
  unregister(userId, conn);
  try {
    // Lets the client tell an eviction from a normal end and not reconnect by itself.
    conn.send({ event: "evicted", data: "{}" });
  } catch {
    // best effort: the stream is being closed anyway
  }
  closeQuietly(conn);
}

// Registers a stream and returns its remove() function (safe to call any number of times).
export function addConnection(userId: string, conn: StreamConnection): () => void {
  if (closing) {
    closeQuietly(conn);
    return () => {};
  }
  let set = connections.get(userId);
  if (!set) {
    set = new Set();
    connections.set(userId, set);
  }
  while (set.size >= MAX_STREAMS_PER_USER) {
    const oldest = set.values().next().value as StreamConnection;
    evict(userId, oldest);
  }
  set.add(conn);
  return () => unregister(userId, conn);
}

export function deliver(userId: string, item: NotificationItem): void {
  const set = connections.get(userId);
  if (!set) return;
  const event: SseEvent = { event: "notification", id: item.id, data: JSON.stringify(item) };
  // Iterate a copy: send() may remove its own connection and we drop broken ones as we go.
  for (const conn of [...set]) {
    try {
      conn.send(event);
    } catch {
      unregister(userId, conn);
      closeQuietly(conn);
    }
  }
}

// For shutdown: close every stream exactly once and leave the hub empty.
// After it the hub refuses new connections (see `closing`).
export function closeAllConnections(): void {
  closing = true;
  const all = [...connections.values()].flatMap((set) => [...set]);
  connections.clear();
  for (const conn of all) closeQuietly(conn);
}

// Tests only: undo closeAllConnections()'s refusal so the next test can register streams
// again (test files share this module across their tests).
export function reopenHub(): void {
  closing = false;
}

export function connectionCount(userId?: string): number {
  if (userId !== undefined) return connections.get(userId)?.size ?? 0;
  let total = 0;
  for (const set of connections.values()) total += set.size;
  return total;
}
