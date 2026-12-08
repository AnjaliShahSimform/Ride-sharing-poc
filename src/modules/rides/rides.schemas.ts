import { Prisma } from "@prisma/client";
import { z } from "zod";
import { env } from "../../config/env";
import { distanceKm, fareRange, formatRupees } from "../../lib/fare";
import { isWithinIndia } from "../../lib/indiaBounds";
import { checkPrices, PRICE_FORMAT, type PairPrice, type StopPoint } from "../../lib/routePricing";

type Coordinates = { originLat: number; originLng: number; destLat: number; destLng: number };

// Reports on the lat field so the 400's `details` names it, like every other
// field error. Zod only runs this once the object's field types parsed, so the
// values are always numbers here.
function requireIndia(value: Coordinates, ctx: z.RefinementCtx) {
  if (!isWithinIndia(value.originLat, value.originLng)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["originLat"], message: "Origin must be within India" });
  }
  if (!isWithinIndia(value.destLat, value.destLng)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["destLat"], message: "Destination must be within India" });
  }
}

// The fare must be plausible for the route's distance (see lib/fare.ts). Reports
// on estimatedCost so the 400's `details` names the field. A value that already
// failed its own format or positivity check (NaN, or 0 here) is left to that
// message instead of getting a second, redundant one.
function requireReasonableFare(value: Coordinates & { estimatedCost: string }, ctx: z.RefinementCtx) {
  const fare = Number(value.estimatedCost);
  if (Number.isNaN(fare) || fare <= 0) {
    return;
  }
  const km = distanceKm(value.originLat, value.originLng, value.destLat, value.destLng);
  const { min, max } = fareRange(km);
  if (fare < min || fare > max) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["estimatedCost"],
      message: `Fare ${formatRupees(fare)} is too ${fare < min ? "low" : "high"} for this ~${Math.round(km)} km route (allowed ${formatRupees(min)}–${formatRupees(max)})`,
    });
  }
}

// With a vehicle the seat count comes from the vehicle (the service sets it and
// rejects a different number); without one — only possible while
// REQUIRE_APPROVED_VEHICLE is off, i.e. the test suite — the caller must say.
function requireSeatsWithoutVehicle(value: { vehicleId?: string; totalSeats?: number }, ctx: z.RefinementCtx) {
  if (value.vehicleId === undefined && value.totalSeats === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["totalSeats"],
      message: "totalSeats is required when no vehicle is selected",
    });
  }
}

const vehicleId = z.string().uuid("vehicleId must be a valid id");

const MAX_STOPOVERS = 3;
// 3 stopovers -> 5 stops -> 10 pairs. The cap only bounds what a client can make
// us loop over; checkPrices reports any extra or duplicate pair by name.
const MAX_PRICE_ROWS = 30;

const stopPoint = z.object({
  label: z.string().min(1),
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const pairPrice = z.object({
  fromPosition: z.number().int(),
  toPosition: z.number().int(),
  // A string for the same reason estimatedCost is: it never becomes a float.
  // checkPrices validates the format and reports it against the pair.
  price: z.string(),
});

const rideFields = z.object({
  originLat: z.number().min(-90).max(90),
  originLng: z.number().min(-180).max(180),
  destLat: z.number().min(-90).max(90),
  destLng: z.number().min(-180).max(180),
  originLabel: z.string().min(1),
  destLabel: z.string().min(1),
  departureTime: z.coerce.date().refine((d) => d.getTime() > Date.now(), {
    message: "departureTime must be in the future",
  }),
  // Optional: fixed by the chosen vehicle's capacity (see assertVehicleCanServeRide).
  totalSeats: z.number().int().positive().optional(),
  // Kept as a validated string, not coerced to a JS number, so it reaches
  // Prisma's Decimal column without ever passing through float arithmetic.
  // The per-seat price for the whole trip (pair 0 -> n). Required without
  // stopovers; with stopovers the server derives it from `prices`, and a
  // client-sent value must agree.
  estimatedCost: z
    .string()
    .regex(PRICE_FORMAT, "estimatedCost must be a decimal with up to 2 places")
    .refine((v) => Number(v) > 0, "estimatedCost must be positive")
    .optional(),
  // The intermediate stops only, in driving order; origin and destination are
  // the fields above.
  stopovers: z.array(stopPoint).max(MAX_STOPOVERS, `A ride can have at most ${MAX_STOPOVERS} stopovers`).default([]),
  // The full per-seat price grid, required when there are stopovers.
  prices: z.array(pairPrice).max(MAX_PRICE_ROWS).optional(),
  // Required unless REQUIRE_APPROVED_VEHICLE=false (test suite only).
  vehicleId: env.REQUIRE_APPROVED_VEHICLE ? vehicleId : vehicleId.optional(),
});

type RideFields = z.infer<typeof rideFields>;

function stopsOf(value: RideFields): StopPoint[] {
  return [
    { label: value.originLabel, lat: value.originLat, lng: value.originLng },
    ...value.stopovers,
    { label: value.destLabel, lat: value.destLat, lng: value.destLng },
  ];
}

// Every stopover must be in India (origin and destination are checked by
// requireIndia) and no two consecutive stops may be the same place.
function requireValidStops(value: RideFields, ctx: z.RefinementCtx) {
  value.stopovers.forEach((s, i) => {
    if (!isWithinIndia(s.lat, s.lng)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["stopovers", i, "lat"], message: `Stopover ${i + 1} (${s.label}) must be within India` });
    }
  });
  const stops = stopsOf(value);
  for (let i = 1; i < stops.length; i++) {
    if (stops[i].lat === stops[i - 1].lat && stops[i].lng === stops[i - 1].lng) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["stopovers"],
        message: `${stops[i - 1].label} and ${stops[i].label} are the same place; consecutive stops must differ`,
      });
    }
  }
}

