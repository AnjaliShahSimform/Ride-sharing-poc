import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { resetDb } from "./testDb";

beforeEach(resetDb);

type Agent = ReturnType<typeof request.agent>;

async function signupDriver(): Promise<Agent> {
  const agent = request.agent(app);
  await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ name: "Test Driver", email: "driver@example.com", phone: "9999999999", password: "correct-horse", role: "DRIVER" });
  return agent;
}

function postRide(agent: Agent, body: unknown) {
  return agent.post("/api/rides").set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(body);
}

// Ahmedabad -> Mumbai, as in bookings.test.ts.
const baseRide = {
  originLat: 23.0225,
  originLng: 72.5714,
  destLat: 19.076,
  destLng: 72.8777,
  originLabel: "Ahmedabad",
  destLabel: "Mumbai",
  departureTime: "2027-01-01T06:00:00.000Z",
  totalSeats: 3,
};

const VADODARA = { label: "Vadodara", lat: 22.3072, lng: 73.1812 };
const SURAT = { label: "Surat", lat: 21.1702, lng: 72.8311 };
const NASHIK = { label: "Nashik", lat: 19.9975, lng: 73.7898 };

// Stops: 0 Ahmedabad, 1 Vadodara, 2 Surat, 3 Mumbai. Every price is in its
// pair's fare band and nested trips never cost less than what they contain.
const PRICES: Record<string, string> = {
  "0-1": "150.00",
  "0-2": "300.00",
  "0-3": "600.00",
  "1-2": "200.00",
  "1-3": "500.00",
  "2-3": "300.00",
};

function grid(overrides: Record<string, string> = {}) {
  return Object.entries({ ...PRICES, ...overrides }).map(([k, price]) => {
    const [fromPosition, toPosition] = k.split("-").map(Number);
    return { fromPosition, toPosition, price };
  });
}

const stopoverRide = { ...baseRide, stopovers: [VADODARA, SURAT], prices: grid() };

describe("POST /api/rides — stopover and price validation", () => {
  it("still accepts the old payload with no stopovers", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...baseRide, estimatedCost: "1000.00" });
    expect(res.status).toBe(201);
  });

  it("accepts stopovers with a full valid grid and takes estimatedCost from pair (0, n)", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, stopoverRide);
    expect(res.status).toBe(201);
    expect(Number(res.body.estimatedCost)).toBe(600);
  });

  it("accepts a client estimatedCost that agrees with pair (0, n)", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...stopoverRide, estimatedCost: "600" });
    expect(res.status).toBe(201);
  });

  it("rejects a client estimatedCost that disagrees with pair (0, n)", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...stopoverRide, estimatedCost: "700.00" });
    expect(res.status).toBe(400);
    expect(res.body.details.estimatedCost).toBeDefined();
  });

  it("rejects an unparseable estimatedCost on a stopover ride with a 400, not a 500", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...stopoverRide, estimatedCost: "abc" });
    expect(res.status).toBe(400);
    expect(res.body.details.estimatedCost).toBeDefined();
  });

  it("rejects more than 3 stopovers", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...stopoverRide, stopovers: [VADODARA, SURAT, NASHIK, VADODARA] });
    expect(res.status).toBe(400);
    expect(res.body.details.stopovers).toBeDefined();
  });

  it("accepts 3 stopovers with a full 5-stop grid", async () => {
    const driver = await signupDriver();
    // Stops: Ahmedabad, Vadodara, Surat, Nashik, Mumbai.
    const prices = [
      ["0-1", "150"], ["0-2", "300"], ["0-3", "500"], ["0-4", "700"],
      ["1-2", "200"], ["1-3", "400"], ["1-4", "600"],
      ["2-3", "250"], ["2-4", "400"],
      ["3-4", "200"],
    ].map(([k, price]) => {
      const [fromPosition, toPosition] = k.split("-").map(Number);
      return { fromPosition, toPosition, price };
    });
    const res = await postRide(driver, { ...baseRide, stopovers: [VADODARA, SURAT, NASHIK], prices });
    expect(res.status).toBe(201);
    expect(Number(res.body.estimatedCost)).toBe(700);
  });

  it("rejects a stopover outside India", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, {
      ...stopoverRide,
      stopovers: [{ label: "London", lat: 51.5, lng: -0.12 }, SURAT],
    });
    expect(res.status).toBe(400);
    expect(res.body.details.stopovers).toEqual(expect.arrayContaining([expect.stringContaining("India")]));
  });

  it("rejects consecutive identical stops", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...stopoverRide, stopovers: [VADODARA, VADODARA] });
    expect(res.status).toBe(400);
    expect(res.body.details.stopovers).toBeDefined();
  });

  it("rejects stopovers without prices", async () => {
    const driver = await signupDriver();
    const { prices: _prices, ...noPrices } = stopoverRide;
    const res = await postRide(driver, { ...noPrices, estimatedCost: "600.00" });
    expect(res.status).toBe(400);
    expect(res.body.details.prices).toBeDefined();
  });

  it("rejects a no-stopover ride with neither estimatedCost nor prices", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, baseRide);
    expect(res.status).toBe(400);
    expect(res.body.details.estimatedCost).toBeDefined();
  });

  it("still applies the single-pair fare band to a no-stopover ride", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...baseRide, estimatedCost: "5.00" });
    expect(res.status).toBe(400);
    expect(res.body.details.estimatedCost).toBeDefined();
  });

  const gridCases: Array<[string, unknown[], RegExp]> = [
    ["a missing pair", grid().filter((p) => !(p.fromPosition === 1 && p.toPosition === 2)), /Vadodara → Surat/],
    ["a duplicate pair", [...grid(), { fromPosition: 0, toPosition: 1, price: "150.00" }], /Duplicate.*Ahmedabad → Vadodara/],
    ["a pair that does not go forward", [...grid(), { fromPosition: 2, toPosition: 2, price: "100.00" }], /invalid/],
    ["a pair beyond the last stop", [...grid(), { fromPosition: 2, toPosition: 4, price: "100.00" }], /beyond the last stop/],
    ["a price below the pair's range", grid({ "0-1": "20.00" }), /too low.*Ahmedabad → Vadodara.*allowed ₹/],
    ["a price above the pair's range", grid({ "0-1": "5000.00" }), /too high.*Ahmedabad → Vadodara.*allowed ₹/],
    ["a longer trip below a trip it contains", grid({ "0-1": "900.00", "0-2": "950.00", "0-3": "500.00" }), /Ahmedabad → Mumbai.*less than/],
  ];

  it.each(gridCases)("rejects %s, naming the pair", async (_name, prices, pattern) => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...stopoverRide, prices });
    expect(res.status).toBe(400);
    expect(res.body.details.prices).toEqual(expect.arrayContaining([expect.stringMatching(pattern)]));
  });
});

