# Driver Platform Fee Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A driver pays a seat-based platform fee by UPI before a ride is created; the ride exists only after the payment succeeds, and a payment that can't become a ride is refunded automatically.

**Architecture:** A new `src/modules/payments/` module stores a `RidePayment` row (the validated ride body, the fee, the gateway order). A gateway abstraction (`src/lib/payments.ts`, `console` and `razorpay` drivers, shaped like `src/lib/sms.ts`) creates orders, verifies signatures and refunds. One idempotent `settleCaptured` function, called from both the signed webhook and the browser's verify call, takes the row lock, creates the ride with the existing ride-creation code, or marks the payment for refund. A periodic sweep retries refunds and expires abandoned payments.

**Tech Stack:** Express 4 + Prisma/Postgres + Zod + Vitest/Supertest (backend, root `src/`), React + Vite + React Query + Vitest/RTL (`web/`), Razorpay REST over plain `fetch` (no SDK).

**Spec:** [docs/superpowers/specs/2026-12-15-driver-platform-fee-design.md](../specs/2026-12-15-driver-platform-fee-design.md). Read it first; the plan only records decisions the spec leaves open.

## Global Constraints

- Fee = `vehicle.seatCapacity x PLATFORM_FEE_PER_SEAT` (rupees, decimal string env, default `"10"`, a placeholder the owner sets). Rate and amount are snapshotted on the payment row.
- Money is `Decimal` (`@db.Decimal(10, 2)`), never `Float`. Convert to integer paise only at the gateway edge (`toPaise`).
- Nothing is added to `Ride` or any query feeding search. The fee lives on `RidePayment`.
- The fee is **non-refundable** after the ride exists: driver cancel, completion, auto-complete and auto-cancel never refund. The only refund is a payment whose ride could not be created, and it is automatic and full.
- A ride's vehicle can never change on edit (409). Price, route and time edits never change the fee.
- Flags follow the existing pattern: `REQUIRE_PLATFORM_FEE` default on, only `vitest.config.ts` sets it `"false"`, `server.ts` warns at boot when off. `PAYMENT_DRIVER=console|razorpay` default `console`; `console` in production warns at boot; `razorpay` throws at boot without `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`.
- Services throw `AppError` subclasses (`src/lib/AppError.ts`); async handlers use `asyncHandler`; authenticated routers mount `requireAuth, writeLimiter` once at the top; every route gets a `@swagger` JSDoc block.
- Only the signed webhook and a verified checkout signature may change a payment to paid. Amounts are computed on the server; the client never sends one.
- Strict TDD: failing test, run it, minimal code, run it, commit. Running the integration suite empties the local dev database (re-seed afterwards with `env -u DATABASE_URL -u DIRECT_URL npm run db:seed`).
- Raw `prisma` commands need `DATABASE_URL=postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public` and the same value for `DIRECT_URL` prefixed (stray shell variable, see CLAUDE.md).
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Review Focus

Inputs and failure modes the spec implies; each has a test in the task named.

1. The browser's verify call and the webhook arrive together, or the webhook is delivered twice: exactly one ride, one `PAID` audit row (Task 4).
2. Payment succeeds after the departure time has passed, or after the vehicle was un-approved or deleted: no ride, refund (Task 4).
3. The gateway refund call fails: payment stays `REFUND_PENDING` and the sweep retries it; a second refund is never issued for a `REFUNDED` row (Tasks 4, 7).
4. The webhook body is verified over the exact raw bytes, so a reformatted-but-equivalent JSON body fails, and an unsigned or wrongly signed call changes nothing (Task 5).
5. An unexpected error while creating the ride (not a business rule) must leave the payment `CREATED` and surface as a 5xx so the gateway redelivers, not mark it for refund (Task 4).

---

## File Structure

| File | Responsibility |
|---|---|
| `prisma/schema.prisma`, `prisma/migrations/20261215100000_add_ride_payments/migration.sql` | `RidePayment` table + enum, backfill of existing rides |
| `src/config/env.ts` | the new env vars and flag |
| `src/lib/AppError.ts` | `PaymentRequiredError` (402), `PaymentGatewayError` (502) |
| `src/lib/platformFee.ts` | `platformFee`, `toPaise` (pure) |
| `src/lib/payments.ts` | `PaymentGateway` interface, console + razorpay drivers, `gateway` singleton, signing helpers |
| `src/lib/periodicJob.ts` | `startPeriodicJob` shared loop |
| `src/modules/payments/payments.service.ts` | quote, create, get, verify, settle, refund, sweep |
| `src/modules/payments/payments.schemas.ts` | Zod for params, verify body, fee query |
| `src/modules/payments/payments.controller.ts`, `payments.routes.ts` | `/api/ride-payments` |
| `src/modules/payments/payments.webhook.ts` | `POST /api/payments/webhook` handler (raw body) |
| `src/modules/payments/paymentSweep.job.ts` | background job |
| `src/modules/rides/rides.service.ts` | extract `createRideWithin`; edit refuses a vehicle change |
| `web/src/lib/payments.ts`, `web/src/components/PlatformFeeNotice.tsx`, `web/src/pages/PostRidePage.tsx`, `web/src/components/EditRideForm.tsx` | frontend |

