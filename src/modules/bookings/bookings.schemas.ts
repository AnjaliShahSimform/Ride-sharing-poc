import { z } from "zod";
import { PRICE_FORMAT } from "../../lib/routePricing";

export const MAX_SEATS_PER_BOOKING = 8;

// Every field is optional and a body-less POST (req.body undefined) books one
// seat for the whole trip, as before stopovers existed. Stop ids come both or
// neither; whether they belong to this ride and come in driving order is
// checked by the service, which needs the ride's stops.
export const createBookingSchema = z
  .object({
    seats: z
      .number()
      .int("seats must be a whole number")
      .min(1, "seats must be at least 1")
      .max(MAX_SEATS_PER_BOOKING, `seats must be at most ${MAX_SEATS_PER_BOOKING}`)
      .default(1),
    fromStopId: z.string().uuid("fromStopId must be a valid id").optional(),
    toStopId: z.string().uuid("toStopId must be a valid id").optional(),
    // The per-seat price the rider saw. Never used as the price; a mismatch
    // with the server's price is a 409.
    expectedPrice: z.string().regex(PRICE_FORMAT, "expectedPrice must be a decimal with up to 2 places").optional(),
  })
  .superRefine((value, ctx) => {
    if ((value.fromStopId === undefined) !== (value.toStopId === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [value.fromStopId === undefined ? "fromStopId" : "toStopId"],
        message: "fromStopId and toStopId must be sent together",
      });
    }
  })
  .default({});

export type CreateBookingInput = z.infer<typeof createBookingSchema>;
