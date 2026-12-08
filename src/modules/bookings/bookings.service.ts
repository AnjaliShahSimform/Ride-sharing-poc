import { BookingStatus, Prisma } from "@prisma/client";
import { ConflictError, ForbiddenError, NotFoundError } from "../../lib/AppError";
import { writeAuditLog } from "../../lib/auditLog";
import { type PageQuery, pageArgs } from "../../lib/pagination";
import { prisma } from "../../lib/prisma";
import { hasDeparted, isCancellationWindowClosed } from "../../lib/rideTime";
import { invalidateSearchCacheAfter } from "../../lib/searchCache";
import { notifyBookingCancelled, notifyBookingCreated } from "../notifications/notify";

const ALREADY_BOOKED_MESSAGE = "You already have a booking on this ride";

function splitCost(totalCost: Prisma.Decimal, confirmedCount: number): Prisma.Decimal {
  return totalCost.dividedBy(confirmedCount).toDecimalPlaces(2);
}

// Recomputes and persists every CONFIRMED booking's share for this ride, and
// writes one audit entry listing the new shares. Called after any change to
// the confirmed-booking count (a new booking, or a cancellation). Returns the
// new share value, or undefined if there are no confirmed bookings left.
export async function recalculateShares(tx: Prisma.TransactionClient, rideId: string, totalCost: Prisma.Decimal) {
  const confirmed = await tx.booking.findMany({ where: { rideId, status: BookingStatus.CONFIRMED } });
  if (confirmed.length === 0) {
    return undefined;
  }

  const share = splitCost(totalCost, confirmed.length);
  await tx.booking.updateMany({
    where: { rideId, status: BookingStatus.CONFIRMED },
    data: { price: share },
  });
  await writeAuditLog(tx, "Ride", rideId, "COST_RECALCULATED", "system", {
    shares: confirmed.map((b) => ({ bookingId: b.id, costShare: share.toString() })),
  });

  return share;
}

// The single most important function in this module: two concurrent calls
// for the same ride's last seat must result in exactly one CONFIRMED
// booking. See design spec §5 for why the conditional UPDATE is race-safe
// without an explicit lock statement.
async function bookSeatTransaction(rideId: string, riderId: string) {
  return prisma.$transaction(async (tx) => {
    const ride = await tx.ride.findUnique({ where: { id: rideId }, include: { driver: true } });
    if (!ride) {
      throw new NotFoundError("Ride not found");
    }
    if (ride.status !== "SCHEDULED") {
      throw new ConflictError("This ride is not open for booking");
    }
    if (hasDeparted(ride.departureTime)) {
      throw new ConflictError("This ride has already departed");
    }

    // Friendly fast path only. Two concurrent requests can both pass this read,
    // so the real guarantee is the partial unique index on CONFIRMED bookings,
    // caught in bookSeat below.
    const existing = await tx.booking.findFirst({
      where: { rideId, riderId, status: BookingStatus.CONFIRMED },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError(ALREADY_BOOKED_MESSAGE);
    }

    const result = await tx.ride.updateMany({
      where: { id: rideId, status: "SCHEDULED", seatsAvailable: { gt: 0 } },
      data: { seatsAvailable: { decrement: 1 } },
    });
    if (result.count === 0) {
      throw new ConflictError("No seats available");
    }

    const booking = await tx.booking.create({
      data: {
        rideId,
        riderId,
        status: BookingStatus.CONFIRMED,
        seats: 1,
        fromPosition: 0,
        toPosition: 1,
        fromLabel: ride.originLabel,
        toLabel: ride.destLabel,
        unitPrice: ride.estimatedCost,
        price: ride.estimatedCost,
      },
    });

    // Recompute every confirmed booking's share, including this new one —
    // the row `tx.booking.create` returned above still holds the
    // placeholder price, so patch it with the real, recalculated value
    // before returning.
    const share = await recalculateShares(tx, rideId, ride.estimatedCost);

    await writeAuditLog(tx, "Booking", booking.id, "CREATED", riderId, { rideId });

    const rider = await tx.user.findUniqueOrThrow({ where: { id: riderId } });
    await notifyBookingCreated(tx, {
      ride,
      driver: ride.driver,
      rider,
      costShare: share ?? booking.price,
      seatsAvailable: ride.seatsAvailable - 1,
    });

    return { ...booking, costShare: share ?? booking.price };
  });
}

export function bookSeat(rideId: string, riderId: string) {
  return invalidateSearchCacheAfter(
    bookSeatTransaction(rideId, riderId).catch((err) => {
      // The unique-index loser of a concurrent double-submit. The whole
      // transaction (including the seat decrement) has already rolled back.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new ConflictError(ALREADY_BOOKED_MESSAGE);
      }
      throw err;
    }),
  );
}

