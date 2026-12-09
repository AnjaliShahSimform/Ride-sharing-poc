import { afterEach, describe, expect, it, vi } from "vitest";

// A stand-in for src/lib/redis's shared client, swapped per test.
const state = vi.hoisted(() => ({ redis: undefined as unknown }));
vi.mock("../../src/lib/redis", () => ({
  get redis() {
    return state.redis;
  },
  closeRedis: async () => undefined,
}));
// Keeps the run quiet; the warnings themselves are expected in some tests.
vi.mock("../../src/lib/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

import {
  INBOX_CHANNEL,
  publishNotification,
  startInboxSubscriber,
  stopInboxSubscriber,
} from "../../src/modules/inbox/bus";
import { addConnection, closeAllConnections, reopenHub, type StreamConnection } from "../../src/modules/inbox/hub";
import type { NotificationItem } from "../../src/modules/inbox/types";

function fakeConn() {
  return { send: vi.fn(), close: vi.fn() } satisfies StreamConnection;
}

function item(id = "n1"): NotificationItem {
  return {
    id,
    type: "BOOKING_CONFIRMED",
    title: "Booked",
    body: "Your seat is booked",
    link: "/bookings",
    createdAt: "2026-12-09T10:00:00.000Z",
    readAt: null,
  };
}

// A duplicate() client: records its listeners so a test can fire "ready" and messages.
function fakeSubscriber() {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  let onMessage: ((message: string) => void) | undefined;
  const sub = {
    isOpen: true,
    isReady: true,
    on: vi.fn((event: string, fn: (...args: unknown[]) => void) => {
      handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      return sub;
    }),
    connect: vi.fn(async () => sub),
    subscribe: vi.fn(async (_channel: string, listener: (message: string) => void) => {
      onMessage = listener;
    }),
    unsubscribe: vi.fn(async () => undefined),
    destroy: vi.fn(),
    emit(event: string, ...args: unknown[]) {
      for (const fn of handlers.get(event) ?? []) fn(...args);
    },
    message(message: string) {
      onMessage?.(message);
    },
  };
  return sub;
}

afterEach(async () => {
  await stopInboxSubscriber();
  closeAllConnections();
  reopenHub();
  state.redis = undefined;
});

describe("publishNotification", () => {
  it("without Redis, publishNotification delivers locally", async () => {
    const conn = fakeConn();
    addConnection("u1", conn);

    await publishNotification("u1", item());

    expect(conn.send).toHaveBeenCalledTimes(1);
    expect(conn.send.mock.calls[0][0]).toMatchObject({ event: "notification", id: "n1" });
  });

  it("with Redis, it PUBLISHes on INBOX_CHANNEL and does not deliver locally", async () => {
    const publish = vi.fn(async () => 1);
    state.redis = { isOpen: true, isReady: true, publish };
    const conn = fakeConn();
    addConnection("u1", conn);

    await publishNotification("u1", item());

    expect(INBOX_CHANNEL).toBe("inbox:notifications");
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(INBOX_CHANNEL, JSON.stringify({ userId: "u1", item: item() }));
    expect(conn.send).not.toHaveBeenCalled();
  });

  it("if PUBLISH throws it falls back to local delivery", async () => {
    const publish = vi.fn(async () => {
      throw new Error("The client is offline");
    });
    state.redis = { isOpen: true, isReady: true, publish };
    const conn = fakeConn();
    addConnection("u1", conn);

    await expect(publishNotification("u1", item())).resolves.toBeUndefined();

    expect(publish).toHaveBeenCalledTimes(1);
    expect(conn.send).toHaveBeenCalledTimes(1);
  });

  it("with Redis configured but not ready, it delivers locally without trying to PUBLISH", async () => {
    const publish = vi.fn(async () => 1);
    state.redis = { isOpen: true, isReady: false, publish };
    const conn = fakeConn();
    addConnection("u1", conn);

    await publishNotification("u1", item());

    expect(publish).not.toHaveBeenCalled();
    expect(conn.send).toHaveBeenCalledTimes(1);
  });
});

describe("inbox subscriber", () => {
  it("a subscriber message {userId,item} is delivered exactly once", async () => {
    const sub = fakeSubscriber();
    state.redis = { isOpen: true, isReady: true, duplicate: vi.fn(() => sub) };
    const conn = fakeConn();
    const other = fakeConn();
    addConnection("u1", conn);
    addConnection("u2", other);

    await startInboxSubscriber();
    sub.emit("ready");
    await vi.waitFor(() => expect(sub.subscribe).toHaveBeenCalledTimes(1));
    expect(sub.subscribe.mock.calls[0][0]).toBe(INBOX_CHANNEL);

    sub.message(JSON.stringify({ userId: "u1", item: item() }));

    expect(conn.send).toHaveBeenCalledTimes(1);
    expect(conn.send.mock.calls[0][0]).toMatchObject({ event: "notification", id: "n1" });
    expect(other.send).not.toHaveBeenCalled();
  });

  it("a malformed subscriber message is ignored", async () => {
    const sub = fakeSubscriber();
    state.redis = { isOpen: true, isReady: true, duplicate: vi.fn(() => sub) };
    const conn = fakeConn();
    addConnection("u1", conn);

    await startInboxSubscriber();
    sub.emit("ready");
    await vi.waitFor(() => expect(sub.subscribe).toHaveBeenCalledTimes(1));

    expect(() => sub.message("not json")).not.toThrow();
    expect(() => sub.message(JSON.stringify({ userId: "u1" }))).not.toThrow();
    expect(() => sub.message(JSON.stringify({ item: item() }))).not.toThrow();
    expect(() => sub.message("null")).not.toThrow();

    expect(conn.send).not.toHaveBeenCalled();
  });

  it("a reconnect ('ready' again) does not subscribe twice", async () => {
    const sub = fakeSubscriber();
    state.redis = { isOpen: true, isReady: true, duplicate: vi.fn(() => sub) };

    await startInboxSubscriber();
    sub.emit("ready");
    await vi.waitFor(() => expect(sub.subscribe).toHaveBeenCalledTimes(1));
    sub.emit("ready");
    sub.emit("ready");
    await new Promise((r) => setTimeout(r, 10));

    expect(sub.subscribe).toHaveBeenCalledTimes(1);
  });

  it("without Redis, startInboxSubscriber is a no-op", async () => {
    await expect(startInboxSubscriber()).resolves.toBeUndefined();
    await expect(stopInboxSubscriber()).resolves.toBeUndefined();
  });

  it("stopInboxSubscriber unsubscribes and closes the duplicate", async () => {
    const sub = fakeSubscriber();
    state.redis = { isOpen: true, isReady: true, duplicate: vi.fn(() => sub) };
    await startInboxSubscriber();
    sub.emit("ready");
    await vi.waitFor(() => expect(sub.subscribe).toHaveBeenCalledTimes(1));

    await stopInboxSubscriber();

    expect(sub.unsubscribe).toHaveBeenCalledWith(INBOX_CHANNEL);
    expect(sub.destroy).toHaveBeenCalledTimes(1);
  });
});
