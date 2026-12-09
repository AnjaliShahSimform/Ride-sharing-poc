import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_STREAMS_PER_USER,
  addConnection,
  closeAllConnections,
  connectionCount,
  deliver,
  reopenHub,
  type StreamConnection,
} from "../../src/modules/inbox/hub";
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

afterEach(() => {
  closeAllConnections();
  reopenHub();
});

describe("inbox hub", () => {
  it("deliver sends a notification event to every connection of that user only", () => {
    const a1 = fakeConn();
    const a2 = fakeConn();
    const b = fakeConn();
    addConnection("user-a", a1);
    addConnection("user-a", a2);
    addConnection("user-b", b);
    const n = item();

    deliver("user-a", n);

    const expected = { event: "notification", id: n.id, data: JSON.stringify(n) };
    expect(a1.send).toHaveBeenCalledTimes(1);
    expect(a1.send).toHaveBeenCalledWith(expected);
    expect(a2.send).toHaveBeenCalledTimes(1);
    expect(a2.send).toHaveBeenCalledWith(expected);
    expect(b.send).not.toHaveBeenCalled();
  });

  it("deliver to a user with no connections is a no-op", () => {
    expect(() => deliver("nobody", item())).not.toThrow();
    expect(connectionCount("nobody")).toBe(0);
  });

  it("remove() unregisters; a later deliver does not reach it", () => {
    const conn = fakeConn();
    const other = fakeConn();
    const remove = addConnection("user-a", conn);
    addConnection("user-a", other);
    expect(connectionCount("user-a")).toBe(2);
    expect(connectionCount()).toBe(2);

    remove();

    expect(connectionCount("user-a")).toBe(1);
    deliver("user-a", item());
    expect(conn.send).not.toHaveBeenCalled();
    expect(other.send).toHaveBeenCalledTimes(1);
  });

  it("remove() is idempotent and never touches another user's connections", () => {
    const a = fakeConn();
    const b = fakeConn();
    const removeA = addConnection("user-a", a);
    addConnection("user-b", b);

    removeA();
    removeA();

    expect(connectionCount("user-a")).toBe(0);
    expect(connectionCount("user-b")).toBe(1);
    expect(connectionCount()).toBe(1);
    deliver("user-b", item());
    expect(b.send).toHaveBeenCalledTimes(1);
  });

  it("a stale remove() does not delete a newer connection registered for the same user", () => {
    const removeOld = addConnection("user-a", fakeConn());
    removeOld();
    const fresh = fakeConn();
    addConnection("user-a", fresh);

    removeOld();

    expect(connectionCount("user-a")).toBe(1);
    deliver("user-a", item());
    expect(fresh.send).toHaveBeenCalledTimes(1);
  });

  it("a sixth connection evicts the oldest: it gets an evicted event and is closed", () => {
    const conns = Array.from({ length: MAX_STREAMS_PER_USER }, () => fakeConn());
    for (const c of conns) addConnection("user-a", c);
    expect(connectionCount("user-a")).toBe(5);

    const sixth = fakeConn();
    addConnection("user-a", sixth);

    const [oldest, ...rest] = conns;
    expect(oldest.send).toHaveBeenCalledTimes(1);
    expect(oldest.send).toHaveBeenCalledWith({ event: "evicted", data: "{}" });
    expect(oldest.close).toHaveBeenCalledTimes(1);
    expect(oldest.send.mock.invocationCallOrder[0]).toBeLessThan(oldest.close.mock.invocationCallOrder[0]);
    for (const c of [...rest, sixth]) {
      expect(c.send).not.toHaveBeenCalled();
      expect(c.close).not.toHaveBeenCalled();
    }
    expect(connectionCount("user-a")).toBe(5);

    // The evicted connection no longer receives notifications.
    deliver("user-a", item());
    expect(oldest.send).toHaveBeenCalledTimes(1);
    expect(sixth.send).toHaveBeenCalledTimes(1);
  });

  it("evicts oldest-first across successive overflows", () => {
    const conns = Array.from({ length: MAX_STREAMS_PER_USER + 2 }, () => fakeConn());
    for (const c of conns) addConnection("user-a", c);

    expect(conns[0].close).toHaveBeenCalledTimes(1);
    expect(conns[1].close).toHaveBeenCalledTimes(1);
    for (const c of conns.slice(2)) expect(c.close).not.toHaveBeenCalled();
    expect(connectionCount("user-a")).toBe(5);
  });

  it("the cap is per user", () => {
    for (let i = 0; i < MAX_STREAMS_PER_USER; i++) addConnection("user-a", fakeConn());
    const b = fakeConn();
    addConnection("user-b", b);

    expect(connectionCount("user-a")).toBe(5);
    expect(connectionCount("user-b")).toBe(1);
    expect(b.close).not.toHaveBeenCalled();
  });

  it("an evicted connection whose send and close throw does not block the new one", () => {
    const bad = {
      send: vi.fn(() => {
        throw new Error("socket gone");
      }),
      close: vi.fn(() => {
        throw new Error("already closed");
      }),
    };
    addConnection("user-a", bad);
    for (let i = 1; i < MAX_STREAMS_PER_USER; i++) addConnection("user-a", fakeConn());

    const fresh = fakeConn();
    expect(() => addConnection("user-a", fresh)).not.toThrow();

    expect(bad.close).toHaveBeenCalledTimes(1);
    expect(connectionCount("user-a")).toBe(5);
    deliver("user-a", item());
    expect(fresh.send).toHaveBeenCalledTimes(1);
  });

  it("closeAllConnections closes every connection and empties the hub", () => {
    const a1 = fakeConn();
    const a2 = fakeConn();
    const b = fakeConn();
    addConnection("user-a", a1);
    addConnection("user-a", a2);
    addConnection("user-b", b);

    closeAllConnections();

    for (const c of [a1, a2, b]) expect(c.close).toHaveBeenCalledTimes(1);
    expect(connectionCount()).toBe(0);
    expect(connectionCount("user-a")).toBe(0);
    deliver("user-a", item());
    expect(a1.send).not.toHaveBeenCalled();
  });

  it("closeAllConnections closes each connection once even if close() calls remove() and one close throws", () => {
    const first = fakeConn();
    const second = fakeConn();
    const removeFirst = addConnection("user-a", first);
    const removeSecond = addConnection("user-a", second);
    first.close.mockImplementation(() => {
      removeFirst();
      throw new Error("boom");
    });
    second.close.mockImplementation(() => removeSecond());

    expect(() => closeAllConnections()).not.toThrow();

    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(connectionCount()).toBe(0);
  });

  it("after closeAllConnections a new connection is closed at once and not registered", () => {
    closeAllConnections();
    const late = fakeConn();

    const remove = addConnection("user-a", late);

    expect(late.close).toHaveBeenCalledTimes(1);
    expect(late.send).not.toHaveBeenCalled();
    expect(connectionCount()).toBe(0);
    deliver("user-a", item());
    expect(late.send).not.toHaveBeenCalled();
    expect(() => remove()).not.toThrow();
  });

  it("reopenHub (tests only) lets connections register again after closeAllConnections", () => {
    closeAllConnections();
    reopenHub();
    const conn = fakeConn();

    addConnection("user-a", conn);

    expect(conn.close).not.toHaveBeenCalled();
    expect(connectionCount("user-a")).toBe(1);
  });

  it("a throwing send does not stop delivery to the others and drops that connection", () => {
    const first = fakeConn();
    const bad = {
      send: vi.fn(() => {
        throw new Error("write after end");
      }),
      close: vi.fn(),
    };
    const last = fakeConn();
    addConnection("user-a", first);
    addConnection("user-a", bad);
    addConnection("user-a", last);

    expect(() => deliver("user-a", item("n1"))).not.toThrow();

    expect(first.send).toHaveBeenCalledTimes(1);
    expect(last.send).toHaveBeenCalledTimes(1);
    expect(connectionCount("user-a")).toBe(2);

    expect(bad.close).toHaveBeenCalledTimes(1);

    deliver("user-a", item("n2"));
    expect(bad.send).toHaveBeenCalledTimes(1);
    expect(bad.close).toHaveBeenCalledTimes(1);
    expect(first.send).toHaveBeenCalledTimes(2);
    expect(last.send).toHaveBeenCalledTimes(2);
  });

  it("a connection that removes itself during delivery does not disturb the others", () => {
    let removeSelf: () => void = () => {};
    const selfRemoving = {
      send: vi.fn(() => removeSelf()),
      close: vi.fn(),
    };
    const after = fakeConn();
    removeSelf = addConnection("user-a", selfRemoving);
    addConnection("user-a", after);

    deliver("user-a", item());

    expect(after.send).toHaveBeenCalledTimes(1);
    expect(connectionCount("user-a")).toBe(1);
  });

  it("dropping the last connection of a user removes its entry (connectionCount() stays accurate)", () => {
    const bad = {
      send: vi.fn(() => {
        throw new Error("gone");
      }),
      close: vi.fn(),
    };
    addConnection("user-a", bad);

    deliver("user-a", item());

    expect(connectionCount("user-a")).toBe(0);
    expect(connectionCount()).toBe(0);
  });
});