---

### Task 1: Foundation (schema, migration with backfill, env, errors, test plumbing)

**Files:**
- Modify: `prisma/schema.prisma`, `src/config/env.ts`, `src/lib/AppError.ts`, `src/lib/auditLog.ts`, `src/server.ts`, `tests/integration/testDb.ts`, `vitest.config.ts`, `.env.example`, `render.yaml`
- Create: `prisma/migrations/20261215100000_add_ride_payments/migration.sql`
- Test: `tests/unit/env.test.ts` (extend; follow how it already exercises env parsing)

**Interfaces:**
- Produces: Prisma `RidePayment` model and `RidePaymentStatus` enum (`CREATED | RIDE_CREATED | REFUND_PENDING | REFUNDED | EXPIRED`); `env.REQUIRE_PLATFORM_FEE: boolean`, `env.PLATFORM_FEE_PER_SEAT: string`, `env.PAYMENT_DRIVER: "console" | "razorpay"`, `env.RAZORPAY_KEY_ID | RAZORPAY_KEY_SECRET | RAZORPAY_WEBHOOK_SECRET: string | undefined`; `class PaymentRequiredError extends AppError` (402, message default "Pay the platform fee to post a ride"); `class PaymentGatewayError extends AppError` (502, "We couldn't reach the payment service. Please try again in a moment."); `writeAuditLog`'s `entityType` union gains `"RidePayment"`.

`RidePayment` columns: `id` uuid; `driverId` (FK User, `onDelete: Cascade`); `vehicleId String?` (plain column, no FK); `seats Int`; `ratePerSeat Decimal(10,2)`; `amount Decimal(10,2)`; `currency String @default("INR")`; `payload Json?`; `status RidePaymentStatus @default(CREATED)`; `gatewayOrderId String @unique`; `gatewayPaymentId String? @unique`; `gatewayRefundId String?`; `rideId String? @unique` (FK Ride, `onDelete: SetNull`); `failureReason String?`; `createdAt`; `paidAt DateTime?`; `updatedAt @updatedAt`; `@@index([status, createdAt])`, `@@index([driverId])`. Add the back-relations on `User` and `Ride`.

- [ ] **Step 1: Write the failing env test** in `tests/unit/env.test.ts`: with `PAYMENT_DRIVER=razorpay` and no `RAZORPAY_*` the process-exit/validation path fails with a message naming the three variables (mirror the existing style used for other required groups); with defaults, `PLATFORM_FEE_PER_SEAT === "10"` and `PAYMENT_DRIVER === "console"`. A non-numeric `PLATFORM_FEE_PER_SEAT` (e.g. `"abc"`, `"-5"`, `"1.234"`) is rejected: format `/^\d+(\.\d{1,2})?$/`, and > 0.
- [ ] **Step 2: Run it** `npx vitest run tests/unit/env.test.ts`. Expected: FAIL (new fields missing).
- [ ] **Step 3: Implement env fields** in `src/config/env.ts` (flag pattern identical to `REQUIRE_APPROVED_VEHICLE`: optional enum then `?? true` in the exported object). Add the razorpay-vars-required refinement to the schema.
- [ ] **Step 4: Edit the Prisma schema**, then generate the migration without applying: `DATABASE_URL=... DIRECT_URL=... npx prisma migrate dev --create-only --name add_ride_payments`. Append the backfill to the generated SQL: one `INSERT INTO "RidePayment" (...) SELECT gen_random_uuid()::text, r."driverId", NULL, r."totalSeats", 10.00, r."totalSeats" * 10.00, 'INR', NULL, 'RIDE_CREATED', 'mock_' || r."id", NULL, NULL, r."id", NULL, r."createdAt", r."createdAt", r."createdAt" FROM "Ride" r` (column order matched to the table; `10.00` is the env default rate, comment that these rows are mock records). Include rides of every status. `vehicleId` is taken from `RideVehicle` with a LEFT JOIN where present.
- [ ] **Step 5: Add errors, audit union, boot warnings** in `src/server.ts` (warn when `REQUIRE_PLATFORM_FEE` is false, and when `PAYMENT_DRIVER=console` with `NODE_ENV=production`), `tests/integration/testDb.ts` (`ridePayment.deleteMany()` before `ride.deleteMany()`), `vitest.config.ts` (`REQUIRE_PLATFORM_FEE: "false"`), `.env.example` (all new vars, commented like the SMS block), `render.yaml` (`PAYMENT_DRIVER: razorpay`, the three `RAZORPAY_*` with `sync: false`, `PLATFORM_FEE_PER_SEAT` `sync: false`).
- [ ] **Step 6: Apply and verify the migration.** Seed first so there are rides to backfill (`env -u DATABASE_URL -u DIRECT_URL npm run db:seed`), apply with `npx prisma migrate dev`, then run in `psql`/Prisma Studio: `SELECT count(*) FROM "Ride" r LEFT JOIN "RidePayment" p ON p."rideId" = r."id" WHERE p."id" IS NULL;` Expected `0`. Run `npx prisma generate`, `npx tsc -p tsconfig.json --noEmit` (clean) and `npx vitest run tests/unit/env.test.ts` (PASS).
- [ ] **Step 7: Commit** `feat(payments): ride payment table, env flags and errors`.

