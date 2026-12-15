import { beforeEach, describe, expect, it, vi } from "vitest";
import { env } from "../../src/config/env";
import { ConflictError, ForbiddenError, NotFoundError, PaymentGatewayError, ValidationError } from "../../src/lib/AppError";
import { gateway } from "../../src/lib/payments";
import { prisma } from "../../src/lib/prisma";
import { createPayment, getPayment, quoteFee } from "../../src/modules/payments/payments.service";
import { makeDriver, makeVehicle, rideInput } from "./paymentFixtures";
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
