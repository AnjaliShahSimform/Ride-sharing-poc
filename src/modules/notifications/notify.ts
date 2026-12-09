import type { Prisma, Ride, User, Vehicle } from "@prisma/client";
import { enqueueEmail } from "../../lib/outbox";
import { addNotification } from "../inbox/inbox.service";
import { type RideSummary, rupees, seatsText } from "./templates";

// The only place that decides WHO gets WHICH email and in-app notification. Each
// function runs inside the caller's transaction (it only writes OutboxEvent rows
// via enqueueEmail and Notification rows via addNotification), so the service's
// change, its emails and its notifications commit or roll back together. The
// in-app rows do not depend on NOTIFICATIONS_ENABLED (the email switch).
// Notification text never carries a phone number: the linked page shows contact
// details to those entitled to them.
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

// "2 seats from A to B": the booked stretch, worded as in the emails.
function seatsOnStretch(seats: number, stretch: { fromLabel: string; toLabel: string }): string {
  return `${seatsText(seats)} from ${stretch.fromLabel} to ${stretch.toLabel}`;
}

function fromTo(stretch: { fromLabel: string; toLabel: string }): string {
  return `from ${stretch.fromLabel} to ${stretch.toLabel}`;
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
  await addNotification(tx, rider.id, {
    type: "BOOKING_CONFIRMED",
    title: "Booking confirmed",
    body: `${seatsOnStretch(booking.seats, booking)} for ${rupees(booking.price.toString())}.`,
    link: "/bookings/mine",
  });
  await addNotification(tx, driver.id, {
    type: "BOOKING_RECEIVED",
    title: "New booking",
    body: `${rider.name} booked ${seatsOnStretch(booking.seats, booking)}.`,
    link: "/rides/mine",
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
  await addNotification(tx, recipient.id, {
    type: "BOOKING_CANCELLED",
    title: "Booking cancelled",
    body: `${other.name} cancelled the booking ${fromTo(segment)}.`,
    link: recipient === driver ? "/rides/mine" : "/bookings/mine",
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
    await addNotification(
      tx,
      booking.rider.id,
      args.template === "RIDE_CANCELLED"
        ? {
            type: "RIDE_CANCELLED",
            title: "Ride cancelled",
            body: `${args.driver.name} cancelled the ride ${fromTo(booking)}.`,
            link: "/bookings/mine",
          }
        : {
            type: "RIDE_COMPLETED",
            title: "Ride completed",
            body: `Your ride ${fromTo(booking)} is complete.`,
            link: "/bookings/mine",
          },
    );
  }
}

// To the vehicle's owner only, at their own address.
export async function notifyVehicleReviewed(
  tx: Prisma.TransactionClient,
  args: { vehicle: Vehicle; owner: User; decision: "APPROVED" | "REJECTED"; note?: string },
) {
  const { vehicle, owner, decision, note } = args;
  const description = `${vehicle.colour} ${vehicle.make} ${vehicle.model} (${vehicle.plateNumber})`;
  await enqueueEmail(tx, "VEHICLE_REVIEWED", owner.email, {
    ownerName: owner.name,
    vehicle: description,
    decision,
    note,
  });
  const approved = decision === "APPROVED";
  await addNotification(tx, owner.id, {
    type: "VEHICLE_REVIEWED",
    title: approved ? "Vehicle approved" : "Vehicle rejected",
    body: approved ? `${description} was approved.` : `${description} was rejected${note ? `: ${note}` : "."}`,
    link: "/vehicles/mine",
  });
}
