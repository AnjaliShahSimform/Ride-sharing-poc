import type { Prisma, Ride, User, Vehicle } from "@prisma/client";
import { enqueueEmail } from "../../lib/outbox";
import type { RideSummary } from "./templates";

// The only place that decides WHO gets WHICH email. Each function runs inside
// the caller's transaction (it only writes OutboxEvent rows via enqueueEmail),
// so the service's change and its emails commit or roll back together.
// Contact details (name/phone) go only to the other party of a CONFIRMED
// booking, and every email goes only to that user's own address.

// A booking covers a stretch of the ride, so every email about it names that
// stretch's stops rather than the ride's whole route.
function stretchSummary(
  ride: Pick<Ride, "departureTime" | "originLabel">,
  stretch: { fromLabel: string; toLabel: string },
): RideSummary {
  return {
    originLabel: stretch.fromLabel,
    destLabel: stretch.toLabel,
    departureTime: ride.departureTime.toISOString(),
    // The car leaves the ride's origin at departureTime, whatever stretch this is.
    departsFrom: ride.originLabel,
  };
}

export async function notifyBookingCreated(
  tx: Prisma.TransactionClient,
  args: {
    ride: Ride;
    driver: User;
    rider: User;
    booking: { seats: number; price: Prisma.Decimal; fromLabel: string; toLabel: string };
    seatsLeft: number;
  },
) {
  const { ride, driver, rider, booking } = args;
  const summary = stretchSummary(ride, booking);
  await enqueueEmail(tx, "BOOKING_CONFIRMED", rider.email, {
    riderName: rider.name,
    driverName: driver.name,
    driverPhone: driver.phone,
    seats: booking.seats,
    price: booking.price.toString(),
    ride: summary,
  });
  await enqueueEmail(tx, "BOOKING_RECEIVED", driver.email, {
    driverName: driver.name,
    riderName: rider.name,
    riderPhone: rider.phone,
    seats: booking.seats,
    price: booking.price.toString(),
    seatsLeft: args.seatsLeft,
    ride: summary,
  });
}

// Tells whichever party did NOT cancel.
export async function notifyBookingCancelled(
  tx: Prisma.TransactionClient,
  args: {
    ride: Ride;
    driver: User;
    rider: User;
    cancelledBy: "RIDER" | "DRIVER";
    segment: { fromLabel: string; toLabel: string };
  },
) {
  const { ride, driver, rider, cancelledBy, segment } = args;
  const recipient = cancelledBy === "RIDER" ? driver : rider;
  const other = cancelledBy === "RIDER" ? rider : driver;
  await enqueueEmail(tx, "BOOKING_CANCELLED", recipient.email, {
    recipientName: recipient.name,
    otherName: other.name,
    cancelledBy,
    ride: stretchSummary(ride, segment),
  });
}

export async function notifyRideTransition(
  tx: Prisma.TransactionClient,
  args: { template: "RIDE_CANCELLED" | "RIDE_COMPLETED"; ride: Ride;
    driver: User;
    bookings: Array<{ rider: User; fromLabel: string; toLabel: string }>;
  },
) {
  for (const booking of args.bookings) {
    await enqueueEmail(tx, args.template, booking.rider.email, {
      riderName: booking.rider.name,
      driverName: args.driver.name,
      ride: stretchSummary(args.ride, booking),
    });
  }
}

// To the vehicle's owner only, at their own address.
export async function notifyVehicleReviewed(
  tx: Prisma.TransactionClient,
  args: { vehicle: Vehicle; owner: User; decision: "APPROVED" | "REJECTED"; note?: string },
) {
  const { vehicle, owner, decision, note } = args;
  await enqueueEmail(tx, "VEHICLE_REVIEWED", owner.email, {
    ownerName: owner.name,
    vehicle: `${vehicle.colour} ${vehicle.make} ${vehicle.model} (${vehicle.plateNumber})`,
    decision,
    note,
  });
}
