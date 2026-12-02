import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { resetDb } from "./testDb";

beforeEach(resetDb);

type Agent = ReturnType<typeof request.agent>;

async function signupDriver(email = "dara@example.com"): Promise<Agent> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({
      name: "Dara Driver",
      email,
      phone: "9999999999",
      password: "correct-horse",
      role: "DRIVER",
    });
  return agent;
}

async function createRide(agent: Agent) {
  const res = await agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
  return res.body.id as string;
}

async function signupRider(email = "rina@example.com"): Promise<Agent> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({
      name: "Rina Rider",
      email,
      phone: "9999999998",
      password: "correct-horse",
      role: "RIDER",
    });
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

describe("POST /api/rides", () => {
  it("creates a ride for an authenticated driver", async () => {
    const agent = await signupDriver();

    const res = await agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      originLabel: "Ahmedabad",
      destLabel: "Mumbai",
      totalSeats: 3,
      seatsAvailable: 3,
      status: "SCHEDULED",
    });
  });

  it("rejects an unauthenticated request", async () => {
    const res = await request(app).post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);
    expect(res.status).toBe(401);
  });

  it("rejects a departureTime in the past", async () => {
    const agent = await signupDriver();

    const res = await agent
      .post("/api/rides")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ ...validRide, departureTime: "2020-01-01T06:00:00.000Z" });

    expect(res.status).toBe(400);
  });

  it("rejects totalSeats <= 0", async () => {
    const agent = await signupDriver();

    const res = await agent
      .post("/api/rides")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ ...validRide, totalSeats: 0 });

    expect(res.status).toBe(400);
  });
});

describe("GET /api/rides/search", () => {
  // Ahmedabad -> Mumbai, matches the searches below within a small radius.
  const matchingSearch = {
    originLat: 23.03,
    originLng: 72.58,
    destLat: 19.08,
    destLng: 72.88,
    earliestDeparture: "2027-01-01T00:00:00.000Z",
    latestDeparture: "2027-01-01T12:00:00.000Z",
  };

  it("returns a ride whose origin, destination, and time window all match", async () => {
    const agent = await signupDriver();
    await agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);

    const res = await agent.get("/api/rides/search").query(matchingSearch);

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ originLabel: "Ahmedabad", destLabel: "Mumbai" });
  });

  it("never includes driver contact fields in results", async () => {
    const agent = await signupDriver();
    await agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);

    const res = await agent.get("/api/rides/search").query(matchingSearch);

    expect(res.body[0].driver).toBeUndefined();
  });

  it("excludes a ride whose origin is outside the search radius", async () => {
    const agent = await signupDriver();
    await agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);

    const res = await agent.get("/api/rides/search").query({ ...matchingSearch, originLat: 28.7041, originLng: 77.1025 }); // Delhi

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(0);
  });

  it("excludes a ride whose departure time is outside the search window", async () => {
    const agent = await signupDriver();
    await agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(validRide);

    const res = await agent.get("/api/rides/search").query({
      ...matchingSearch,
      earliestDeparture: "2027-02-01T00:00:00.000Z",
      latestDeparture: "2027-02-01T12:00:00.000Z",
    });

    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(0);
  });

  it("rejects an unauthenticated request", async () => {
    const res = await request(app).get("/api/rides/search").query(matchingSearch);
    expect(res.status).toBe(401);
  });
});

describe("PATCH /api/rides/:id/cancel", () => {
  it("cancels the driver's own scheduled ride", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);

    const res = await agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("CANCELLED");
  });

  it("rejects cancelling a ride owned by another driver", async () => {
    const ownerAgent = await signupDriver("owner@example.com");
    const rideId = await createRide(ownerAgent);
    const otherAgent = await signupDriver("other@example.com");

    const res = await otherAgent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(403);
  });

  it("rejects cancelling an already-cancelled ride", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);
    await agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    const res = await agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(409);
  });

  it("returns 404 for a ride that does not exist", async () => {
    const agent = await signupDriver();

    const res = await agent
      .patch("/api/rides/00000000-0000-0000-0000-000000000000/cancel")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/rides/:id/complete", () => {
  it("completes the driver's own scheduled ride", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);

    const res = await agent.patch(`/api/rides/${rideId}/complete`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("COMPLETED");
  });

  it("rejects completing a ride owned by another driver", async () => {
    const ownerAgent = await signupDriver("owner2@example.com");
    const rideId = await createRide(ownerAgent);
    const otherAgent = await signupDriver("other2@example.com");

    const res = await otherAgent.patch(`/api/rides/${rideId}/complete`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(403);
  });

  it("rejects completing an already-completed ride", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);
    await agent.patch(`/api/rides/${rideId}/complete`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    const res = await agent.patch(`/api/rides/${rideId}/complete`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    expect(res.status).toBe(409);
  });
});

