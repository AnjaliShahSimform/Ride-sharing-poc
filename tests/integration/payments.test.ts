import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env";
import { ConflictError, ForbiddenError, NotFoundError, PaymentGatewayError, ValidationError } from "../../src/lib/AppError";
import { logger } from "../../src/lib/logger";
import { gateway } from "../../src/lib/payments";
import { prisma } from "../../src/lib/prisma";
import {
  createPayment,
  getPayment,
  issueRefund,
  type PaymentView,
  quoteFee,
  settleCaptured,
  verifyPayment,
} from "../../src/modules/payments/payments.service";
import * as ridesService from "../../src/modules/rides/rides.service";
import { makeDriver, makeVehicle, payFor, rideInput } from "./paymentFixtures";
import { resetDb } from "./testDb";

beforeEach(resetDb);

describe("quoteFee", () => {
  it("is seats x the per-seat rate for the vehicle", async () => {
    const driver = await makeDriver();
    const vehicle = await makeVehicle(driver.id, { seatCapacity: 6 });
    expect(await quoteFee(driver.id, vehicle.id)).toEqual({ seats: 6, ratePerSeat: "10", amount: "60" });
  });

  it("refuses another driver's vehicle", async () => {
    const owner = await makeDriver();
    const other = await makeDriver();
    const vehicle = await makeVehicle(owner.id);
    await expect(quoteFee(other.id, vehicle.id)).rejects.toBeInstanceOf(ForbiddenError);
  });

  it("refuses a vehicle that is not approved", async () => {
    const driver = await makeDriver();
    const vehicle = await makeVehicle(driver.id, { status: "PENDING" });
    await expect(quoteFee(driver.id, vehicle.id)).rejects.toBeInstanceOf(ConflictError);
  });
});

describe("createPayment", () => {
  it("creates a CREATED payment for the vehicle's seats, with checkout details and no ride yet", async () => {
    const driver = await makeDriver();
    const vehicle = await makeVehicle(driver.id, { seatCapacity: 4 });
    const input = rideInput({ vehicleId: vehicle.id, totalSeats: undefined });

    const view = await createPayment(driver.id, input);

    expect(view.status).toBe("CREATED");
    expect(view.amount).toBe("40");
    expect(view.seats).toBe(4);
    expect(view.rideId).toBeNull();
    expect(view.checkout).toMatchObject({ driver: "console", amountPaise: 4000, currency: "INR" });
    expect(view.checkout?.orderId).toBeTruthy();

    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.driverId).toBe(driver.id);
    expect(row.vehicleId).toBe(vehicle.id);
    expect(row.ratePerSeat.toString()).toBe("10");
    expect(row.gatewayOrderId).toBe(view.checkout?.orderId);
    expect((row.payload as any).originLabel).toBe("Ahmedabad");
    expect((row.payload as any).vehicleId).toBe(vehicle.id);
    expect(await prisma.ride.count()).toBe(0);

    const audit = await prisma.auditLog.findMany({ where: { entityType: "RidePayment", entityId: view.id } });
    expect(audit.map((a) => a.action)).toEqual(["CREATED"]);
    expect(audit[0].actorId).toBe(driver.id);
  });

  it("snapshots the rate: changing the env rate later does not change the stored amount", async () => {
    const driver = await makeDriver();
    const vehicle = await makeVehicle(driver.id, { seatCapacity: 4 });
    const view = await createPayment(driver.id, rideInput({ vehicleId: vehicle.id, totalSeats: undefined }));

    const original = env.PLATFORM_FEE_PER_SEAT;
    env.PLATFORM_FEE_PER_SEAT = "25";
    try {
      const again = await getPayment(driver.id, view.id);
      expect(again.amount).toBe("40");
      const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
      expect(row.amount.toString()).toBe("40");
      expect(row.ratePerSeat.toString()).toBe("10");
    } finally {
      env.PLATFORM_FEE_PER_SEAT = original;
    }
  });

  it("rejects a client totalSeats that differs from the vehicle's", async () => {
    const driver = await makeDriver();
    const vehicle = await makeVehicle(driver.id, { seatCapacity: 4 });
    await expect(createPayment(driver.id, rideInput({ vehicleId: vehicle.id, totalSeats: 2 }))).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(await prisma.ridePayment.count()).toBe(0);
  });

  it("leaves nothing behind when the gateway fails", async () => {
    const driver = await makeDriver();
    const spy = vi.spyOn(gateway, "createOrder").mockRejectedValueOnce(new PaymentGatewayError());
    try {
      await expect(createPayment(driver.id, rideInput())).rejects.toBeInstanceOf(PaymentGatewayError);
    } finally {
      spy.mockRestore();
    }
    expect(await prisma.ridePayment.count()).toBe(0);
    expect(await prisma.auditLog.count({ where: { entityType: "RidePayment" } })).toBe(0);
  });

  it("without a vehicle, the fee is for the requested totalSeats", async () => {
    const driver = await makeDriver();
    const view = await createPayment(driver.id, rideInput({ totalSeats: 2 }));
    expect(view.seats).toBe(2);
    expect(view.amount).toBe("20");
    expect(view.checkout?.amountPaise).toBe(2000);
  });
});

