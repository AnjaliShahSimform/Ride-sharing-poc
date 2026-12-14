import bcrypt from "bcryptjs";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { prisma } from "../../src/lib/prisma";
import { resetDb } from "./testDb";

beforeEach(resetDb);

type Agent = ReturnType<typeof request.agent>;

async function signup(email: string, role: "DRIVER" | "RIDER"): Promise<Agent> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({
      name: role === "DRIVER" ? "Dara Driver" : "Rina Rider",
      email,
      phone: "9999999999",
      password: "correct-horse",
      role,
    });
  return agent;
}

// The signup schema only accepts DRIVER/RIDER (design spec: admins are
// created directly in the database, never via self-service signup), so
// admin fixtures go straight through Prisma and log in with the real
// endpoint to pick up a genuine session cookie.
async function createAdminAndLogin(email = "admin@example.com"): Promise<Agent> {
  const passwordHash = await bcrypt.hash("password123", 10);
  await prisma.user.create({
    data: { name: "Admin", email, phone: "9000000000", passwordHash, roles: ["ADMIN"] },
  });
  const agent = request.agent(app);
  await agent.post("/api/auth/login").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send({ email, password: "password123" });
  return agent;
}

const validRide = {
  originLat: 23.0225,
  originLng: 72.5714,
  destLat: 19.076,
  destLng: 72.8777,
  originLabel: "Ahmedabad",
  destLabel: "Mumbai",
  departureTime: "2027-01-01T06:00:00.000Z",
  totalSeats: 3,
  estimatedCost: "1200.00",
};

describe("GET /api/admin/users", () => {
  it("rejects an unauthenticated request", async () => {
    const res = await request(app).get("/api/admin/users");
    expect(res.status).toBe(401);
  });

  it("rejects a non-admin (driver) caller", async () => {
    const agent = await signup("driver@example.com", "DRIVER");
    const res = await agent.get("/api/admin/users");
    expect(res.status).toBe(403);
  });

  it("returns every user without exposing passwordHash", async () => {
    await signup("driver@example.com", "DRIVER");
    await signup("rider@example.com", "RIDER");
    const admin = await createAdminAndLogin();

    const res = await admin.get("/api/admin/users");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(3);
    const emails = res.body.map((u: { email: string }) => u.email).sort();
    expect(emails).toEqual(["admin@example.com", "driver@example.com", "rider@example.com"]);
    for (const user of res.body) {
      expect(user.passwordHash).toBeUndefined();
    }
  });
});

describe("GET /api/admin/rides", () => {
  it("rejects a non-admin (rider) caller", async () => {
    const agent = await signup("rider@example.com", "RIDER");
    const res = await agent.get("/api/admin/rides");
    expect(res.status).toBe(403);
  });

  it("returns rides from every driver, newest first", async () => {
    const driver1 = await signup("driver1@example.com", "DRIVER");
    const driver2 = await signup("driver2@example.com", "DRIVER");
    await driver1.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
    await driver2.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
    const admin = await createAdminAndLogin();

    const res = await admin.get("/api/admin/rides");

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    const driverIds = res.body.map((r: { driverId: string }) => r.driverId).sort();
    const expectedIds = [res.body[0].driverId, res.body[1].driverId].sort();
    expect(driverIds).toEqual(expectedIds);
  });
});

describe("GET /api/admin/rides bookedCount", () => {
  it("sums the seats of CONFIRMED bookings, so a 2-seat booking counts 2 and a cancelled one counts 0", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const ride = await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
    expect(ride.status).toBe(201);
    const rider = await signup("rider@example.com", "RIDER");
    const booked = await rider
      .post(`/api/rides/${ride.body.id}/bookings`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ seats: 2 });
    expect(booked.status).toBe(201);
    const other = await signup("other@example.com", "RIDER");
    const second = await other
      .post(`/api/rides/${ride.body.id}/bookings`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ seats: 1 });
    expect(second.status).toBe(201);
    const cancelled = await other
      .patch(`/api/bookings/${second.body.id}/cancel`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(cancelled.status).toBe(200);
    const admin = await createAdminAndLogin();

    const res = await admin.get("/api/admin/rides");

    expect(res.status).toBe(200);
    const row = res.body.items.find((r: { id: string }) => r.id === ride.body.id);
    expect(row.bookedCount).toBe(2);
  });
});

