// One entry per email the app sends. `vars` are snapshotted into the
// OutboxEvent row when the change commits, so an email always describes the
// state at that moment and the consumer never has to query domain tables.

export interface RideSummary {
  originLabel: string;
  destLabel: string;
  departureTime: string; // ISO string
  // The ride's own origin, when the labels above are a booking's stretch. The
  // car leaves there at departureTime, which matters when the stretch starts
  // at a later stop. Optional so rows queued by older code still render.
  departsFrom?: string;
}

export interface TemplateVars {
  // To the rider who just booked. Includes the driver's contact details —
  // allowed because the booking is CONFIRMED (same rule as the API).
  BOOKING_CONFIRMED: {
    riderName: string;
    driverName: string;
    driverPhone: string;
    seats: number;
    price: string; // fixed total for all the booked seats
    ride: RideSummary; // originLabel/destLabel are the booking's own stretch
    // Legacy: rows queued before per-seat pricing carry costShare instead of
    // seats/price. Never written by the app any more; the renderer reads it.
    costShare?: string;
  };
  // To the driver whose ride just got a booking.
  BOOKING_RECEIVED: {
    driverName: string;
    riderName: string;
    riderPhone: string;
    seats: number;
    price: string; // fixed total for all the booked seats
    seatsLeft: number; // free seats left on the booked stretch
    ride: RideSummary; // originLabel/destLabel are the booking's own stretch
    // Legacy: rows queued before per-seat pricing carry seatsAvailable (seats
    // left on the whole ride) and no seats/price/seatsLeft. Read-only fallback.
    seatsAvailable?: number;
  };
  // To whichever party did NOT cancel.
  BOOKING_CANCELLED: {
    recipientName: string;
    otherName: string;
    cancelledBy: "RIDER" | "DRIVER";
    ride: RideSummary;
  };
  // To every rider who had a CONFIRMED booking when the driver cancelled.
  RIDE_CANCELLED: { riderName: string; driverName: string; ride: RideSummary };
  // To every rider who had a CONFIRMED booking when the driver completed.
  RIDE_COMPLETED: { riderName: string; driverName: string; ride: RideSummary };
  // To the driver whose vehicle an admin just approved or rejected.
  VEHICLE_REVIEWED: {
    ownerName: string;
    vehicle: string; // e.g. "White Maruti Swift (MH12AB1234)"
    decision: "APPROVED" | "REJECTED";
    note?: string;
  };
}

export type TemplateName = keyof TemplateVars;

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

// Names, labels and phones are user-supplied and end up in HTML.
function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Rides are India-only, so times are shown in IST regardless of server TZ.
function formatDeparture(iso: string): string {
  return new Date(iso).toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

// The departure time is the ride's origin's. When the booked stretch starts at
// a later stop, say where the car actually leaves from.
function rideLine(ride: RideSummary): string {
  const stretch = `${ride.originLabel} → ${ride.destLabel}`;
  const time = formatDeparture(ride.departureTime);
  if (ride.departsFrom && ride.departsFrom !== ride.originLabel) {
    return `${stretch} (the car leaves ${ride.departsFrom} at ${time})`;
  }
  return `${stretch}, ${time}`;
}

export function seatsText(seats: number): string {
  return `${seats} ${seats === 1 ? "seat" : "seats"}`;
}

// Whole rupees stay bare ("₹760"); anything with paise gets two decimals.
export function rupees(amount: string): string {
  const n = Number(amount);
  return `₹${Number.isInteger(n) ? n : n.toFixed(2)}`;
}

// Queue rows written by older code lack some of the new fields (see the legacy
// fields in TemplateVars), and the payload is untyped at runtime: fall back
// instead of printing "undefined seats" or "₹NaN".
function bookedSeats(seats: unknown): number {
  return typeof seats === "number" && seats >= 1 ? seats : 1;
}

// "<before>₹760<after>", or "" when there is no usable amount.
function totalSuffix(price: unknown, legacyCostShare: unknown, before: string, after = ""): string {
  const raw = price ?? legacyCostShare;
  if (raw === undefined || raw === null || raw === "" || Number.isNaN(Number(raw))) {
    return "";
  }
  return `${before}${rupees(String(raw))}${after}`;
}

// One sentence, or none when no seat count survived in the payload.
function seatsLeftLines(seatsLeft: unknown, legacySeatsAvailable: unknown): string[] {
  for (const value of [seatsLeft, legacySeatsAvailable]) {
    if (typeof value === "number" && Number.isFinite(value)) {
      return [`Seats still available on that stretch: ${value}.`];
    }
  }
  return [];
}

// Builds both bodies from the same lines so text and HTML can't drift apart.
function compose(subject: string, greetingName: string, lines: string[]): RenderedEmail {
  const text = [`Hi ${greetingName},`, "", ...lines, "", "— Ride Share"].join("\n");
  const html =
    `<p>Hi ${escapeHtml(greetingName)},</p>` +
    lines.map((line) => `<p>${escapeHtml(line)}</p>`).join("") +
    "<p>— Ride Share</p>";
  return { subject, text, html };
}

const renderers: { [T in TemplateName]: (vars: TemplateVars[T]) => RenderedEmail } = {
  BOOKING_CONFIRMED: (v) =>
    compose("Your ride booking is confirmed", v.riderName, [
      `You're booked on ${rideLine(v.ride)}.`,
      `Driver: ${v.driverName}, phone ${v.driverPhone}.`,
      `Your booking: ${seatsText(bookedSeats(v.seats))}${totalSuffix(v.price, v.costShare, ", total ")}.`,
    ]),
  BOOKING_RECEIVED: (v) =>
    compose("New booking on your ride", v.driverName, [
      `${v.riderName} (phone ${v.riderPhone}) booked ${seatsText(bookedSeats(v.seats))}${totalSuffix(v.price, undefined, " (total ", ")")} on ${rideLine(v.ride)}.`,
      ...seatsLeftLines(v.seatsLeft, v.seatsAvailable),
    ]),
  BOOKING_CANCELLED: (v) =>
    compose("A booking was cancelled", v.recipientName, [
      v.cancelledBy === "RIDER"
        ? `${v.otherName} cancelled their booking on ${rideLine(v.ride)}. Those seats are available again.`
        : `${v.otherName}, the driver, cancelled your booking on ${rideLine(v.ride)}.`,
    ]),
  RIDE_CANCELLED: (v) =>
    compose("Your ride was cancelled", v.riderName, [
      `${v.driverName} cancelled ${rideLine(v.ride)}, so your booking is cancelled too.`,
    ]),
  RIDE_COMPLETED: (v) =>
    compose("Your ride is complete", v.riderName, [
      `${v.driverName} marked ${rideLine(v.ride)} as completed. Thanks for riding!`,
    ]),
  VEHICLE_REVIEWED: (v) =>
    v.decision === "APPROVED"
      ? compose("Your vehicle was approved", v.ownerName, [
          `${v.vehicle} is approved. You can now post rides with it.`,
        ])
      : compose("Your vehicle was not approved", v.ownerName, [
          `${v.vehicle} was not approved.`,
          ...(v.note ? [`Reason: ${v.note}`] : []),
          "Fix the issue and re-upload your documents to resubmit it.",
        ]),
};

// `name` and `vars` arrive from a queue, so they're untyped at runtime.
// Returns undefined for an unknown template so the consumer can dead-letter
// the message instead of crashing.
export function renderEmail(name: string, vars: unknown): RenderedEmail | undefined {
  if (!Object.hasOwn(renderers, name)) {
    return undefined;
  }
  return (renderers[name as TemplateName] as (v: unknown) => RenderedEmail)(vars);
}
