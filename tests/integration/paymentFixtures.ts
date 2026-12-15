import { randomUUID } from "node:crypto";
import { type Vehicle, VehicleStatus } from "@prisma/client";
import { CONSOLE_KEY_SECRET, signCheckout } from "../../src/lib/payments";
import { prisma } from "../../src/lib/prisma";
import { type CreateRideInput, createRideSchema } from "../../src/modules/rides/rides.schemas";
import type { PaymentView } from "../../src/modules/payments/payments.service";

// Shared by the payments tests: users and vehicles are written straight to the
// database so nothing here depends on the HTTP layer or on signup rules.

export async function makeDriver(): Promise<{ id: string }> {
  const n = randomUUID().slice(0, 8);
  return prisma.user.create({
    data: { name: "Driver", email: `driver-${n}@example.com`, phone: "9999999999", passwordHash: "x", roles: ["DRIVER"] },
    select: { id: true },
  });
}

export function makeVehicle(
  ownerId: string,
  o: { seatCapacity?: number; status?: VehicleStatus } = {},
): Promise<Vehicle> {
  const n = randomUUID().slice(0, 8).toUpperCase();
  return prisma.vehicle.create({
    data: {
      ownerId,
      make: "Maruti",
      model: "Ertiga",
      colour: "White",
      plateNumber: `GJ01${n}`,
      plateKey: `GJ01${n}`,
      seatCapacity: o.seatCapacity ?? 4,
      status: o.status ?? VehicleStatus.APPROVED,
    },
  });
}

// An Ahmedabad -> Mumbai ride a week from now, in the shape createRideSchema
// produces (stops, prices, estimatedCost), so it is the real parsed input.
export function rideInput(o: Record<string, unknown> = {}): CreateRideInput {
  return createRideSchema.parse({
    originLat: 23.0225,
    originLng: 72.5714,
    destLat: 19.076,
    destLng: 72.8777,
    originLabel: "Ahmedabad",
    destLabel: "Mumbai",
    departureTime: new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString(),
    estimatedCost: "600.00",
    totalSeats: 3,
    ...o,
  });
}

// What Razorpay Checkout would hand the browser after a successful payment,
// signed with the console driver's dev secret.
export function payFor(view: PaymentView, paymentId = "pay_test_1"): { paymentId: string; signature: string } {
  if (!view.checkout) throw new Error("payment has no checkout to pay");
  return { paymentId, signature: signCheckout(view.checkout.orderId, paymentId, CONSOLE_KEY_SECRET) };
}