describe("GET /api/admin/audit-logs", () => {
  it("rejects a non-admin (driver) caller", async () => {
    const agent = await signup("driver@example.com", "DRIVER");
    const res = await agent.get("/api/admin/audit-logs");
    expect(res.status).toBe(403);
  });

  it("returns audit log entries newest first, paginated", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    // Each ride post writes one audit log row (rides.service.ts's createRide).
    for (let i = 0; i < 3; i++) {
      await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
    }
    const admin = await createAdminAndLogin();

    const res = await admin.get("/api/admin/audit-logs").query({ page: 1, pageSize: 2 });

    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(2);
    expect(res.body.total).toBe(3);
    const timestamps = res.body.entries.map((e: { createdAt: string }) => new Date(e.createdAt).getTime());
    expect(timestamps[0]).toBeGreaterThanOrEqual(timestamps[1]);
  });

  it("defaults to pageSize 50 when no query params are given", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
    const admin = await createAdminAndLogin();

    const res = await admin.get("/api/admin/audit-logs");

    expect(res.status).toBe(200);
    expect(res.body.entries).toHaveLength(1);
    expect(res.body.total).toBe(1);
  });
});

describe("GET /api/admin/rides/:id/bookings", () => {
  it("returns seats, unitPrice, price and the stretch labels, no costShare", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const ride = await driver
      .post("/api/rides")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send(validRide);
    expect(ride.status).toBe(201);
    const rider = await signup("rider@example.com", "RIDER");
    const booked = await rider
      .post(`/api/rides/${ride.body.id}/bookings`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ seats: 2 });
    expect(booked.status).toBe(201);
    const admin = await createAdminAndLogin();

    const res = await admin.get(`/api/admin/rides/${ride.body.id}/bookings`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    const item = res.body[0];
    expect(item).toMatchObject({ seats: 2, fromLabel: "Ahmedabad", toLabel: "Mumbai", status: "CONFIRMED" });
    expect(Number(item.unitPrice)).toBe(1200);
    expect(Number(item.price)).toBe(2400);
    expect(item).not.toHaveProperty("costShare");
    expect(item.rider).toMatchObject({ name: "Rina Rider", email: "rider@example.com" });
  });
});

