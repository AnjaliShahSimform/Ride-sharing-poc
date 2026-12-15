import { randomUUID } from "node:crypto";
import { Prisma, type RidePayment, type RidePaymentStatus } from "@prisma/client";
import { ZodError } from "zod";
import { env } from "../../config/env";
import { AppError, NotFoundError, ValidationError } from "../../lib/AppError";
import { writeAuditLog } from "../../lib/auditLog";
import { logger } from "../../lib/logger";
import { CONSOLE_KEY_SECRET, type CapturedPayment, gateway, signCheckout } from "../../lib/payments";
import { platformFee, toPaise } from "../../lib/platformFee";
import { prisma } from "../../lib/prisma";
import { invalidateSearchCache } from "../../lib/searchCache";
import type { CreateRideInput } from "../rides/rides.schemas";
import { createRideWithin } from "../rides/rides.service";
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

// Row lock on one payment, then a fresh read under it (READ COMMITTED: the read
// sees whatever the previous lock holder committed). Lock order is
// RidePayment -> Ride -> Vehicle; nothing locks a payment while holding a ride.
async function lockPayment(tx: Prisma.TransactionClient, id: string): Promise<RidePayment | null> {
  await tx.$queryRaw`SELECT "id" FROM "RidePayment" WHERE "id" = ${id} FOR UPDATE`;
  return tx.ridePayment.findUnique({ where: { id } });
}

// Already decided: confirming the same payment again changes nothing.
const SETTLED: ReadonlySet<RidePaymentStatus> = new Set(["RIDE_CREATED", "REFUND_PENDING", "REFUNDED"]);

// The stored payload is the parsed ride input after a JSON round trip. It is
// not re-validated with createRideSchema (that would re-run its transforms on
// already-transformed output); only the departure time can have gone stale.
function rideInputFrom(row: RidePayment): CreateRideInput {
  const payload = row.payload as unknown as CreateRideInput & { departureTime: string };
  const departureTime = new Date(payload.departureTime);
  if (!(departureTime.getTime() > Date.now())) {
    throw new ValidationError("departureTime must be in the future");
  }
  return { ...payload, departureTime };
}

// Turns a confirmed payment into its ride, exactly once. Called by the
// verified checkout (verifyPayment) and by the signed webhook, possibly both at
// once and possibly repeatedly; the row lock plus the SETTLED check make every
// call after the first a no-op returning the same outcome.
//
// Transaction A creates the ride and marks the payment paid together. If ride
// creation fails for a business reason (AppError/ZodError) A rolls back
// (Postgres aborts a transaction on error, so nothing more can be written in
// it) and transaction B re-locks the row and marks it for refund, unless a
// concurrent call settled it in between. Any other error propagates untouched:
// the row stays CREATED, so a webhook gets a 5xx and is redelivered.
export async function settleCaptured(
  c: CapturedPayment,
  opts: { checkAmount?: boolean } = {},
): Promise<PaymentView | null> {
  const found = await prisma.ridePayment.findUnique({ where: { gatewayOrderId: c.orderId }, select: { id: true } });
  if (!found) {
    return null;
  }
  const id = found.id;
  const checkAmount = opts.checkAmount ?? true;

  let row: RidePayment | null;
  let rideCreated = false;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const current = await lockPayment(tx, id);
      // Gone (its driver was deleted) or already decided: nothing to do.
      if (!current || SETTLED.has(current.status)) {
        // The same payment delivered again is normal; a different one means a
        // second charge on an order that is already settled. Not auto-refunded
        // (owner's decision pending): logged so someone can refund it by hand.
        if (current?.gatewayPaymentId && current.gatewayPaymentId !== c.paymentId) {
          logger.error(
            {
              ridePaymentId: current.id,
              orderId: c.orderId,
              gatewayPaymentId: current.gatewayPaymentId,
              duplicatePaymentId: c.paymentId,
              amountPaise: c.amountPaise,
              status: current.status,
            },
            "Second payment captured on an already settled order; needs a manual refund",
          );
        }
        return { row: current, created: false };
      }
      if (checkAmount && (c.amountPaise !== toPaise(current.amount) || c.currency !== current.currency)) {
        throw new ValidationError("Paid amount did not match");
      }
      // totalSeats pins the seats the fee was paid for: if the vehicle's capacity
      // has changed since (even re-approved) the check inside createRideWithin
      // throws a ValidationError, i.e. a business failure -> refund.
      const ride = await createRideWithin(tx, current.driverId, { ...rideInputFrom(current), totalSeats: current.seats });
      const paid = await tx.ridePayment.update({
        where: { id },
        data: { status: "RIDE_CREATED", rideId: ride.id, gatewayPaymentId: c.paymentId, paidAt: new Date() },
      });
      await writeAuditLog(tx, "RidePayment", id, "PAID", current.driverId, { rideId: ride.id });
      return { row: paid, created: true };
    });
    row = result.row;
    rideCreated = result.created;
  } catch (err) {
    // Only business failures mean "this payment can't become a ride".
    if (!(err instanceof AppError || err instanceof ZodError)) {
      throw err;
    }
    row = await markForRefund(id, c.paymentId, err.message);
  }

  if (rideCreated) {
    await invalidateSearchCache();
  }
  if (!row) {
    return null;
  }
  if (row.status === "REFUND_PENDING") {
    try {
      await issueRefund(id);
    } catch (err) {
      // Stays REFUND_PENDING; the background sweep retries it.
      logger.error({ err, paymentId: id }, "Refund failed after settlement; will retry");
    }
    row = (await prisma.ridePayment.findUnique({ where: { id } })) ?? row;
  }
  return toView(row);
}