---

### Task 2: Fee calculation and the gateway layer

**Files:**
- Create: `src/lib/platformFee.ts`, `src/lib/payments.ts`
- Test: `tests/unit/platformFee.test.ts`, `tests/unit/payments.test.ts`

**Interfaces:**
- Produces in `platformFee.ts`: `platformFee(seats: number, ratePerSeat: string): Prisma.Decimal` (seats x rate, 2 dp); `toPaise(amount: Prisma.Decimal): number` (exact integer, never via float multiplication of a JS number).
- Produces in `payments.ts`:
  ```ts
  export type CapturedPayment = { orderId: string; paymentId: string; amountPaise: number; currency: string };
  export type WebhookEvent = { kind: "captured"; payment: CapturedPayment } | { kind: "ignored" };
  export interface PaymentGateway {
    readonly name: "console" | "razorpay";
    readonly publicKeyId: string;
    createOrder(i: { amountPaise: number; receipt: string }): Promise<{ orderId: string }>;
    verifyCheckoutSignature(i: { orderId: string; paymentId: string; signature: string }): boolean;
    parseWebhook(rawBody: Buffer, signature: string | undefined): WebhookEvent; // throws ValidationError("Invalid webhook signature")
    refund(i: { paymentId: string; amountPaise: number; idempotencyKey: string }): Promise<{ refundId: string }>;
  }
  export const gateway: PaymentGateway;               // chosen once from env.PAYMENT_DRIVER
  export const CONSOLE_KEY_ID = "rzp_console";
  export const CONSOLE_KEY_SECRET = "console-dev-secret";
  export const CONSOLE_WEBHOOK_SECRET = "console-dev-webhook-secret";
  export function signCheckout(orderId: string, paymentId: string, secret: string): string;  // hex HMAC-SHA256 of `${orderId}|${paymentId}`
  export function signWebhookBody(rawBody: Buffer | string, secret: string): string;         // hex HMAC-SHA256 of the raw bytes
  ```
  The console driver speaks Razorpay's wire shapes: webhook JSON `{ event: "payment.captured", payload: { payment: { entity: { id, order_id, amount, currency, status } } } }`, signature header value = `signWebhookBody`. `createOrder` returns `order_dev_<uuid>`; `refund` returns `rfnd_dev_<uuid>`. Signature comparisons use `timingSafeEqual` after a length check.

- [ ] **Step 1: Write failing unit tests.**
  `platformFee.test.ts`: `platformFee(4, "10").toString() === "40"`; `platformFee(6, "12.50").toString() === "75"`; `toPaise(new Decimal("40.00")) === 4000`; `toPaise(new Decimal("0.07")) === 7`.
  `payments.test.ts` (console driver): good checkout signature verifies; wrong signature, a signature for another payment id, and an empty string do not; `parseWebhook` of a correctly signed `payment.captured` body returns `{ kind: "captured", payment: { orderId, paymentId, amountPaise, currency: "INR" } }`; a signed `order.paid` body returns `{ kind: "ignored" }`; a body signed then altered by one byte, a missing signature, and a signature of the wrong length each throw `ValidationError`. Razorpay driver (construct it directly through an exported `createRazorpayGateway(cfg, fetchImpl)` with a stub `fetchImpl`): `createOrder` POSTs to `https://api.razorpay.com/v1/orders` with basic auth, JSON `{ amount, currency: "INR", receipt }`, returns `id`; `refund` POSTs `https://api.razorpay.com/v1/payments/<id>/refund` with `{ amount }` and the idempotency header; a non-2xx answer throws `PaymentGatewayError` and the cause text is not in the error message.