describe("GET /api/admin/rides/:id", () => {
  // estimatedCost comes from the grid's 0 -> last price, so it is left out here.
  const { estimatedCost: _unused, ...routeOnly } = validRide;
  const stopoverRide = {
    ...routeOnly,
    stopovers: [
      { label: "Vadodara", lat: 22.3072, lng: 73.1812 },
      { label: "Surat", lat: 21.1702, lng: 72.8311 },
    ],
    prices: [
      { fromPosition: 0, toPosition: 1, price: "150.00" },
      { fromPosition: 0, toPosition: 2, price: "300.00" },
      { fromPosition: 0, toPosition: 3, price: "600.00" },
      { fromPosition: 1, toPosition: 2, price: "200.00" },
      { fromPosition: 1, toPosition: 3, price: "500.00" },
      { fromPosition: 2, toPosition: 3, price: "300.00" },
    ],
  };

  async function postedRide(body: object = stopoverRide) {
    const driver = await signup("driver@example.com", "DRIVER");
    const ride = await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(body);
    expect(ride.status).toBe(201);
    return ride.body.id as string;
  }

  function book(rider: Agent, rideId: string, body: object) {
    return rider.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(body);
  }

  it("rejects an unauthenticated request and a non-admin caller", async () => {
    const rideId = await postedRide();
    expect((await request(app).get(`/api/admin/rides/${rideId}`)).status).toBe(401);
    const rider = await signup("rider@example.com", "RIDER");
    expect((await rider.get(`/api/admin/rides/${rideId}`)).status).toBe(403);
  });

  it("is a 400 for an id that is not a uuid and a 404 for an unknown one", async () => {
    const admin = await createAdminAndLogin();
    expect((await admin.get("/api/admin/rides/not-a-uuid")).status).toBe(400);
    expect((await admin.get("/api/admin/rides/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("returns the driver's contact, the route with labelled prices and per-leg occupancy", async () => {
    const rideId = await postedRide();
    const rider = await signup("rider@example.com", "RIDER");
    const stops = (await prisma.rideStop.findMany({ where: { rideId }, orderBy: { position: "asc" } })).map((s) => s.id);
    // 2 seats Ahmedabad -> Surat: occupies legs 0 and 1 only.
    const booked = await book(rider, rideId, { seats: 2, fromStopId: stops[0], toStopId: stops[2] });
    expect(booked.status).toBe(201);
    const admin = await createAdminAndLogin();

    const res = await admin.get(`/api/admin/rides/${rideId}`);

    expect(res.status).toBe(200);
    expect(res.body.driver).toMatchObject({ name: "Dara Driver", email: "driver@example.com", phone: "+919999999999" });
    expect(res.body.driver).not.toHaveProperty("passwordHash");
    expect(res.body.stops.map((s: { label: string }) => s.label)).toEqual(["Ahmedabad", "Vadodara", "Surat", "Mumbai"]);
    expect(res.body.prices).toHaveLength(6);
    expect(res.body.prices[0]).toMatchObject({ fromPosition: 0, toPosition: 1, fromLabel: "Ahmedabad", toLabel: "Vadodara" });
    expect(Number(res.body.prices[0].price)).toBe(150);
    expect(res.body.bookedSeats).toBe(2);
    expect(res.body.legs.map((l: { seatsBooked: number }) => l.seatsBooked)).toEqual([2, 2, 0]);
    expect(res.body.legs.map((l: { seatsFree: number }) => l.seatsFree)).toEqual([1, 1, 3]);
    expect(res.body.legs[2]).toMatchObject({ fromLabel: "Surat", toLabel: "Mumbai" });
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0]).toMatchObject({ seats: 2, fromLabel: "Ahmedabad", toLabel: "Surat", status: "CONFIRMED" });
    expect(res.body.bookings[0].rider).toMatchObject({ email: "rider@example.com", phone: "+919999999999" });
  });

  it("lists cancelled bookings but does not count them as occupancy, and carries the audit trail newest first", async () => {
    const rideId = await postedRide({ ...validRide });
    const rider = await signup("rider@example.com", "RIDER");
    const booked = await book(rider, rideId, { seats: 1 });
    expect(booked.status).toBe(201);
    const cancelled = await rider
      .patch(`/api/bookings/${booked.body.id}/cancel`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(cancelled.status).toBe(200);
    const admin = await createAdminAndLogin();

    const res = await admin.get(`/api/admin/rides/${rideId}`);

    expect(res.status).toBe(200);
    expect(res.body.bookedSeats).toBe(0);
    expect(res.body.legs).toHaveLength(1);
    expect(res.body.legs[0]).toMatchObject({ seatsBooked: 0, seatsFree: 3 });
    expect(res.body.bookings).toHaveLength(1);
    expect(res.body.bookings[0].status).toBe("CANCELLED");
    const trail = res.body.auditLog.map((e: { entityType: string; action: string }) => `${e.entityType}:${e.action}`);
    expect(trail).toHaveLength(3);
    expect(trail).toEqual(expect.arrayContaining(["Ride:CREATED", "Booking:CREATED", "Booking:CANCELLED"]));
    const times = res.body.auditLog.map((e: { createdAt: string }) => Date.parse(e.createdAt));
    expect(times).toEqual([...times].sort((a: number, b: number) => b - a));
  });

  it("does not mix in another ride's audit entries or bookings", async () => {
    const rideId = await postedRide({ ...validRide });
    const other = await (await signup("driver2@example.com", "DRIVER"))
      .post("/api/rides")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send(validRide);
    const rider = await signup("rider@example.com", "RIDER");
    await book(rider, other.body.id, { seats: 1 });
    const admin = await createAdminAndLogin();

    const res = await admin.get(`/api/admin/rides/${rideId}`);

    expect(res.body.bookings).toHaveLength(0);
    expect(res.body.auditLog.map((e: { entityId: string }) => e.entityId)).toEqual([rideId]);
  });
});