// Transaction B: the ride could not be created. Re-checked under the lock,
// since a concurrent call may have settled the payment meanwhile.
async function markForRefund(id: string, gatewayPaymentId: string, reason: string): Promise<RidePayment | null> {
  return prisma.$transaction(async (tx) => {
    const current = await lockPayment(tx, id);
    if (!current || (current.status !== "CREATED" && current.status !== "EXPIRED")) {
      return current;
    }
    const pending = await tx.ridePayment.update({
      where: { id },
      data: { status: "REFUND_PENDING", gatewayPaymentId, paidAt: new Date(), failureReason: reason },
    });
    await writeAuditLog(tx, "RidePayment", id, "REFUND_REQUESTED", "system", { reason });
    return pending;
  });
}

// Refunds a REFUND_PENDING payment in full. The gateway call runs outside any
// transaction; the payment id is the idempotency key, so a retry after a
// half-finished attempt (gateway refunded, our write lost) cannot refund twice.
// A gateway failure leaves the row REFUND_PENDING and is rethrown.
export async function issueRefund(paymentId: string): Promise<void> {
  const row = await prisma.$transaction((tx) => lockPayment(tx, paymentId));
  if (!row || row.status !== "REFUND_PENDING" || !row.gatewayPaymentId) {
    return;
  }
  const { refundId } = await gateway.refund({
    paymentId: row.gatewayPaymentId,
    amountPaise: toPaise(row.amount),
    idempotencyKey: row.id,
  });
  await prisma.$transaction(async (tx) => {
    const current = await lockPayment(tx, paymentId);
    // A concurrent issueRefund already recorded it (same idempotency key, same refund).
    if (!current || current.status !== "REFUND_PENDING") {
      return;
    }
    await tx.ridePayment.update({ where: { id: paymentId }, data: { status: "REFUNDED", gatewayRefundId: refundId } });
    await writeAuditLog(tx, "RidePayment", paymentId, "REFUNDED", "system", { refundId });
  });
}

// The browser's Checkout success callback. Only a valid signature over our own
// order id makes it count; the amount is the row's, never the client's.
export async function verifyPayment(
  driverId: string,
  paymentId: string,
  body: { gatewayPaymentId: string; signature: string },
): Promise<PaymentView> {
  const row = await prisma.ridePayment.findFirst({ where: { id: paymentId, driverId } });
  if (!row) {
    throw new NotFoundError("Payment not found");
  }
  const valid = gateway.verifyCheckoutSignature({
    orderId: row.gatewayOrderId,
    paymentId: body.gatewayPaymentId,
    signature: body.signature,
  });
  if (!valid) {
    throw new ValidationError("Invalid payment signature");
  }
  const view = await settleCaptured(
    { orderId: row.gatewayOrderId, paymentId: body.gatewayPaymentId, amountPaise: toPaise(row.amount), currency: row.currency },
    { checkAmount: false },
  );
  if (!view) {
    throw new NotFoundError("Payment not found");
  }
  return view;
}

// Local-dev stand-in for the Checkout popup: signs what the console gateway
// would sign and runs the ordinary verify path, so the signature check and
// settlement are exactly the real ones. Owner-scoped like every payment read.
// The route is only reachable with the console driver outside production.
export async function devPay(driverId: string, paymentId: string): Promise<PaymentView> {
  const row = await prisma.ridePayment.findFirst({ where: { id: paymentId, driverId }, select: { gatewayOrderId: true } });
  if (!row) {
    throw new NotFoundError("Payment not found");
  }
  const gatewayPaymentId = `pay_dev_${randomUUID()}`;
  return verifyPayment(driverId, paymentId, {
    gatewayPaymentId,
    signature: signCheckout(row.gatewayOrderId, gatewayPaymentId, CONSOLE_KEY_SECRET),
  });
}

const ABANDONED_AFTER_MS = 24 * 3600 * 1000;
// A REFUND_PENDING row younger than this may still be in the hands of the
// request (or webhook) that created it; the sweep only picks up older ones.
const REFUND_RETRY_AFTER_MS = 60 * 1000;

// Background housekeeping. CREATED payments nobody paid within 24 h become
// EXPIRED (a late capture is still honoured: settlement accepts EXPIRED rows).
// REFUND_PENDING payments left over from a failed gateway call are retried; a
// failure is logged and leaves the row for the next sweep. Only REFUND_PENDING
// rows are ever refunded: the fee is otherwise non-refundable.
export async function sweepPayments(now: Date = new Date()): Promise<{ expired: number; refunded: number }> {
  const { count: expired } = await prisma.ridePayment.updateMany({
    where: { status: "CREATED", createdAt: { lt: new Date(now.getTime() - ABANDONED_AFTER_MS) } },
    data: { status: "EXPIRED" },
  });

  const due = await prisma.ridePayment.findMany({
    where: { status: "REFUND_PENDING", updatedAt: { lt: new Date(now.getTime() - REFUND_RETRY_AFTER_MS) } },
    orderBy: { updatedAt: "asc" },
    select: { id: true },
  });
  let refunded = 0;
  for (const { id } of due) {
    try {
      await issueRefund(id);
      refunded += 1;
    } catch (err) {
      logger.error({ err, paymentId: id }, "Refund retry failed; will retry next sweep");
    }
  }
  return { expired, refunded };
}