// The price rules. Without stopovers and without a grid this is the old
// single-price ride, judged by the original estimatedCost fare check.
function requirePrices(value: RideFields, ctx: z.RefinementCtx) {
  const single = value.stopovers.length === 0;
  if (single && value.prices === undefined) {
    if (value.estimatedCost === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["estimatedCost"], message: "estimatedCost is required" });
      return;
    }
    requireReasonableFare({ ...value, estimatedCost: value.estimatedCost }, ctx);
    return;
  }
  if (value.prices === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["prices"], message: "prices are required when a ride has stopovers" });
    return;
  }
  for (const issue of checkPrices(stopsOf(value), value.prices)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["prices"], message: issue.message });
  }
  const last = value.stopovers.length + 1;
  const whole = value.prices.find((p) => p.fromPosition === 0 && p.toPosition === last);
  // Zod still runs this refinement when estimatedCost only failed its own regex
  // (the value stays in place), so guard before building a Decimal; the field
  // check has already reported the format error.
  if (
    value.estimatedCost !== undefined &&
    PRICE_FORMAT.test(value.estimatedCost) &&
    whole !== undefined &&
    PRICE_FORMAT.test(whole.price)
  ) {
    if (!new Prisma.Decimal(value.estimatedCost).equals(new Prisma.Decimal(whole.price))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["estimatedCost"],
        message: `estimatedCost must equal the full-trip price (${whole.price}); omit it to use that price`,
      });
    }
  }
}

export const createRideSchema = rideFields
  .superRefine((value, ctx) => {
    requireIndia(value, ctx);
    requireValidStops(value, ctx);
    requirePrices(value, ctx);
    requireSeatsWithoutVehicle(value, ctx);
  })
  // Only reached when every rule above passed. `stops` is origin, stopovers,
  // destination in order; `prices` is the full grid (a no-stopover ride is the
  // single pair 0 -> 1); `estimatedCost` is always the full-trip price.
  .transform((value) => {
    const stops = stopsOf(value);
    const last = stops.length - 1;
    const prices: PairPrice[] = value.prices ?? [{ fromPosition: 0, toPosition: 1, price: value.estimatedCost as string }];
    const whole = prices.find((p) => p.fromPosition === 0 && p.toPosition === last);
    const { stopovers: _stopovers, ...rest } = value;
    return { ...rest, stops, prices, estimatedCost: (whole?.price ?? value.estimatedCost) as string };
  });

export type CreateRideInput = z.infer<typeof createRideSchema>;

export const searchRidesQuerySchema = z.object({
  originLat: z.coerce.number().min(-90).max(90),
  originLng: z.coerce.number().min(-180).max(180),
  destLat: z.coerce.number().min(-90).max(90),
  destLng: z.coerce.number().min(-180).max(180),
  // Both optional: with neither, the search is route-only (all upcoming rides).
  earliestDeparture: z.coerce.date().optional(),
  latestDeparture: z.coerce.date().optional(),
  // Radius is chosen by the server (widening steps); a stray radiusKm is ignored.
  seats: z.coerce.number().int().min(1).max(8).default(1),
}).superRefine(requireIndia);

export type SearchRidesQuery = z.infer<typeof searchRidesQuerySchema>;
