import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { pageQuerySchema } from "../../lib/pagination";
import { requireAuth, requireRole } from "../../middleware/auth.middleware";
import { bookingLimiter, searchLimiter, writeLimiter } from "../../middleware/rateLimit";
import { validateBody, validateQuery } from "../../middleware/validate";
import { createBookingHandler, getRideBookingsHandler } from "../bookings/bookings.controller";
import { createBookingSchema } from "../bookings/bookings.schemas";
import {
  cancelRideHandler,
  completeRideHandler,
  createRideHandler,
  editRideHandler,
  getMyRidesHandler,
  searchRidesHandler,
} from "./rides.controller";
import { refuseWhenFeeRequired } from "../payments/payments.routes";
import { createRideSchema, searchRidesQuerySchema } from "./rides.schemas";

export const ridesRouter = Router();

ridesRouter.use(requireAuth, writeLimiter);

/**
 * @swagger
 * components:
 *   schemas:
 *     Ride:
 *       type: object
 *       properties:
 *         id: { type: string, format: uuid }
 *         driverId: { type: string, format: uuid }
 *         originLabel: { type: string }
 *         originLat: { type: number }
 *         originLng: { type: number }
 *         destLabel: { type: string }
 *         destLat: { type: number }
 *         destLng: { type: number }
 *         departureTime: { type: string, format: date-time }
 *         totalSeats: { type: integer }
 *         seatsAvailable: { type: integer, description: "Derived display value: free seats on the fullest stretch (recomputed on booking and cancel); search results carry per-stretch seatsFree" }
 *         estimatedCost: { type: string, description: "The per-seat price of the whole trip (origin to destination). Decimal as a string, e.g. \"1200.00\" — never a float" }
 *         status: { type: string, enum: [SCHEDULED, CANCELLED, COMPLETED] }
 *         vehicle: { type: object, nullable: true, description: "Snapshot (make, model, colour, plate). Only present on /api/rides/mine and admin lists — never on search." }
 *         stops:
 *           type: array
 *           description: "The route in driving order (position 0 is the origin, the highest position the destination). Present on create/edit responses and /api/rides/mine. originLabel/destLabel/originLat... above are copies of the first and last stop."
 *           items: { $ref: '#/components/schemas/RideStop' }
 *         prices:
 *           type: array
 *           description: "The per-seat price of every ordered pair of stops (i < j). estimatedCost above is the (0, last) price."
 *           items: { $ref: '#/components/schemas/RidePrice' }
 *     RideStop:
 *       type: object
 *       properties:
 *         id: { type: string, format: uuid, description: "Never reused: editing a ride gives every stop a new id" }
 *         position: { type: integer, minimum: 0 }
 *         label: { type: string }
 *         lat: { type: number }
 *         lng: { type: number }
 *     RidePrice:
 *       type: object
 *       properties:
 *         fromPosition: { type: integer, minimum: 0 }
 *         toPosition: { type: integer, minimum: 1 }
 *         price: { type: string, description: "Decimal as a string, e.g. \"350.00\"" }
 */