- [ ] **Step 2: Run** `npx vitest run tests/unit/platformFee.test.ts tests/unit/payments.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement both files.** Plain `fetch` with `AbortSignal.timeout(10_000)` like `sms.ts`; log the provider's error detail with `logger.error`, throw `PaymentGatewayError`. Razorpay's refund idempotency header and any "payment already refunded" error code must be confirmed against Razorpay's current docs while implementing; map the already-fully-refunded answer to a normal success result (`refundId` from the existing refund) so a retry after a half-finished refund is safe.
- [ ] **Step 4: Run the same command.** Expected: PASS. Then `npx tsc -p tsconfig.json --noEmit`.
- [ ] **Step 5: Commit** `feat(payments): platform fee calculation and gateway drivers`.

---

### Task 3: Create and read payments (quote, checkout, get)

**Files:**
- Modify: `src/modules/rides/rides.service.ts` (extract `createRideWithin`)
- Create: `src/modules/payments/payments.service.ts`, `tests/integration/paymentFixtures.ts`
- Test: `tests/integration/payments.test.ts`

**Interfaces:**
- Consumes: `platformFee`, `toPaise`, `gateway`, `assertVehicleCanServeRide(tx, driverId, vehicleId, requestedSeats?)` (vehicles.service), `CreateRideInput`, `writeAuditLog`.
- Produces in `rides.service.ts`: `export async function createRideWithin(tx: Prisma.TransactionClient, driverId: string, input: CreateRideInput)` returning the created ride with `routeInclude` (the body of today's `createRideTransaction` callback, unchanged); `createRideTransaction` becomes `prisma.$transaction((tx) => createRideWithin(tx, driverId, input))`.
- Produces in `payments.service.ts`:
  ```ts
  export type PaymentView = {
    id: string; status: RidePaymentStatus; amount: string; seats: number;
    rideId: string | null; failureReason: string | null;
    checkout: { driver: "console" | "razorpay"; orderId: string; keyId: string; amountPaise: number; currency: "INR" } | null; // non-null only for CREATED / EXPIRED
  };
  export function quoteFee(driverId: string, vehicleId: string): Promise<{ seats: number; ratePerSeat: string; amount: string }>;
  export function createPayment(driverId: string, input: CreateRideInput): Promise<PaymentView>;
  export function getPayment(driverId: string, paymentId: string): Promise<PaymentView>; // NotFoundError if missing OR not the caller's
  ```
- Produces in `paymentFixtures.ts`: `makeDriver(): Promise<{ id: string }>`; `makeVehicle(ownerId: string, o?: { seatCapacity?: number; status?: VehicleStatus }): Promise<Vehicle>` (direct Prisma, defaults 4 seats, `APPROVED`); `rideInput(o?: Partial<CreateRideInput>): CreateRideInput` (an Ahmedabad -> Mumbai ride with a departure a week ahead, built by running `createRideSchema.parse` so it is the real parsed shape); `payFor(view: PaymentView, paymentId = "pay_test_1"): { paymentId: string; signature: string }`.

Seats for the fee: with `vehicleId` the vehicle's `seatCapacity` (checked via `assertVehicleCanServeRide` inside a short `prisma.$transaction`, discarded afterwards, purely for its ownership/approval/seat-mismatch checks); without a vehicle `input.totalSeats`. `payload` stores the parsed `input` as JSON. `createPayment` writes a `CREATED` audit row (`entityType "RidePayment"`, action `CREATED`) in the same transaction as the insert and calls the gateway **before** the insert (order id is needed for the row); a gateway failure leaves nothing behind.

- [ ] **Step 1: Write failing tests** (`payments.test.ts`, `beforeEach(resetDb)`):
  - `quoteFee` for a 6-seat approved vehicle with `PLATFORM_FEE_PER_SEAT` default returns `{ seats: 6, ratePerSeat: "10", amount: "60" }`; another driver's vehicle -> `ForbiddenError`; a `PENDING` vehicle -> `ConflictError`.
  - `createPayment` with a 4-seat vehicle returns `status "CREATED"`, `amount "40"`, `seats 4`, a `checkout` with `driver "console"`, `amountPaise 4000`; the row stores the payload and `ratePerSeat`; changing `env.PLATFORM_FEE_PER_SEAT` afterwards does not change the stored `amount`; no `Ride` row exists yet.
  - `createPayment` with a client `totalSeats` different from the vehicle's -> `ValidationError`; with no vehicle and `totalSeats: 2` the fee is for 2 seats.
  - `getPayment` as another driver -> `NotFoundError`.
- [ ] **Step 2: Run** `npx vitest run tests/integration/payments.test.ts`. Expected: FAIL.
- [ ] **Step 3: Extract `createRideWithin`** in `rides.service.ts`, then run `npx vitest run tests/integration/rides.test.ts tests/integration/stops.test.ts` — still PASS (pure refactor).
- [ ] **Step 4: Implement `payments.service.ts` (these three functions) and the fixtures file.** The fee rate comes from `env.PLATFORM_FEE_PER_SEAT` read at call time (tests mutate and restore `env.PLATFORM_FEE_PER_SEAT`).
- [ ] **Step 5: Run** `npx vitest run tests/integration/payments.test.ts tests/integration/rides.test.ts`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(payments): quote, create and read ride payments`.

---

### Task 4: Settlement and refund

**Files:**
- Modify: `src/modules/payments/payments.service.ts`
- Test: `tests/integration/payments.test.ts` (extend)

**Interfaces:**
- Consumes: Task 3's service, fixtures, `createRideWithin`, `gateway.verifyCheckoutSignature`, `gateway.refund`, `invalidateSearchCacheAfter`, `publishAfterCommit` is **not** needed (no notification in this feature).
- Produces:
  ```ts
  export function settleCaptured(c: CapturedPayment, opts?: { checkAmount?: boolean }): Promise<PaymentView | null>; // null = unknown order id
  export function verifyPayment(driverId: string, paymentId: string, body: { gatewayPaymentId: string; signature: string }): Promise<PaymentView>;
  export function issueRefund(paymentId: string): Promise<void>;
  ```