describe("getPayment", () => {
  it("returns the caller's payment", async () => {
    const driver = await makeDriver();
    const created = await createPayment(driver.id, rideInput());
    const view = await getPayment(driver.id, created.id);
    expect(view.id).toBe(created.id);
    expect(view.checkout?.orderId).toBe(created.checkout?.orderId);
  });

  it("is NotFound for another driver's payment, and for an unknown id", async () => {
    const owner = await makeDriver();
    const other = await makeDriver();
    const created = await createPayment(owner.id, rideInput());
    await expect(getPayment(other.id, created.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getPayment(owner.id, "00000000-0000-4000-8000-000000000000")).rejects.toBeInstanceOf(NotFoundError);
  });
});

// --- Settlement ---------------------------------------------------------------

afterEach(() => {
  vi.restoreAllMocks();
});

async function paymentWithVehicle(seatCapacity = 4) {
  const driver = await makeDriver();
  const vehicle = await makeVehicle(driver.id, { seatCapacity });
  const view = await createPayment(driver.id, rideInput({ vehicleId: vehicle.id, totalSeats: undefined }));
  return { driver, vehicle, view };
}

// What the signed webhook would report for a full, correct payment.
function captured(view: PaymentView, paymentId = "pay_test_1") {
  if (!view.checkout) throw new Error("payment has no checkout");
  return { orderId: view.checkout.orderId, paymentId, amountPaise: view.checkout.amountPaise, currency: "INR" };
}

function auditActions(paymentId: string) {
  return prisma.auditLog
    .findMany({ where: { entityType: "RidePayment", entityId: paymentId }, orderBy: { createdAt: "asc" } })
    .then((rows) => rows.map((r) => r.action));
}

describe("settleCaptured", () => {
  it("creates the ride with its vehicle snapshot and marks the payment paid", async () => {
    const { vehicle, view } = await paymentWithVehicle();

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("RIDE_CREATED");
    expect(settled?.checkout).toBeNull();
    const rides = await prisma.ride.findMany({ include: { vehicle: true } });
    expect(rides).toHaveLength(1);
    expect(rides[0].totalSeats).toBe(4);
    expect(rides[0].vehicle?.vehicleId).toBe(vehicle.id);
    expect(settled?.rideId).toBe(rides[0].id);

    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.status).toBe("RIDE_CREATED");
    expect(row.rideId).toBe(rides[0].id);
    expect(row.gatewayPaymentId).toBe("pay_test_1");
    expect(row.paidAt).not.toBeNull();

    const paid = await prisma.auditLog.findMany({ where: { entityType: "RidePayment", entityId: view.id, action: "PAID" } });
    expect(paid).toHaveLength(1);
    expect(paid[0].metadata).toEqual({ rideId: rides[0].id });
  });

  it("is idempotent when called twice", async () => {
    const { view } = await paymentWithVehicle();
    const first = await settleCaptured(captured(view));
    const second = await settleCaptured(captured(view));
    expect(first?.status).toBe("RIDE_CREATED");
    expect(second?.status).toBe("RIDE_CREATED");
    expect(second?.rideId).toBe(first?.rideId);
    expect(await prisma.ride.count()).toBe(1);
    expect((await auditActions(view.id)).filter((a) => a === "PAID")).toHaveLength(1);
  });

  it("logs an error, and changes nothing, when a different payment is captured on a settled order", async () => {
    const { view } = await paymentWithVehicle();
    await settleCaptured(captured(view, "pay_first"));
    const before = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const again = await settleCaptured(captured(view, "pay_second"));

    expect(again?.status).toBe("RIDE_CREATED");
    expect(await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } })).toEqual(before);
    expect(await prisma.ride.count()).toBe(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        ridePaymentId: view.id,
        orderId: view.checkout?.orderId,
        gatewayPaymentId: "pay_first",
        duplicatePaymentId: "pay_second",
        amountPaise: 4000,
        status: "RIDE_CREATED",
      }),
      expect.stringMatching(/manual refund/i),
    );
  });

  it("does not log an error when the same payment id is delivered again", async () => {
    const { view } = await paymentWithVehicle();
    await settleCaptured(captured(view, "pay_first"));
    const error = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    await settleCaptured(captured(view, "pay_first"));

    expect(error).not.toHaveBeenCalled();
  });

  it("makes exactly one ride when verify and the webhook race", async () => {
    const { driver, view } = await paymentWithVehicle();
    const paid = payFor(view);

    const [viaVerify, viaWebhook] = await Promise.all([
      verifyPayment(driver.id, view.id, { gatewayPaymentId: paid.paymentId, signature: paid.signature }),
      settleCaptured(captured(view, paid.paymentId)),
    ]);

    expect(viaVerify.status).toBe("RIDE_CREATED");
    expect(viaWebhook?.status).toBe("RIDE_CREATED");
    expect(viaVerify.rideId).toBe(viaWebhook?.rideId);
    expect(await prisma.ride.count()).toBe(1);
    expect((await auditActions(view.id)).filter((a) => a === "PAID")).toHaveLength(1);
  });

  it("refunds in full, with the payment id as idempotency key, when the paid amount does not match", async () => {
    const { view } = await paymentWithVehicle();
    const refund = vi.spyOn(gateway, "refund");

    const settled = await settleCaptured({ ...captured(view), amountPaise: 1 }, { checkAmount: true });

    expect(settled?.status).toBe("REFUNDED");
    expect(await prisma.ride.count()).toBe(0);
    expect(refund).toHaveBeenCalledTimes(1);
    expect(refund).toHaveBeenCalledWith({ paymentId: "pay_test_1", amountPaise: 4000, idempotencyKey: view.id });
    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.status).toBe("REFUNDED");
    expect(row.gatewayRefundId).toBeTruthy();
    expect(row.failureReason).toMatch(/amount/i);
    expect(await auditActions(view.id)).toEqual(["CREATED", "REFUND_REQUESTED", "REFUNDED"]);
  });

  it("refunds when the departure time has passed by the time the payment arrives", async () => {
    const { view } = await paymentWithVehicle();
    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    const payload = { ...(row.payload as Record<string, unknown>), departureTime: new Date(Date.now() - 3600_000).toISOString() };
    await prisma.ridePayment.update({ where: { id: view.id }, data: { payload } });

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("REFUNDED");
    expect(settled?.failureReason).toMatch(/future/);
    expect(await prisma.ride.count()).toBe(0);
  });

  it("refunds when the vehicle is no longer approved", async () => {
    const { vehicle, view } = await paymentWithVehicle();
    await prisma.vehicle.update({ where: { id: vehicle.id }, data: { status: "PENDING" } });

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("REFUNDED");
    expect(await prisma.ride.count()).toBe(0);
  });

  it("refunds when the vehicle's capacity changed after the fee was paid, even if it was re-approved", async () => {
    const { vehicle, view } = await paymentWithVehicle(4);
    // A capacity edit sends the vehicle back to PENDING; an admin approves it again.
    await prisma.vehicle.update({ where: { id: vehicle.id }, data: { seatCapacity: 7, status: "APPROVED" } });

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("REFUNDED");
    expect(settled?.failureReason).toMatch(/totalSeats/);
    expect(await prisma.ride.count()).toBe(0);
  });

  it("refunds when the vehicle was deleted", async () => {
    const { vehicle, view } = await paymentWithVehicle();
    await prisma.vehicle.delete({ where: { id: vehicle.id } });

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("REFUNDED");
    expect(await prisma.ride.count()).toBe(0);
  });

  it("stays REFUND_PENDING when the refund call fails, and a later issueRefund finishes it", async () => {
    const { vehicle, view } = await paymentWithVehicle();
    await prisma.vehicle.update({ where: { id: vehicle.id }, data: { status: "PENDING" } });
    const refund = vi.spyOn(gateway, "refund").mockRejectedValueOnce(new PaymentGatewayError());

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("REFUND_PENDING");
    expect((await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } })).status).toBe("REFUND_PENDING");

    await issueRefund(view.id);

    expect(refund).toHaveBeenCalledTimes(2);
    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.status).toBe("REFUNDED");
    expect(row.gatewayRefundId).toBeTruthy();
  });

  it("issueRefund rethrows a gateway failure and leaves the row REFUND_PENDING", async () => {
    const { vehicle, view } = await paymentWithVehicle();
    await prisma.vehicle.update({ where: { id: vehicle.id }, data: { status: "PENDING" } });
    vi.spyOn(gateway, "refund").mockRejectedValue(new PaymentGatewayError());
    await settleCaptured(captured(view));

    await expect(issueRefund(view.id)).rejects.toBeInstanceOf(PaymentGatewayError);
    expect((await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } })).status).toBe("REFUND_PENDING");
  });

  it("issueRefund never calls the gateway for a REFUNDED row", async () => {
    const { vehicle, view } = await paymentWithVehicle();
    await prisma.vehicle.update({ where: { id: vehicle.id }, data: { status: "PENDING" } });
    await settleCaptured(captured(view));
    const refund = vi.spyOn(gateway, "refund");

    await issueRefund(view.id);

    expect(refund).not.toHaveBeenCalled();
    expect(await auditActions(view.id)).toEqual(["CREATED", "REFUND_REQUESTED", "REFUNDED"]);
  });

  it("propagates an unexpected error from ride creation, leaving the row CREATED and refunding nothing", async () => {
    const { view } = await paymentWithVehicle();
    const boom = new Error("database exploded");
    vi.spyOn(ridesService, "createRideWithin").mockRejectedValueOnce(boom);
    const refund = vi.spyOn(gateway, "refund");

    await expect(settleCaptured(captured(view))).rejects.toBe(boom);

    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.status).toBe("CREATED");
    expect(row.gatewayPaymentId).toBeNull();
    expect(refund).not.toHaveBeenCalled();
    expect(await prisma.ride.count()).toBe(0);
  });

  it("returns null for an unknown order id", async () => {
    expect(await settleCaptured({ orderId: "order_nope", paymentId: "pay_x", amountPaise: 100, currency: "INR" })).toBeNull();
  });

  it("still creates the ride for an EXPIRED payment that is then paid", async () => {
    const { view } = await paymentWithVehicle();
    await prisma.ridePayment.update({ where: { id: view.id }, data: { status: "EXPIRED" } });

    const settled = await settleCaptured(captured(view));

    expect(settled?.status).toBe("RIDE_CREATED");
    expect(await prisma.ride.count()).toBe(1);
  });
});

