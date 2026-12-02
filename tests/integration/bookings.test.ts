import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { resetDb } from "./testDb";

beforeEach(resetDb);

type Agent = ReturnType<typeof request.agent>;

async function signup(email: string, role: "DRIVER" | "RIDER"): Promise<Agent> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ name: "Test User", email, phone: "9999999999", password: "correct-horse", role });
  return agent;
}

const oneSeatRide = {
  originLat: 23.0225,
  originLng: 72.5714,
  destLat: 19.076,
  destLng: 72.8777,
  originLabel: "Ahmedabad",
  destLabel: "Mumbai",
  departureTime: "2027-01-01T06:00:00.000Z",
  totalSeats: 1,
  estimatedCost: "1000.00",
};

describe("POST /api/rides/:id/bookings — last-seat race safety", () => {
  it("lets exactly one of two concurrent requests win the last seat", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const rideRes = await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(oneSeatRide);
    const rideId = rideRes.body.id as string;

    const riderA = await signup("rider-a@example.com", "RIDER");
    const riderB = await signup("rider-b@example.com", "RIDER");

    const [resA, resB] = await Promise.all([
      riderA.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE),
      riderB.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE),
    ]);

    const statuses = [resA.status, resB.status].sort();
    expect(statuses).toEqual([201, 409]);

    const ride = await prisma.ride.findUniqueOrThrow({ where: { id: rideId } });
    expect(ride.seatsAvailable).toBe(0);

    const confirmedCount = await prisma.booking.count({ where: { rideId, status: "CONFIRMED" } });
    expect(confirmedCount).toBe(1);
  });
});

describe("GET /api/bookings/mine", () => {
  // One driver posts four one-seat rides. Rider A books the first three, rider B the fourth.
  async function setup() {
    const driver = await signup("driver@example.com", "DRIVER");
    const rideIds: string[] = [];
    for (let i = 0; i < 4; i++) {
      const res = await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(oneSeatRide);
      rideIds.push(res.body.id as string);
    }
    const riderA = await signup("rider-a@example.com", "RIDER");
    const riderB = await signup("rider-b@example.com", "RIDER");
    const bookingIds: string[] = [];
    for (const rideId of rideIds.slice(0, 3)) {
      const res = await riderA.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
      bookingIds.push(res.body.id as string);
    }
    await riderB.post(`/api/rides/${rideIds[3]}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    return { riderA, bookingIds };
  }

  it("returns the rider's own bookings as an envelope, newest first", async () => {
    const { riderA, bookingIds } = await setup();

    const res = await riderA.get("/api/bookings/mine");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 3, page: 1, pageSize: 20 });
    expect(res.body.items.map((b: { id: string }) => b.id)).toEqual([...bookingIds].reverse());
  });

  it("returns the requested page without overlap", async () => {
    const { riderA } = await setup();

    const first = await riderA.get("/api/bookings/mine").query({ page: 1, pageSize: 2 });
    const second = await riderA.get("/api/bookings/mine").query({ page: 2, pageSize: 2 });

    expect(first.body.items).toHaveLength(2);
    expect(first.body.total).toBe(3);
    expect(second.body.items).toHaveLength(1);
    const ids = [...first.body.items, ...second.body.items].map((b: { id: string }) => b.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("still hides driver contact and vehicle on a cancelled booking", async () => {
    const { riderA, bookingIds } = await setup();
    await riderA.patch(`/api/bookings/${bookingIds[0]}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    const res = await riderA.get("/api/bookings/mine");

    const cancelled = res.body.items.find((b: { id: string }) => b.id === bookingIds[0]);
    const confirmed = res.body.items.find((b: { id: string }) => b.id === bookingIds[1]);
    expect(cancelled).toMatchObject({ status: "CANCELLED", driverContact: null, vehicle: null });
    expect(confirmed.driverContact).toMatchObject({ name: expect.any(String), phone: expect.any(String) });
  });

  it("returns an empty page past the end with the true total", async () => {
    const { riderA } = await setup();

    const res = await riderA.get("/api/bookings/mine").query({ page: 5 });

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(3);
  });

  it.each([{ page: 0 }, { pageSize: 51 }, { pageSize: "abc" }])("rejects invalid paging params %o", async (query) => {
    const rider = await signup("rider@example.com", "RIDER");

    const res = await rider.get("/api/bookings/mine").query(query);

    expect(res.status).toBe(400);
  });
});