Rules for `settleCaptured` (spec "Settlement"):
1. Look the row up by `gatewayOrderId`; unknown -> return `null`.
2. Transaction A: `SELECT ... FOR UPDATE` the row. If status is `RIDE_CREATED`, `REFUND_PENDING` or `REFUNDED` return its view unchanged. If `checkAmount` and `amountPaise`/`currency` differ from the row's -> skip ride creation (business failure "Paid amount did not match"). Else rebuild the input (`departureTime: new Date(payload.departureTime)`), require it is still in the future (`ValidationError`), call `createRideWithin(tx, row.driverId, input)`, then set `RIDE_CREATED`, `rideId`, `gatewayPaymentId`, `paidAt`, and write audit `PAID` (metadata `{ rideId }`).
3. Only `AppError` and `ZodError` thrown inside A count as business failures. Transaction A rolls back; then Transaction B re-locks the row and, **if still `CREATED` or `EXPIRED`**, sets `REFUND_PENDING`, `gatewayPaymentId`, `paidAt`, `failureReason` (the error message) and writes audit `REFUND_REQUESTED`. Any other error is rethrown untouched (row stays `CREATED`).
4. After either transaction commits, a ride creation calls the search-cache invalidation (`invalidateSearchCache`, same as `createRide`), and a `REFUND_PENDING` outcome calls `issueRefund` (errors from it are caught and logged, never thrown).

`issueRefund(paymentId)`: lock the row; do nothing unless `REFUND_PENDING` with `gatewayPaymentId` set; call `gateway.refund({ paymentId: gatewayPaymentId, amountPaise: toPaise(amount), idempotencyKey: row.id })` **outside** any transaction; on success set `REFUNDED` + `gatewayRefundId`, audit `REFUNDED`. On failure leave `REFUND_PENDING` and rethrow.

`verifyPayment`: owner check (NotFound otherwise), `gateway.verifyCheckoutSignature({ orderId: row.gatewayOrderId, ... })` else `ValidationError("Invalid payment signature")`, then `settleCaptured({ orderId, paymentId, amountPaise: row's, currency }, { checkAmount: false })`.

