import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../../src/config/env";
import { PaymentGatewayError } from "../../src/lib/AppError";
import { gateway } from "../../src/lib/payments";
import { prisma } from "../../src/lib/prisma";
import { sweepPayments } from "../../src/modules/payments/payments.service";
import { makeDriver } from "./paymentFixtures";
import { resetDb } from "./testDb";

beforeEach(resetDb);
afterEach(() => vi.restoreAllMocks());

const ago = (ms: number) => new Date(Date.now() - ms);
const H = 3600 * 1000;

let n = 0;
async function seed(
  driverId: string,
  o: { status: "CREATED" | "REFUND_PENDING" | "REFUNDED" | "RIDE_CREATED"; createdAt?: Date; updatedAt?: Date },
) {
  n += 1;
  return prisma.ridePayment.create({
    data: {
      driverId,
      seats: 3,
      ratePerSeat: "10",
      amount: "30",
      status: o.status,
      gatewayOrderId: `order_sweep_${Date.now()}_${n}`,
      gatewayPaymentId: o.status === "CREATED" ? null : `pay_sweep_${Date.now()}_${n}`,
      createdAt: o.createdAt,
      updatedAt: o.updatedAt ?? o.createdAt,
    },
  });
}

const statusOf = async (id: string) => (await prisma.ridePayment.findUniqueOrThrow({ where: { id } })).status;

describe("sweepPayments", () => {
  it("expires a CREATED payment older than 24 h and leaves a 1 h old one", async () => {
    const driver = await makeDriver();
    const old = await seed(driver.id, { status: "CREATED", createdAt: ago(25 * H) });
    const fresh = await seed(driver.id, { status: "CREATED", createdAt: ago(1 * H) });

    const result = await sweepPayments();

    expect(result).toEqual({ expired: 1, refunded: 0 });
    expect(await statusOf(old.id)).toBe("EXPIRED");
    expect(await statusOf(fresh.id)).toBe("CREATED");
  });

  it("refunds a REFUND_PENDING payment untouched for 5 minutes", async () => {
    const driver = await makeDriver();
    const row = await seed(driver.id, { status: "REFUND_PENDING", createdAt: ago(6 * 60_000), updatedAt: ago(5 * 60_000) });
    const refund = vi.spyOn(gateway, "refund");

    const result = await sweepPayments();

    expect(result).toEqual({ expired: 0, refunded: 1 });
    expect(refund).toHaveBeenCalledTimes(1);
    const after = await prisma.ridePayment.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.status).toBe("REFUNDED");
    expect(after.gatewayRefundId).toBeTruthy();
  });

  it("leaves a REFUND_PENDING payment updated 10 s ago (a request may still be finishing it)", async () => {
    const driver = await makeDriver();
    const row = await seed(driver.id, { status: "REFUND_PENDING", createdAt: ago(60_000), updatedAt: ago(10_000) });
    const refund = vi.spyOn(gateway, "refund");

    const result = await sweepPayments();

    expect(result).toEqual({ expired: 0, refunded: 0 });
    expect(refund).not.toHaveBeenCalled();
    expect(await statusOf(row.id)).toBe("REFUND_PENDING");
  });

  it("a failing refund stays REFUND_PENDING and the next payment is still processed", async () => {
    const driver = await makeDriver();
    const first = await seed(driver.id, { status: "REFUND_PENDING", createdAt: ago(20 * 60_000), updatedAt: ago(10 * 60_000) });
    const second = await seed(driver.id, { status: "REFUND_PENDING", createdAt: ago(19 * 60_000), updatedAt: ago(9 * 60_000) });
    const refund = vi
      .spyOn(gateway, "refund")
      .mockRejectedValueOnce(new PaymentGatewayError())
      .mockResolvedValueOnce({ refundId: "rfnd_ok" });

    const result = await sweepPayments();

    expect(refund).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ expired: 0, refunded: 1 });
    expect(await statusOf(first.id)).toBe("REFUND_PENDING");
    expect(await statusOf(second.id)).toBe("REFUNDED");
  });

  it("never touches REFUNDED or RIDE_CREATED rows", async () => {
    const driver = await makeDriver();
    const refunded = await seed(driver.id, { status: "REFUNDED", createdAt: ago(48 * H), updatedAt: ago(48 * H) });
    const created = await seed(driver.id, { status: "RIDE_CREATED", createdAt: ago(48 * H), updatedAt: ago(48 * H) });
    const refund = vi.spyOn(gateway, "refund");

    const result = await sweepPayments();

    expect(result).toEqual({ expired: 0, refunded: 0 });
    expect(refund).not.toHaveBeenCalled();
    expect(await statusOf(refunded.id)).toBe("REFUNDED");
    expect(await statusOf(created.id)).toBe("RIDE_CREATED");
  });
});
