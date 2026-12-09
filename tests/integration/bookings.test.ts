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

// ---------------------------------------------------------------------------
// Stopovers and multi-seat bookings.
// Stops: 0 Ahmedabad, 1 Baroda, 2 Surat, 3 Mumbai. Legs: 0 A->Baroda,
// 1 Baroda->Surat, 2 Surat->Mumbai.
// ---------------------------------------------------------------------------

const ROUTE_PRICES: Record<string, string> = {
  "0-1": "150.00",
  "0-2": "300.00",
  "0-3": "600.00",
  "1-2": "200.00",
  "1-3": "500.00",
  "2-3": "300.00",
};

function routeGrid() {
  return Object.entries(ROUTE_PRICES).map(([k, price]) => {
    const [fromPosition, toPosition] = k.split("-").map(Number);
    return { fromPosition, toPosition, price };
  });
}

const BARODA = { label: "Baroda", lat: 22.3072, lng: 73.1812 };
const SURAT = { label: "Surat", lat: 21.1702, lng: 72.8311 };

function stopoverRideBody(totalSeats: number) {
  const { estimatedCost: _ignored, ...base } = oneSeatRide;
  return { ...base, totalSeats, stopovers: [BARODA, SURAT], prices: routeGrid() };
}

type Stop = { id: string; position: number; label: string };

async function postStopoverRide(driver: Agent, totalSeats: number) {
  const res = await driver.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(stopoverRideBody(totalSeats));
  expect(res.status).toBe(201);
  const stops = res.body.stops as Stop[];
  return { rideId: res.body.id as string, stopIds: stops.map((s) => s.id) };
}

function book(agent: Agent, rideId: string, body?: Record<string, unknown>) {
  const req = agent.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
  return body === undefined ? req : req.send(body);
}

function stretch(stopIds: string[], from: number, to: number, extra: Record<string, unknown> = {}) {
  return { fromStopId: stopIds[from], toStopId: stopIds[to], ...extra };
}

async function riders(count: number): Promise<Agent[]> {
  const agents: Agent[] = [];
  for (let i = 0; i < count; i++) {
    agents.push(await signup(`rider-${i}@example.com`, "RIDER"));
  }
  return agents;
}

async function confirmedSeatsPerLeg(rideId: string): Promise<number[]> {
  const confirmed = await prisma.booking.findMany({ where: { rideId, status: "CONFIRMED" } });
  const legs = [0, 0, 0];
  for (const b of confirmed) {
    for (let k = b.fromPosition; k < b.toPosition; k++) legs[k] += b.seats;
  }
  return legs;
}

describe("POST /api/rides/:id/bookings — stretch race safety", () => {
  it("race: lets exactly one of two riders win the last seat of the same stretch", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 1);
    const [a, b] = await riders(2);

    const results = await Promise.all([book(a, rideId, stretch(stopIds, 1, 2)), book(b, rideId, stretch(stopIds, 1, 2))]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await prisma.booking.count({ where: { rideId, status: "CONFIRMED" } })).toBe(1);
  });

  it("race: lets both riders book disjoint stretches of a 1-seat car", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 1);
    const [a, b] = await riders(2);

    const results = await Promise.all([book(a, rideId, stretch(stopIds, 0, 1)), book(b, rideId, stretch(stopIds, 1, 3))]);

    expect(results.map((r) => r.status)).toEqual([201, 201]);
    expect(await confirmedSeatsPerLeg(rideId)).toEqual([1, 1, 1]);
    const ride = await prisma.ride.findUniqueOrThrow({ where: { id: rideId } });
    expect(ride.seatsAvailable).toBe(0);
  });

  it("race: lets only one of two overlapping stretches win on a 1-seat car", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 1);
    const [a, b] = await riders(2);

    const results = await Promise.all([book(a, rideId, stretch(stopIds, 0, 2)), book(b, rideId, stretch(stopIds, 1, 3))]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(Math.max(...(await confirmedSeatsPerLeg(rideId)))).toBeLessThanOrEqual(1);
  });

  it("race: a 2-seat and a 1-seat booking racing for 2 seats -> exactly one wins", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId } = await postStopoverRide(driver, 2);
    const [a, b] = await riders(2);

    // 2 + 1 = 3 seats wanted on every leg of a 2-seat car: only one can win.
    const results = await Promise.all([book(a, rideId, { seats: 2 }), book(b, rideId, { seats: 1 })]);

    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    const legs = await confirmedSeatsPerLeg(rideId);
    expect(Math.max(...legs)).toBeLessThanOrEqual(2);
    const ride = await prisma.ride.findUniqueOrThrow({ where: { id: rideId } });
    expect(ride.seatsAvailable).toBe(2 - Math.max(...legs));
  });
});

