import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { pageQuerySchema } from "../../lib/pagination";
import { requireAuth } from "../../middleware/auth.middleware";
import { writeLimiter } from "../../middleware/rateLimit";
import { validateQuery } from "../../middleware/validate";
import { cancelBookingHandler, getMyBookingsHandler } from "./bookings.controller";

export const bookingsRouter = Router();

bookingsRouter.use(requireAuth, writeLimiter);

/**
 * @swagger
 * components:
 *   schemas:
 *     Booking:
 *       type: object
 *       properties:
 *         id: { type: string, format: uuid }
 *         rideId: { type: string, format: uuid }
 *         status: { type: string, enum: [CONFIRMED, CANCELLED] }
 *         seats: { type: integer, description: "Number of seats booked (1-8)" }
 *         fromLabel: { type: string, description: "Snapshot of the pickup stop's label" }
 *         toLabel: { type: string, description: "Snapshot of the drop stop's label" }
 *         unitPrice: { type: string, description: "Per-seat price fixed when booked, decimal as a string" }
 *         price: { type: string, description: "Total for the booking, unitPrice x seats, decimal as a string; never recalculated" }
 *         createdAt: { type: string, format: date-time }
 */

/**
 * @swagger
 * /api/bookings/mine:
 *   get:
 *     summary: Get the authenticated rider's own bookings (any status)
 *     description: Each item has the booked stretch (`fromLabel`, `toLabel`), `seats`, per-seat `unitPrice` and total `price`. Driver contact info (name, phone) is included only for CONFIRMED bookings — never for CANCELLED ones. Paginated, newest first.
 *     tags: [Bookings]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, required: false, schema: { type: integer, minimum: 1, default: 1 } }
 *       - { in: query, name: pageSize, required: false, schema: { type: integer, minimum: 1, maximum: 50, default: 20 } }
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 items: { type: array, items: { $ref: '#/components/schemas/Booking' } }
 *                 total: { type: integer }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       400: { description: Invalid page or pageSize, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
bookingsRouter.get("/mine", validateQuery(pageQuerySchema), asyncHandler(getMyBookingsHandler));

/**
 * @swagger
 * /api/bookings/{id}/cancel:
 *   patch:
 *     summary: Cancel a booking
 *     description: Callable by either the booking's own rider or the ride's driver — no one else. Returns the booking's seats to availability on its own stretch (other bookings' prices are fixed and unchanged), unless the ride is no longer SCHEDULED (e.g. already completed), in which case this returns 409. Also returns 409 on or after the ride's day of departure (00:00 IST on its date), for the rider and the driver alike.
 *     tags: [Bookings]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { content: { application/json: { schema: { $ref: '#/components/schemas/Booking' } } } }
 *       403: { description: Caller is neither the rider nor the ride's driver, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Booking not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: "Booking already cancelled, the ride is no longer open, or it is on/after the ride's day of departure", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
bookingsRouter.patch("/:id/cancel", asyncHandler(cancelBookingHandler));