describe("verifyPayment", () => {
  it("settles a correctly signed payment", async () => {
    const { driver, view } = await paymentWithVehicle();
    const paid = payFor(view);
    const settled = await verifyPayment(driver.id, view.id, { gatewayPaymentId: paid.paymentId, signature: paid.signature });
    expect(settled.status).toBe("RIDE_CREATED");
    expect(await prisma.ride.count()).toBe(1);
  });

  it("rejects a bad signature and leaves the payment untouched", async () => {
    const { driver, view } = await paymentWithVehicle();
    await expect(
      verifyPayment(driver.id, view.id, { gatewayPaymentId: "pay_test_1", signature: "0".repeat(64) }),
    ).rejects.toBeInstanceOf(ValidationError);
    const row = await prisma.ridePayment.findUniqueOrThrow({ where: { id: view.id } });
    expect(row.status).toBe("CREATED");
    expect(row.gatewayPaymentId).toBeNull();
    expect(await prisma.ride.count()).toBe(0);
  });

  it("is NotFound for another driver's payment", async () => {
    const { view } = await paymentWithVehicle();
    const other = await makeDriver();
    const paid = payFor(view);
    await expect(
      verifyPayment(other.id, view.id, { gatewayPaymentId: paid.paymentId, signature: paid.signature }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await prisma.ride.count()).toBe(0);
  });
});