describe("POST /api/rides/:id/bookings — seats, stretch and price", () => {
  it("charges unitPrice x seats and snapshots the stretch", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    const res = await book(a, rideId, stretch(stopIds, 1, 2, { seats: 2 }));

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ seats: 2, fromPosition: 1, toPosition: 2, fromLabel: "Baroda", toLabel: "Surat" });
    expect(Number(res.body.unitPrice)).toBe(200);
    expect(Number(res.body.price)).toBe(400);
    expect(res.body).not.toHaveProperty("costShare");
    const ride = await prisma.ride.findUniqueOrThrow({ where: { id: rideId } });
    expect(ride.seatsAvailable).toBe(1);
  });

  it("books the whole trip for 1 seat when the body is empty", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    const res = await book(a, rideId);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ seats: 1, fromPosition: 0, toPosition: 3, fromLabel: "Ahmedabad", toLabel: "Mumbai" });
    expect(Number(res.body.unitPrice)).toBe(600);
    expect(Number(res.body.price)).toBe(600);
  });

  it("rejects an expectedPrice that differs from the pair's price with 409, accepts a matching one", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    const wrong = await book(a, rideId, stretch(stopIds, 0, 1, { expectedPrice: "149.00" }));
    expect(wrong.status).toBe(409);

    const right = await book(a, rideId, stretch(stopIds, 0, 1, { expectedPrice: "150" }));
    expect(right.status).toBe(201);
  });

  it("rejects a stop id from another ride with 409", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const first = await postStopoverRide(driver, 3);
    const second = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    const res = await book(a, first.rideId, { fromStopId: second.stopIds[0], toStopId: first.stopIds[2] });

    expect(res.status).toBe(409);
    expect(await prisma.booking.count()).toBe(0);
  });

  it("rejects a stop id deleted by an edit with 409", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const edit = await driver.patch(`/api/rides/${rideId}`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(stopoverRideBody(3));
    expect(edit.status).toBe(200);
    const [a] = await riders(1);

    const res = await book(a, rideId, stretch(stopIds, 0, 1));

    expect(res.status).toBe(409);
    expect(await prisma.booking.count()).toBe(0);
  });

  it("rejects from >= to with 400", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    expect((await book(a, rideId, stretch(stopIds, 2, 1))).status).toBe(400);
    expect((await book(a, rideId, stretch(stopIds, 1, 1))).status).toBe(400);
    expect(await prisma.booking.count()).toBe(0);
  });

  it("rejects only one stop id with 400", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    expect((await book(a, rideId, { fromStopId: stopIds[1] })).status).toBe(400);
    expect((await book(a, rideId, { toStopId: stopIds[2] })).status).toBe(400);
    expect(await prisma.booking.count()).toBe(0);
  });

  it.each([0, 9, 1.5, "2"])("rejects seats %o with 400", async (seats) => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);

    const res = await book(a, rideId, { seats });

    expect(res.status).toBe(400);
    expect(await prisma.booking.count()).toBe(0);
  });

  it("refuses more seats than free on the stretch with 409 while a non-overlapping stretch is still bookable", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a, b, c] = await riders(3);

    expect((await book(a, rideId, stretch(stopIds, 0, 2, { seats: 2 }))).status).toBe(201);

    const tooMany = await book(b, rideId, stretch(stopIds, 1, 3, { seats: 2 }));
    expect(tooMany.status).toBe(409);
    expect(tooMany.body.message).toBe("Not enough seats available");

    expect((await book(c, rideId, stretch(stopIds, 2, 3, { seats: 3 }))).status).toBe(201);
  });
});

