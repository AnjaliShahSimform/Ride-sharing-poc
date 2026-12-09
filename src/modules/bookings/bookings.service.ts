import { BookingStatus, Prisma } from "@prisma/client";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../lib/AppError";
import { writeAuditLog } from "../../lib/auditLog";
import { type PageQuery, pageArgs } from "../../lib/pagination";
import { prisma } from "../../lib/prisma";
import { hasDeparted, isCancellationWindowClosed } from "../../lib/rideTime";
import { invalidateSearchCacheAfter } from "../../lib/searchCache";
import { publishAfterCommit } from "../inbox/publishAfterCommit";
import { notifyBookingCancelled, notifyBookingCreated } from "../notifications/notify";
import { routeInclude } from "../rides/rideRoute";
import { type CreateBookingInput, createBookingSchema } from "./bookings.schemas";
import { freeSeatsOnFullestLeg, freeSeatsOnStretch, legOccupancy } from "./occupancy";

const ALREADY_BOOKED_MESSAGE = "You already have a booking on this ride";

// Booking a stretch of a ride. Seat availability is derived, never stored as a
// counter: under the Ride row lock we sum the seats of every CONFIRMED booking
// overlapping each leg the new booking covers (occupancy.ts) and refuse if any
// leg lacks room. Every booking and cancellation of one ride serialises on that
// lock, so two requests for the last seat of a stretch can't both see it free
// (READ COMMITTED: each statement after the lock reads what the previous
// holder committed). Lock order is Ride -> Booking, same as transitionRide and
// editRide. Ride.seatsAvailable is only a display value recomputed here.
async function bookSeatTransaction(rideId: string, riderId: string, input: CreateBookingInput) {
  return prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Ride" WHERE "id" = ${rideId} FOR UPDATE`;
    if (locked.length === 0) {
      throw new NotFoundError("Ride not found");
    }

    const ride = await tx.ride.findUniqueOrThrow({ where: { id: rideId }, include: { driver: true, ...routeInclude } });
    if (ride.status !== "SCHEDULED") {
      throw new ConflictError("This ride is not open for booking");
    }
    if (hasDeparted(ride.departureTime)) {
      throw new ConflictError("This ride has already departed");
    }

    // Friendly fast path only. Two concurrent requests from one rider both
    // serialise on the Ride lock, but the partial unique index on CONFIRMED
    // bookings stays the real guarantee, caught in bookSeat below.
    const existing = await tx.booking.findFirst({
      where: { rideId, riderId, status: BookingStatus.CONFIRMED },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictError(ALREADY_BOOKED_MESSAGE);
    }

    const stops = ride.stops;
    if (stops.length < 2) {
      throw new ConflictError("This ride has no bookable route");
    }
    let from = stops[0];
    let to = stops[stops.length - 1];
    if (input.fromStopId !== undefined && input.toStopId !== undefined) {
      const fromStop = stops.find((s) => s.id === input.fromStopId);
      const toStop = stops.find((s) => s.id === input.toStopId);
      // A stop id from another ride, or one an edit has since replaced.
      if (!fromStop || !toStop) {
        throw new ConflictError("That stop is no longer on this ride. Search again.");
      }
      if (fromStop.position >= toStop.position) {
        throw new ValidationError("The pickup stop must come before the drop stop");
      }
      from = fromStop;
      to = toStop;
    }

    const pair = ride.prices.find((p) => p.fromPosition === from.position && p.toPosition === to.position);
    if (!pair) {
      throw new ConflictError("This ride has no price for that stretch");
    }
    if (input.expectedPrice !== undefined && !new Prisma.Decimal(input.expectedPrice).equals(pair.price)) {
      throw new ConflictError("The price for this trip has changed. Search again.");
    }

    const legCount = stops.length - 1;
    const confirmed = await tx.booking.findMany({
      where: { rideId, status: BookingStatus.CONFIRMED },
      select: { fromPosition: true, toPosition: true, seats: true },
    });
    const occupancy = legOccupancy(confirmed, legCount);
    if (freeSeatsOnStretch(ride.totalSeats, occupancy, from.position, to.position) < input.seats) {
      throw new ConflictError("Not enough seats available");
    }

    const price = pair.price.times(input.seats);
    const booking = await tx.booking.create({
      data: {
        rideId,
        riderId,
        status: BookingStatus.CONFIRMED,
        seats: input.seats,
        fromPosition: from.position,
        toPosition: to.position,
        fromLabel: from.label,
        toLabel: to.label,
        unitPrice: pair.price,
        price,
      },
    });

    const after = legOccupancy(
      [...confirmed, { fromPosition: from.position, toPosition: to.position, seats: input.seats }],
      legCount,
    );
    await tx.ride.update({
      where: { id: rideId },
      data: { seatsAvailable: freeSeatsOnFullestLeg(ride.totalSeats, after) },
    });

    await writeAuditLog(tx, "Booking", booking.id, "CREATED", riderId, {
      rideId,
      fromPosition: from.position,
      toPosition: to.position,
      seats: input.seats,
      price: price.toString(),
    });

    const rider = await tx.user.findUniqueOrThrow({ where: { id: riderId } });
    const { driver, stops: _stops, prices: _prices, ...rideRow } = ride;
    await notifyBookingCreated(tx, {
      ride: rideRow,
      driver,
      rider,
      booking: { seats: input.seats, price, fromLabel: from.label, toLabel: to.label },
      seatsLeft: freeSeatsOnStretch(ride.totalSeats, after, from.position, to.position),
    });

    return booking;
  });
}

