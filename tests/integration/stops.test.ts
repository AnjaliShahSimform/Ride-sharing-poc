import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { app } from "../../src/app";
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
