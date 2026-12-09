import type { Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAllConnections, connectionCount, reopenHub } from "../../src/modules/inbox/hub";
import { streamHandler } from "../../src/modules/inbox/stream";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  closeAllConnections();
  reopenHub();
});

function fakeRes(destroyed: boolean) {
  return {
    destroyed,
    writableEnded: false,
    status: vi.fn(),
    setHeader: vi.fn(),
    flushHeaders: vi.fn(),
    write: vi.fn(),
    end: vi.fn(),
    on: vi.fn(),
  };
}

function fakeReq(socketDestroyed: boolean) {
  return {
    user: { sub: "user-a", roles: ["RIDER"], exp: Math.floor(Date.now() / 1000) + 60 },
    socket: { destroyed: socketDestroyed, setTimeout: vi.fn() },
  };
}

// The client can go away while the request is still in the async middleware (limiters).
describe("streamHandler on an already-disconnected client", () => {
  it.each([
    ["the response is destroyed", true, false],
    ["the socket is destroyed", false, true],
  ])("does nothing when %s", (_label, resDestroyed, socketDestroyed) => {
    const res = fakeRes(resDestroyed);
    const req = fakeReq(socketDestroyed);

    streamHandler(req as unknown as Request, res as unknown as Response);

    expect(res.setHeader).not.toHaveBeenCalled();
    expect(res.flushHeaders).not.toHaveBeenCalled();
    expect(res.write).not.toHaveBeenCalled();
    expect(connectionCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
