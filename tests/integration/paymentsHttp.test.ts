import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../../src/app";
import { env } from "../../src/config/env";
import { CONSOLE_WEBHOOK_SECRET, gateway, signWebhookBody } from "../../src/lib/payments";
import { prisma } from "../../src/lib/prisma";
import { CSRF_HEADER_NAME, CSRF_HEADER_VALUE } from "../../src/middleware/csrf";
import { makeVehicle } from "./paymentFixtures";
import { resetDb } from "./testDb";

beforeEach(resetDb);
afterEach(() => {
  env.REQUIRE_PLATFORM_FEE = false;
  vi.restoreAllMocks();
});

type Agent = ReturnType<typeof request.agent>;

async function signup(role: "DRIVER" | "RIDER", email: string, phone: string): Promise<Agent> {
  const agent = request.agent(app);
  const res = await agent
    .post("/api/auth/signup")
    .set(CSRF_HEADER_NAME, CSRF_HEADER_VALUE)
    .send({ name: "Dara", email, phone, password: "correct-horse", role });
  expect(res.status).toBe(201);
  return agent;
}

async function driverWithVehicle(email = "dara@example.com") {
  const agent = await signup("DRIVER", email, "9999999999");
  const user = await prisma.user.findUniqueOrThrow({ where: { email } });
  const vehicle = await makeVehicle(user.id, { seatCapacity: 4 });
  return { agent, user, vehicle };
}

const csrf = { [CSRF_HEADER_NAME]: CSRF_HEADER_VALUE };

function rideBody(vehicleId: string, o: Record<string, unknown> = {}) {
  return {
    originLat: 23.0225,
    originLng: 72.5714,
    destLat: 19.076,
    destLng: 72.8777,
    originLabel: "Ahmedabad",
    destLabel: "Mumbai",
    departureTime: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    estimatedCost: "600.00",
    vehicleId,
    ...o,
  };
}

async function createPayment(agent: Agent, vehicleId: string) {
  const res = await agent.post("/api/ride-payments").set(csrf).send(rideBody(vehicleId));
  expect(res.status).toBe(201);
  return res.body as { id: string; status: string; checkout: { orderId: string; amountPaise: number } };
}

function capturedEvent(orderId: string, amountPaise: number, event = "payment.captured") {
  return {
    event,
    payload: { payment: { entity: { id: "pay_wh_1", order_id: orderId, amount: amountPaise, currency: "INR", status: "captured" } } },
  };
}

function postWebhook(body: string, signature?: string) {
  const req = request(app).post("/api/payments/webhook").set("content-type", "application/json");
  if (signature !== undefined) req.set("x-razorpay-signature", signature);
  return req.send(body);
}

describe("GET /api/ride-payments/fee", () => {
  it("quotes the fee for a vehicle", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const res = await agent.get(`/api/ride-payments/fee?vehicleId=${vehicle.id}`);
    expect(res.status).toBe(200);
    expect(res.body.seats).toBe(4);
    expect(typeof res.body.amount).toBe("string");
    expect(res.body.ratePerSeat).toBeDefined();
  });

  it("rejects a non-uuid vehicleId with 400", async () => {
    const { agent } = await driverWithVehicle();
    const res = await agent.get("/api/ride-payments/fee?vehicleId=nope");
    expect(res.status).toBe(400);
  });

  it("is 403 for a rider and 401 without a cookie", async () => {
    const rider = await signup("RIDER", "rina@example.com", "9999999998");
    expect((await rider.get("/api/ride-payments/fee?vehicleId=3f2b8c1e-0000-4000-8000-000000000000")).status).toBe(403);
    const anon = await request(app).get("/api/ride-payments/fee?vehicleId=3f2b8c1e-0000-4000-8000-000000000000");
    expect(anon.status).toBe(401);
  });
});

describe("POST /api/ride-payments", () => {
  it("creates a payment with a checkout", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const res = await agent.post("/api/ride-payments").set(csrf).send(rideBody(vehicle.id));
    expect(res.status).toBe(201);
    expect(res.body.status).toBe("CREATED");
    expect(res.body.checkout.amountPaise).toBeGreaterThan(0);
  });

  it("rejects an invalid ride body with 400 and writes no payment", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const res = await agent
      .post("/api/ride-payments")
      .set(csrf)
      .send(rideBody(vehicle.id, { departureTime: new Date(Date.now() - 3600_000).toISOString() }));
    expect(res.status).toBe(400);
    expect(await prisma.ridePayment.count()).toBe(0);
  });

  it("hides another driver's payment behind a 404", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const { id } = await createPayment(agent, vehicle.id);
    const other = await signup("DRIVER", "other@example.com", "9999999997");
    expect((await other.get(`/api/ride-payments/${id}`)).status).toBe(404);
    expect((await agent.get(`/api/ride-payments/${id}`)).status).toBe(200);
  });
});