async function cancelBookingTransaction(actorId: string, bookingId: string) {
  return prisma.$transaction(async (tx) => {
    const booking = await tx.booking.findUnique({
      where: { id: bookingId },
      include: { ride: { include: { driver: true } }, rider: true },
    });
    if (!booking) {
      throw new NotFoundError("Booking not found");
    }
    if (booking.riderId !== actorId && booking.ride.driverId !== actorId) {
      throw new ForbiddenError("Only the rider or the ride's driver can cancel this booking");
    }
    // Same cutoff as cancelling the ride itself: locked from the start of the
    // ride's day (IST), for the rider and the driver alike.
    if (isCancellationWindowClosed(booking.ride.departureTime)) {
      throw new ConflictError("A booking can't be cancelled on or after the ride's day of departure");
    }

    // Lock the Ride row first, then the Booking row — the same order
    // bookSeat and transitionRide already take, so two transactions that
    // both touch a Ride and its Bookings can never wait on each other in
    // opposite orders (classic deadlock setup). The conditional UPDATE here
    // re-checks the ride is still SCHEDULED under that row lock: a
    // CANCELLED/COMPLETED ride can't have a seat "returned" to it, which is
    // also what stops a rider from cancelling a booking on a ride that's
    // already been completed. Mirrors the fix applied to bookSeat (commit
    // fa38549) and transitionRide (commit 4b730db).
    const rideResult = await tx.ride.updateMany({
      where: { id: booking.rideId, status: "SCHEDULED" },
      data: { seatsAvailable: { increment: 1 } },
    });
    if (rideResult.count === 0) {
      throw new ConflictError("Ride is no longer open");
    }

    // Conditional UPDATE, not a plain update: re-checks status under the same
    // row lock that performs the write, so two concurrent cancels for the
    // same booking can't both pass an earlier unlocked read and both
    // increment seatsAvailable. Mirrors the fix applied to bookSeat (see
    // commit fa38549).
    const result = await tx.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.CONFIRMED },
      data: { status: BookingStatus.CANCELLED, cancelledAt: new Date() },
    });
    if (result.count === 0) {
      throw new ConflictError("Booking is already cancelled");
    }
    const cancelled = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });

    await recalculateShares(tx, booking.rideId, booking.ride.estimatedCost);
    await writeAuditLog(tx, "Booking", bookingId, "CANCELLED", actorId, { rideId: booking.rideId });

    await notifyBookingCancelled(tx, {
      ride: booking.ride,
      driver: booking.ride.driver,
      rider: booking.rider,
      cancelledBy: booking.riderId === actorId ? "RIDER" : "DRIVER",
    });

    return cancelled;
  });
}

export function cancelBooking(actorId: string, bookingId: string) {
  return invalidateSearchCacheAfter(cancelBookingTransaction(actorId, bookingId));
}

export async function getMyBookings(riderId: string, query: PageQuery) {
  const [bookings, total] = await Promise.all([
    prisma.booking.findMany({
      where: { riderId },
      include: { ride: { include: { driver: true, vehicle: true } } },
      // id breaks ties so rows created in the same instant never straddle pages.
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      ...pageArgs(query),
    }),
    prisma.booking.count({ where: { riderId } }),
  ]);

  const items = bookings.map((b) => ({
    id: b.id,
    rideId: b.rideId,
    status: b.status,
    costShare: b.price,
    createdAt: b.createdAt,
    ride: {
      originLabel: b.ride.originLabel,
      destLabel: b.ride.destLabel,
      departureTime: b.ride.departureTime,
      status: b.ride.status,
    },
    driverContact:
      b.status === BookingStatus.CONFIRMED ? { name: b.ride.driver.name, phone: b.ride.driver.phone } : null,
    // Same rule as the driver's contact: only for a CONFIRMED booking, never for
    // a cancelled one.
    vehicle:
      b.status === BookingStatus.CONFIRMED && b.ride.vehicle
        ? {
            make: b.ride.vehicle.make,
            model: b.ride.vehicle.model,
            colour: b.ride.vehicle.colour,
            plate: b.ride.vehicle.plate,
          }
        : null,
  }));
  return { items, total, page: query.page, pageSize: query.pageSize };
}

export async function getRideBookings(driverId: string, rideId: string) {
  const ride = await prisma.ride.findUnique({ where: { id: rideId } });
  if (!ride) {
    throw new NotFoundError("Ride not found");
  }
  if (ride.driverId !== driverId) {
    throw new ForbiddenError("Only the driver who posted this ride can view its bookings");
  }

  const bookings = await prisma.booking.findMany({
    where: { rideId },
    include: { rider: true },
    orderBy: { createdAt: "desc" },
  });

  return bookings.map((b) => ({
    id: b.id,
    status: b.status,
    costShare: b.price,
    createdAt: b.createdAt,
    cancelledAt: b.cancelledAt,
    // Phone stays CONFIRMED-only. The name alone is also given for a cancelled
    // booking so the driver can tell who cancelled (e.g. the same rider who
    // later booked again) instead of seeing an anonymous row.
    riderName: b.rider.name,
    riderContact: b.status === BookingStatus.CONFIRMED ? { name: b.rider.name, phone: b.rider.phone } : null,
  }));
}