/**
 * @swagger
 * /api/rides:
 *   post:
 *     summary: Post a ride (driver only)
 *     tags: [Rides]
 *     security: [{ cookieAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [originLat, originLng, destLat, destLng, originLabel, destLabel, departureTime, vehicleId]
 *             properties:
 *               originLat: { type: number, minimum: -90, maximum: 90 }
 *               originLng: { type: number, minimum: -180, maximum: 180 }
 *               destLat: { type: number, minimum: -90, maximum: 90 }
 *               destLng: { type: number, minimum: -180, maximum: 180 }
 *               originLabel: { type: string }
 *               destLabel: { type: string }
 *               departureTime: { type: string, format: date-time, description: "Must be in the future" }
 *               totalSeats: { type: integer, minimum: 1, description: "Optional — fixed by the vehicle's seat capacity. If sent it must equal that capacity (400 otherwise)" }
 *               estimatedCost: { type: string, pattern: '^\\d+(\\.\\d{1,2})?$', description: "Decimal string, e.g. \"1200.00\". The per-seat price of the whole trip (origin to destination). Required without stopovers, where it must be plausible for the route: ₹1–₹10 per km of straight-line distance (never below ₹10 or above ₹50,000; a short hop may cost up to ₹200) — outside that is a 400 that names the allowed range. With stopovers it is optional: the server uses the (0, last) price from `prices`, and a value that disagrees with it is a 400." }
 *               stopovers:
 *                 type: array
 *                 maxItems: 3
 *                 description: "Intermediate stops only, in driving order (origin and destination are the fields above). Each must be within India; consecutive stops may not be the same place."
 *                 items:
 *                   type: object
 *                   required: [label, lat, lng]
 *                   properties:
 *                     label: { type: string }
 *                     lat: { type: number, minimum: -90, maximum: 90 }
 *                     lng: { type: number, minimum: -180, maximum: 180 }
 *               prices:
 *                 type: array
 *                 description: "Required when there are stopovers: exactly one per-seat price for every ordered pair of stops (positions 0..n, from < to). Each price must sit in its own pair's fare band, and a longer trip never costs less than a trip it contains. A violation is a 400 naming the pair."
 *                 items:
 *                   type: object
 *                   required: [fromPosition, toPosition, price]
 *                   properties:
 *                     fromPosition: { type: integer, minimum: 0 }
 *                     toPosition: { type: integer, minimum: 1 }
 *                     price: { type: string, pattern: '^\\d+(\\.\\d{1,2})?$' }
 *               vehicleId: { type: string, format: uuid, description: "An APPROVED vehicle you own; its seat capacity becomes the ride's totalSeats" }
 *     responses:
 *       201: { description: Ride created, content: { application/json: { schema: { $ref: '#/components/schemas/Ride' } } } }
 *       400: { description: "Bad input (past departureTime, a fare or per-pair price outside the allowed range — the message names the pair and the range, an incomplete or inconsistent price grid, more than 3 stopovers, a totalSeats that differs from the vehicle's capacity)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: "Caller isn't a DRIVER, or the vehicle belongs to someone else", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Vehicle not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: Vehicle not approved, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many write requests (20 per minute per user, shared by every POST/PATCH/PUT/DELETE endpoint)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.post("/", requireRole("DRIVER"), refuseWhenFeeRequired, validateBody(createRideSchema), asyncHandler(createRideHandler));

/**
 * @swagger
 * /api/rides/search:
 *   get:
 *     summary: Search for rides matching a route, optionally within a time window
 *     description: Matches on a ride's stops (origin and destination are its first and last stops), so a rider can be picked up at any stop and dropped at any LATER stop — a ride travelling the other way never matches. A real indexed bounding-box query on the stops near the pickup, for rides that also have a stop near the drop, ANDed with a departure-time range (the ride's origin departure) — not an in-memory filter. Per ride, the (pickup stop, later drop stop) pair inside the radius with at least `seats` free on every leg of it and the smallest pickup + drop distance is chosen; seats are counted per stretch from confirmed bookings, so a seat freed at a stop can be sold onward. Only rides that have not yet departed are returned, at most 100, nearest first (pickup distance plus drop distance, then departure time). The server chooses the search radius itself, widening 10 / 25 / 50 / 100 km and stopping at the first step that finds at least 5 rides. Never includes driver contact, vehicle, price-grid or booking fields.
 *     tags: [Rides]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: originLat, required: true, schema: { type: number } }
 *       - { in: query, name: originLng, required: true, schema: { type: number } }
 *       - { in: query, name: destLat, required: true, schema: { type: number } }
 *       - { in: query, name: destLng, required: true, schema: { type: number } }
 *       - { in: query, name: earliestDeparture, required: false, description: "Optional. Omit both dates to search by route only (all upcoming rides).", schema: { type: string, format: date-time } }
 *       - { in: query, name: latestDeparture, required: false, schema: { type: string, format: date-time } }
 *       - { in: query, name: seats, required: false, description: "Only stretches with at least this many free seats on every leg.", schema: { type: integer, minimum: 1, maximum: 8, default: 1 } }
 *     responses:
 *       200:
 *         description: "Matching SCHEDULED rides, one entry per ride, each with the matched stretch (fromStop/toStop), its per-seat price, the seats free on it, the ride's stops and the straight-line pickup and drop distances in km (1 decimal)"
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 allOf:
 *                   - $ref: '#/components/schemas/Ride'
 *                   - type: object
 *                     properties:
 *                       pickupDistanceKm: { type: number, description: "Distance from the searched origin to the matched pickup stop (fromStop)" }
 *                       dropDistanceKm: { type: number, description: "Distance from the searched destination to the matched drop stop (toStop)" }
 *                       stops: { type: array, description: "The ride's stops in driving order (0 = origin, last = destination). Search results carry no prices grid and no vehicle.", items: { $ref: '#/components/schemas/RideStop' } }
 *                       fromStop: { $ref: '#/components/schemas/RideStop' }
 *                       toStop: { $ref: '#/components/schemas/RideStop' }
 *                       unitPrice: { type: string, example: "380", description: "Per-seat price of the fromStop → toStop pair (decimal string)" }
 *                       seatsFree: { type: integer, description: "Seats free on every leg of the matched stretch" }
 *       400: { description: "Invalid query, e.g. seats outside 1..8 or coordinates outside India", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many searches (60 per minute per user)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.get("/search", searchLimiter, validateQuery(searchRidesQuerySchema), asyncHandler(searchRidesHandler));

/**
 * @swagger
 * /api/rides/mine:
 *   get:
 *     summary: Get the authenticated driver's own posted rides (driver only)
 *     description: Unlike search, returns every status (SCHEDULED, CANCELLED, COMPLETED) — not just bookable rides. Each ride carries its stops and prices. Paginated, newest first.
 *     tags: [Rides]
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
 *                 items: { type: array, items: { $ref: '#/components/schemas/Ride' } }
 *                 total: { type: integer }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       400: { description: Invalid page or pageSize, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't a DRIVER, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.get("/mine", requireRole("DRIVER"), validateQuery(pageQuerySchema), asyncHandler(getMyRidesHandler));

/**
 * @swagger
 * /api/rides/{id}:
 *   patch:
 *     summary: Edit a ride's details (driver, own ride only)
 *     description: Blocked once the ride has any CONFIRMED booking (409) — a rider who already has a seat shouldn't have the route/time change under them. Cancel and repost instead. Same request body as POST /api/rides; the stops and the whole price grid are replaced (every stop gets a new id), and totalSeats and seatsAvailable are reset to the vehicle's seat capacity (so switching vehicle switches the seat count).
 *     tags: [Rides]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [originLat, originLng, destLat, destLng, originLabel, destLabel, departureTime, vehicleId]
 *             properties:
 *               originLat: { type: number, minimum: -90, maximum: 90 }
 *               originLng: { type: number, minimum: -180, maximum: 180 }
 *               destLat: { type: number, minimum: -90, maximum: 90 }
 *               destLng: { type: number, minimum: -180, maximum: 180 }
 *               originLabel: { type: string }
 *               destLabel: { type: string }
 *               departureTime: { type: string, format: date-time, description: "Must be in the future" }
 *               totalSeats: { type: integer, minimum: 1, description: "Optional — fixed by the vehicle's seat capacity. If sent it must equal that capacity (400 otherwise)" }
 *               estimatedCost: { type: string, pattern: '^\\d+(\\.\\d{1,2})?$', description: "Decimal string, e.g. \"1200.00\". The per-seat price of the whole trip (origin to destination). Required without stopovers, where it must be plausible for the route: ₹1–₹10 per km of straight-line distance (never below ₹10 or above ₹50,000; a short hop may cost up to ₹200) — outside that is a 400 that names the allowed range. With stopovers it is optional: the server uses the (0, last) price from `prices`, and a value that disagrees with it is a 400." }
 *               stopovers:
 *                 type: array
 *                 maxItems: 3
 *                 description: "Intermediate stops only, in driving order (origin and destination are the fields above). Each must be within India; consecutive stops may not be the same place."
 *                 items:
 *                   type: object
 *                   required: [label, lat, lng]
 *                   properties:
 *                     label: { type: string }
 *                     lat: { type: number, minimum: -90, maximum: 90 }
 *                     lng: { type: number, minimum: -180, maximum: 180 }
 *               prices:
 *                 type: array
 *                 description: "Required when there are stopovers: exactly one per-seat price for every ordered pair of stops (positions 0..n, from < to). Each price must sit in its own pair's fare band, and a longer trip never costs less than a trip it contains. A violation is a 400 naming the pair."
 *                 items:
 *                   type: object
 *                   required: [fromPosition, toPosition, price]
 *                   properties:
 *                     fromPosition: { type: integer, minimum: 0 }
 *                     toPosition: { type: integer, minimum: 1 }
 *                     price: { type: string, pattern: '^\\d+(\\.\\d{1,2})?$' }
 *               vehicleId: { type: string, format: uuid, description: "An APPROVED vehicle you own; its seat capacity becomes the ride's totalSeats" }
 *     responses:
 *       200: { description: Ride updated, content: { application/json: { schema: { $ref: '#/components/schemas/Ride' } } } }
 *       400: { description: "Bad input (past departureTime, a fare or per-pair price outside the allowed range — the message names the pair and the range, an incomplete or inconsistent price grid, more than 3 stopovers, a totalSeats that differs from the vehicle's capacity)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Not this ride's driver, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Ride not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: "Ride is no longer SCHEDULED, or has a confirmed booking", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many write requests (20 per minute per user, shared by every POST/PATCH/PUT/DELETE endpoint)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.patch("/:id", requireRole("DRIVER"), validateBody(createRideSchema), asyncHandler(editRideHandler));

/**
 * @swagger
 * /api/rides/{id}/cancel:
 *   patch:
 *     summary: Cancel a ride (driver, own ride only)
 *     description: Cascades — every CONFIRMED booking on this ride also flips to CANCELLED, in the same transaction. Only allowed until the ride's day of departure begins (00:00 IST on its date); after that it returns 409.
 *     tags: [Rides]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { content: { application/json: { schema: { $ref: '#/components/schemas/Ride' } } } }
 *       403: { description: Not this ride's driver, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Ride not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: "Ride is already cancelled or completed, or it is on/after its day of departure", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many write requests (20 per minute per user, shared by every POST/PATCH/PUT/DELETE endpoint)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.patch("/:id/cancel", requireRole("DRIVER"), asyncHandler(cancelRideHandler));

/**
 * @swagger
 * /api/rides/{id}/complete:
 *   patch:
 *     summary: Mark a ride completed (driver, own ride only)
 *     description: Locks the ride — no further cancel/complete/booking/booking-cancel is possible on it afterward. Only allowed once the ride has departed (now >= departureTime); before that it returns 409. Rides left SCHEDULED are also closed automatically by a background job 12h (AUTO_COMPLETE_AFTER_HOURS) after departure.
 *     tags: [Rides]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { content: { application/json: { schema: { $ref: '#/components/schemas/Ride' } } } }
 *       403: { description: Not this ride's driver, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Ride not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: "Ride is already cancelled or completed, or it has not departed yet", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many write requests (20 per minute per user, shared by every POST/PATCH/PUT/DELETE endpoint)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.patch("/:id/complete", requireRole("DRIVER"), asyncHandler(completeRideHandler));

/**
 * @swagger
 * /api/rides/{id}/bookings:
 *   post:
 *     summary: Book 1-8 seats between two stops of this ride (rider only)
 *     description: >-
 *       Race-safe. The request takes the Ride row lock, sums the seats of every CONFIRMED booking
 *       overlapping each leg of the requested stretch, and refuses if any leg lacks room, so two riders
 *       racing for the last seat of a stretch get exactly one winner while disjoint stretches of the
 *       same car can both be booked. The per-seat price is always looked up on the server from the
 *       ride's price grid and fixed on the booking (`price` = `unitPrice` x `seats`). The body is
 *       optional: with no stop ids the booking covers the whole trip (first to last stop), for 1 seat
 *       unless `seats` says otherwise. One confirmed booking per rider per ride.
 *     tags: [Bookings]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               seats: { type: integer, minimum: 1, maximum: 8, default: 1 }
 *               fromStopId: { type: string, format: uuid, description: "Pickup stop id (from the ride's stops). Send with toStopId or not at all." }
 *               toStopId: { type: string, format: uuid, description: "Drop stop id; must come after the pickup stop." }
 *               expectedPrice: { type: string, description: "The per-seat price the rider saw, e.g. \"200.00\". A mismatch with the current price is a 409; never used as the price." }
 *     responses:
 *       201:
 *         description: Booking confirmed
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 id: { type: string, format: uuid }
 *                 rideId: { type: string, format: uuid }
 *                 riderId: { type: string, format: uuid }
 *                 status: { type: string, enum: [CONFIRMED] }
 *                 seats: { type: integer }
 *                 fromPosition: { type: integer, description: "Position of the pickup stop (0 = origin)" }
 *                 toPosition: { type: integer }
 *                 fromLabel: { type: string, description: "Snapshot of the pickup stop's label" }
 *                 toLabel: { type: string }
 *                 unitPrice: { type: string, description: "Per-seat price, decimal as a string" }
 *                 price: { type: string, description: "Total, unitPrice x seats, decimal as a string" }
 *                 createdAt: { type: string, format: date-time }
 *                 cancelledAt: { type: string, format: date-time, nullable: true }
 *       400: { description: "Bad seats (not an integer 1-8), only one stop id sent, or the pickup stop isn't before the drop stop", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't a RIDER, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Ride not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many booking attempts (10 per minute per user)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: "Not enough seats free on the stretch, a stop id that isn't (or is no longer) on this ride, expectedPrice differs from the current price, the rider already has a booking on this ride, the ride isn't open for booking, or it has already departed", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *   get:
 *     summary: List bookings for this ride (driver, own ride only)
 *     description: Rider contact info (name and phone, as `riderContact`) is included only for CONFIRMED bookings. `riderName` (name only) and `cancelledAt` are always present, so a cancelled booking still shows who cancelled and when; the phone is never returned for it.
 *     tags: [Bookings]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { content: { application/json: { schema: { type: array, items: { $ref: '#/components/schemas/Booking' } } } } }
 *       403: { description: Not this ride's driver, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Ride not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
ridesRouter.post(
  "/:id/bookings",
  requireRole("RIDER"),
  bookingLimiter,
  validateBody(createBookingSchema),
  asyncHandler(createBookingHandler),
);
ridesRouter.get("/:id/bookings", requireRole("DRIVER"), asyncHandler(getRideBookingsHandler));
