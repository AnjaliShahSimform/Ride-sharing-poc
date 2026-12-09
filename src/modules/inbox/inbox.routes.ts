import { Router } from "express";
import { asyncHandler } from "../../lib/asyncHandler";
import { pageQuerySchema } from "../../lib/pagination";
import { requireAuth } from "../../middleware/auth.middleware";
import { writeLimiter } from "../../middleware/rateLimit";
import { validateParams, validateQuery } from "../../middleware/validate";
import {
  listNotificationsHandler,
  markAllReadHandler,
  markReadHandler,
  unreadCountHandler,
} from "./inbox.controller";
import { notificationIdParamSchema } from "./inbox.schemas";
import { streamHandler } from "./stream";

export const inboxRouter = Router();

inboxRouter.use(requireAuth, writeLimiter);

/**
 * @swagger
 * components:
 *   schemas:
 *     Notification:
 *       type: object
 *       properties:
 *         id: { type: string, format: uuid }
 *         type: { type: string, enum: [BOOKING_CONFIRMED, BOOKING_RECEIVED, BOOKING_CANCELLED, RIDE_CANCELLED, RIDE_COMPLETED, VEHICLE_REVIEWED] }
 *         title: { type: string }
 *         body: { type: string }
 *         link: { type: string, description: "In-app path the notification points at" }
 *         createdAt: { type: string, format: date-time }
 *         readAt: { type: string, format: date-time, nullable: true, description: "Null while unread" }
 */

/**
 * @swagger
 * /api/notifications:
 *   get:
 *     summary: List the authenticated user's in-app notifications
 *     description: Paginated, newest first. Only the caller's own notifications are ever returned.
 *     tags: [Notifications]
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
 *                 items: { type: array, items: { $ref: '#/components/schemas/Notification' } }
 *                 total: { type: integer }
 *                 page: { type: integer }
 *                 pageSize: { type: integer }
 *       400: { description: Invalid page or pageSize, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       401: { description: Not logged in, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
inboxRouter.get("/", validateQuery(pageQuerySchema), asyncHandler(listNotificationsHandler));

/**
 * @swagger
 * /api/notifications/unread-count:
 *   get:
 *     summary: Count the caller's unread notifications
 *     tags: [Notifications]
 *     security: [{ cookieAuth: [] }]
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 count: { type: integer }
 *       401: { description: Not logged in, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
inboxRouter.get("/unread-count", asyncHandler(unreadCountHandler));

/**
 * @swagger
 * /api/notifications/read-all:
 *   post:
 *     summary: Mark all of the caller's unread notifications as read
 *     tags: [Notifications]
 *     security: [{ cookieAuth: [] }]
 *     responses:
 *       200:
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 updated: { type: integer, description: "How many notifications were newly marked read" }
 *       401: { description: Not logged in, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
inboxRouter.post("/read-all", asyncHandler(markAllReadHandler));

/**
 * @swagger
 * /api/notifications/{id}/read:
 *   post:
 *     summary: Mark one notification as read
 *     description: Idempotent — marking an already-read notification is a 204 and keeps its original `readAt`. A notification that is not the caller's is a 404.
 *     tags: [Notifications]
 *     security: [{ cookieAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       204: { description: Marked read }
 *       400: { description: id is not a uuid, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       401: { description: Not logged in, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       404: { description: No such notification for this user, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
inboxRouter.post("/:id/read", validateParams(notificationIdParamSchema), asyncHandler(markReadHandler));

/**
 * @swagger
 * /api/notifications/stream:
 *   get:
 *     summary: Live notification stream (Server-Sent Events)
 *     description: |
 *       Holds the connection open and pushes each new notification for the caller as it is
 *       created. On connect the server sends `retry: 5000` and a `: connected` comment; then
 *       `event: notification` / `id: <notification id>` / `data: <Notification JSON>`, and a
 *       `: ping` comment every 25 s to keep proxies from closing an idle connection.
 *       The stream ends when the access token expires (the client reconnects after refreshing
 *       it), when the client disconnects, and on server shutdown. At most 5 streams per user:
 *       a sixth evicts the oldest, which first receives `event: evicted` and should not
 *       reconnect on its own. Nothing is replayed; fetch `GET /api/notifications` on connect.
 *     tags: [Notifications]
 *     security: [{ cookieAuth: [] }]
 *     responses:
 *       200:
 *         description: An open event stream
 *         content:
 *           text/event-stream:
 *             schema: { type: string }
 *       401: { description: Not logged in, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       403: { description: Phone not verified, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
inboxRouter.get("/stream", streamHandler);
