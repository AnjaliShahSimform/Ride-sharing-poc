import { randomUUID } from "node:crypto";
import { Prisma, type RidePayment, type RidePaymentStatus } from "@prisma/client";
import { env } from "../../config/env";
import { NotFoundError, ValidationError } from "../../lib/AppError";
import { writeAuditLog } from "../../lib/auditLog";
import { gateway } from "../../lib/payments";
import { platformFee, toPaise } from "../../lib/platformFee";
import { prisma } from "../../lib/prisma";
import type { CreateRideInput } from "../rides/rides.schemas";
import { assertVehicleCanServeRide } from "../vehicles/vehicles.service";

export type PaymentView = {
  id: string;
  status: RidePaymentStatus;
  amount: string;
  seats: number;
  rideId: string | null;
  failureReason: string | null;
  // What the browser needs to open Checkout; only while the payment can still be paid.
  checkout: {
    driver: "console" | "razorpay";
    orderId: string;
    keyId: string;
    amountPaise: number;
    currency: "INR";
  } | null;
};

function toView(row: RidePayment): PaymentView {
  const payable = row.status === "CREATED" || row.status === "EXPIRED";
  return {
    id: row.id,
    status: row.status,
    amount: row.amount.toString(),
    seats: row.seats,
    rideId: row.rideId,
    failureReason: row.failureReason,
    checkout: payable
      ? {
          driver: gateway.name,
          orderId: row.gatewayOrderId,
          keyId: gateway.publicKeyId,
          amountPaise: toPaise(row.amount),
          currency: "INR",
        }
      : null,
  };
}

// The seats the fee is charged for. With a vehicle they are its capacity; the
// check (own vehicle, approved, requested seats agree) runs in a throwaway
// transaction taken only for its row lock and read, never kept.
async function seatsForFee(driverId: string, vehicleId: string | undefined, totalSeats: number | undefined) {
  if (vehicleId) {
    const vehicle = await prisma.$transaction((tx) => assertVehicleCanServeRide(tx, driverId, vehicleId, totalSeats));
    return vehicle.seatCapacity;
  }
  if (totalSeats === undefined) {
    throw new ValidationError("totalSeats is required when no vehicle is selected");
  }
  return totalSeats;
}

export async function quoteFee(driverId: string, vehicleId: string) {
  const seats = await seatsForFee(driverId, vehicleId, undefined);
  const ratePerSeat = env.PLATFORM_FEE_PER_SEAT;
  return { seats, ratePerSeat, amount: platformFee(seats, ratePerSeat).toString() };
}

// Opens a gateway order for the platform fee and stores the ride request next
// to it; the ride itself is created only once the payment is confirmed. The
// gateway is called first because its order id is a column of the row; if it
// fails, nothing has been written. The amount is always computed here.
export async function createPayment(driverId: string, input: CreateRideInput): Promise<PaymentView> {
  const seats = await seatsForFee(driverId, input.vehicleId, input.totalSeats);
  // Snapshotted on the row, so a later rate change never alters this payment.
  const ratePerSeat = env.PLATFORM_FEE_PER_SEAT;
  const amount = platformFee(seats, ratePerSeat);

  // The row id doubles as the gateway receipt (<= 40 chars, unique) and, later,
  // as the refund idempotency key.
  const id = randomUUID();
  const { orderId } = await gateway.createOrder({ amountPaise: toPaise(amount), receipt: id });

  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.ridePayment.create({
      data: {
        id,
        driverId,
        vehicleId: input.vehicleId ?? null,
        seats,
        ratePerSeat: new Prisma.Decimal(ratePerSeat),
        amount,
        // JSON round trip: the parsed input holds a Date.
        payload: JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue,
        gatewayOrderId: orderId,
      },
    });
    await writeAuditLog(tx, "RidePayment", id, "CREATED", driverId, { seats, amount: amount.toString() });
    return created;
  });
  return toView(row);
}

// Owner-scoped: someone else's payment is indistinguishable from a missing one.
export async function getPayment(driverId: string, paymentId: string): Promise<PaymentView> {
  const row = await prisma.ridePayment.findFirst({ where: { id: paymentId, driverId } });
  if (!row) {
    throw new NotFoundError("Payment not found");
  }
  return toView(row);
}