function editRide(agent: Agent, id: string, body: unknown) {
  return agent.patch(`/api/rides/${id}`).set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE).send(body);
}

describe("persisting a ride's stops and prices", () => {
  it("returns stops (positions 0..n, with ids) and prices, and mirrors them on the ride columns", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, stopoverRide);
    expect(res.status).toBe(201);

    expect(res.body.stops.map((s: { position: number }) => s.position)).toEqual([0, 1, 2, 3]);
    expect(res.body.stops.map((s: { label: string }) => s.label)).toEqual(["Ahmedabad", "Vadodara", "Surat", "Mumbai"]);
    for (const s of res.body.stops) {
      expect(typeof s.id).toBe("string");
    }
    expect(res.body.prices).toHaveLength(6);

    const ride = await prisma.ride.findUniqueOrThrow({
      where: { id: res.body.id },
      include: { stops: { orderBy: { position: "asc" } }, prices: true },
    });
    const first = ride.stops[0];
    const last = ride.stops[ride.stops.length - 1];
    expect([ride.originLabel, ride.originLat, ride.originLng]).toEqual([first.label, first.lat, first.lng]);
    expect([ride.destLabel, ride.destLat, ride.destLng]).toEqual([last.label, last.lat, last.lng]);
    const whole = ride.prices.find((p) => p.fromPosition === 0 && p.toPosition === 3);
    expect(Number(ride.estimatedCost)).toBe(Number(whole?.price));
    expect(Number(whole?.price)).toBe(600);
  });

  it("gives a no-stopover ride 2 stops and one price", async () => {
    const driver = await signupDriver();
    const res = await postRide(driver, { ...baseRide, estimatedCost: "1000.00" });
    expect(res.status).toBe(201);
    expect(res.body.stops.map((s: { position: number; label: string }) => [s.position, s.label])).toEqual([
      [0, "Ahmedabad"],
      [1, "Mumbai"],
    ]);
    expect(res.body.prices).toHaveLength(1);
    expect(res.body.prices[0]).toMatchObject({ fromPosition: 0, toPosition: 1 });
    expect(Number(res.body.prices[0].price)).toBe(1000);
  });

  it("includes stops and prices on GET /api/rides/mine items", async () => {
    const driver = await signupDriver();
    await postRide(driver, stopoverRide);
    const res = await driver.get("/api/rides/mine");
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].stops).toHaveLength(4);
    expect(res.body.items[0].prices).toHaveLength(6);
  });
});