describe("PATCH /api/rides/:id", () => {
  const editedRide = {
    ...validRide,
    destLabel: "Pune",
    departureTime: "2027-02-01T08:00:00.000Z",
    totalSeats: 2,
    estimatedCost: "900.00",
  };

  it("updates the driver's own scheduled ride and resets seatsAvailable to the new totalSeats", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);

    const res = await agent.patch(`/api/rides/${rideId}`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(editedRide);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      destLabel: "Pune",
      totalSeats: 2,
      seatsAvailable: 2,
      // Prisma's Decimal serializes without trailing zeros (pre-existing
      // behavior, same as POST /api/rides — "900.00" in, "900" out).
      estimatedCost: "900",
    });
  });

  it("rejects editing a ride owned by another driver", async () => {
    const ownerAgent = await signupDriver("owner3@example.com");
    const rideId = await createRide(ownerAgent);
    const otherAgent = await signupDriver("other3@example.com");

    const res = await otherAgent.patch(`/api/rides/${rideId}`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(editedRide);

    expect(res.status).toBe(403);
  });

  it("returns 404 for a ride that does not exist", async () => {
    const agent = await signupDriver();

    const res = await agent
      .patch("/api/rides/00000000-0000-0000-0000-000000000000")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send(editedRide);

    expect(res.status).toBe(404);
  });

  it("rejects editing a ride that is no longer scheduled", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);
    await agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    const res = await agent.patch(`/api/rides/${rideId}`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(editedRide);

    expect(res.status).toBe(409);
  });

  it("rejects editing a ride that has a confirmed booking", async () => {
    const driver = await signupDriver();
    const rideId = await createRide(driver);
    const rider = await signupRider();
    await rider.post(`/api/rides/${rideId}/bookings`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    const res = await driver.patch(`/api/rides/${rideId}`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(editedRide);

    expect(res.status).toBe(409);
  });

  it("rejects a departureTime in the past", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);

    const res = await agent
      .patch(`/api/rides/${rideId}`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ ...editedRide, departureTime: "2020-01-01T06:00:00.000Z" });

    expect(res.status).toBe(400);
  });

  it("rejects totalSeats <= 0", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);

    const res = await agent
      .patch(`/api/rides/${rideId}`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ ...editedRide, totalSeats: 0 });

    expect(res.status).toBe(400);
  });

  it("rejects an unauthenticated request", async () => {
    const res = await request(app)
      .patch("/api/rides/00000000-0000-0000-0000-000000000000")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send(editedRide);
    expect(res.status).toBe(401);
  });
});

describe("GET /api/rides/mine", () => {
  it("returns only the authenticated driver's own rides, any status", async () => {
    const agent = await signupDriver();
    const rideId = await createRide(agent);
    await agent.patch(`/api/rides/${rideId}/cancel`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE);

    const otherAgent = await signupDriver("someone-else@example.com");
    await createRide(otherAgent);

    const res = await agent.get("/api/rides/mine");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ total: 1, page: 1, pageSize: 20 });
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0]).toMatchObject({ id: rideId, status: "CANCELLED" });
  });

  it("returns the requested page without overlap", async () => {
    const agent = await signupDriver();
    for (let i = 0; i < 3; i++) await createRide(agent);

    const first = await agent.get("/api/rides/mine").query({ page: 1, pageSize: 2 });
    const second = await agent.get("/api/rides/mine").query({ page: 2, pageSize: 2 });

    expect(first.body.items).toHaveLength(2);
    expect(first.body.total).toBe(3);
    expect(second.body.items).toHaveLength(1);
    const ids = [...first.body.items, ...second.body.items].map((r: { id: string }) => r.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("keeps pages stable when rides share a createdAt", async () => {
    const agent = await signupDriver();
    const firstId = await createRide(agent);
    const { id: _id, ...fields } = await prisma.ride.findUniqueOrThrow({ where: { id: firstId } });
    await prisma.ride.createMany({ data: [fields, fields, fields] });

    const first = await agent.get("/api/rides/mine").query({ page: 1, pageSize: 2 });
    const second = await agent.get("/api/rides/mine").query({ page: 2, pageSize: 2 });

    const ids = [...first.body.items, ...second.body.items].map((r: { id: string }) => r.id);
    expect(ids).toHaveLength(4);
    expect(new Set(ids).size).toBe(4);
  });

  it("returns an empty page past the end with the true total", async () => {
    const agent = await signupDriver();
    await createRide(agent);

    const res = await agent.get("/api/rides/mine").query({ page: 5 });

    expect(res.status).toBe(200);
    expect(res.body.items).toEqual([]);
    expect(res.body.total).toBe(1);
  });

  it.each([{ page: 0 }, { pageSize: 51 }, { pageSize: "abc" }])("rejects invalid paging params %o", async (query) => {
    const agent = await signupDriver();

    const res = await agent.get("/api/rides/mine").query(query);

    expect(res.status).toBe(400);
  });

  it("rejects an unauthenticated request", async () => {
    const res = await request(app).get("/api/rides/mine");
    expect(res.status).toBe(401);
  });
});
