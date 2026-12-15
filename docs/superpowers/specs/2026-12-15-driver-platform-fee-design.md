# Driver platform fee, paid by UPI before a ride goes live

Date: 2026-12-15. Status: draft for approval.

## Intent

The platform needs revenue. Riders pay the driver the fare directly, outside the app (cash or the
driver's own UPI), and the app does not touch that money. What the app collects is a **platform
fee from the driver, paid by UPI, before the ride is posted**. A ride only exists once its fee has
been paid. The fee is **non-refundable**: if the driver later cancels the ride, or it is
auto-closed, the fee is not returned.

## Goals

- A driver cannot get a ride into search, or into the database at all, without paying its fee.
- The fee depends on the vehicle: `seat capacity of the vehicle x a per-seat rate`. More seats, higher fee.
- Payment is by UPI (and whatever else the gateway's checkout offers) through one Indian payment gateway.
- A payment can never be lost or double-spent: one successful payment makes exactly one ride, and a
  payment that cannot produce a ride is refunded automatically.
- Dev and the test suite need no gateway account.

## Non-goals

- Riders paying anything in the app. Bookings, seat locking and pricing stay exactly as they are.
- Driver payouts, split payments, a wallet, or holding rider money.
- A **subscription** at driver signup. Deferred: it needs recurring UPI debits (AutoPay mandates),
  renewals, expiry and a "lapsed" state. The design leaves room (see "Later").
- A percentage-of-fare fee. Deferred: it has an edit-the-price-after-paying loophole and is
  ambiguous with stopovers. Seat capacity is fixed by the approved vehicle, so it has neither.
- GST invoices, TDS and other tax or accounting handling of the fee. Whoever runs the platform must
  check these with a qualified person before going live.
- An admin payments screen. Recommended next step; for now payments are visible in the database
  and the audit log.
- Refunding the fee when the driver cancels. By decision, never.

## Anti-goals (would make this a failure)

- A ride that is live without a paid fee, by any route, including the old `POST /api/rides`.
- A driver charged twice, or charged with no ride and no refund.
- Trusting the browser to say a payment succeeded. Only the gateway's signed confirmation counts.

## Constraints from the codebase

- `createRide` already validates the vehicle (owned by the caller, `APPROVED`, locked
  Ride -> Vehicle order) and fixes `totalSeats` to the vehicle's capacity. The fee must use the same
  number (`seatsFor` in `rides.service.ts`).
- Money is `Decimal`, never `Float`. The gateway wants integer paise; convert at the edge only.
- Nothing may be added to `Ride` that a search could leak or the Redis cache could store. The fee
  lives on its own table, like `RideVehicle`.
- New feature flags follow the existing pattern (`REQUIRE_APPROVED_VEHICLE`, `REQUIRE_PHONE_VERIFICATION`):
  default on, only `vitest.config.ts` turns it off, server warns at boot if off.
- Services throw `AppError` subclasses; routes use `asyncHandler`, `validateBody`, `requireAuth` +
  `requireRole("DRIVER")`, router-level `writeLimiter`. `resetDb()` in `tests/integration/testDb.ts`
  must be extended for the new table.
- The CSRF header middleware, `express.json()` and the global rate limiter all sit in front of every
  route in `src/app.ts`. A gateway webhook can't send our CSRF header, needs the raw body to verify
  its signature, and must not be throttled by the per-IP limit.

## Approaches considered

For the posting flow:

1. **Create the ride first as an unpaid draft, publish on payment.** Needs a new `RideStatus`
   value that every ride query must remember to exclude, and leaves half-made rides behind.
2. **Pay first, create the ride after payment succeeds. (Chosen by the owner.)** The ride form is
   saved on a payment record, the driver pays, and only then is the ride created. No unpaid or
   half-made rides ever exist. Cost: the ride is created later than it was validated, so it must be
   re-validated at that moment, and a payment that can't become a ride must be refunded.

For the fee: flat per ride (simplest), percentage of fare (loophole, see above), or per seat of
vehicle capacity (**chosen by the owner**, because bigger vehicles earn more per ride and it can't be gamed).

For the gateway: Razorpay, Cashfree or PhonePe. **Razorpay is my call**: UPI in its hosted
Checkout (app on mobile, QR/collect on desktop), a free test mode, Orders + Refunds + signed
webhooks, and the platform only needs plain collection, not split payouts.

## Design

### Fee
`fee = vehicle.seatCapacity x PLATFORM_FEE_PER_SEAT` (rupees, decimal string in env, e.g. `"10"`;
the real rate is the owner's to set). With no vehicle (only while `REQUIRE_APPROVED_VEHICLE` is off)
the seats come from the request's `totalSeats`. The rate and the resulting amount are **snapshotted
on the payment row**, so changing the env later never rewrites history.

### Data: one new table, `RidePayment`
`id`, `driverId` (FK User), `vehicleId` (nullable, no FK needed beyond id; the vehicle may be
deleted later), `seats`, `ratePerSeat`, `amount` (`Decimal(10,2)`), `currency` (`INR`), `payload`
(`Json`: the already-validated ride body), `status`, `gatewayOrderId` (unique), `gatewayPaymentId`
(unique, nullable), `gatewayRefundId` (nullable), `rideId` (nullable, unique FK Ride, `SetNull` so it
never blocks deleting a ride), `failureReason` (nullable), `createdAt`, `paidAt`, `updatedAt`.
Status: `CREATED -> RIDE_CREATED`, or `CREATED -> REFUND_PENDING -> REFUNDED`, or `CREATED -> EXPIRED`
(an `EXPIRED` row that is paid later is still settled, below).

### Endpoints (module `src/modules/payments/`, same four-file layout)
- `GET /api/ride-payments/fee?vehicleId=` (DRIVER): the quote `{ seats, ratePerSeat, amount }` for the form.
- `POST /api/ride-payments` (DRIVER, body = the existing `createRideSchema` body): validates exactly as
  ride creation does, checks the vehicle is the caller's and `APPROVED` (an unlocked read; the real
  check is repeated at settlement), computes the fee, creates the gateway order, stores the row,
  returns `{ paymentId, orderId, amount, keyId }` for the browser's Checkout.
- `POST /api/ride-payments/:id/verify` (DRIVER, owner only; 404 for someone else's): the browser sends
  the gateway's `payment_id` + `signature`; the server checks `HMAC(orderId|paymentId)` with the key
  secret and settles. Gives the driver an immediate answer.
- `GET /api/ride-payments/:id` (DRIVER, owner only): `{ status, rideId }`, polled by the form while a
  UPI collect request is still pending.
- `POST /api/payments/webhook` (no auth, no CSRF header): the gateway's signed server-to-server
  confirmation. **The source of truth**; `verify` is only a faster path to the same result. Mounted in
  `app.ts` **before** `express.json()` with `express.raw`, verifies the `X-Razorpay-Signature` HMAC over
  the raw body with `RAZORPAY_WEBHOOK_SECRET` (`timingSafeEqual`), is exempt from the CSRF check and
  the global limiter's per-IP counting, and always answers 2xx for a verified event it has handled or
  can safely ignore.
- **`POST /api/rides` (direct) is refused with 402-style error when the fee is required**, so no
  route creates a ride without payment. Cancel, complete and bookings are unchanged; `PATCH` edit changes only as described in "Edits after paying".

### Settlement: one idempotent function, called by both `verify` and the webhook
`settlePayment(gatewayOrderId, gatewayPaymentId, paidAmount)`:
1. In a transaction, `SELECT ... FOR UPDATE` the `RidePayment` row by order id.
2. If already `RIDE_CREATED` / `REFUND_PENDING` / `REFUNDED`, return that outcome (idempotent; a webhook
   retry or a `verify` racing a webhook does nothing twice).
3. If the paid amount or currency differs from the row, do not create a ride; mark it for refund.
4. Otherwise rebuild the ride input from `payload` (the already-validated, parsed body; only the
   departure time can have gone stale, so re-check it is still in the future), then call the existing
   ride-creation transaction (vehicle re-checked and locked, snapshot written, audit logged). On success: status `RIDE_CREATED`, `rideId` set, `paidAt` set, audit `RidePayment PAID`.
5. If creation fails for any business reason (vehicle no longer approved or its capacity changed,
   departure passed, vehicle gone): status `REFUND_PENDING` with `failureReason`. **A paid ride that
   can't be created is refunded in full automatically.** Refund = gateway refund call after the
   transaction commits; on success `REFUNDED`; on failure it stays `REFUND_PENDING` and the existing
   5-minute background job retries it.
The ride creation and the status change commit together; the gateway call never happens inside a
transaction. Search-cache invalidation and live notifications follow the existing post-commit patterns.

### Edits after paying
**A ride's vehicle can no longer be changed by editing** (owner's decision: no vehicle option on
edit, and no refund in any case). Seats therefore never change after creation, so the fee paid always
matches the ride. To use another vehicle the driver cancels (no refund) and posts a new ride with a
new fee. Changing price, route or time never changes the fee.

- Backend: `editRide` rejects a `vehicleId` that differs from the ride's current vehicle with a 409
  ("a ride's vehicle can't be changed; cancel and post a new ride"). `createRideSchema` is shared by
  create and edit and still requires `vehicleId`, so the edit form keeps sending the ride's own id;
  a separate edit schema is the builder's call. This applies to every ride, with or without the fee
  flag. It replaces today's "switching vehicle on edit switches the seats" behaviour, so the
  CLAUDE.md paragraph that describes it must be updated.
- Frontend: `EditRideForm` drops the vehicle picker and shows the ride's vehicle as read-only text.
- Every existing ride gets a "paid" payment row (see "Existing data"). Rides created with the fee
  switched off (the test suite) have no payment row; the edit rule above doesn't depend on one.

### Cancellation and expiry
No refund on driver cancel, ride completion, auto-completion or auto-cancel (`EXPIRED_NO_BOOKINGS`).
Abandoned `CREATED` rows older than 24 h are marked `EXPIRED` by the existing 5-minute job (cosmetic;
a late payment is still settled as above).

### Gateway layer
`src/lib/payments.ts`, shaped like `src/lib/sms.ts`: a `PaymentGateway` interface
(`createOrder`, `verifyCheckoutSignature`, `verifyWebhook`, `refund`) and two drivers chosen by
`PAYMENT_DRIVER=console|razorpay` (default `console`). `razorpay` uses plain `fetch` with basic auth
(no SDK), needs `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` and fails at boot
without them. `console` keeps orders locally and signs with a dev secret so the integration tests, and
the dev form (which shows a "simulate payment" button instead of Checkout), need no account. Boot warns
if `console` is used with `NODE_ENV=production`. Gateway failures become a 502 `PaymentGatewayError`,
cause logged only.

### Flags and config
`REQUIRE_PLATFORM_FEE` (default on; only `vitest.config.ts` sets false so the existing ride tests keep
posting rides directly; boot warns if off), `PLATFORM_FEE_PER_SEAT`, `PAYMENT_DRIVER`, the three
`RAZORPAY_*` vars. `.env.example`, `render.yaml` and docs updated.

### Frontend (`web/`)
`PostRidePage`: once a vehicle is picked, show "Platform fee: N seats x Rs R = Rs X. Non-refundable,
even if you cancel the ride." The submit button becomes "Pay Rs X and post ride": create the payment,
open Razorpay Checkout (script loaded on demand), on success call `verify`, then go to My rides. If
the driver closes Checkout the form stays filled and Pay can be retried (the same order is reused while
`CREATED`). A pending UPI collect shows "Waiting for your UPI approval" and polls the status endpoint,
then lands on My rides, or shows the refund notice if settlement refunded.

### Security
Amounts and fee are computed only on the server; the client never sends an amount. Every
payment route is owner-scoped (IDOR). Both confirmation paths verify an HMAC before anything changes.
Key secrets never reach the browser (only the public key id). The webhook secret and key secret differ.

### Tests (strict TDD, no exemption)
Unit: fee calculation, signature verification (good, bad, tampered amount). Integration with the
`console` driver: pay -> exactly one ride; `verify` and webhook both fire -> still one ride; wrong
amount -> refund and no ride; vehicle un-approved between pay and settle -> refund and no ride; past
departure -> refund; direct `POST /api/rides` refused when the fee is required; someone else's
payment -> 404; webhook with a bad signature -> rejected; editing a ride with a different vehicle -> 409.

## Deployment notes
The migration adds one table. **Nothing has been released to production** (owner's statement,
2026-12-15) and all existing rides are mock data, so there is no deploy-ordering runbook, no
old-code window and no live data to protect. In the Razorpay dashboard register the webhook URL
`https://<api-host>/api/payments/webhook` for the payment events. Going live needs a verified
Razorpay business account (KYC); test mode works without one.

## Existing data (owner's decision: mark every existing ride as paid)
- The migration backfills one `RidePayment` per existing ride: status `RIDE_CREATED`, `rideId` and
  `driverId` from the ride, `seats` = the ride's `totalSeats`, `ratePerSeat` = the configured rate
  at migration time, `amount` = seats x rate, `gatewayOrderId` = `mock_<rideId>`, no gateway payment
  id, no `payload` (so `payload` is nullable), `paidAt` = the ride's `createdAt`. Rides of every
  status (scheduled, completed, cancelled) are covered. These are mock records, not real money.
- The seed script writes the same kind of "paid" row for every ride it creates, and deletes the demo
  drivers' payment rows when it recreates their rides (the `rideId` FK is `SetNull`, so it would
  otherwise leave orphans).
- `resetDb()` deletes `RidePayment` rows before users.

## Later
Subscription: a ride's fee counts as covered by either a successful payment or an active subscription,
so `settle`-style creation can be reused. Percentage fee, admin payments screen, GST invoices.

## Left to the builder
Exact route file layout, Prisma enum/field names, the Checkout script-loading helper, Swagger
JSDoc, the precise 402-style error class, UI copy and styling, retry/backoff for refunds.