describe("PATCH /api/rides/:id — stops and prices", () => {
  it("replaces the grid wholesale with new stop ids and updates the ride columns", async () => {
    const driver = await signupDriver();
    const created = await postRide(driver, stopoverRide);
    const oldIds: string[] = created.body.stops.map((s: { id: string }) => s.id);

    // Drop Surat: 3 stops, 3 prices.
    const edited = await editRide(driver, created.body.id, {
      ...baseRide,
      stopovers: [VADODARA],
      prices: [
        { fromPosition: 0, toPosition: 1, price: "150.00" },
        { fromPosition: 0, toPosition: 2, price: "550.00" },
        { fromPosition: 1, toPosition: 2, price: "450.00" },
      ],
    });
    expect(edited.status).toBe(200);
    expect(edited.body.stops).toHaveLength(3);
    expect(edited.body.prices).toHaveLength(3);
    expect(Number(edited.body.estimatedCost)).toBe(550);
    for (const s of edited.body.stops) {
      expect(oldIds).not.toContain(s.id);
    }
    expect(await prisma.rideStop.count({ where: { rideId: created.body.id } })).toBe(3);
    expect(await prisma.ridePrice.count({ where: { rideId: created.body.id } })).toBe(3);
  });

  it("is still blocked with a confirmed booking, leaving the stops untouched", async () => {
    const driver = await signupDriver();
    const created = await postRide(driver, stopoverRide);
    const rider = await prisma.user.create({
      data: { name: "Rider", email: "rider@example.com", phone: "8888888888", passwordHash: "x", roles: ["RIDER"] },
    });
    await prisma.booking.create({
      data: {
        rideId: created.body.id,
        riderId: rider.id,
        seats: 1,
        fromPosition: 0,
        toPosition: 3,
        fromLabel: "Ahmedabad",
        toLabel: "Mumbai",
        unitPrice: "600.00",
        price: "600.00",
      },
    });
    const res = await editRide(driver, created.body.id, { ...baseRide, estimatedCost: "1000.00" });
    expect(res.status).toBe(409);
    const stops = await prisma.rideStop.findMany({ where: { rideId: created.body.id }, orderBy: { position: "asc" } });
    expect(stops.map((s) => s.id)).toEqual(created.body.stops.map((s: { id: string }) => s.id));
  });
});

