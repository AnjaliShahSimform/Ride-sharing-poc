import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import { env } from "../../config/env";
import { NotFoundError, PaymentRequiredError } from "../../lib/AppError";
import { asyncHandler } from "../../lib/asyncHandler";
import { gateway } from "../../lib/payments";
import { requireAuth, requireRole } from "../../middleware/auth.middleware";
import { paymentLimiter, writeLimiter } from "../../middleware/rateLimit";
import { validateBody, validateParams, validateQuery } from "../../middleware/validate";
import { createRideSchema } from "../rides/rides.schemas";
import {
  createPaymentHandler,
  devPayHandler,
  feeHandler,
  getPaymentHandler,
  verifyPaymentHandler,
} from "./payments.controller";
import { feeQuerySchema, paymentIdParamSchema, verifyPaymentSchema } from "./payments.schemas";

export const paymentsRouter = Router();

paymentsRouter.use(requireAuth, writeLimiter, requireRole("DRIVER"));

// While the platform fee is required a ride exists only through a paid
// payment, so the direct POST /api/rides is closed. Mounted on that route
// after requireRole and before validateBody.
export function refuseWhenFeeRequired(_req: Request, _res: Response, next: NextFunction) {
  if (env.REQUIRE_PLATFORM_FEE) {
    throw new PaymentRequiredError();
  }
  next();
}

// The dev-pay shortcut signs with the console driver's public secret, so it
// must not exist anywhere a real gateway or production is in play.
function devPayOnly(_req: Request, _res: Response, next: NextFunction) {
  if (gateway.name !== "console" || env.NODE_ENV === "production") {
    throw new NotFoundError("Not found");
  }
  next();
}

/**
 * @swagger
 * components:
 *   schemas:
 *     RidePayment:
 *       type: object
 *       properties:
 *         id: { type: string, format: uuid }
 *         status: { type: string, enum: [CREATED, EXPIRED, RIDE_CREATED, REFUND_PENDING, REFUNDED] }
 *         amount: { type: string, description: "The platform fee, a decimal string. Always computed by the server" }
 *         seats: { type: integer }
 *         rideId: { type: string, format: uuid, nullable: true, description: "Set once the payment has produced its ride" }
 *         failureReason: { type: string, nullable: true, description: "Why the ride could not be created (the fee is then refunded)" }
 *         checkout:
 *           type: object
 *           nullable: true
 *           description: "What the browser needs to open Razorpay Checkout; null once the payment can no longer be paid"
 *           properties:
 *             driver: { type: string, enum: [console, razorpay] }
 *             orderId: { type: string }
 *             keyId: { type: string }
 *             amountPaise: { type: integer }
 *             currency: { type: string, enum: [INR] }
 */

/**
 * @swagger
 * /api/ride-payments/fee:
 *   get:
 *     summary: Quote the platform fee for one of the caller's vehicles (driver only)
 *     tags: [Payments]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: query, name: vehicleId, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200:
 *         description: The fee for the vehicle's seat capacity
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 seats: { type: integer }
 *                 ratePerSeat: { type: number }
 *                 amount: { type: string }
 *       400: { description: Invalid vehicleId, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       401: { description: Not logged in, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't a DRIVER or the vehicle isn't theirs, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: Vehicle not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: Vehicle not approved, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
paymentsRouter.get("/fee", validateQuery(feeQuerySchema), asyncHandler(feeHandler));

/**
 * @swagger
 * /api/ride-payments:
 *   post:
 *     summary: Start paying the platform fee for a ride (driver only)
 *     description: "Takes the same body as POST /api/rides and validates it the same way. The ride is not created yet: it is created once the fee is confirmed (checkout verification or the signed webhook)."
 *     tags: [Payments]
 *     security: [{ cookieAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, description: "Same as the POST /api/rides body" }
 *     responses:
 *       201: { description: Payment created, content: { application/json: { schema: { $ref: '#/components/schemas/RidePayment' } } } }
 *       400: { description: Invalid ride, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Caller isn't a DRIVER or the vehicle isn't theirs, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       409: { description: Vehicle not approved, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       429: { description: "Too many requests (10 per minute per user here, plus the shared write limit)", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       502: { description: Payment gateway unavailable, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
paymentsRouter.post("/", paymentLimiter, validateBody(createRideSchema), asyncHandler(createPaymentHandler));

/**
 * @swagger
 * /api/ride-payments/{id}:
 *   get:
 *     summary: Read one of the caller's payments (driver only)
 *     tags: [Payments]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: The payment, content: { application/json: { schema: { $ref: '#/components/schemas/RidePayment' } } } }
 *       400: { description: Invalid id, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: "No such payment, or it isn't the caller's", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
paymentsRouter.get("/:id", validateParams(paymentIdParamSchema), asyncHandler(getPaymentHandler));

/**
 * @swagger
 * /api/ride-payments/{id}/verify:
 *   post:
 *     summary: Confirm a payment from Razorpay Checkout's success callback (driver only)
 *     description: "Only a valid signature over the payment's own order id counts; the amount is the server's, never the client's. Idempotent."
 *     tags: [Payments]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [gatewayPaymentId, signature]
 *             properties:
 *               gatewayPaymentId: { type: string }
 *               signature: { type: string }
 *     responses:
 *       200: { description: "The payment after settlement (RIDE_CREATED, or REFUND_PENDING / REFUNDED when the ride could not be created)", content: { application/json: { schema: { $ref: '#/components/schemas/RidePayment' } } } }
 *       400: { description: Invalid signature or body, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: "No such payment, or it isn't the caller's", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
paymentsRouter.post("/:id/verify", validateParams(paymentIdParamSchema), validateBody(verifyPaymentSchema), asyncHandler(verifyPaymentHandler));

/**
 * @swagger
 * /api/ride-payments/{id}/dev-pay:
 *   post:
 *     summary: Pay a payment without a gateway (local development only)
 *     description: "Exists only with PAYMENT_DRIVER=console outside production; 404 otherwise. Signs the console checkout server-side and runs the normal verify path."
 *     tags: [Payments]
 *     security: [{ cookieAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *     responses:
 *       200: { description: The payment after settlement, content: { application/json: { schema: { $ref: '#/components/schemas/RidePayment' } } } }
 *       404: { description: "Not the console driver / production, or no such payment for the caller", content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
paymentsRouter.post("/:id/dev-pay", devPayOnly, validateParams(paymentIdParamSchema), asyncHandler(devPayHandler));

// Documented here because swagger-jsdoc only scans *.routes.ts; the handler lives in
// payments.webhook.ts and is mounted in app.ts (before express.json).
/**
 * @swagger
 * /api/payments/webhook:
 *   post:
 *     summary: Payment gateway webhook (unauthenticated, signature-verified)
 *     description: "Called by the gateway, not by browsers: no cookie and no X-Requested-With header. The X-Razorpay-Signature header must be the HMAC-SHA256 of the exact raw body. Answers 200 for handled, ignored and unknown-order events; 400 for a bad or missing signature; any other failure is a 5xx so the gateway redelivers. Redelivery is safe (settlement is idempotent)."
 *     tags: [Payments]
 *     parameters:
 *       - { in: header, name: X-Razorpay-Signature, required: true, schema: { type: string } }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema: { type: object, description: "Razorpay event JSON, e.g. payment.captured" }
 *     responses:
 *       200: { description: Event handled or ignored, content: { application/json: { schema: { type: object, properties: { ok: { type: boolean } } } } } }
 *       400: { description: Invalid signature, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