describe("cancelling on a stopover ride", () => {
  it("frees seats only on the cancelled booking's own stretch", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 1);
    const [a, b, c, d] = await riders(4);

    const first = await book(a, rideId, stretch(stopIds, 0, 1));
    expect(first.status).toBe(201);
    const second = await book(b, rideId, stretch(stopIds, 1, 3));
    expect(second.status).toBe(201);

    const cancel = await a.patch(`/api/bookings/${first.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(cancel.status).toBe(200);
    expect(await confirmedSeatsPerLeg(rideId)).toEqual([0, 1, 1]);
    // seatsAvailable is the free count on the fullest leg: Baroda -> Mumbai is still full.
    expect((await prisma.ride.findUniqueOrThrow({ where: { id: rideId } })).seatsAvailable).toBe(0);

    // Baroda->Mumbai is still taken; Ahmedabad->Baroda is free again.
    expect((await book(c, rideId, stretch(stopIds, 1, 2))).status).toBe(409);
    const third = await book(d, rideId, stretch(stopIds, 0, 1));
    expect(third.status).toBe(201);

    // Once every booking is cancelled the cancel path recomputes it back to a free seat.
    for (const [rider, id] of [[b, second.body.id], [d, third.body.id]] as const) {
      expect((await rider.patch(`/api/bookings/${id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)).status).toBe(200);
    }
    expect((await prisma.ride.findUniqueOrThrow({ where: { id: rideId } })).seatsAvailable).toBe(1);
  });

  it("cancelling the ride cancels every booking", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 2);
    const [a, b] = await riders(2);
    expect((await book(a, rideId, stretch(stopIds, 0, 1))).status).toBe(201);
    expect((await book(b, rideId, stretch(stopIds, 1, 3, { seats: 2 }))).status).toBe(201);

    const res = await driver.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(200);
    expect(await prisma.booking.count({ where: { rideId, status: "CONFIRMED" } })).toBe(0);
    expect(await prisma.booking.count({ where: { rideId, status: "CANCELLED" } })).toBe(2);
  });
});

describe("booking read APIs show seats, stretch and fixed price", () => {
  const NEW_FIELDS = { seats: 2, fromLabel: "Baroda", toLabel: "Surat" };

  it("GET /api/bookings/mine returns seats, unitPrice, price and the stretch labels, no costShare", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a] = await riders(1);
    expect((await book(a, rideId, stretch(stopIds, 1, 2, { seats: 2 }))).status).toBe(201);

    const res = await a.get("/api/bookings/mine");

    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    const item = res.body.items[0];
    expect(item).toMatchObject(NEW_FIELDS);
    expect(Number(item.unitPrice)).toBe(200);
    expect(Number(item.price)).toBe(400);
    expect(item).not.toHaveProperty("costShare");
    expect(item.driverContact).not.toBeNull();
  });

  it("GET /api/rides/:id/bookings returns the same fields, keeps cancelled riderName/cancelledAt and hides the phone", async () => {
    const driver = await signup("driver@example.com", "DRIVER");
    const { rideId, stopIds } = await postStopoverRide(driver, 3);
    const [a, b] = await riders(2);
    expect((await book(a, rideId, stretch(stopIds, 1, 2, { seats: 2 }))).status).toBe(201);
    const second = await book(b, rideId, stretch(stopIds, 0, 1));
    expect(second.status).toBe(201);
    const cancel = await b.patch(`/api/bookings/${second.body.id}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);
    expect(cancel.status).toBe(200);

    const res = await driver.get(`/api/rides/${rideId}/bookings`);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(2);
    for (const item of res.body) expect(item).not.toHaveProperty("costShare");
    const confirmed = res.body.find((x: { status: string }) => x.status === "CONFIRMED");
    expect(confirmed).toMatchObject(NEW_FIELDS);
    expect(Number(confirmed.unitPrice)).toBe(200);
    expect(Number(confirmed.price)).toBe(400);
    expect(confirmed.riderContact).not.toBeNull();
    const cancelled = res.body.find((x: { status: string }) => x.status === "CANCELLED");
    expect(cancelled).toMatchObject({ seats: 1, fromLabel: "Ahmedabad", toLabel: "Baroda" });
    expect(Number(cancelled.price)).toBe(150);
    expect(cancelled.riderContact).toBeNull();
    expect(cancelled.riderName).toBe("Test User");
    expect(cancelled.cancelledAt).not.toBeNull();
  });
});