describe("GET /api/rides/search — matching on stops", () => {
  const BARODA = { label: "Baroda", lat: 22.3072, lng: 73.1812 };
  const AHMEDABAD_PT = { lat: 23.0225, lng: 72.5714 };
  const MUMBAI_PT = { lat: 19.076, lng: 72.8777 };

  type SearchStop = { id: string; position: number; label: string; lat: number; lng: number };
  type SearchResult = {
    id: string;
    fromStop: SearchStop;
    toStop: SearchStop;
    stops: SearchStop[];
    unitPrice: string;
    seatsFree: number;
    pickupDistanceKm: number;
    dropDistanceKm: number;
  };

  async function postSearchRide(driver: Agent, totalSeats: number) {
    const res = await postRide(driver, { ...baseRide, totalSeats, stopovers: [BARODA, SURAT], prices: grid() });
    expect(res.status).toBe(201);
    return { rideId: res.body.id as string, stopIds: (res.body.stops as SearchStop[]).map((s) => s.id) };
  }

  async function signupRider(email = "rider@example.com"): Promise<Agent> {
    const agent = request.agent(app);
    await agent
      .post("/api/auth/signup")
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ name: "Test Rider", email, phone: "8888888888", password: "correct-horse", role: "RIDER" });
    return agent;
  }

  function search(
    agent: Agent,
    from: { lat: number; lng: number },
    to: { lat: number; lng: number },
    extra: Record<string, unknown> = {},
  ) {
    return agent
      .get("/api/rides/search")
      .query({ originLat: from.lat, originLng: from.lng, destLat: to.lat, destLng: to.lng, ...extra });
  }

  async function bookStretch(rider: Agent, rideId: string, stopIds: string[], from: number, to: number, seats = 1) {
    const res = await rider
      .post(`/api/rides/${rideId}/bookings`)
      .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
      .send({ fromStopId: stopIds[from], toStopId: stopIds[to], seats });
    expect(res.status).toBe(201);
  }

  it("finds a mid-route stretch with its stops, pair price and free seats", async () => {
    const driver = await signupDriver();
    const { rideId } = await postSearchRide(driver, 3);

    const res = await search(driver, AHMEDABAD_PT, BARODA);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    const ride = res.body[0] as SearchResult;
    expect(ride.id).toBe(rideId);
    expect(ride.fromStop).toMatchObject({ position: 0, label: "Ahmedabad" });
    expect(ride.toStop).toMatchObject({ position: 1, label: "Baroda" });
    expect(typeof ride.fromStop.id).toBe("string");
    expect(typeof ride.unitPrice).toBe("string");
    expect(Number(ride.unitPrice)).toBe(150);
    expect(ride.seatsFree).toBe(3);
    expect(ride.stops.map((s) => s.label)).toEqual(["Ahmedabad", "Baroda", "Surat", "Mumbai"]);
    expect(Object.keys(ride.stops[0]).sort()).toEqual(["id", "label", "lat", "lng", "position"]);
    expect(ride.pickupDistanceKm).toBe(0);
    expect(ride.dropDistanceKm).toBe(0);
  });

  it("finds Baroda → Surat and the full trip with their own prices", async () => {
    const driver = await signupDriver();
    await postSearchRide(driver, 3);

    const mid = await search(driver, BARODA, SURAT);
    expect(mid.body).toHaveLength(1);
    expect(mid.body[0].fromStop.label).toBe("Baroda");
    expect(mid.body[0].toStop.label).toBe("Surat");
    expect(Number(mid.body[0].unitPrice)).toBe(200);

    const full = await search(driver, AHMEDABAD_PT, MUMBAI_PT);
    expect(full.body).toHaveLength(1);
    expect(full.body[0].fromStop.label).toBe("Ahmedabad");
    expect(full.body[0].toStop.label).toBe("Mumbai");
    expect(Number(full.body[0].unitPrice)).toBe(600);
  });

  it("does not find a ride travelling the other way (Mumbai → Baroda on Ahmedabad → Mumbai)", async () => {
    const driver = await signupDriver();
    await postSearchRide(driver, 3);

    const res = await search(driver, MUMBAI_PT, BARODA);
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(0);
  });

  it("tracks seats per stretch: a 1-seat car booked Ahmedabad → Baroda still sells Baroda → Mumbai", async () => {
    const driver = await signupDriver();
    const { rideId, stopIds } = await postSearchRide(driver, 1);
    await bookStretch(await signupRider(), rideId, stopIds, 0, 1);

    const later = await search(driver, BARODA, MUMBAI_PT);
    expect(later.body).toHaveLength(1);
    expect(later.body[0].fromStop.label).toBe("Baroda");
    expect(later.body[0].toStop.label).toBe("Mumbai");
    expect(later.body[0].seatsFree).toBe(1);

    const booked = await search(driver, AHMEDABAD_PT, BARODA);
    expect(booked.body).toHaveLength(0);
  });

  it("seats=2 hides stretches with only one free seat", async () => {
    const driver = await signupDriver();
    const { rideId, stopIds } = await postSearchRide(driver, 2);
    await bookStretch(await signupRider(), rideId, stopIds, 0, 1);

    expect((await search(driver, AHMEDABAD_PT, BARODA, { seats: 2 })).body).toHaveLength(0);
    expect((await search(driver, AHMEDABAD_PT, MUMBAI_PT, { seats: 2 })).body).toHaveLength(0);
    expect((await search(driver, AHMEDABAD_PT, MUMBAI_PT, { seats: 1 })).body[0].seatsFree).toBe(1);

    const free = await search(driver, BARODA, MUMBAI_PT, { seats: 2 });
    expect(free.body).toHaveLength(1);
    expect(free.body[0].seatsFree).toBe(2);
  });

  it("never returns vehicle, driver, contact, price-grid or booking data", async () => {
    const driver = await signupDriver();
    await postSearchRide(driver, 3);

    const res = await search(driver, AHMEDABAD_PT, BARODA);
    expect(res.body).toHaveLength(1);
    for (const key of ["driver", "vehicle", "rideVehicle", "bookings", "prices", "phone", "email", "name"]) {
      expect(res.body[0]).not.toHaveProperty(key);
    }
  });

  it("still finds an old single-leg ride through its stops 0 and 1", async () => {
    const driver = await signupDriver();
    await postRide(driver, { ...baseRide, estimatedCost: "1000.00" });

    const res = await search(driver, AHMEDABAD_PT, MUMBAI_PT);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({ originLabel: "Ahmedabad", destLabel: "Mumbai", seatsFree: 3 });
    expect(res.body[0].fromStop.position).toBe(0);
    expect(res.body[0].toStop.position).toBe(1);
    expect(Number(res.body[0].unitPrice)).toBe(1000);
  });
});
