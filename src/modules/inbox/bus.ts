import { logger } from "../../lib/logger";
import { redis } from "../../lib/redis";
import { deliver } from "./hub";
import type { NotificationItem } from "./types";

// Fan-out of live notifications across web processes (spec §5.3). With Redis, a
// notification is PUBLISHed once and every web process, this one included, delivers it
// from its subscriber: exactly one delivery path. Without Redis (or when Redis is down)
// it is delivered to this process's streams directly. Either way the row is already in
// the inbox, so a lost push only means the client sees it on its next fetch.

export const INBOX_CHANNEL = "inbox:notifications";

interface BusMessage {
  userId: string;
  item: NotificationItem;
}

function deliverLocally(userId: string, item: NotificationItem): void {
  try {
    deliver(userId, item);
  } catch (err) {
    logger.warn({ err }, "Local delivery of a live notification failed");
  }
}

// Never throws: a failed push must not fail the request that caused it.
export async function publishNotification(userId: string, item: NotificationItem): Promise<void> {
  // isReady, not isOpen: an open client may be reconnecting, and with the offline queue
  // disabled the PUBLISH would only fail; skip straight to local delivery.
  if (redis?.isReady) {
    try {
      await redis.publish(INBOX_CHANNEL, JSON.stringify({ userId, item } satisfies BusMessage));
      return;
    } catch (err) {
      logger.warn({ err }, "Inbox PUBLISH failed; delivering to this process's streams only");
    }
  }
  deliverLocally(userId, item);
}

function parseMessage(message: string): BusMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(message);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { userId, item } = parsed as Partial<BusMessage>;
  if (typeof userId !== "string" || userId === "") return undefined;
  if (typeof item !== "object" || item === null || typeof item.id !== "string") return undefined;
  return { userId, item };
}

function onMessage(message: string): void {
  const parsed = parseMessage(message);
  if (!parsed) {
    logger.warn("Ignoring a malformed inbox bus message");
    return;
  }
  deliverLocally(parsed.userId, parsed.item);
}

type Subscriber = ReturnType<NonNullable<typeof redis>["duplicate"]>;

let subscriber: Subscriber | undefined;
// SUBSCRIBE is sent once. node-redis keeps the channel's listener and re-sends SUBSCRIBE
// itself on every reconnect (its socket initiator resubscribes before "ready"), so a
// later "ready" must not subscribe again. If the first SUBSCRIBE fails (connection lost
// mid-flight) the listener is not registered and the next "ready" retries.
let subscribed = false;
let subscribing = false;

async function subscribeOnce(sub: Subscriber): Promise<void> {
  if (subscribed || subscribing || subscriber !== sub) return;
  subscribing = true;
  try {
    await sub.subscribe(INBOX_CHANNEL, onMessage);
    if (subscriber === sub) subscribed = true;
  } catch (err) {
    logger.warn({ err }, "Inbox SUBSCRIBE failed; retrying when Redis reconnects");
  } finally {
    subscribing = false;
  }
}

// Web process only (the worker has no streams). Never throws and never blocks boot:
// with Redis down, node-redis keeps reconnecting in the background and we subscribe on
// the first "ready".
export async function startInboxSubscriber(): Promise<void> {
  if (!redis || subscriber) return;
  let sub: Subscriber;
  try {
    sub = redis.duplicate();
  } catch (err) {
    logger.error({ err }, "Could not create the inbox subscriber");
    return;
  }
  subscriber = sub;

  // An unhandled 'error' event would crash the process; one is emitted per failed
  // reconnect attempt, so log like src/lib/redis.ts: the first in full, then every 30s.
  let lastLoggedAt = 0;
  sub.on("error", (err: unknown) => {
    const now = Date.now();
    if (lastLoggedAt === 0) {
      logger.warn({ err }, "Inbox subscriber lost Redis; live notifications from other processes pause until it reconnects");
    } else if (now - lastLoggedAt > 30_000) {
      logger.warn({ code: (err as { code?: string }).code }, "Inbox subscriber still disconnected from Redis");
    } else {
      return;
    }
    lastLoggedAt = now;
  });
  sub.on("ready", () => {
    lastLoggedAt = 0;
    void subscribeOnce(sub);
  });

  sub.connect().catch(() => undefined);
}

export async function stopInboxSubscriber(): Promise<void> {
  const sub = subscriber;
  subscriber = undefined;
  const wasSubscribed = subscribed;
  subscribed = false;
  if (!sub) return;
  try {
    if (wasSubscribed && sub.isReady) {
      // Bounded: shutdown must not wait on a stalled socket.
      await Promise.race([sub.unsubscribe(INBOX_CHANNEL), new Promise((r) => setTimeout(r, 1_000).unref())]);
    }
  } catch (err) {
    logger.warn({ err }, "Inbox UNSUBSCRIBE failed");
  }
  try {
    // destroy(), not close(): it ends the socket at once, even mid-reconnect.
    if (sub.isOpen) sub.destroy();
  } catch (err) {
    logger.warn({ err }, "Closing the inbox subscriber failed");
  }
}
