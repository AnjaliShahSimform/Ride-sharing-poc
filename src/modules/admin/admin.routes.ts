import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { requireAuth, requireRole } from "../../middleware/auth.middleware";
import { writeLimiter } from "../../middleware/rateLimit";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate";
import { listVehiclesForReviewHandler, reviewVehicleHandler } from "../vehicles/vehicles.controller";
import { reviewQuerySchema, reviewVehicleSchema } from "../vehicles/vehicles.schemas";
import {
  getAllRidesHandler,
  getAllUsersHandler,
  getAuditLogsHandler,
  getRideBookingsHandler,
  getRideDetailHandler,
} from "./admin.controller";
import { adminRidesQuerySchema, adminUsersQuerySchema, auditLogQuerySchema, rideIdParamSchema } from "./admin.schemas";

export const adminRouter = Router();

adminRouter.use(requireAuth, requireRole("ADMIN"), writeLimiter);

/**
 * @swagger
 * /api/admin/users:
 *   get:
 *     summary: List users, newest first, paginated and filterable (admin only)
 *     description: Never includes passwordHash. There is no self-service signup path to ADMIN — admin accounts are created directly in the database. Filters combine with AND. Dates are YYYY-MM-DD, read as IST calendar days, both ends inclusive.
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, required: false, schema: { type: integer, default: 1 } }
 *       - { in: query, name: pageSize, required: false, schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: role, required: false, schema: { type: string, enum: [DRIVER, RIDER, ADMIN] } }
 *       - { in: query, name: q, required: false, description: Case-insensitive match on name, email or phone, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: joinedFrom, required: false, schema: { type: string, format: date } }
 *       - { in: query, name: joinedTo, required: false, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 items: { type: array, items: { $ref: '#/components/schemas/User' } }
 *                 total: { type: integer, description: Rows matching the filters across all pages }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       400: { description: Invalid filter (unknown role, malformed or inverted dates, pageSize over 200), content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't an ADMIN, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.get("/users", validateQuery(adminUsersQuerySchema), asyncHandler(getAllUsersHandler));

/**
 * @swagger
 * /api/admin/rides:
 *   get:
 *     summary: List rides from every driver, newest first, paginated and filterable (admin only)
 *     description: Each ride also includes a nested driver object ({ id, name, email }) and bookedCount (integer, the total seats held by the ride's CONFIRMED bookings — a 2-seat booking counts 2 — 0 when none), neither present on the plain Ride schema, so the admin view doesn't need a second lookup per row. Filters combine with AND. Dates are YYYY-MM-DD, read as IST calendar days, both ends inclusive, and apply to the departure time.
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, required: false, schema: { type: integer, default: 1 } }
 *       - { in: query, name: pageSize, required: false, schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: status, required: false, schema: { type: string, enum: [SCHEDULED, COMPLETED, CANCELLED] } }
 *       - { in: query, name: q, required: false, description: Case-insensitive match on origin/destination label or driver name/email, schema: { type: string, maxLength: 100 } }
 *       - { in: query, name: departureFrom, required: false, schema: { type: string, format: date } }
 *       - { in: query, name: departureTo, required: false, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 items: { type: array, items: { $ref: '#/components/schemas/Ride' } }
 *                 total: { type: integer, description: Rows matching the filters across all pages }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       400: { description: Invalid filter (unknown status, malformed or inverted dates, pageSize over 200), content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't an ADMIN, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.get("/rides", validateQuery(adminRidesQuerySchema), asyncHandler(getAllRidesHandler));

/**
 * @swagger
 * /api/admin/rides/{id}:
 *   get:
 *     summary: Everything about one ride — driver, vehicle, route, occupancy, bookings, audit trail (admin only)
 *     description: |
 *       The ride's own columns plus
 *       `driver` ({ id, name, email, phone }), `vehicle` (the RideVehicle snapshot taken when the ride was posted, null for a ride posted without one),
 *       `stops` (driving order) and `prices` (every priced pair, per seat, with `fromLabel`/`toLabel`),
 *       `bookedSeats` (seats held by CONFIRMED bookings), `legs` (per leg of the route: `seatsBooked`, `seatsFree`; `seatsAvailable` on the ride is only the fullest-leg display value),
 *       `bookings` (every booking, confirmed and cancelled, oldest first, same fields as `/rides/{id}/bookings` plus `fromPosition`/`toPosition`, with the rider's name, email and phone)
 *       and `auditLog` (the ride's own audit entries and those of its bookings, newest first).
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: The ride with its related data
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/Ride'
 *                 - type: object
 *                   properties:
 *                     driver: { type: object, properties: { id: { type: string }, name: { type: string }, email: { type: string }, phone: { type: string } } }
 *                     vehicle: { type: object, nullable: true, properties: { vehicleId: { type: string }, make: { type: string }, model: { type: string }, colour: { type: string }, plate: { type: string } } }
 *                     stops: { type: array, items: { type: object, properties: { id: { type: string }, position: { type: integer }, label: { type: string }, lat: { type: number }, lng: { type: number } } } }
 *                     prices: { type: array, items: { type: object, properties: { fromPosition: { type: integer }, toPosition: { type: integer }, price: { type: string }, fromLabel: { type: string }, toLabel: { type: string } } } }
 *                     bookedSeats: { type: integer }
 *                     legs: { type: array, items: { type: object, properties: { fromPosition: { type: integer }, toPosition: { type: integer }, fromLabel: { type: string }, toLabel: { type: string }, seatsBooked: { type: integer }, seatsFree: { type: integer } } } }
 *                     bookings: { type: array, items: { type: object } }
 *                     auditLog: { type: array, items: { type: object } }
 *       400: { description: id isn't a valid uuid, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't an ADMIN, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: No ride with that id, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.get("/rides/:id", validateParams(rideIdParamSchema), asyncHandler(getRideDetailHandler));

/**
 * @swagger
 * /api/admin/rides/{id}/bookings:
 *   get:
 *     summary: List every booking on a ride, confirmed and cancelled, oldest first (admin only)
 *     description: Each booking shows its stretch, seats, per-seat `unitPrice` and total `price`, plus the rider's name, email and phone, cancelled ones too. Not paginated — bounded by the ride's seat count plus its cancelled bookings.
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string } }
 *     responses:
 *       200:
 *         description: The ride's bookings, oldest first
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items:
 *                 type: object
 *                 properties:
 *                   id: { type: string, format: uuid }
 *                   status: { type: string, enum: [CONFIRMED, CANCELLED] }
 *                   seats: { type: integer }
 *                   fromLabel: { type: string, description: "Snapshot of the pickup stop's label" }
 *                   toLabel: { type: string, description: "Snapshot of the drop stop's label" }
 *                   unitPrice: { type: string, description: 'Per-seat price, decimal rupees, e.g. "200"' }
 *                   price: { type: string, description: 'Total for the booking, unitPrice x seats, e.g. "400"' }
 *                   createdAt: { type: string, format: date-time }
 *                   cancelledAt: { type: string, format: date-time, nullable: true }
 *                   rider:
 *                     type: object
 *                     properties:
 *                       id: { type: string, format: uuid }
 *                       name: { type: string }
 *                       email: { type: string }
 *                       phone: { type: string }
 *       403: { description: Caller isn't an ADMIN, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: No ride with that id, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.get("/rides/:id/bookings", asyncHandler(getRideBookingsHandler));

/**
 * @swagger
 * /api/admin/audit-logs:
 *   get:
 *     summary: List audit log entries newest first, paginated and filterable (admin only)
 *     description: The structured dispute-evidence trail written by every ride/booking mutation — see src/lib/auditLog.ts. Filters combine with AND. from/to are YYYY-MM-DD, read as IST calendar days, both ends inclusive.
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: page, required: false, schema: { type: integer, default: 1 } }
 *       - { in: query, name: pageSize, required: false, schema: { type: integer, default: 50, maximum: 200 } }
 *       - { in: query, name: entityType, required: false, schema: { type: string, enum: [Ride, Booking, Vehicle] } }
 *       - { in: query, name: action, required: false, description: Exact action name, e.g. CREATED, CANCELLED, APPROVED, schema: { type: string } }
 *       - { in: query, name: from, required: false, schema: { type: string, format: date } }
 *       - { in: query, name: to, required: false, schema: { type: string, format: date } }
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 items:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string, format: uuid }
 *                       entityType: { type: string, enum: [Ride, Booking, Vehicle] }
 *                       entityId: { type: string, format: uuid }
 *                       action: { type: string }
 *                       actorId: { type: string }
 *                       metadata: { type: object, nullable: true }
 *                       createdAt: { type: string, format: date-time }
 *                 total: { type: integer }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       400: { description: Invalid filter (unknown entityType, malformed or inverted dates, pageSize over 200), content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't an ADMIN, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.get("/audit-logs", validateQuery(auditLogQuerySchema), asyncHandler(getAuditLogsHandler));

/**
 * @swagger
 * /api/admin/vehicles:
 *   get:
 *     summary: Vehicle review queue (admin only), oldest first, paginated
 *     description: Defaults to PENDING. Each vehicle includes its owner ({ id, name, email }) and which documents are uploaded, plus a `reviewVersion` string (a fingerprint of the details and documents as listed) to send back when reviewing. View a document through GET /api/vehicles/{id}/documents/{type}.
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: status, required: false, schema: { type: string, enum: [PENDING, APPROVED, REJECTED], default: PENDING } }
 *       - { in: query, name: page, required: false, schema: { type: integer, default: 1 } }
 *       - { in: query, name: pageSize, required: false, schema: { type: integer, default: 50, maximum: 200 } }
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 items: { type: array, items: { $ref: '#/components/schemas/Vehicle' } }
 *                 total: { type: integer }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       403: { description: Caller isn't an ADMIN, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.get("/vehicles", validateQuery(reviewQuerySchema), asyncHandler(listVehiclesForReviewHandler));

/**
 * @swagger
 * /api/admin/vehicles/{id}/review:
 *   patch:
 *     summary: Approve or reject a PENDING vehicle (admin only)
 *     description: Approval needs both RC and LICENCE uploaded (409 otherwise). Rejection needs a note and frees the plate. Only a PENDING vehicle can be reviewed (409 otherwise, including when another admin decided first). An admin can't review their own vehicle (403). The owner is emailed. Copy the `reviewVersion` from GET /api/admin/vehicles; the review is rejected with 409 if the vehicle's details or documents changed since.
 *     tags: [Admin]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [decision, reviewVersion]
 *             properties:
 *               decision: { type: string, enum: [APPROVED, REJECTED] }
 *               reviewVersion: { type: string, description: "From GET /api/admin/vehicles; pins the review to the details and documents the admin saw" }
 *               note: { type: string, maxLength: 500, description: "Required when REJECTED" }
 *     responses:
 *       200: { content: { application/json: { schema: { $ref: '#/components/schemas/Vehicle' } } } }
 *       400: { description: Invalid decision, missing reviewVersion or missing rejection note, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Not an admin, or reviewing own vehicle, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Vehicle not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: "Not PENDING, documents missing, or the vehicle's details/documents changed since reviewVersion was issued", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
adminRouter.patch("/vehicles/:id/review", validateBody(reviewVehicleSchema), asyncHandler(reviewVehicleHandler));