// publishAfterCommit pushes the new notifications live once the transaction has
// committed (nothing on rollback); the search cache is invalidated after that too.
export function bookSeat(rideId: string, riderId: string, input?: CreateBookingInput) {
  return invalidateSearchCacheAfter(
    publishAfterCommit(() =>
      bookSeatTransaction(rideId, riderId, input ?? createBookingSchema.parse(undefined)),
    ).catch((err) => {
      // The unique-index loser of a concurrent double-submit. The whole
      // transaction has already rolled back.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
        throw new ConflictError(ALREADY_BOOKED_MESSAGE);
      }
      throw err;
    }),
  );
}

async function cancelBookingTransaction(actorId: string, bookingId: string) {
  return prisma.$transaction(async (tx) => {
    // Lock the booking's Ride row first, then touch the Booking — the same
    // order bookSeat, transitionRide and editRide take, so two transactions
    // that both touch a Ride and its Bookings can never wait on each other in
    // opposite orders. The join only finds the ride; `FOR UPDATE OF r` locks
    // the Ride row alone.
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT r."id" FROM "Ride" r JOIN "Booking" b ON b."rideId" = r."id"
      WHERE b."id" = ${bookingId} FOR UPDATE OF r`;
    if (locked.length === 0) {
      throw new NotFoundError("Booking not found");
    }

    const booking = await tx.booking.findUniqueOrThrow({
      where: { id: bookingId },
      include: { ride: { include: { driver: true } }, rider: true },
    });
    if (booking.riderId !== actorId && booking.ride.driverId !== actorId) {
      throw new ForbiddenError("Only the rider or the ride's driver can cancel this booking");
    }
    // Same cutoff as cancelling the ride itself: locked from the start of the
    // ride's day (IST), for the rider and the driver alike.
    if (isCancellationWindowClosed(booking.ride.departureTime)) {
      throw new ConflictError("A booking can't be cancelled on or after the ride's day of departure");
    }
    // Read under the Ride lock: a CANCELLED/COMPLETED ride can't change state
    // under us, which is also what stops a rider from cancelling a booking on
    // a ride that's already been completed.
    if (booking.ride.status !== "SCHEDULED") {
      throw new ConflictError("Ride is no longer open");
    }

    // Conditional UPDATE: re-checks status under the row lock that performs
    // the write, so two concurrent cancels for one booking have one winner.
    const result = await tx.booking.updateMany({
      where: { id: bookingId, status: BookingStatus.CONFIRMED },
      data: { status: BookingStatus.CANCELLED, cancelledAt: new Date() },
    });
    if (result.count === 0) {
      throw new ConflictError("Booking is already cancelled");
    }
    const cancelled = await tx.booking.findUniqueOrThrow({ where: { id: bookingId } });

    // Recompute the display value from the bookings still confirmed: the
    // cancelled booking's seats come back on its own stretch only.
    const stopCount = await tx.rideStop.count({ where: { rideId: booking.rideId } });
    const confirmed = await tx.booking.findMany({
      where: { rideId: booking.rideId, status: BookingStatus.CONFIRMED },
      select: { fromPosition: true, toPosition: true, seats: true },
    });
    await tx.ride.update({
      where: { id: booking.rideId },
      data: {
        seatsAvailable: freeSeatsOnFullestLeg(
          booking.ride.totalSeats,
          legOccupancy(confirmed, Math.max(1, stopCount - 1)),
        ),
      },
    });

    await writeAuditLog(tx, "Booking", bookingId, "CANCELLED", actorId, { rideId: booking.rideId });

    await notifyBookingCancelled(tx, {
      ride: booking.ride,
      driver: booking.ride.driver,
      rider: booking.rider,
      cancelledBy: booking.riderId === actorId ? "RIDER" : "DRIVER",
      segment: { fromLabel: booking.fromLabel, toLabel: booking.toLabel },
    });

    return cancelled;
  });
}

export function cancelBooking(actorId: string, bookingId: string) {
  return invalidateSearchCacheAfter(publishAfterCommit(() => cancelBookingTransaction(actorId, bookingId)));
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
    seats: b.seats,
    unitPrice: b.unitPrice,
    price: b.price,
    fromLabel: b.fromLabel,
    toLabel: b.toLabel,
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
    seats: b.seats,
    unitPrice: b.unitPrice,
    price: b.price,
    fromLabel: b.fromLabel,
    toLabel: b.toLabel,
    createdAt: b.createdAt,
    cancelledAt: b.cancelledAt,
    // Phone stays CONFIRMED-only. The name alone is also given for a cancelled
    // booking so the driver can tell who cancelled (e.g. the same rider who
    // later booked again) instead of seeing an anonymous row.
    riderName: b.rider.name,
    riderContact: b.status === BookingStatus.CONFIRMED ? { name: b.rider.name, phone: b.rider.phone } : null,
  }));
}