describe("paying", () => {
  it("dev-pay creates the ride", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const { id } = await createPayment(agent, vehicle.id);
    const paid = await agent.post(`/api/ride-payments/${id}/dev-pay`).set(csrf);
    expect(paid.status).toBe(200);
    expect(paid.body.status).toBe("RIDE_CREATED");
    const mine = await agent.get("/api/rides/mine");
    expect(mine.body.items.map((r: { id: string }) => r.id)).toContain(paid.body.rideId);
  });

  it("verify with a wrong signature is 400 and creates no ride", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const { id } = await createPayment(agent, vehicle.id);
    const res = await agent
      .post(`/api/ride-payments/${id}/verify`)
      .set(csrf)
      .send({ gatewayPaymentId: "pay_x", signature: "0".repeat(64) });
    expect(res.status).toBe(400);
    expect(await prisma.ride.count()).toBe(0);
  });

  it("dev-pay is 404 when the gateway is not the console driver", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const { id } = await createPayment(agent, vehicle.id);
    vi.spyOn(gateway, "name", "get").mockReturnValue("razorpay");
    const res = await agent.post(`/api/ride-payments/${id}/dev-pay`).set(csrf);
    expect(res.status).toBe(404);
    expect(await prisma.ride.count()).toBe(0);
  });
});

describe("POST /api/payments/webhook", () => {
  async function pending() {
    const { agent, vehicle } = await driverWithVehicle();
    const p = await createPayment(agent, vehicle.id);
    return p;
  }

  it("settles a signed payment.captured, once, with no CSRF header or cookie", async () => {
    const p = await pending();
    const body = JSON.stringify(capturedEvent(p.checkout.orderId, p.checkout.amountPaise));
    const sig = signWebhookBody(body, CONSOLE_WEBHOOK_SECRET);
    const first = await postWebhook(body, sig);
    expect(first.status).toBe(200);
    expect(first.body).toEqual({ ok: true });
    expect(await prisma.ride.count()).toBe(1);
    const second = await postWebhook(body, sig);
    expect(second.status).toBe(200);
    expect(await prisma.ride.count()).toBe(1);
  });

  it("rejects a body changed after signing (whitespace) with 400", async () => {
    const p = await pending();
    const body = JSON.stringify(capturedEvent(p.checkout.orderId, p.checkout.amountPaise));
    const sig = signWebhookBody(body, CONSOLE_WEBHOOK_SECRET);
    const res = await postWebhook(body.replace(",", ", "), sig);
    expect(res.status).toBe(400);
    expect(await prisma.ride.count()).toBe(0);
  });

  it("rejects a missing signature with 400", async () => {
    const p = await pending();
    const res = await postWebhook(JSON.stringify(capturedEvent(p.checkout.orderId, p.checkout.amountPaise)));
    expect(res.status).toBe(400);
    expect(await prisma.ride.count()).toBe(0);
  });

  it("answers 200 for an unknown order and writes nothing", async () => {
    const body = JSON.stringify(capturedEvent("order_unknown", 4000));
    const res = await postWebhook(body, signWebhookBody(body, CONSOLE_WEBHOOK_SECRET));
    expect(res.status).toBe(200);
    expect(await prisma.ridePayment.count()).toBe(0);
    expect(await prisma.ride.count()).toBe(0);
  });

  it("answers 200 for an ignored event and changes nothing", async () => {
    const p = await pending();
    const body = JSON.stringify(capturedEvent(p.checkout.orderId, p.checkout.amountPaise, "order.paid"));
    const res = await postWebhook(body, signWebhookBody(body, CONSOLE_WEBHOOK_SECRET));
    expect(res.status).toBe(200);
    expect(await prisma.ride.count()).toBe(0);
    expect((await prisma.ridePayment.findFirstOrThrow()).status).toBe("CREATED");
  });
});

describe("POST /api/rides while the platform fee is required", () => {
  it("is refused with 402, and works again once the fee is off", async () => {
    const { agent, vehicle } = await driverWithVehicle();
    const body = rideBody(vehicle.id);
    env.REQUIRE_PLATFORM_FEE = true;
    const refused = await agent.post("/api/rides").set(csrf).send(body);
    expect(refused.status).toBe(402);
    expect(refused.body.error).toBe("PaymentRequiredError");
    env.REQUIRE_PLATFORM_FEE = false;
    const ok = await agent.post("/api/rides").set(csrf).send(body);
    expect(ok.status).toBe(201);
  });
});