- [ ] **Step 1: Write failing tests** (console gateway; `vi.spyOn(gateway, "refund")` where needed):
  - paid -> one ride exists, `RIDE_CREATED`, `rideId` set, `RideVehicle` snapshot written, one `RidePayment PAID` audit row.
  - `settleCaptured` called twice, and `verifyPayment` + `settleCaptured` run concurrently (`Promise.all`): exactly one `Ride` row, one `PAID` audit row, both calls return `RIDE_CREATED`.
  - amount mismatch (`checkAmount: true`, `amountPaise: 1`) -> no ride, status `REFUNDED` (refund spy called once with the row's full amount and `idempotencyKey` = payment id).
  - departure now in the past (set `payload.departureTime` into the past directly in the row) -> no ride, `REFUNDED`, `failureReason` mentions the future.
  - vehicle set to `PENDING` between create and pay -> no ride, `REFUNDED`; vehicle deleted -> same.
  - refund spy rejects -> status stays `REFUND_PENDING`, `settleCaptured` still resolves with that view; a later `issueRefund` with the spy working -> `REFUNDED`; calling `issueRefund` on a `REFUNDED` row never calls the gateway.
  - `createRideWithin` forced to throw a plain `Error` (spy) -> `settleCaptured` rejects, row still `CREATED`, no refund call.
  - unknown order id -> `null`; `verifyPayment` with a bad signature -> `ValidationError`, row unchanged; with another driver's payment id -> `NotFoundError`.
  - a row in `EXPIRED` that is then paid still creates its ride.
- [ ] **Step 2: Run** `npx vitest run tests/integration/payments.test.ts`. Expected: new tests FAIL.
- [ ] **Step 3: Implement** `settleCaptured`, `verifyPayment`, `issueRefund` per the rules above. Locking helper: `SELECT "id" FROM "RidePayment" WHERE "id" = ? FOR UPDATE` via `tx.$queryRaw`, as `bookSeat` does for rides. Lock order stays Payment -> Ride -> Vehicle (`createRideWithin` takes the vehicle lock; nothing else locks a payment while holding a ride).
- [ ] **Step 4: Run** the same command plus `npx vitest run tests/integration/rides.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): idempotent settlement with automatic refund`.

---

### Task 5: HTTP surface, webhook, and closing the direct route

**Files:**
- Create: `src/modules/payments/payments.schemas.ts`, `payments.controller.ts`, `payments.routes.ts`, `payments.webhook.ts`
- Modify: `src/app.ts`, `src/middleware/rateLimit.ts`, `src/modules/rides/rides.routes.ts`
- Test: `tests/integration/paymentsHttp.test.ts`

**Interfaces:**
- Consumes: Task 3-4 service functions, `gateway.parseWebhook`.
- Produces routes (all `requireAuth, writeLimiter` then `requireRole("DRIVER")`, mounted at `/api/ride-payments`):
  `GET /fee?vehicleId=<uuid>` -> `{ seats, ratePerSeat, amount }`; `POST /` body = the ride body, validated by `createRideSchema` -> 201 `PaymentView` (also behind a new `paymentLimiter = createLimiter({ name: "payment", windowMs: 60_000, max: 10, key: "user" })`); `GET /:id` -> `PaymentView`; `POST /:id/verify` body `{ gatewayPaymentId: string, signature: string }` -> `PaymentView`; `POST /:id/dev-pay` -> `PaymentView`, only when `gateway.name === "console"` and `NODE_ENV !== "production"`, else 404: it builds the console signature server-side and calls `verifyPayment`.
- Webhook: `POST /api/payments/webhook`, mounted in `app.ts` **after** `cookieParser()` and **before** `express.json()`, using `express.raw({ type: "*/*", limit: "100kb" })`, so the CSRF check (mounted after `express.json()`) is never reached. Handler: `gateway.parseWebhook(req.body as Buffer, req.header("x-razorpay-signature"))`; a `captured` event -> `settleCaptured(payment, { checkAmount: true })`; respond 200 `{ ok: true }` for handled, ignored and unknown-order events; bad signature -> 400; any other error -> let it become a 500 (redelivery). It writes no cookies and needs no auth. Add the path to the `skip` of `globalLimiter` (`req.path.startsWith("/api/payments/webhook")`).
- Direct route closed: a middleware `refuseWhenFeeRequired` (in `payments.routes.ts`, exported) throws `PaymentRequiredError` when `env.REQUIRE_PLATFORM_FEE` is true; placed in `rides.routes.ts` on `POST /` after `requireRole("DRIVER")` and **before** `validateBody`.

- [ ] **Step 1: Write failing tests** (`paymentsHttp.test.ts`, agents via `request.agent(app)` with the CSRF header, a driver signed up through `/api/auth/signup`, vehicle via fixtures):
  - `GET /api/ride-payments/fee?vehicleId=` -> 200 with `amount`; a non-uuid -> 400; a rider (role RIDER) -> 403; no cookie -> 401.
  - `POST /api/ride-payments` with a valid ride body + vehicle -> 201, `status "CREATED"`, `checkout.amountPaise`; invalid ride body (departure in the past) -> 400 and no `RidePayment` row; another driver's `GET /:id` -> 404.
  - Full flow: create, `POST /:id/dev-pay` -> 200 `RIDE_CREATED`, then `GET /api/rides/mine` lists the ride.
  - `POST /:id/verify` with a wrong signature -> 400 and no ride.
  - Webhook: send the **exact string** `JSON.stringify(event)` as the body with header `content-type: application/json` and `x-razorpay-signature: signWebhookBody(body, CONSOLE_WEBHOOK_SECRET)` (no CSRF header, no cookie) -> 200 and a ride exists; send it twice -> still one ride; the same event with whitespace added after signing -> 400 and no change; no signature header -> 400; a signed `payment.captured` for an unknown order id -> 200 and no rows; a signed `order.paid` -> 200 and no change.
  - Flip `env.REQUIRE_PLATFORM_FEE = true` (restore in `afterEach`): `POST /api/rides` -> 402 with `error: "PaymentRequiredError"`; flipped back, `POST /api/rides` -> 201 as before.
  - `dev-pay` with `gateway.name` overridden to `"razorpay"` (spy on the property) -> 404.
- [ ] **Step 2: Run** `npx vitest run tests/integration/paymentsHttp.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the files above, plus the `@swagger` JSDoc on each route and the webhook (document it as unauthenticated and signature-verified).
- [ ] **Step 4: Run** `npx vitest run tests/integration` (full integration suite). Expected: PASS, including the unchanged `rides`, `stops`, `bookings` and `cors` files.
- [ ] **Step 5: Commit** `feat(payments): ride payment routes, signed webhook, direct ride route closed`.

---

### Task 6: A ride's vehicle cannot be changed on edit

**Files:**
- Modify: `src/modules/rides/rides.service.ts` (`editRideTransaction`)
- Test: `tests/integration/rideEditVehicle.test.ts`

**Interfaces:** `editRide` keeps its signature. New rule inside `editRideTransaction`: read the ride with its `vehicle` (`RideVehicle`); if `input.vehicleId !== undefined && input.vehicleId !== ride.vehicle?.vehicleId` throw `ConflictError("A ride's vehicle can't be changed. Cancel this ride and post a new one.")`. The check runs after the ownership/status checks and before the `updateMany`, so nothing is written. The existing `assertVehicleCanServeRide` call for the unchanged vehicle stays.

- [ ] **Step 1: Write failing tests** (service-level, rides created through `createRide` with approved vehicles A (4 seats) and B (6 seats) owned by one driver): editing with `vehicleId: B.id` -> `ConflictError`, ride unchanged (`totalSeats` still 4, `RideVehicle.vehicleId` still A); editing with `vehicleId: A.id` and a new price -> succeeds, `totalSeats` still 4; a ride created with no vehicle (fee flag off, tests only) edited with no `vehicleId` -> succeeds as before.
- [ ] **Step 2: Run** `npx vitest run tests/integration/rideEditVehicle.test.ts`. Expected: first test FAILS.
- [ ] **Step 3: Implement** the check.
- [ ] **Step 4: Run** it plus `npx vitest run tests/integration/rides.test.ts tests/integration/stops.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(rides): a ride's vehicle can't be changed by editing`.

---

### Task 7: Background sweep (retry refunds, expire abandoned payments)

**Files:**
- Create: `src/lib/periodicJob.ts`, `src/modules/payments/paymentSweep.job.ts`
- Modify: `src/modules/rides/rideExpiry.job.ts` (use the helper), `src/background.ts`, `src/modules/payments/payments.service.ts` (add `sweepPayments`)
- Test: `tests/unit/periodicJob.test.ts`, `tests/integration/paymentSweep.test.ts`

**Interfaces:**
- Produces: `startPeriodicJob(name: string, run: () => Promise<void>, intervalMs: number): () => Promise<void>` (the loop now in `rideExpiry.job.ts`: one immediate run, then every `intervalMs`, errors logged and the loop continues, the returned stop function waits for an in-flight run); `sweepPayments(now?: Date): Promise<{ expired: number; refunded: number }>`; `startPaymentSweepJob(): () => Promise<void>` (every 5 minutes, same as the ride job).
- `sweepPayments`: mark `CREATED` rows with `createdAt` older than 24 h as `EXPIRED` (one `updateMany`); then for each `REFUND_PENDING` row whose `updatedAt` is older than 60 s call `issueRefund`, counting successes and logging failures without stopping the loop.

- [ ] **Step 1: Write failing tests.** Unit (fake timers): the job runs once immediately, again after the interval, keeps going after `run` throws, and `stop()` awaits an in-flight run and prevents further runs. Integration: a `CREATED` row 25 h old becomes `EXPIRED`, a 1 h old one does not; a `REFUND_PENDING` row 5 min old is refunded (gateway spy called, row `REFUNDED`); one updated 10 s ago is left alone; one whose refund throws stays `REFUND_PENDING` and the next one is still processed.
- [ ] **Step 2: Run** both files. Expected: FAIL.
- [ ] **Step 3: Implement**; refactor `startRideExpiryJob` to `startPeriodicJob("rideExpiry", ..., INTERVAL_MS)`; register the sweep in `startBackgroundJobs`/`stopBackgroundJobs` next to the expiry job.
- [ ] **Step 4: Run** both files plus `npx tsc -p tsconfig.json --noEmit`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(payments): sweep to retry refunds and expire abandoned payments`.

---

### Task 8: Seed script

**Files:**
- Modify: `prisma/seed.ts`

**Interfaces:** consumes `rideRows` (the `Prisma.RideCreateManyInput[]` the seed already builds) and `env.PLATFORM_FEE_PER_SEAT`'s default `"10"`.

- [ ] **Step 1: Before the existing `ride.deleteMany`, add** `await prisma.ridePayment.deleteMany({ where: { driverId: { in: seededDriverIds } } })`.
- [ ] **Step 2: After `ride.createMany`, add** one `ridePayment.createMany` with a row per seeded ride: `driverId`, `rideId`, `vehicleId` (from the ride's snapshot row when it has one), `seats = totalSeats`, `ratePerSeat 10.00`, `amount = totalSeats x 10.00`, `status RIDE_CREATED`, `gatewayOrderId "mock_" + rideId`, `paidAt = new Date()`.
- [ ] **Step 3: Verify by hand.** `env -u DATABASE_URL -u DIRECT_URL npm run db:seed` (check the `Seeding localhost:5433/ride_sharing` line), run it twice, then `SELECT count(*) FROM "Ride" r LEFT JOIN "RidePayment" p ON p."rideId" = r."id" WHERE p."id" IS NULL;` Expected `0`, and `SELECT count(*) FROM "RidePayment" WHERE "rideId" IS NULL;` Expected `0` (no orphans after the second run).
- [ ] **Step 4: Commit** `chore(seed): mark seeded rides as paid`.

---

### Task 9: Edit form drops the vehicle picker

**Files:**
- Modify: `web/src/components/EditRideForm.tsx`, `web/src/components/EditRideForm.test.tsx`

**Interfaces:** the `ride` prop's `vehicle` type grows from `{ vehicleId: string }` to `{ vehicleId: string; make: string; model: string; plate: string } | null` (the fields `RideVehicle` already returns). The PATCH body still sends `vehicleId` (the ride's own), because the shared schema requires it.

- [ ] **Step 1: Update the tests to fail:** the form has no combobox/select for Vehicle; it shows the ride's vehicle as text (`"<make> <model> (<plate>)"`); submitting sends `vehicleId` equal to the ride's `vehicle.vehicleId` and the ride's other edited fields; a ride without a vehicle sends `totalSeats` as before.
- [ ] **Step 2: Run** `cd web && npx vitest run src/components/EditRideForm.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement:** remove `VehicleSelect`, the `vehicleId`/`seats` state; render the read-only line; keep the body logic.
- [ ] **Step 4: Run** the same file, then `cd web && npm run build`. Expected: PASS and a clean build.
- [ ] **Step 5: Commit** `feat(web): ride vehicle is read-only when editing`.

---

### Task 10: Post-a-ride page pays the fee

**Files:**
- Create: `web/src/lib/payments.ts`, `web/src/components/PlatformFeeNotice.tsx`, `web/src/components/PlatformFeeNotice.test.tsx`
- Modify: `web/src/pages/PostRidePage.tsx`, `web/src/pages/PostRidePage.test.tsx`

**Interfaces:**
- Produces in `web/src/lib/payments.ts`: `type PaymentView` (same fields as the backend's, `checkout` included); `fetchFeeQuote(vehicleId: string): Promise<{ seats: number; ratePerSeat: string; amount: string }>`; `createRidePayment(body: unknown): Promise<PaymentView>`; `verifyRidePayment(id: string, r: { gatewayPaymentId: string; signature: string }): Promise<PaymentView>`; `devPay(id: string): Promise<PaymentView>`; `getRidePayment(id: string): Promise<PaymentView>`; `openCheckout(checkout: NonNullable<PaymentView["checkout"]>, h: { onPaid(r: { gatewayPaymentId: string; signature: string }): void; onDismiss(): void }): Promise<void>` (loads `https://checkout.razorpay.com/v1/checkout.js` once on demand and opens it with `{ key, order_id, amount, currency }`, handler mapping `razorpay_payment_id`/`razorpay_signature`).
- `PlatformFeeNotice({ vehicleId })`: with a vehicle picked, queries `fetchFeeQuote` (React Query key `["ride-payment-fee", vehicleId]`) and renders "Platform fee: {seats} seats x ₹{rate} = ₹{amount}. Non-refundable, even if you cancel the ride."; renders nothing without a vehicle; shows the quote's error message if the call fails.
- `PostRidePage` behaviour: the submit button reads "Pay ₹{amount} and post ride" once the quote is known. Submit builds the body exactly as today, then reuses the current payment if the body is byte-identical (`JSON.stringify`) and its status is still `CREATED`, else calls `createRidePayment`. If `checkout.driver === "console"`, a second button "Simulate payment (dev)" calls `devPay`; otherwise `openCheckout`. On `onPaid` call `verifyRidePayment`; if the returned status is still `CREATED`, poll `getRidePayment` every 3 s for up to 2 minutes showing "Waiting for your UPI approval…". `RIDE_CREATED` -> navigate to `/rides/mine`; `REFUND_PENDING`/`REFUNDED` -> show "Your payment was received but the ride could not be posted ({failureReason}). It is being refunded."; dismissing Checkout keeps the form filled and the button usable. Errors show through the existing `ApiError` path.

- [ ] **Step 1: Write failing tests.** `PlatformFeeNotice`: nothing without a vehicle; with one, shows the amounts from a mocked `fetchFeeQuote` and the "Non-refundable" sentence. `PostRidePage` (mock `../lib/payments`): button text includes the quoted amount; submit calls `createRidePayment` once with the built body and then `openCheckout`; `onPaid` -> `verifyRidePayment` -> navigation to `/rides/mine`; a second submit with an unchanged form reuses the payment (no second `createRidePayment`); a changed form creates a new one; console driver shows the Simulate button which calls `devPay`; a `REFUNDED` result shows the refund message and does not navigate; dismissing Checkout re-enables the button.
- [ ] **Step 2: Run** `cd web && npx vitest run src/components/PlatformFeeNotice.test.tsx src/pages/PostRidePage.test.tsx`. Expected: FAIL.
- [ ] **Step 3: Implement** the files above. Fake timers in the polling test.
- [ ] **Step 4: Run** the same files, then `cd web && npm test && npm run build`. Expected: all PASS, clean build.
- [ ] **Step 5: By hand against the dev server** (`docker compose up -d db`, `npm run dev`, `cd web && npm run dev`; log in as a seeded driver, pick an approved vehicle, post a ride through the console driver's Simulate button): the ride appears under My rides and in a rider's search; check `RidePayment` shows `RIDE_CREATED`.
- [ ] **Step 6: Commit** `feat(web): drivers pay the platform fee when posting a ride`.

---

### Task 11: Documentation and memory

**Files:**
- Modify: `CLAUDE.md`, `docs/superpowers/specs/2026-12-15-driver-platform-fee-design.md` (status line: "Implemented"), the project memory note `pricing-no-payments-no-commission.md`

- [ ] **Step 1: CLAUDE.md.** Add a "Driver platform fee (UPI)" section covering: the flow, `RidePayment` states, settlement rules and why two transactions (a rolled-back creation must not hide the status change), the webhook mounting order and raw-body/CSRF/limiter exemptions, the three env flags and their test setting, the console driver and `dev-pay`, the sweep job, the "no refund after a ride exists" rule, the Razorpay go-live steps (KYC, webhook URL `https://<api-host>/api/payments/webhook`) and the open legal/GST check. Update the overview paragraph (payments now exist; the rider side still has none), the "Vehicles and admin verification" text that says switching vehicle on edit switches the seats (now a 409), the `createRideSchema`/`POST /api/rides` description (402 while the fee is required), the Testing section (new files, `REQUIRE_PLATFORM_FEE=false` in `vitest.config.ts`) and the seed notes (paid rows per ride).
- [ ] **Step 2: Memory.** Rewrite `pricing-no-payments-no-commission.md` to reflect the decision: payments exist only for the driver's platform fee; riders pay drivers directly; subscription, rider coupons, wallet and percentage fee were considered and deferred (with the reasons), and the legal/GST check is still the owner's to do. Keep `MEMORY.md`'s index line in step.
- [ ] **Step 3: Verify** `npx tsc -p tsconfig.json --noEmit`, `npm test`, `cd web && npm test && npm run build` all pass; re-seed (`env -u DATABASE_URL -u DIRECT_URL npm run db:seed`) because the suite empties the dev database.
- [ ] **Step 4: Commit** `docs: driver platform fee`.
