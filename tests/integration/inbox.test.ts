import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { resetDb } from "./testDb";

beforeEach(resetDb);

describe("Notification table", () => {
  it("deleting a user deletes their notifications", async () => {
    const user = await prisma.user.create({
      data: {
        name: "Inbox User",
        email: "inbox@example.com",
        phone: "+919999999999",
        passwordHash: "x",
        roles: ["RIDER"],
      },
    });
    await prisma.notification.create({
      data: {
        userId: user.id,
        type: "RIDE_COMPLETED",
        title: "t",
        body: "b",
        link: "/bookings/mine",
      },
    });

    await prisma.user.delete({ where: { id: user.id } });

    expect(await prisma.notification.count()).toBe(0);
  });
});

type Agent = ReturnType<typeof request.agent>;

async function signup(email: string): Promise<{ agent: Agent; userId: string }> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ name: "Test User", email, phone: "9999999999", password: "correct-horse", role: "RIDER" });
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  return { agent, userId: user.id };
}

function note(userId: string, extra: { title?: string; createdAt?: Date; readAt?: Date | null } = {}) {
  return prisma.notification.create({
    data: {
      userId,
      type: "RIDE_COMPLETED",
      title: extra.title ?? "t",
      body: "b",
      link: "/bookings/mine",
      createdAt: extra.createdAt,
      readAt: extra.readAt,
    },
  });
}

describe("GET /api/notifications", () => {
  it("lists only the caller's notifications, newest first, paginated", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    await note(a.userId, { title: "oldest", createdAt: new Date("2027-01-01T10:00:00Z") });
    await note(a.userId, { title: "middle", createdAt: new Date("2027-01-01T11:00:00Z") });
    await note(a.userId, { title: "newest", createdAt: new Date("2027-01-01T12:00:00Z") });
    await note(b.userId, { title: "not mine", createdAt: new Date("2027-01-01T13:00:00Z") });

    const res = await a.agent.get("/api/notifications?pageSize=2");

    expect(res.status).toBe(200);
    expect(res.body.items.length).toBe(2);
    expect(res.body.total).toBe(3);
    expect(res.body.page).toBe(1);
    expect(res.body.pageSize).toBe(2);
    expect(res.body.items.map((i: { title: string }) => i.title)).toEqual(["newest", "middle"]);
    expect(res.body.items[0]).toMatchObject({ type: "RIDE_COMPLETED", body: "b", link: "/bookings/mine", readAt: null });
    expect(typeof res.body.items[0].createdAt).toBe("string");
    expect(res.body.items[0].userId).toBeUndefined();
  });

  it("pageSize above 50 is a 400", async () => {
    const a = await signup("a@example.com");
    const res = await a.agent.get("/api/notifications?pageSize=51");
    expect(res.status).toBe(400);
  });
});

describe("GET /api/notifications/unread-count", () => {
  it("counts only the caller's unread rows", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    await note(a.userId);
    await note(a.userId);
    await note(a.userId, { readAt: new Date() });
    await note(b.userId);

    const res = await a.agent.get("/api/notifications/unread-count");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ count: 2 });
  });
});

describe("POST /api/notifications/:id/read", () => {
  it("sets readAt once and is idempotent", async () => {
    const a = await signup("a@example.com");
    const n = await note(a.userId);

    const first = await a.agent.post(`/api/notifications/${n.id}/read`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(first.status).toBe(204);
    const afterFirst = await prisma.notification.findUniqueOrThrow({ where: { id: n.id } });
    expect(afterFirst.readAt).not.toBeNull();

    const second = await a.agent.post(`/api/notifications/${n.id}/read`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(second.status).toBe(204);
    const afterSecond = await prisma.notification.findUniqueOrThrow({ where: { id: n.id } });
    expect(afterSecond.readAt).toEqual(afterFirst.readAt);
  });

  it("marking someone else's notification read is a 404 and leaves it unread", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    const theirs = await note(b.userId);

    const res = await a.agent.post(`/api/notifications/${theirs.id}/read`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(404);
    const row = await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.readAt).toBeNull();
  });

  it("an unknown id is a 404 and a non-uuid id is a 400", async () => {
    const a = await signup("a@example.com");
    const unknown = await a.agent
      .post("/api/notifications/00000000-0000-4000-8000-000000000000/read")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(unknown.status).toBe(404);
    const bad = await a.agent.post("/api/notifications/not-a-uuid/read").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(bad.status).toBe(400);
  });
});

describe("POST /api/notifications/read-all", () => {
  it("marks only the caller's unread rows", async () => {
    const a = await signup("a@example.com");
    const b = await signup("b@example.com");
    await note(a.userId);
    await note(a.userId);
    await note(a.userId, { readAt: new Date() });
    const theirs = await note(b.userId);

    const res = await a.agent.post("/api/notifications/read-all").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ updated: 2 });
    expect(await prisma.notification.count({ where: { userId: a.userId, readAt: null } })).toBe(0);
    const row = await prisma.notification.findUniqueOrThrow({ where: { id: theirs.id } });
    expect(row.readAt).toBeNull();
  });
});

describe("auth", () => {
  it("every route requires login", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const get1 = await request(app).get("/api/notifications");
    const get2 = await request(app).get("/api/notifications/unread-count");
    const post1 = await request(app).post(`/api/notifications/${id}/read`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    const post2 = await request(app).post("/api/notifications/read-all").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect([get1.status, get2.status, post1.status, post2.status]).toEqual([401, 401, 401, 401]);
  });
});
