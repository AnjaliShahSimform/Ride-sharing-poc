import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { closeAllConnections, connectionCount, deliver } from "../../src/modules/inbox/hub";
import type { NotificationItem } from "../../src/modules/inbox/types";
import { resetDb } from "./testDb";

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  closeAllConnections();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(resetDb);

const openStreams: http.ClientRequest[] = [];
afterEach(() => {
  for (const req of openStreams.splice(0)) req.destroy();
  closeAllConnections();
});

interface OpenStream {
  req: http.ClientRequest;
  res: http.IncomingMessage;
  // Everything received so far.
  text: () => string;
  // Resolves once the received text satisfies the predicate (rejects on timeout).
  waitFor: (pred: (text: string) => boolean, ms?: number) => Promise<string>;
  ended: Promise<void>;
}

async function signup(email: string): Promise<{ cookie: string; userId: string }> {
  const res = await request(app)
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ name: "Stream User", email, phone: "9999999999", password: "correct-horse", role: "RIDER" });
  const cookies = (res.headers["set-cookie"] as unknown as string[]).map((c) => c.split(";")[0]);
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { cookie: cookies.join("; "), userId: user.id };
}

function openStream(cookie?: string): Promise<OpenStream> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { port, path: "/api/notifications/stream", headers: cookie ? { Cookie: cookie } : {} },
      (res) => {
        let buf = "";
        const watchers = new Set<() => void>();
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buf += chunk;
          for (const w of [...watchers]) w();
        });
        const ended = new Promise<void>((done) => {
          res.on("end", () => done());
          res.on("close", () => done());
        });
        const waitFor: OpenStream["waitFor"] = (pred, ms = 2000) =>
          new Promise((ok, fail) => {
            const check = () => {
              if (pred(buf)) {
                clearTimeout(timer);
                watchers.delete(check);
                ok(buf);
              }
            };
            const timer = setTimeout(() => {
              watchers.delete(check);
              fail(new Error(`timed out waiting for stream text; got: ${JSON.stringify(buf)}`));
            }, ms);
            watchers.add(check);
            check();
          });
        resolve({ req, res, text: () => buf, waitFor, ended });
      },
    );
    openStreams.push(req);
    req.on("error", reject);
  });
}

function item(id: string): NotificationItem {
  return {
    id,
    type: "BOOKING_CONFIRMED",
    title: "Booked",
    body: "Your seat is booked",
    link: "/bookings/mine",
    createdAt: "2026-12-09T10:00:00.000Z",
    readAt: null,
  };
}

async function pollUntil(cond: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
}

describe("GET /api/notifications/stream", () => {
  it("responds with SSE headers and an initial retry hint", async () => {
    const { cookie } = await signup("headers@example.com");
    const s = await openStream(cookie);

    expect(s.res.statusCode).toBe(200);
    expect(s.res.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(s.res.headers["cache-control"]).toBe("no-cache, no-transform");
    expect(s.res.headers["connection"]).toBe("keep-alive");
    expect(s.res.headers["x-accel-buffering"]).toBe("no");
    const text = await s.waitFor((t) => t.includes(": connected\n\n"));
    expect(text.startsWith("retry: 5000\n\n")).toBe(true);
  });

  it("a delivered notification arrives as an event with its id", async () => {
    const { cookie, userId } = await signup("deliver@example.com");
    const s = await openStream(cookie);
    await s.waitFor((t) => t.includes(": connected"));

    const n = item("11111111-1111-4111-8111-111111111111");
    deliver(userId, n);

    const text = await s.waitFor((t) => t.includes("event: notification"));
    expect(text).toContain(`event: notification\nid: ${n.id}\ndata: ${JSON.stringify(n)}\n\n`);
  });

  it("emits a heartbeat comment", async () => {
    const { cookie } = await signup("beat@example.com");
    const mutable = env as { SSE_HEARTBEAT_MS: number };
    const original = mutable.SSE_HEARTBEAT_MS;
    mutable.SSE_HEARTBEAT_MS = 50;
    try {
      const s = await openStream(cookie);
      await s.waitFor((t) => t.includes(": ping\n\n"), 300);
    } finally {
      mutable.SSE_HEARTBEAT_MS = original;
    }
  });

  it("ends the stream when the token expires", async () => {
    const { userId } = await signup("expiry@example.com");
    const token = jwt.sign({ sub: userId, roles: ["RIDER"] }, env.JWT_SECRET, { expiresIn: 2 });
    const s = await openStream(`token=${token}`);
    await s.waitFor((t) => t.includes(": connected"));
    expect(connectionCount(userId)).toBe(1);

    await Promise.race([
      s.ended,
      new Promise((_, fail) => setTimeout(() => fail(new Error("stream did not end after token expiry")), 3500)),
    ]);
    // The server side is unregistered too, not just the socket.
    await pollUntil(() => connectionCount(userId) === 0, 500);
    expect(connectionCount(userId)).toBe(0);
  });

  it("a client disconnect removes the connection", async () => {
    const { cookie, userId } = await signup("disconnect@example.com");
    const s = await openStream(cookie);
    await s.waitFor((t) => t.includes(": connected"));
    expect(connectionCount(userId)).toBe(1);

    s.req.destroy();

    await pollUntil(() => connectionCount(userId) === 0, 1000);
    expect(connectionCount(userId)).toBe(0);
  });

  it("a sixth stream evicts the first, which receives evicted", async () => {
    const { cookie, userId } = await signup("cap@example.com");
    const streams: OpenStream[] = [];
    for (let i = 0; i < 5; i++) {
      const s = await openStream(cookie);
      await s.waitFor((t) => t.includes(": connected"));
      streams.push(s);
    }
    expect(connectionCount(userId)).toBe(5);

    const sixth = await openStream(cookie);
    await sixth.waitFor((t) => t.includes(": connected"));

    const text = await streams[0].waitFor((t) => t.includes("event: evicted"));
    expect(text).toContain("event: evicted\ndata: {}\n\n");
    await streams[0].ended;
    expect(connectionCount(userId)).toBe(5);
    expect(streams[1].text()).not.toContain("evicted");
  });

  it("requires login", async () => {
    const s = await openStream();
    expect(s.res.statusCode).toBe(401);
  });
});
