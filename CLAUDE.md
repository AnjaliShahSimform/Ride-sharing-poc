# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

A scheduled ride-sharing / carpool-matching POC (BlaBlaCar-style, not Uber-style — no live GPS, no dispatch, no surge pricing). The authoritative design document is [docs/superpowers/specs/2026-09-26-ride-sharing-matching-design.md](docs/superpowers/specs/2026-09-26-ride-sharing-matching-design.md) — read it before making architectural changes; it documents the two hard requirements (indexed proximity+time matching, race-safe last-seat booking), the full data model, and what's explicitly out of scope. The doc's §9 "Delivery order" tracks module-by-module build sequence: Auth is complete; Rides is complete except `GET /:id`; Bookings is complete (race-safe seat booking, cancellation, contact visibility on confirmed match) per [2026-10-09-booking-module-design.md](docs/superpowers/specs/2026-10-09-booking-module-design.md) — its original equal cost-split was replaced by fixed per-seat prices, see "Stopovers and per-seat pricing" below; the `AuditLog` wiring is complete; the frontend (`web/`) is complete for everything the backend supports, stopovers included. The `ADMIN` role, previously schema-only, is now wired to a read-only `src/modules/admin/` module (see "Admin module" below). Vehicle verification (vehicles, RC/licence documents, admin review, vehicle linked to rides) is complete per [2026-10-14-vehicle-verification-design.md](docs/superpowers/specs/2026-10-14-vehicle-verification-design.md). Phone verification (SMS OTP at signup) is complete per [2026-10-15-phone-verification-design.md](docs/superpowers/specs/2026-10-15-phone-verification-design.md). Stopovers and per-seat, per-pair pricing (up to three stopovers per ride, a driver-set price for every pair of stops, booking 1-8 seats between any two stops at a price fixed at booking time) is complete (backend and `web/`) per [2026-12-08-stopovers-per-seat-pricing-design.md](docs/superpowers/specs/2026-12-08-stopovers-per-seat-pricing-design.md) and [its plan](docs/superpowers/plans/2026-12-08-stopovers-per-seat-pricing.md). In-app notifications (a stored per-user inbox, a navbar bell and a live Server-Sent Events stream for the same six events that send emails) are complete (backend and `web/`) per [2026-12-09-in-app-notifications-sse-design.md](docs/superpowers/specs/2026-12-09-in-app-notifications-sse-design.md) and [its plan](docs/superpowers/plans/2026-12-09-in-app-notifications-sse.md); see "In-app notifications (inbox + SSE)". The driver platform fee (a driver pays a per-seat fee by UPI, through Razorpay, before a ride is created; backend and `web/`) is complete per [2026-12-15-driver-platform-fee-design.md](docs/superpowers/specs/2026-12-15-driver-platform-fee-design.md); see "Driver platform fee (UPI)". Payments exist **only** for that fee: riders still pay drivers directly, outside the app, and the app never touches that money.

### Admin module

`ADMIN` has no self-service signup path — `auth.schemas.ts`'s `signupSchema` only
accepts `DRIVER`/`RIDER`. The one admin account is created directly (the seed
script's `admin@example.com` / `password123`, or a manual `prisma.user.create`
in production), then logs in through the ordinary `/api/auth/login` endpoint
like anyone else. `src/modules/admin/` is read-only and `requireRole("ADMIN")`-gated
on every route. Every list — `GET /api/admin/users`, `/rides`, `/audit-logs`
and `/vehicles` — is server-side paginated (`page`, `pageSize` ≤ 200, default
50) and returns one envelope, `{ items, total, page, pageSize }`; rows are
ordered newest-first (vehicles oldest-first) with `id` as a tiebreaker so pages
never overlap. Filters (AND-combined, validated in `admin.schemas.ts`): users
`role`, `q` (name/email/phone), `joinedFrom/joinedTo`; rides `status`, `q`
(route label or driver name/email), `departureFrom/departureTo`; audit logs
`entityType`, `action`, `from/to`; vehicles `status`. Date filters are
`YYYY-MM-DD` read as **IST calendar days**, both ends inclusive
(`lib/rideTime.ts`'s `istDayStart`/`istDayEndExclusive`); an inverted range or
an impossible date is a 400. `/users` never returns `passwordHash`; `/rides`
returns every ride with a nested `driver` and a `bookedCount` (the total `seats`
held by its `CONFIRMED` bookings; the web button reads "N seats booked"). `GET /api/admin/rides/:id` (uuid, else 400; 404 if unknown) is the one-call ride detail:
the ride's columns, `driver` (`id`, `name`, `email`, `phone`), the `vehicle` snapshot, `stops`,
`prices` (every pair with `fromLabel`/`toLabel`), `bookedSeats`, `legs` (per leg `seatsBooked`/
`seatsFree`, computed from the CONFIRMED bookings with `legOccupancy`, since `seatsAvailable`
is only the fullest-leg display value), `bookings` (as below plus `fromPosition`/`toPosition`)
and `auditLog` (the ride's own entries and those of its bookings, newest first, not paginated).
The list endpoint is unchanged. `GET /api/admin/rides/:id/bookings` (not paginated, oldest first) returns
that ride's bookings, confirmed *and* cancelled, each with the rider's full contact
(`name`, `email`, `phone`), the booked stretch (`fromLabel`, `toLabel`), `seats`, `unitPrice`, `price` and `createdAt`/`cancelledAt`. On the
frontend, `Layout.tsx` widens its container to `max-w-7xl` on `/admin/*` paths (every
other page stays `max-w-3xl`), and `AdminRidesPage` shows a "N booked" button per
ride that expands an inline rider table (`components/admin/RideBookingsPanel.tsx`,
one ride open at a time, fetched on expand). `Layout.tsx` shows the "Users" / "All rides" / "Vehicle review" /
"Audit log" nav links only when `roles` includes `ADMIN`. Admin list pages share
`hooks/useListParams.ts` (page, page size and filters live in the **URL query
string**, so views survive refresh and can be linked; changing a filter resets to
page 1; `useClampPage` jumps back from a past-the-end page) and
`components/admin/` (`FilterBar`, `Pagination`, `ListMessages`). Landing pages come from one helper,
`web/src/lib/homePath.ts`'s `homePathFor(roles)`, used by `/`, login and signup:
admin-only → `/admin/users`, driver-only → `/rides/mine`, everyone else
(riders) → `/rides`. "Search rides" (nav link and the `/rides` route, via
`RiderOnly` in `main.tsx`) is rider-only, since only a `RIDER` can book; a
driver who opens `/rides` is redirected home. The backend search endpoint itself
stays open to any authenticated user.

### Profile

Every logged-in user has `/profile` (`ProfilePage.tsx`) and a name chip in the
navbar linking to it. `GET /api/auth/me` now also returns `createdAt`, and
`PATCH /api/auth/me` edits **name only** (strict schema: `email`, `phone`,
`roles` or any other key is a 400 — email is the login identity, roles are an
authorization decision). The phone is fixed at signup because it is the
verified number (see "Phone verification"). Password/email change is not
implemented.

### Phone verification (SMS OTP)

Design: [spec](docs/superpowers/specs/2026-10-15-phone-verification-design.md),
[plan](docs/superpowers/plans/2026-10-15-phone-verification.md). A new account
must prove it controls its phone: signup creates the user **unverified**,
issues the cookies as usual, then texts a 6-digit code; until it is entered the
account can log in but reach nothing except `/verify-phone`. Phone only (no
email OTP). Phones are validated as Indian mobiles and stored as
`+91XXXXXXXXXX` (`src/lib/phone.ts`); existing rows were backfilled as verified
by the migration and keep their old format. Logic is
`src/modules/auth/phoneVerification.service.ts`.

- **`PhoneVerification`** (one row per user): `codeHash` is an HMAC-SHA256 of
  `userId:code` keyed with `JWT_SECRET` — never the code, and not a plain hash,
  which a million-value code space would reverse instantly. Code valid 10 min,
  5 wrong attempts, 60 s resend cooldown, 5 sends/hour (`sendCount` +
  `sendWindowStart`). Resend replaces the code and resets `attempts`. Success
  sets `User.phoneVerifiedAt`, deletes the row and re-signs the access cookie.
- **Verify is row-locked.** `verifyCode` runs `SELECT … FOR UPDATE` on the
  user's `PhoneVerification` row, so parallel guesses are counted one by one and
  can't beat the attempt cap (same idea as `bookSeat`); `sendCode` takes the same
  lock for the cooldown/hourly check. A wrong guess's `attempts` increment must
  **commit**, so the transaction *returns* an outcome (`OK | NO_CODE | EXPIRED |
  LOCKED | WRONG`) and only afterwards turns it into an error — throwing inside
  would roll the increment back and make the cap meaningless. Hashes compare with
  `timingSafeEqual`. A wrong code is 400, a locked one 429; already verified 409.
- **The gate is `requireAuth` itself**, via a `phoneVerified` claim in the access
  JWT: `phoneVerified === false` → `PhoneNotVerifiedError` (403, body
  `error: "PhoneNotVerifiedError"`), so every present and future route is covered
  by default (same philosophy as `writeLimiter`). Only `requireAuthAllowUnverified`
  skips it, used by exactly `GET/PATCH /me`, `POST /verify-phone` and
  `POST /verify-phone/resend` (both also behind `writeLimiter` + a per-user
  `otpLimiter`, 10/min; the DB caps are the real control). A token with **no**
  claim counts as verified (pre-feature tokens, ≤ 15 min, belong to grandfathered
  users). `ADMIN` is exempt (never signs up). The claim is computed by
  `isPhoneVerified()` and re-read from the DB on login/refresh/verify; `/me`,
  login, signup and refresh all return `phoneVerified`. **`REQUIRE_PHONE_VERIFICATION`**
  (default on): off means nobody is gated and no SMS is sent; only
  `vitest.config.ts` sets it `false` (so the existing signup tests keep passing
  untouched), and the server warns at boot if it is off. Never set it false in
  production.
- **`SMS_DRIVER=console|twilio`** (`src/lib/sms.ts`, default `console`). Console
  logs the message **including the code** — with it, the OTP appears in the
  `npm run dev` terminal output (the boot warns if it's used with
  `NODE_ENV=production`). `twilio` is a plain `fetch` to Twilio's Messages API
  (no SDK); it needs `TWILIO_ACCOUNT_SID`/`TWILIO_AUTH_TOKEN`/`TWILIO_FROM` and
  throws at boot without them. Any send failure becomes a 502 `SmsDeliveryError`
  (cause logged only). Twilio *trial* accounts only text numbers verified in the
  Twilio console, prefix messages "Sent from your Twilio trial account", and
  whether they deliver to India without DLT registration is **unconfirmed**.
- **SMS is sent directly from the request after the DB write commits, not via
  the outbox** (a code is useless minutes later, and the outbox is email-shaped).
  If the send fails the code row is still valid: at signup the failure is logged
  and signup succeeds; on Resend the user gets the 502 and retries after the
  cooldown.
- **Retry-After and CORS.** The rate-limiter 429s, the resend-cooldown 429 and
  the hourly-cap 429 carry `Retry-After`; the wrong-attempts LOCKED 429 does not
  (the user must request a new code, there's nothing to wait out). It isn't a
  CORS-safelisted header, so `src/app.ts`'s `cors()` sets
  `exposedHeaders: ["Retry-After"]` — without it the browser can't read it
  cross-origin and the Resend countdown on `VerifyPhonePage` breaks.
  `web/src/lib/api.ts` reads it with `res.headers?.get("Retry-After")` (optional
  chaining, because the existing `api.test.ts` mocks have no `headers`).
- **Frontend:** `RequireAuth` sends an unverified user to `/verify-phone` from
  every page and a verified one away from it; `apiFetch` invalidates the
  `currentUser` query on a `PhoneNotVerifiedError` 403 so a stale tab lands there
  too. `VerifyPhonePage` shows the masked number, a Resend button with the
  cooldown, and a log-out link.
- **Known limits** (spec §10): a wrong number at signup can't be corrected (the
  phone is fixed, so that account can never verify — sign up again with another
  email, or an admin edits the row; the cheap fix, if it bites, is to allow
  changing it while unverified); no one-account-per-phone rule (existing data has
  duplicates); someone can register another person's number and make them
  receive a code (only the signup limit and per-user resend cap mitigate it —
  SMS-pumping protection is out of scope).
- **Testing it by hand.** The rate limiters are Redis-backed and persist across
  dev-server restarts, and `signupLimiter` (5/hour/IP) also counts requests that
  fail validation, so repeated hands-on signups hit it. Clear only the limiter
  keys: `docker exec ride-sharing-poc-redis-1 sh -c "redis-cli --scan --pattern
  'rl:*' | xargs -r redis-cli del"`. To get a throwaway account's code without
  the log, brute-force the stored `codeHash` against all 10^6 codes with the
  HMAC and `JWT_SECRET` — which is why that secret matters. Delete the throwaway
  users afterwards.

### Vehicles and admin verification

`src/modules/vehicles/` (+ `GET/PATCH /api/admin/vehicles…`). A driver registers
`Vehicle`s (plate normalised; `plateKey` is the unique handle, NULL when
REJECTED so a rejected/squatted plate frees up), uploads an `RC` and `LICENCE`
`VehicleDocument` (multipart, JPEG/PNG/PDF by magic bytes, ≤ 5 MB), and an admin
approves/rejects. A ride is posted with a `vehicleId`; `createRide`/`editRide`
check inside their transaction that it is the caller's and `APPROVED`, set the
ride's seats to the vehicle's `seatCapacity` (the seat count is **fixed by the
vehicle**: a client-sent `totalSeats` is optional and must equal it, else 400;
`seatsFor()` in `rides.service.ts`), then write a `RideVehicle` snapshot. **A ride's vehicle
cannot be changed by editing**: `editRide` answers a `vehicleId` that differs from the ride's
current one with a 409 ("A ride's vehicle can't be changed. Cancel this ride and post a new
one."), because the driver's platform fee was paid for that vehicle's seats (see "Driver
platform fee (UPI)"); the edit form shows the vehicle read-only and sends the ride's own id
(the shared schema still requires it), and the rule applies with or without the fee flag.
Seats therefore never change after creation, even if the vehicle's capacity is later changed
and re-approved: **settlement pins the paid seats** (`settleCaptured` passes `totalSeats:
<the payment's seats>` into `createRideWithin`, so a capacity that no longer matches is a 400
business failure and the payment is refunded), and **`editRide` keeps a ride's own
`totalSeats`** when it has a vehicle (it still runs `assertVehicleCanServeRide` for ownership and
`APPROVED`, but reads no seats from the vehicle; a client-sent `totalSeats` must equal the
ride's, else 400). Only a ride with no vehicle — the verification flag off, i.e. the test suite —
still takes `totalSeats` from the caller. On edit the vehicle is checked *after* the Ride lock
so the lock order stays Ride -> Vehicle.

**Fare check.** The band applies to a **per-seat** price, for every pair of stops
(see "Stopovers and per-seat pricing"): each pair's price must be plausible for that
pair's own straight-line distance — ₹1–₹10 per km (haversine), never below ₹10 or
above ₹50,000, a short hop up to ₹200 (`src/lib/fare.ts`'s `fareRange`, applied by
`checkPrices` in `src/lib/routePricing.ts` on create and edit; a 400 message names the
pair and the allowed range). A ride without stopovers has one pair, 0 → 1, and its
`estimatedCost` is that price, judged by the same band. Nothing is split among riders
any more. `web/src/lib/fare.ts` repeats the numbers to show the suggested range in the
forms (`FareHint`) — the two packages share no imports, so change both. The seed
script runs every ride's grid through `checkPrices` and fails if one is out of band.

- **The snapshot is a separate table on purpose.** `searchRides`, `getMyRides`
  and the admin rides list call `ride.findMany` with no `select`, so any column
  on `Ride` would leak to every searcher and into the Redis cache. Nothing may
  `include: { vehicle }` in a query feeding `GET /api/rides/search`. Riders see
  the vehicle only via `GET /api/bookings/mine` for `CONFIRMED` bookings.
- **Lock order is Ride → Vehicle.** Every write to an existing vehicle
  (`lockVehicle`; `createVehicle` has nothing to lock) takes
  `SELECT … FOR UPDATE` on the vehicle row first, then reads status; vehicle
  writes never lock a Ride or Booking, so no cycle with the Ride → Booking order.
  `createRide` takes the vehicle lock before inserting its new Ride, which
  cannot form a cycle.
- **The review request is pinned to what the admin saw.** The queue returns a
  `reviewVersion` per vehicle (hash of make/model/plate/capacity + each
  document's type and upload time); `PATCH …/review` must echo it and it is
  recomputed under the lock, a mismatch being a 409. This closes approving a
  vehicle whose capacity/plate/documents changed after the admin looked.
- **Edits reset approval:** changing make/model/plate/capacity on an APPROVED
  vehicle, replacing a document on it, or touching a REJECTED one puts it back
  to PENDING. Colour doesn't. Already-posted rides keep their snapshot.
- **`REQUIRE_APPROVED_VEHICLE`** (default on) gates the requirement; only
  `vitest.config.ts` sets it `false`, so the existing integration suite — which
  posts rides without a vehicle — passes untouched. Never set it false in
  production (the server logs a warning if it is). The verification-on path has
  no automated tests (explicit decision, like Bookings).
- **Documents** live in an S3-compatible private bucket via `src/lib/storage.ts`
  (MinIO locally: `docker compose up -d minio`, console :9001). Reached only
  through 60-second signed URLs (`GET /api/vehicles/:id/documents/:type`), each
  issue audit-logged. `S3_ENDPOINT` (app → storage) and `S3_PUBLIC_ENDPOINT`
  (what the browser can reach) differ inside docker. All `S3_*` vars are
  optional: without them the server boots and only the document endpoints 503;
  so does configured-but-unreachable storage (`putObject` maps any storage
  failure to a 503 and logs the cause — a bare 500 on document upload means
  something else). `make dev` starts `minio`; `make down` removes the container
  (the `minio_data` volume, and the uploaded documents, survive).
  The compose `minio` service uses `cgr.dev/chainguard/minio` because
  `minio/minio` is no longer published on Docker Hub.
- Seeded drivers have APPROVED vehicles; Kiran also has a PENDING one for the
  admin queue.
- **Running a second checkout (e.g. a git worktree) next to the main one:**
  `.env`'s `PORT`/`DATABASE_URL` beat the shell because `env.ts` loads dotenv
  with `override: true`. Give it its own database (e.g. `ride_sharing_vv`),
  since the integration suite's `resetDb()` wipes every user.

## Commands

```bash
npm run dev              # tsx watch src/server.ts
npm run build             # tsc -p tsconfig.json
npm start                 # node dist/server.js (run build first)

npm test                  # vitest run — full suite
npx vitest run <path>      # run a single test file
npx vitest run -t "<name>" # run tests matching a name pattern

npm run prisma:generate   # regenerate Prisma Client after editing schema.prisma
npm run prisma:migrate    # prisma migrate dev (creates + applies a migration)

docker compose up -d db   # start Postgres only, for local `npm run dev` / tests
docker compose up         # full stack (app + db) as it runs in production
docker compose up -d redis redisinsight  # Redis + its browser UI at localhost:5540 (add a database with host `redis`, port 6379)

npx tsc -p tsconfig.json --noEmit  # type-check without emitting

cd web && npm run dev    # frontend dev server (Vite, localhost:5173)
cd web && npm test        # frontend test suite (Vitest + React Testing Library)
cd web && npm run build   # frontend production build
```

`SMS_DRIVER=console` (the default) means the signup/resend OTP appears in the `npm run dev` terminal output — no SMS account needed locally.

`npm run lint` is defined in package.json but there is no `eslint.config.*` in the repo yet, so it currently fails with "couldn't find configuration file" — set one up before relying on it.

### API docs

`GET /api-docs` serves interactive Swagger UI, generated by `swagger-jsdoc` from `@swagger` JSDoc blocks directly above each route definition in `src/modules/*/*.routes.ts` (config: `src/config/swagger.ts`) — the route files are the single source of truth, not a hand-written spec that could drift from the code. Add/update the JSDoc block whenever a route's shape changes. `helmet`'s default CSP is relaxed only for this one route (`src/app.ts`), since Swagger UI's bundle needs inline scripts/styles that `script-src 'self'` would otherwise block.

### Local Postgres runs on port 5433, not 5432

`docker-compose.yml` maps the `db` service to host port **5433** (`"5433:5432"`), and `.env`/`.env.example` point at `localhost:5433` accordingly. This is deliberate, not a typo — this dev machine already runs an unrelated project's Postgres container on the standard 5432. When connecting an external DB client (pgAdmin, DBeaver, etc.), point it at 5433.

### The stray `DATABASE_URL` gotcha

This machine has a `DATABASE_URL` exported somewhere in the environment (traced to a Claude Code shell snapshot, not a real profile file) pointing at the *other* project's Postgres container on port 5432; it has at times pointed at a hosted Neon URL; check with `env | grep DATABASE_URL` (mask the password) and use `env -u DATABASE_URL -u DIRECT_URL` for the seed. `src/config/env.ts` defends against this for the running app and for tests with `dotenv.config({ override: true })` — `.env` always wins there. **Raw `prisma` CLI commands are not covered** (Prisma's CLI does its own env loading and does not override an existing shell var), so `npx prisma migrate dev`, `migrate deploy`, `migrate status`, etc. run outside `npm run prisma:migrate` need `DATABASE_URL=postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public` prefixed explicitly or they will silently target the wrong database. The seed has the same problem: it loads dotenv *without* `override`, so the shell variable wins — to seed the local database run `env -u DATABASE_URL -u DIRECT_URL npm run db:seed` and check the `Seeding localhost:5433/ride_sharing` line it prints.

**The app's Prisma client no longer depends on that.** `src/lib/prisma.ts` builds
`new PrismaClient({ datasources: { db: { url: env.DATABASE_URL } } })` from the URL `env.ts`
loaded from `.env`, explicitly, so it never falls back to a shell `DATABASE_URL` whatever order
modules are imported in (`tests/unit/prismaClient.test.ts` pins this). Why: once, a test run
reached the *hosted* database because the client was constructed before `env.ts` had overridden
the shell variable, and the suite's `resetDb()` guard did not catch it: it checked
`env.DATABASE_URL` (the `.env` value, local), not the URL the client was actually connected to.
`prisma/seed.ts` is the exception: it still builds its own `new PrismaClient()` and loads dotenv
without `override`, so the shell variable still wins there. The seed must keep its explicit
local prefix (`env -u DATABASE_URL -u DIRECT_URL npm run db:seed`) and you must still read its
`Seeding <host>/<db>` line.

**A second checkout in a git worktree** needs its own `.env` and its own database (e.g.
`ride_sharing_<branch>`, then `prisma migrate deploy` against it): the integration suite wipes
whatever database it runs against (`.env` is untracked, so a worktree gets its own copy to edit,
and `env.ts` makes that `.env`'s `DATABASE_URL`/`PORT` win over the shell).

### Two datasource URLs: `DATABASE_URL` vs `DIRECT_URL`

`prisma/schema.prisma`'s datasource block declares both `url` (→ `DATABASE_URL`) and `directUrl` (→ `DIRECT_URL`). Both env vars are required — Prisma validates every env var referenced in the datasource block whenever `PrismaClient` is instantiated, even for commands that don't use `directUrl`. Locally (and in `docker-compose.yml`) they're identical, pointing at the same plain Postgres container. In production against Neon they differ on purpose: `DATABASE_URL` is Neon's **pooled** connection string (used by the running app), `DIRECT_URL` is the **unpooled** one (used only by `prisma migrate`, whose advisory locks don't work reliably through a transaction-mode pooler). If you add a third environment (staging, another hosted Postgres), both vars need setting there too, not just one.

## Architecture

### Module layout

Each domain lives under `src/modules/<name>/` with four files following the same pattern (see `auth/` and `rides/`):

- `*.routes.ts` — Express `Router`, wires middleware to handlers. Mounted in `src/app.ts`.
- `*.controller.ts` — thin HTTP adapter: pulls `req.body`/`req.params`/`req.query`, calls the service, sets the response. No business logic.
- `*.service.ts` — business logic and all Prisma calls. Throws typed errors from `src/lib/AppError.ts`.
- `*.schemas.ts` — Zod schemas for request validation, plus their inferred TypeScript types (`z.infer<...>`).

### Three distinct authorization layers — don't conflate them

1. **Authentication** (`requireAuth` in `src/middleware/auth.middleware.ts`) — verifies the JWT read from the `token` httpOnly cookie (not an `Authorization` header — see "Cookie-based auth" below), populates `req.user` (`{ sub, roles, phoneVerified? }`). It also rejects an account whose phone isn't verified with a 403 (see "Phone verification (SMS OTP)"); only `requireAuthAllowUnverified` lets such an account through.
2. **RBAC / route authorization** (`requireRole(...)`, same file) — "can this *role* call this *route* at all?" Applied per-route.
3. **Ownership / record authorization** — "can this *specific user* act on this *specific record*?" Lives inside the service layer (e.g. `rides.service.ts`'s `transitionRide` checks `ride.driverId !== driverId`), not in middleware, because it needs the record loaded first. This is what prevents IDOR (a rider hitting another user's resource by guessing its ID).

### Error handling

- Route handlers that are `async` must be wrapped in `asyncHandler` (`src/lib/asyncHandler.ts`) so a rejected promise reaches Express's error pipeline — a bare `async (req, res) => {...}` handler will swallow errors otherwise.
- `validateBody(schema)` / `validateQuery(schema)` (`src/middleware/validate.ts`) call `schema.parse(...)` synchronously; a `ZodError` throw is caught natively by Express without needing `asyncHandler`.
- `src/middleware/errorHandler.ts` is the single place HTTP status codes get decided: `ZodError` → 400, any `AppError` subclass → its own `statusCode`, anything else → 500 (and logged, since it's unexpected). It must stay the last `app.use()` in `src/app.ts` — Express only routes to a 4-arg middleware after `next(err)`.
- Add a new failure mode by adding an `AppError` subclass in `src/lib/AppError.ts`, not by special-casing it in the error handler.

### Cookie-based auth, and why GET never needs a CSRF header

The JWT lives only in an `httpOnly` cookie (`src/lib/authCookie.ts`'s
`AUTH_COOKIE_NAME`), never in a response body — `GET /api/auth/me` is the
only way to learn the current user, since JavaScript can't read the cookie
itself. `secure`/`sameSite` differ by environment: production needs
`sameSite: "none"` because the frontend and API deploy as separate Render
services (different sites, not just different origins); local dev uses
`sameSite: "lax"` since `localhost:5173` and `localhost:3000` differ only by
port, which *is* same-site.

`SameSite=None` alone gives no CSRF protection, so `requireCsrfHeader`
(`src/middleware/csrf.ts`), applied globally, rejects any `POST`/`PATCH`/
`PUT`/`DELETE` missing an `X-Requested-With: XMLHttpRequest` header — a
plain cross-site HTML form can't set custom headers, so this blocks the
classic CSRF vector. It never checks `GET`, since `GET` isn't mutating;
full reasoning for this tradeoff vs. a token-based CSRF scheme is in
[2026-10-08-frontend-cookie-auth-design.md](docs/superpowers/specs/2026-10-08-frontend-cookie-auth-design.md)
§3.

### Refresh tokens (short access cookie + rotating refresh cookie)

Design: [2026-10-15-refresh-token-design.md](docs/superpowers/specs/2026-10-15-refresh-token-design.md).
The `token` cookie is now a **15-minute** access JWT (`JWT_EXPIRES_IN`); a second
httpOnly cookie, `refresh_token` (opaque 32 random bytes, `REFRESH_TOKEN_EXPIRES_IN`
= 7d), keeps people signed in. Its path is `/api/auth` (not `/api/auth/refresh`)
because `POST /api/auth/logout` must receive it to revoke the row — it is still
never sent to rides/bookings/etc. `clearRefreshCookie` must repeat that path.
Rows live in `RefreshToken` (only the SHA-256 is stored), logic in
`src/modules/auth/refreshToken.service.ts`.

- **`POST /api/auth/refresh`** needs the CSRF header but not `requireAuth` (the
  access cookie is usually expired). Rotation is one conditional `UPDATE … WHERE
  revokedAt IS NULL AND expiresAt > now()` plus the new row in the same
  transaction, so concurrent refreshes with one token have exactly one winner.
  Roles are re-read from the DB, so role changes apply on refresh; so is
  `phoneVerifiedAt`, so the re-signed access token's `phoneVerified` claim comes
  from the DB.
- **Reuse detection.** A token presented again after being *rotated* is either a
  second tab or a replay. Within `REFRESH_REUSE_GRACE_SECONDS` (10) it only gets
  a fresh access cookie (the winning tab's refresh cookie is already in the
  shared jar); later than that, every refresh token of the user is revoked and
  the call is a 401. The grace window is gated on `rotatedAt`, **not**
  `revokedAt` — a token revoked by logout or by a reuse sweep has no `rotatedAt`
  and must never mint cookies (an earlier draft keyed on `revokedAt` and let a
  logged-out token refresh for 10 s).
- Any failed refresh clears both cookies. Login deletes the user's expired rows;
  there is no cleanup job. An issued access JWT cannot be revoked before it
  expires (≤ 15 min).
- **Frontend:** `web/src/lib/api.ts`'s `apiFetch` retries a 401 once after a
  single shared in-flight `POST /api/auth/refresh` (not for login/signup/refresh
  paths); if refresh fails the original 401 surfaces, so callers' not-logged-in
  handling is unchanged.
- No automated tests were written for this flow (explicit decision, like
  Bookings, rate limiting and notifications); it was verified by hand with curl
  against the dev server.

Integration tests use Supertest's `request.agent(app)` (not plain
`request(app)`) wherever a cookie needs to persist across multiple
requests — plain `request(app)` doesn't retain cookies between calls.

CORS (`src/app.ts`) is locked to `env.FRONTEND_ORIGIN` with `credentials:
true`; it must be set to the real deployed frontend's origin in production
(`render.yaml` prompts for it, `sync: false`) or every credentialed
cross-origin request from the actual frontend will silently fail CORS —
the server starts fine either way, since the env var has a dev-only
default, so a missing/wrong value doesn't surface as a startup error. It
also sets `exposedHeaders: ["Retry-After"]` so the browser can read a 429's
wait time.

`docker compose up`'s full-stack `app` service runs with `NODE_ENV:
production` over plain `http://localhost:3000`, which means the
`Secure; SameSite=None` cookie attributes get issued over HTTP — most
browsers tolerate this for `localhost`, but Safari historically does not.

### Rate limiting

`src/middleware/rateLimit.ts` (`express-rate-limit`). Counters live in Redis when
`REDIS_URL` is set (`src/lib/redisRateLimitStore.ts`, keys `rl:<limiter name>:<ip|user>`,
so they're shared across instances and survive restarts/cold starts), otherwise in
the library's default in-memory store — so local dev and the test suite need no
Redis. Every limiter takes a unique `name` (its Redis key namespace). **Fail
open:** `passOnStoreError: true` plus `src/lib/redis.ts`'s `disableOfflineQueue`
mean a Redis outage makes the limiter throw instantly (~3ms) and the request
passes unlimited, instead of hanging or 5xx-ing — the API stays up, but login
brute-force protection is off until Redis returns (one throttled warning per
30s is logged). The store is hand-written (one Lua `INCR`+`PEXPIRE` script)
rather than the `rate-limit-redis` package, because that package loads its
scripts in `init()` and every request awaits that load: with Redis down at
boot, requests would hang or limiting would be disabled permanently.
`globalLimiter` is mounted in `src/app.ts` after `cors`: per-IP, defaults
300 requests / 15 min (`RATE_LIMIT_MAX`, `RATE_LIMIT_WINDOW_MS`), `/health` and
`/api-docs` exempt. There is a second **default, per user, for every
authenticated write** (anything but GET/HEAD/OPTIONS): `writeLimiter`, 20 per
minute, mounted once per router right after `requireAuth` (rides, bookings,
vehicles, admin, ride-payments) — so a route needs no limiter of its own and a new route is
covered automatically. (The auth router instead mounts it per route — `PATCH /me`
and both verify-phone routes — after `requireAuthAllowUnverified`.) Per-route overrides are built with `createLimiter({
windowMs, max, key })` and added to a route's middleware chain (`loginLimiter`,
`signupLimiter`, `refreshLimiter`, `otpLimiter` (10/min per user, on verify-phone
and its resend), `bookingLimiter`, `searchLimiter`, `uploadLimiter`, `paymentLimiter`
(10/min per user, only on `POST /api/ride-payments`, since each call opens a gateway order
at a paid third party)). A request
matching several is counted by each, so a route override can only *tighten* a
default; to make a route looser, exempt it in that default's `skip`
(`globalLimiter` or `writeLimiter`; `globalLimiter` already exempts `/health`, `/api-docs`
and `/api/payments/webhook`, because every delivery comes from the gateway's few IPs and
counting them could lock out real payment confirmations; the signature is that route's control). `key: "user"`
keys by JWT subject and only works on routes mounted after `requireAuth`.
`app.set("trust proxy", 1)` is required behind Render's proxy or every client
shares one IP bucket. The integration suite logs in far more than the login
limit allows, so `vitest.config.ts` sets `RATE_LIMIT_ENABLED=false` — it does
*not* rely on `NODE_ENV=test`, because `.env` sets `NODE_ENV=development` and
`env.ts`'s `dotenv.config({ override: true })` clobbers Vitest's value. 429s go through `TooManyRequestsError` and
`errorHandler`; `Retry-After` is set by the library. No automated tests were
written for this module (explicit decision, like Bookings).

### Email notifications (outbox → RabbitMQ → Nodemailer)

`src/modules/notifications/`. `bookSeat`, `cancelBooking` and `transitionRide`
call `notify.ts`, which writes `OutboxEvent` rows via `src/lib/outbox.ts`'s
`enqueueEmail` **inside the same transaction** as the change (same rule as
`writeAuditLog`) — an email is queued iff the change committed. One row = one
fully addressed email with its template variables snapshotted, so the consumer
needs no domain data. A relay (`relay.ts`) polls unpublished rows every 2s
(`FOR UPDATE SKIP LOCKED`, safe across instances) and publishes them to the
`notifications` exchange; the consumer (`consumer.ts`) renders
(`templates.ts`) and sends (`mailer.ts`). Delivery is at-least-once: the
consumer dedupes on `OutboxEvent.sentAt`. Failures: transient SMTP errors go
to `email.retry` (30s TTL, dead-letters back to `email.send`), max 5 attempts;
permanent ones (5xx reply, unknown template, bad payload) and exhausted
retries land in `email.dead`, which nothing consumes — inspect it in the
RabbitMQ UI. Connection loss is handled by amqplib's `recovery` option
(`broker.ts`); the web server boots and serves even if RabbitMQ is down, and
the outbox just accumulates.

- **Emails sent:** booking created (rider + driver), booking cancelled (the
  *other* party), ride cancelled / completed (every `CONFIRMED` rider). There
  is no "ride edited" email because `editRide` refuses rides with confirmed
  bookings. Name/phone appear only for the other party of a `CONFIRMED`
  booking; every email goes only to the user's own address.
- **Where the worker runs:** `RUN_WORKER_IN_PROCESS=true` (default) starts
  relay + consumer inside the web process — needed on Render's free plan
  (no free background worker). `docker-compose.yml` instead sets it `false`
  on `app` and runs `node dist/worker.js` (`src/worker.ts`) as a `worker`
  service. Same code either way.
- **Local dev:** `docker compose up -d db rabbitmq mailpit`; read sent mail at
  http://localhost:8025 (Mailpit keeps mail in memory only — restarting it
  clears the inbox), RabbitMQ UI at http://localhost:15672 (guest/guest).
  `vitest.config.ts` sets `NOTIFICATIONS_ENABLED=false` (and
  `RATE_LIMIT_ENABLED=false`) explicitly, so the integration suite never
  writes outbox rows or needs RabbitMQ.
- **Free production stack:** CloudAMQP "Little Lemur" for `AMQP_URL`, Brevo
  (300 emails/day) or Gmail + app password for `SMTP_*`. Render free
  instances sleep when idle; pending outbox rows go out when the app wakes.
- No automated tests were written for this module (explicit decision, like
  Bookings and rate limiting).
- Footgun: `tsx watch` (`npm run dev`) restarts the relay on every file save;
  harmless because unpublished rows are simply picked up again.
- The same events also create in-app notifications from the same `notify.ts`, independent
  of `NOTIFICATIONS_ENABLED`; see "In-app notifications (inbox + SSE)" below.

### In-app notifications (inbox + SSE)

Design: [spec](docs/superpowers/specs/2026-12-09-in-app-notifications-sse-design.md),
[plan](docs/superpowers/plans/2026-12-09-in-app-notifications-sse.md). The bell in the navbar:
a stored per-user inbox (the source of truth) plus a live push over Server-Sent Events. Same six
events as the emails (booking created -> rider `BOOKING_CONFIRMED` and driver `BOOKING_RECEIVED`,
`BOOKING_CANCELLED` to the *other* party, `RIDE_CANCELLED` / `RIDE_COMPLETED` to every `CONFIRMED`
rider, `VEHICLE_REVIEWED` to the vehicle's owner). Code is `src/modules/inbox/` (the email
pipeline stays in `src/modules/notifications/`).

- **The inbox row is written inside the change's transaction.** `notify.ts` is still the single
  place deciding who gets what: next to each email it calls `addNotification(tx, userId, {type,
  title, body, link})` (`inbox.service.ts`), so a notification exists iff the change committed
  (same rule as `writeAuditLog` and `enqueueEmail`). `title`/`body`/`link` are stored **rendered**
  (a snapshot, like `Booking.fromLabel`), so a later rename or template change never rewrites
  history; `link` is an in-app path (`/bookings/mine`, `/rides/mine`, `/vehicles/mine`). `type`
  lets the UI pick styling. Table `Notification`: `readAt` null = unread; its `readAt`/`createdAt`
  are deliberately `timestamptz` (the other tables use `timestamp(3)`). The list index
  `(userId, createdAt DESC, id DESC)` is in the schema; the **partial unread index**
  (`(userId) WHERE "readAt" IS NULL`) exists only in the migration, which Prisma cannot declare
  (same as the booking partial unique index) — don't "fix" the drift.
- **No phone numbers in generated text.** Titles/bodies carry names, the booking's own stretch
  labels and amounts only; contact details stay on the pages that already gate them. The one
  exception is the admin's rejection note on `VEHICLE_REVIEWED`, which is admin-authored free
  text copied as typed and is not covered by that guarantee.
- **REST** (`requireAuth`, router-level `writeLimiter`, everything scoped by the caller's id):
  `GET /api/notifications` (paginated, `{ items, total, page, pageSize }`, newest first, same
  schema as `GET /api/bookings/mine`), `GET /api/notifications/unread-count` -> `{ count }`,
  `POST /api/notifications/:id/read` (204, idempotent; **404** for a notification that isn't the
  caller's or doesn't exist, never revealing which; non-uuid id is 400 via the new
  `validateParams` in `middleware/validate.ts`), `POST /api/notifications/read-all`. Marking is
  one conditional `updateMany` scoped by `id`, `userId` and `readAt IS NULL`; when it updates
  nothing, a follow-up lookup scoped the same way (`id` + `userId`) decides between the
  idempotent 204 (already read) and the 404 (not the caller's / doesn't exist).
- **The stream: `GET /api/notifications/stream`** (`stream.ts`, behind `requireAuth`, so an
  unverified phone is a 403). Headers `text/event-stream`, `no-cache, no-transform`, `keep-alive`,
  `X-Accel-Buffering: no`, flushed at once; then `retry: 5000` and a `: connected` comment.
  Each notification is `event: notification`, `id: <notification id>`, `data: <item JSON>`.
  A `: ping` comment goes out every `SSE_HEARTBEAT_MS` (25 s) so Render's proxy doesn't drop an
  idle connection. **The server ends the stream when the JWT's `exp` passes**: `EventSource`
  can't refresh a cookie, so a stream outliving the access token would keep serving an expired
  session; the client reconnects. At most **5 streams per user** (`MAX_STREAMS_PER_USER` in
  `hub.ts`): a sixth evicts the oldest after sending `event: evicted`, so the client can tell
  eviction from a normal end (see below). **No server replay and no `Last-Event-ID` handling:**
  the inbox *is* the replay — the client refetches on every (re)open and on focus.
- **Live push happens only after commit.** `addNotification` hands the new item to a collector
  (`publishAfterCommit.ts`, `AsyncLocalStorage`, which survives `prisma.$transaction` callbacks),
  and the service entry point runs under `publishAfterCommit(work)`: if `work` resolves, the
  collected items are published; if it throws/rolls back, nothing is (publishing inside the
  transaction would announce a row a rollback then removes). The wrappers are `bookSeat`,
  `cancelBooking`, `transitionRide`, each per-ride transaction in `closeExpiredRides`, and
  `reviewVehicle`. **One outermost wrapper per service call:** a nested wrapper just runs its
  work inside the outer collector, so only the outermost publishes; don't call one wrapped
  service from another expecting separate publishes. Publishing is **not awaited** (a slow
  Redis can't delay the HTTP response), and a collector that has already finished ignores late
  `addNotification` calls (a fire-and-forget promise started inside `work`). A crash between
  commit and publish loses only the live push; the row is in the inbox.
- **Hub and Redis.** `hub.ts` is a module-level `Map<userId, Set<connection>>` (insertion order
  = oldest first); `deliver` sends to that user's connections only, and a connection whose
  `send` throws is dropped. `bus.ts` (`INBOX_CHANNEL = "inbox:notifications"`): with Redis
  ready, `publishNotification` only `PUBLISH`es `{ userId, item }`; every **web** process
  subscribes (`startInboxSubscriber`, a duplicate of the shared client, started in `server.ts`,
  never blocks boot) and delivers received messages locally, *including its own* — so there is
  exactly one delivery path and no double delivery. If Redis is absent/not ready or the PUBLISH
  fails, it delivers to local connections directly (fail-open like the limiter and search
  cache). Known limit: a **separate worker process without Redis** (docker-compose layout) can't
  push the auto-complete notification live — it is in the inbox and shows on the next fetch.
  The worker never subscribes. **Shutdown** (`server.ts`) unsubscribes and calls
  `closeAllConnections()` *before* `server.close`, since an open SSE response would otherwise
  keep `server.close` waiting. After `closeAllConnections()` the hub refuses new streams: one
  that arrives late (still in the middleware, or on a keep-alive socket) is closed at once and
  never registered (`reopenHub()` undoes this, for tests only). `streamHandler` also returns
  without writing if the client disconnected while the request was in the async middleware.
- **Frontend.** `NotificationBell` (in `Layout`, for any logged-in, phone-verified user, admins
  included) calls `useNotificationStream`; badge `9+` above 9, hidden at 0; the panel shows the
  latest 10, "Mark all read" and "See all" (`/notifications`, `NotificationsPage`, page in the
  URL via `useListParams`; its "Mark all read" shows when the unread count is above 0, like the
  bell's); clicking an item marks it read, invalidates the linked page's queries and navigates to
  its `link` only if it is an in-app path (`/…`, not `//…`). No toasts — the badge is the live
  signal. Every `notification` event bumps the badge, refetches the list and invalidates the
  queries of the page the type links to (`queryKeysToRefresh` in `web/src/lib/notifications.ts`:
  `["rides"]`, `["bookings"]`, `["vehicles"]` prefixes; never `currentUser` or search), so a
  driver sitting on My rides sees a new booking appear. `useNotificationStream` reconnect rules:
  on any `error` it closes the source itself (so the browser's own retry can't run), first calls
  `GET /api/notifications/unread-count` through `apiFetch` (which does the shared token refresh),
  then reopens after a backoff of 1 s doubling to 30 s, reset on a successful open. If that call
  fails with a **401** (refresh failed = logged out) the stream is **stopped** for good (until
  remount). **Any other failure** (network, 5xx) counts as a failed attempt and is retried with the
  same backoff; after **5 consecutive failed attempts** (a stream that never opened, e.g. 403
  unverified or 429, or a failed call; one attempt counts once) it waits for the tab to become
  visible or focused. After `event: evicted` it also waits for visible/focus — a user action, so
  six tabs can't evict each other in a loop. **A hidden tab closes its stream** (no timers, a
  pending reconnect is dropped) so a forgotten tab doesn't keep the free Render instance and Neon
  awake; it reopens when the tab becomes visible (one stream even if visible and focus both fire).
  Every open and every focus refetches the count (and the list if mounted).
- **Env.** `IN_APP_NOTIFICATIONS_ENABLED` (default `true`; a kill switch that makes
  `addNotification` a no-op, independent of `NOTIFICATIONS_ENABLED`) and `SSE_HEARTBEAT_MS`
  (default 25000).
- **Adding a new notification:** call `addNotification` from `notify.ts` **inside the
  transaction** that makes the change, and run the service entry point that owns that
  transaction under `publishAfterCommit`. Without the wrapper the row exists but only shows up
  on the next fetch; without being in the transaction it can outlive a rollback.
- **Deploy.** The migration (`20261209100000_add_notifications`) only adds a table, so it is
  safe with the old code still running; no ordering runbook. Old web builds against the new API
  just don't show a bell.
- **Known limits.** No retention job — the table grows (cleaning old read items is the
  follow-up); per-open-tab streams, so a user holds up to 5 connections; the separate-worker
  limit above.
- **Verification.** Integration tests: `inbox`, `inboxEvents` (six events, rollback writes
  nothing, no phone numbers), `inboxStream` (a real HTTP server via `app.listen(0)` since
  Supertest can't read an endless stream: headers, live delivery, heartbeat, expiry close,
  eviction); unit: `inboxHub`, `inboxBus`, `publishAfterCommit`; web: the hook, bell, page.
  `vitest.config.ts` doesn't touch `IN_APP_NOTIFICATIONS_ENABLED` (it stays on while
  `NOTIFICATIONS_ENABLED` is off for email), so the suite exercises the inbox.

### Search cache (Redis, generation-counter invalidation)

`GET /api/rides/search` is cached in Redis (`src/lib/searchCache.ts`, wired in
`rides.service.ts`'s `searchRides`). Cache keys are
`search:v2:<generation>:<sha256 of the exact query params>` (`v2` is the result-shape version, bumped when the cached shape changes so another version's entries are unreachable at once); the generation is the
integer at Redis key `search:gen`. Every write that can change a search result
— `createRide`, `editRide`, `cancelRide`, `completeRide`, `bookSeat`,
`cancelBooking` — runs through `invalidateSearchCacheAfter(...)` and `INCR`s the
generation **after its transaction commits** (never inside it), which makes every
cached entry unreachable at once. A counter instead of deleting keys is
deliberate: with deletion, a reader that fetched old data before the commit can
store it after the delete and leave a stale entry; here the reader reads the
generation *before* querying Postgres and stores under that generation's key, so
a late store lands on a key nobody reads again. Entries have a 60s TTL (reclaims
old generations; also bounds staleness if an `INCR` ever fails). It is optional
and fail-open like the rate limiter: no `REDIS_URL` or any Redis error → straight
to Postgres. It is a read cache only — `bookSeat`'s per-stretch check under the Ride row
lock still decides seat availability, so a stale entry can never cause an overbooking.

- **Adding a new write path** that touches `Ride.status`, `seatsAvailable`,
  stops, prices, time or any booking's seats/stretch (or inserts a ride) must call
  `invalidateSearchCacheAfter`/`invalidateSearchCache` (`settleCaptured` in
  `payments.service.ts`, which creates the ride when a platform fee is paid, calls
  `invalidateSearchCache` after its commit), or search will serve
  stale results for up to 60s. Bookings and ride writes done directly through
  Prisma (seed scripts, admin SQL) bypass it for the same reason. Vehicle writes
  don't change search results, so they don't call `invalidateSearchCache`.
- Tradeoff: one global generation means any booking/ride change invalidates
  every cached search. Fine at POC traffic; the scale path is a generation per
  region.
- Cached hits go through JSON, so `Date`/`Decimal` fields come back as strings —
  identical to what `res.json()` sends, which is the only consumer.

### Ride timing rules and the expiry job

Rules live in `src/lib/rideTime.ts` (IST is a fixed UTC+5:30, no DST, rides are
India-only) and are enforced in the service layer, returning 409:
- **Cancel** a ride (`transitionRide`) or a booking (`cancelBooking`, rider *and*
  driver) is blocked from 00:00 IST on the ride's departure date onward.
- **Complete** a ride is blocked until `departureTime` has passed.
- **Book** a seat (`bookSeat`) is blocked once the ride has departed.
- Side effect to know about: a driver who can't make it on the day has no way
  to cancel; a ride with confirmed riders is then auto-completed.

`rides.service.ts`'s `closeExpiredRides` (run every 5 min, and once at startup,
by `rides/rideExpiry.job.ts`) closes SCHEDULED rides that departed more than
`AUTO_COMPLETE_AFTER_HOURS` (default 12) ago: with confirmed bookings →
COMPLETED (riders get the completion email, audit reason `AUTO_COMPLETED`);
with none → CANCELLED (audit reason `EXPIRED_NO_BOOKINGS`, no email). Audit
actor is `"system"`. It takes each ride's row lock with `FOR UPDATE SKIP LOCKED`
and re-checks the conditions under it, so several instances (or a driver acting
at the same moment) can't double-process a ride; it's time-based, not a
per-ride timer, so it catches up after downtime. The job is started by
`src/background.ts` (shared with the notifications worker): inside the web
process when `RUN_WORKER_IN_PROCESS=true`, or by `worker.ts`.
- The frontend does not yet mirror these rules (buttons are not disabled
  before they're allowed) — the API just returns the 409 message.
- `tests/integration/rides.test.ts`'s "completes the driver's own scheduled
  ride" test predates the departure rule (its ride departs in 2027); it needs
  the ride's `departureTime` moved into the past to pass.

### Money and matching — two non-obvious data rules from the design spec

- **Money is always `Decimal`, never `Float`**, end-to-end: `estimatedCost` and every `prices[].price` are validated in `rides.schemas.ts` / `routePricing.ts` as regex-checked *strings* (`PRICE_FORMAT`, `/^\d+(\.\d{1,2})?$/`), not coerced to JS numbers, so they never pass through float arithmetic before reaching Prisma's `@db.Decimal(10, 2)` columns; a booking's `price` is `unitPrice.times(seats)` as a `Decimal`.
- **Matching is a real indexed query, not an in-memory filter.** `rides.service.ts`'s `searchRides` converts a search radius (km) into a lat/lng bounding box (`KM_PER_DEGREE_LAT = 111`, longitude delta scaled by `cos(latitude)`, built per radius by `boxAround`) and runs it against the **stops**: `RideStop` rows inside the pickup box (the `@@index([lat, lng])` on `RideStop`) whose ride is `SCHEDULED`, in the `departureTime` window and has some stop inside the drop box; see "Stopovers and per-seat pricing" for how a pair is then chosen. The design doc's §4 documents the PostGIS (`ST_DWithin` + GiST index) upgrade path for when bounding-box approximation stops being good enough; that migration is additive, not a redesign.
- **The server chooses the search radius; the client no longer sends one.** `findMatchingRides` tries `SEARCH_RADIUS_STEPS_KM` = 10, 25, 50, 100 km in order and stops at the first step that has at least `MIN_RESULTS_TO_STOP` (5) rides *after* the date, `seats`, circular and per-stretch seat filters (the box is a square, so a stretch only matches if its haversine pickup and drop distances, from `lib/fare.ts`'s `distanceKm`, are both `<=` the radius; the last step returns whatever it has, possibly nothing). Each step fetches at most `CANDIDATE_LIMIT` (300) candidate stops, soonest ride first; the final list is ranked by the matched stretch's pickup + drop distance, then `departureTime`, capped at `MAX_SEARCH_RESULTS` (100). Every ride in the response carries `pickupDistanceKm` and `dropDistanceKm` (1 decimal) — those of the matched stretch — computed in memory after the query, never selected or stored on `Ride`. `seats` (integer 1..8, default 1, else 400) is the number of seats the stretch must have free on every leg, and is part of the cache key; a stray `radiusKm` is silently ignored (the schema is non-strict), never a 400.
- The last-seat booking concurrency guarantee (design spec §5) is implemented, via the `Booking` model in `prisma/schema.prisma` — see "Bookings and the audit trail" below for how.
- **Rides are India-only.** On the frontend, Photon's `bbox` (India's rectangle, `web/src/lib/indiaBounds.ts`) plus a `countrycode === "IN"` check in `web/src/lib/photon.ts` keep suggestions in India; on the backend `createRideSchema` / `searchRidesQuerySchema` reject coordinates outside `src/lib/indiaBounds.ts`'s bounding box with a 400 on `originLat`/`destLat`. The box is a coarse approximation (it admits slivers of neighbouring countries); a polygon check is the upgrade path. `createRideSchema` is shared by `POST /api/ride-payments` (the real way to post a ride now, see "Driver platform fee (UPI)"), the direct `POST /api/rides` and `PATCH /api/rides/:id`, so neither paying for nor editing a ride can move it abroad.
- **The search date is optional.** `earliestDeparture`/`latestDeparture` are each optional on `GET /api/rides/search`; with neither, it is a route-only search over every upcoming ride. `findMatchingRides` always clamps the lower bound to "now" (a ride stays `SCHEDULED` for hours after leaving but can't be booked, so departed rides are never listed) and returns at most 100 rides (nearest first, see above). `SearchRidesPage.tsx` takes one optional calendar date and, when set, expands it into the full local day (`${date}T00:00:00` → `${date}T23:59:59.999`); empty means it sends no date params. The cache key uses `""` for a missing bound, so route-only and dated searches never share an entry.
- **Origin/destination are picked by name, not typed as raw lat/lng.** `web/src/components/LocationPicker.tsx` is a debounced (~400ms, min 3 characters) autocomplete against Photon (`photon.komoot.io`, komoot's OpenStreetMap geocoder — no API key, no signup, free, CORS `*`; replaced Nominatim, which isn't meant for search-as-you-type), called directly from the browser through `web/src/lib/photon.ts`. Labels are short ("Name, City, State"). Selecting a result fills the same lat/lng/label values the form always submitted; nothing on the backend changed. Chosen over Google Maps Places specifically because Google requires a billing account (credit card) to enable any Maps Platform API, which is unnecessary friction for this POC. The dropdown has explicit states (`Searching…`, `No places found`, `Couldn't reach the map service. Try again.`), superseded requests are aborted, typing clears the picked coordinates, and it is a keyboard-operable combobox (Arrow Up/Down, Enter selects only a highlighted option so Enter still submits the form otherwise, Escape and focus loss close the list). Two **opt-in props**, both on only for the search page: `showCurrentLocation` adds a "Use my location" button inside the field (browser geolocation; the picker owns it, the page has no geolocation code), and `showRecent` shows the last five picked places (`web/src/lib/recentPlaces.ts`, `localStorage` key `recentPlaces`, every access in try/catch, per-browser only) when the focused field is empty. PostRidePage uses the plain picker (neither opt-in prop); the edit-ride form (`EditRideForm.tsx`) does not use `LocationPicker` at all and still takes raw lat/lng text inputs.
- **Search page layout** (`web/src/pages/SearchRidesPage.tsx`): one stacked card — "Leaving from" (current location + recents), "Going to" (recents), one row with the optional date and a Seats stepper (− / number / +, clamped 1..8, default 1, sent as `seats`), then a full-width Search button. There is no radius field (the server picks it). Results show "N rides · nearest first" and, per card, "{fromStop} → {toStop} · ₹{unitPrice} per seat · N seats left" (the matched stretch and its `seatsFree`, never the ride's whole-trip `seatsAvailable`), a muted "via …" line listing only the ride's stops between the matched ones, "Departs {origin} at {time}", and "X km from your pickup · Y km from your drop" when both distance fields are numbers. The Book button reads "Book {seats} seat(s) · ₹{unitPrice x seats}" from the Seats stepper and POSTs `{ seats, fromStopId, toStopId, expectedPrice: unitPrice }`; the total on the button is display arithmetic only (the server computes the real one), and any booking error (including a 409) is shown as returned and refetches the results. `web/src/lib/fare.ts`'s `formatPrice` shows whole rupees without decimals and paise with two ("₹760", "₹380.50"). My bookings, the driver's rider list and the admin ride-bookings panel show stretch, seats and price; My rides shows each ride's stop list ("A → B → C").

### Stopovers and per-seat pricing

Design: [spec](docs/superpowers/specs/2026-12-08-stopovers-per-seat-pricing-design.md),
[plan](docs/superpowers/plans/2026-12-08-stopovers-per-seat-pricing.md). Replaces the old
model (one total fare, split evenly among confirmed riders and re-split on every join or
cancel, with a "your share may change" email). Now a rider sees the exact price up front
and it never changes.

- **Data.** A ride's route is `RideStop` rows (`position` 0 = origin, highest = destination,
  anything between a stopover; `@@unique([rideId, position])`, `@@index([lat, lng])`) and its
  price grid is `RidePrice` rows (`rideId, fromPosition, toPosition, price`, **per seat**, one
  row for every ordered pair i < j). 0-3 stopovers, so 2-5 stops and 1-10 prices. `Ride`
  keeps `originLat/Lng/Label`, `destLat/Lng/Label` and `estimatedCost` as **denormalised
  copies** of stop 0, the last stop and the (0, last) price, for the lists, admin and the
  coarse search filter; they are written together with the stop rows (`createRide`,
  `editRide`, `replaceRoute` in `rides/rideRoute.ts`) and must stay in step. `estimatedCost`
  is the full-trip **per-seat** price, no longer a total. Stops have **no per-stop times**:
  only `Ride.departureTime` (the origin's) exists. A `Booking` stores `seats`,
  `fromPosition`/`toPosition`, `fromLabel`/`toLabel` snapshots, `unitPrice` and `price`
  (`unitPrice` x `seats`); it deliberately does not point at a stop row.
- **Posting and editing.** The ride body (`createRideSchema`, shared by `POST /api/ride-payments`,
  `POST /api/rides` and `PATCH /api/rides/:id`) still takes origin/destination fields, plus optional `stopovers`
  (`[{label, lat, lng}]`, at most 3, driving order, India only, consecutive stops must
  differ) and `prices` (`[{fromPosition, toPosition, price}]`, a string price per pair,
  required exactly when there are stopovers). Without stopovers and without `prices` the
  body is the old one: `estimatedCost` is the single 0 -> 1 price. **While `REQUIRE_PLATFORM_FEE`
  is on (the default) `POST /api/rides` itself answers 402 `PaymentRequiredError`**: a ride is
  created only by the settlement of a paid `RidePayment`, through `createRideWithin`; the body
  is validated by the same schema when the payment is started, not when the ride is created. With stopovers
  `estimatedCost` is optional and, if sent, must equal the 0 -> last price (else 400); the
  server stores that price. `checkPrices` (`src/lib/routePricing.ts`, pure, unit-tested)
  rejects a grid that is incomplete, has a duplicate or out-of-range pair, has a pair
  outside the fare band, or is not monotonic (a trip never costs less than a trip it
  contains), and its messages name the pair by stop labels. Ride responses and
  `GET /api/rides/mine` carry `stops` and `prices` (`routeInclude`). Stop ids are **never
  reused**: an edit deletes and recreates the stops, so a stale id from an earlier search
  is a 409 at booking. `editRide` still refuses a ride with confirmed bookings, so a
  booked ride's route and prices never change under its bookings.
- **`Ride.seatsAvailable` is a derived display value**, not a counter: free seats on the
  *fullest leg* of the CONFIRMED bookings (`freeSeatsOnFullestLeg`). `bookSeat` and
  `cancelBooking` recompute it from scratch; `editRide` resets it to `totalSeats` (no
  confirmed booking exists then); a driver cancelling the ride leaves it as it was, as
  before. It is **never consulted to decide availability** — search and booking both use
  the per-leg sums in `src/modules/bookings/occupancy.ts` (`legOccupancy`: leg k runs stop k
  -> k+1, a booking from f to t occupies legs f..t-1 and counts its `seats`;
  `freeSeatsOnStretch`: total minus the fullest leg of the stretch). A seat freed by
  someone who gets off at stop 1 can be sold again 1 -> 2.
- **Search matches stops.** `GET /api/rides/search` finds a ride when the rider's pickup is
  within the radius of one of its stops and the drop is within the radius of a *later*
  stop that has a price and `seats` free on every leg between them (`matchStretch` in
  `rides.service.ts`, which keeps the pair with the smallest pickup + drop distance). Each
  result is the ride's columns plus `stops`, `fromStop`, `toStop` (`{id, position, label,
  lat, lng}`), `unitPrice` (string) and `seatsFree` for that stretch, with
  `pickupDistanceKm`/`dropDistanceKm` of the matched stops. The price grid, bookings,
  driver and vehicle are never in a search result (so never in the Redis cache).
- **Booking request:** `POST /api/rides/:id/bookings`, body optional and every field
  optional: `seats` (integer 1-8, default 1), `fromStopId` + `toStopId` (a pair of ids
  from the ride's `stops`, sent together or not at all; neither means the whole trip,
  first to last stop) and `expectedPrice` (the per-seat price the rider saw; **never used
  as the price**, only compared to the server's). The booking's price is always the
  ride's own `RidePrice` for the stretch x seats, fixed at creation and never
  recalculated. **400** = malformed request (seats not an integer 1-8, only one stop id,
  a bad uuid or price format, pickup not before drop); **404** = no such ride; **409** =
  anything that depends on the ride's current state: a stop id that isn't (or is no
  longer) on this ride, no price for the stretch, `expectedPrice` differs from the current
  price ("Search again"), not enough seats free on some leg, the rider already has a
  CONFIRMED booking on this ride (the partial unique index stays: one per rider per
  ride), the ride isn't `SCHEDULED`, or it has departed.
- **Read shapes.** `GET /api/bookings/mine` items: `id, rideId, status, seats, unitPrice,
  price, fromLabel, toLabel, createdAt`, `ride` (`originLabel`, `destLabel`,
  `departureTime`, `status` of the whole ride), `driverContact`, `vehicle` (both
  CONFIRMED-only). The driver's `GET /api/rides/:id/bookings` and the admin
  `GET /api/admin/rides/:id/bookings` rows carry the same stretch/seats/price fields
  (`costShare` no longer exists anywhere in the API) plus the contact rules described
  below.
- **Emails.** Booking created tells the rider "Your booking: N seats, total ₹X" and the
  driver "<rider> booked N seats (total ₹X) on <stretch>. Seats still available on that
  stretch: K" (`seatsLeft` = free seats on the booked stretch after it). Every booking
  email (created, cancelled, ride cancelled, ride completed) names the booking's **own
  stretch** (`fromLabel` to `toLabel`), not the ride's whole route. The "your share may
  change" line and its logic are gone.
- **Migration.** `20261208120000_add_ride_stops_and_prices` is hand-edited so old data
  survives: every existing ride gets stops 0/1 from its origin/destination and one
  `RidePrice` 0 -> 1 equal to its old `estimatedCost` — i.e. an old ride's total fare is
  **reinterpreted as the per-seat price** (a ride that was 1200 for the car is now 1200
  a seat); `Booking.costShare` was renamed to `price` and copied to `unitPrice`, so
  existing bookings keep the share they had, with `seats = 1` and positions 0/1.
- **Deploying this change.** The Dockerfile runs `prisma migrate deploy` when the new
  container starts while the old instance may still be serving, and old code's `createRide`
  inserts rides with no `RideStop`/`RidePrice` rows. Such a ride never appears in search, and
  booking it is a 409 "This ride has no bookable route" until it is edited. Steps:
  1. Take a Neon branch/snapshot first. Prisma has no down migration, so this is the
     rollback story.
  2. Deploy the API at a quiet time, **before** the web (the new web needs the new API shape;
     the old web against the new API is the shorter-lived mismatch).
  3. After cutover, run this repair SQL once (idempotent; running it again inserts nothing),
     then there is nothing to redeploy. It mirrors the migration's backfill, restricted to
     rides that still have no rows:

     ```sql
     BEGIN;
     INSERT INTO "RideStop" ("id", "rideId", "position", "label", "lat", "lng")
     SELECT gen_random_uuid()::text, r."id", 0, r."originLabel", r."originLat", r."originLng"
     FROM "Ride" r
     WHERE NOT EXISTS (SELECT 1 FROM "RideStop" s WHERE s."rideId" = r."id")
     UNION ALL
     SELECT gen_random_uuid()::text, r."id", 1, r."destLabel", r."destLat", r."destLng"
     FROM "Ride" r
     WHERE NOT EXISTS (SELECT 1 FROM "RideStop" s WHERE s."rideId" = r."id");

     INSERT INTO "RidePrice" ("rideId", "fromPosition", "toPosition", "price")
     SELECT r."id", 0, 1, r."estimatedCost"
     FROM "Ride" r
     WHERE NOT EXISTS (SELECT 1 FROM "RidePrice" p WHERE p."rideId" = r."id");
     COMMIT;
     ```

     Both `NOT EXISTS` checks read one snapshot, so a repaired ride gets position 0 *and* 1
     in the same statement; rides that already have stops or prices (every ride created by
     the new code, including stopover rides) are untouched.
  4. In-flight emails: `BOOKING_CONFIRMED` / `BOOKING_RECEIVED` outbox rows queued or
     retrying at deploy time carry the old variables (`costShare`, `seatsAvailable`, no
     `seats`). The renderers in `templates.ts` tolerate that shape (seats default 1,
     `price ?? costShare`, `seatsLeft ?? seatsAvailable`, sentence omitted if neither), so
     nothing needs draining. Likewise the search cache key is namespaced `search:v2:` so
     entries the old code cached are unreachable from the first request.
- **Tests.** Unit: `routePricing`, `occupancy`, `templates`; integration: `stops`,
  `bookings`, `admin`. The seed has no automated test (checked by hand with SQL).
- **Seed.** Every seeded ride writes its `RideStop` and `RidePrice` rows (a ride without
  `stopovers` gets stops 0/1 and one price, its `cost`); two Dara rides Ahmedabad ->
  Vadodara -> Surat -> Mumbai carry full six-pair grids, one with a partial-stretch
  booking and one with a 2-seat booking. `simulateRide` derives `seatsAvailable` from
  `legOccupancy` over the CONFIRMED bookings, writes `price = unitPrice x seats` and
  checks every grid with `checkPrices` (and that `cost` equals the origin -> destination
  price) so it fails loudly instead of writing data the API would refuse.

### Bookings and the audit trail

`src/modules/bookings/`'s `bookSeat` and `cancelBooking`, and
`rides.service.ts`'s `transitionRide`, `editRide` and `closeExpiredRides`, are the places
in this codebase where a genuine race condition is possible. They serialise on the
**Ride row**, in two ways. `bookSeat` and `cancelBooking` take it explicitly:
`SELECT "id" FROM "Ride" WHERE "id" = ? FOR UPDATE` (`cancelBooking` finds the ride
through the booking, `FOR UPDATE OF r`), then read what they need under it. `bookSeat`
cannot be a single conditional `UPDATE` any more, because availability is no longer one
counter: it sums the `seats` of the CONFIRMED bookings overlapping each leg of the
requested stretch and refuses if any leg lacks room, and that read is only safe while
no other booking or cancellation of the same ride can interleave — hence the lock
(READ COMMITTED: every statement after the lock sees what the previous holder
committed). Two requests for the last seat of a stretch therefore resolve to exactly
one winner. `transitionRide` and `editRide` (and the expiry job, with
`FOR UPDATE SKIP LOCKED`) still use the original pattern: a conditional `updateMany`
that re-checks a precondition under the same row lock that performs the write, rather
than trusting an earlier unlocked read. `editRide` uses it (preconditioned on `status =
'SCHEDULED'`) to take the Ride row lock *before* checking for `CONFIRMED` bookings — a
confirmed booking found after that check throws, which rolls back the whole transaction
including the tentative field update, so a concurrent `bookSeat` can't slip a new
booking in between the check and the write. All the functions that touch both a `Ride`
and its `Booking`s take their locks in the same order — `Ride` first, then `Booking`
(and `Vehicle` after `Ride`) — to avoid a cross-transaction deadlock from opposite lock
ordering. See
[2026-10-09-booking-module-design.md](docs/superpowers/specs/2026-10-09-booking-module-design.md)
§5 for the alternatives considered for the original single-counter version, and the
stopovers spec's "Seat tracking" decision for why it moved to an explicit lock.

A booking's `price` is fixed when it is created and is never recomputed: nothing is
re-split when someone else joins or cancels (there is no `recalculateShares` and no
`COST_RECALCULATED` audit action any more). Driver/rider contact info (`name`, `phone`) is returned
only alongside a `CONFIRMED` booking, only from `GET /api/bookings/mine` and
`GET /api/rides/:id/bookings` — `GET /api/rides/search` never selects
contact fields at all, so "excluded during search" is enforced at the query,
not by filtering a response afterward.
One deliberate exception: `GET /api/rides/:id/bookings` (driver only) also
returns `riderName` and `cancelledAt` for *cancelled* bookings, so the driver can
see who cancelled and when — e.g. the same rider who then booked again — instead
of an anonymous row. The phone (`riderContact`) is still CONFIRMED-only.

`GET /api/rides/mine` (driver) and `GET /api/bookings/mine` (rider) are
server-side paginated: `page` and `pageSize` (default 20, max 50, anything else is
a 400), returning the same `{ items, total, page, pageSize }` envelope as the admin
lists, newest first with an `id` tiebreak. The schema and `Paged<T>` live in
`src/lib/pagination.ts` (admin keeps its own larger limits). `MyRidesPage` and
`MyBookingsPage` reuse `useListParams`/`useClampPage`/`Pagination`, so the page lives
in the URL.

Every state-changing operation (ride created/cancelled/completed, booking
created/cancelled) writes one `AuditLog` row
(`src/lib/auditLog.ts`'s `writeAuditLog`) inside the same transaction as the
change itself — never as a separate, unguarded write that could drift out of
sync with what actually happened.

### Driver platform fee (UPI)

Design: [spec](docs/superpowers/specs/2026-12-15-driver-platform-fee-design.md). Code is
`src/modules/payments/` (same four-file layout, plus `payments.webhook.ts` and
`paymentSweep.job.ts`), `src/lib/payments.ts` (gateway), `src/lib/platformFee.ts`,
`src/lib/periodicJob.ts`; frontend `web/src/lib/payments.ts` and `PostRidePage.tsx`.

- **Money model.** Riders pay drivers directly, outside the app (cash or the driver's own
  UPI); the app never touches that money. The only money through the gateway is the
  **driver's platform fee, paid before the ride exists**. Pay first, create after: the driver
  submits the ride form, `POST /api/ride-payments` validates it exactly as ride creation
  would (same `createRideSchema`, own `APPROVED` vehicle) and stores the parsed body as the
  row's `payload`; the ride is created only when the payment is confirmed. So no unpaid or
  half-made ride ever exists, and no `RideStatus` value had to be added. The fee is
  **non-refundable once the ride exists** (driver cancels, completes, auto-expires: nothing
  comes back); a refund happens only for a payment whose ride could *not* be created.
- **Fee.** `platformFee(seats, ratePerSeat)` = `seats x PLATFORM_FEE_PER_SEAT` as `Decimal`
  (2 dp; the rate is the env *string*, never a float), `seats` = the vehicle's
  `seatCapacity` (with no vehicle, only while `REQUIRE_APPROVED_VEHICLE` is off, the
  request's `totalSeats`). `toPaise` converts to integer paise at the gateway edge only
  (Decimal arithmetic). The amount is **never taken from the client**; the rate and the
  amount are snapshotted on the row (`ratePerSeat`, `amount`, `seats`), so changing the env
  later rewrites no history. Fee depends on seats, not fare, so editing a ride's price or
  route never changes it (and a ride can't switch vehicle, see the edit rule in "Vehicles and admin verification" above).
- **`RidePayment`** (one row per gateway order; `gatewayOrderId` unique, `gatewayPaymentId`
  unique nullable, `rideId` unique nullable FK to `Ride` with `SetNull`, `vehicleId` a plain
  column with no FK so a deleted vehicle never blocks or erases a money record, `payload`
  nullable Json: null only for backfilled/seeded mock rows). Status (`RidePaymentStatus`):
  `CREATED -> RIDE_CREATED`; or `CREATED -> REFUND_PENDING -> REFUNDED` (ride could not be
  created, or the paid amount/currency differed); or `CREATED -> EXPIRED` (abandoned for 24
  h; an `EXPIRED` row that is paid later **still settles**, `markForRefund` accepts it too).
  `RIDE_CREATED`, `REFUND_PENDING` and `REFUNDED` are terminal for settlement (the
  `SETTLED` set). Four transitions write an `AuditLog` row in the same transaction
  (`RidePayment` entity: `CREATED` and `PAID` with the driver's id as actor, even when the
  webhook triggers `PAID`; `REFUND_REQUESTED` and `REFUNDED` with actor `"system"`).
  `CREATED -> EXPIRED` is **not** audited: `sweepPayments` uses a bare `updateMany`.
- **Endpoints** (`/api/ride-payments`, router-level `requireAuth` + `writeLimiter` +
  `requireRole("DRIVER")`; every read/verify is scoped by `driverId`, so someone else's
  payment is a 404, never revealing whether it exists): `GET /fee?vehicleId=` (quote
  `{ seats, ratePerSeat, amount }`, for the form), `POST /` (also behind `paymentLimiter`;
  returns the `PaymentView` with a `checkout` block: `driver`, `orderId`, `keyId`,
  `amountPaise`, `currency`), `GET /:id` (status, polled by the form while a UPI collect
  request is pending), `POST /:id/verify` (body `{ gatewayPaymentId, signature }`, strict),
  `POST /:id/dev-pay` (below). Plus the unauthenticated `POST /api/payments/webhook`.
  `checkout` is non-null only while the row is `CREATED`/`EXPIRED`.
- **The webhook is the source of truth; `verify` is a faster path to the same result.**
  `verifyPayment` trusts only a valid `HMAC-SHA256(orderId|paymentId)` with the key secret
  over the row's *own* order id, and uses the row's amount (`checkAmount: false`: the
  signature already binds the order). The webhook (`payment.captured` only; other signed
  events are ignored, a signed event with an unusable payment entity is ignored with a warn)
  checks the captured amount and currency against the row. **Mounting order in `src/app.ts`
  matters:** the webhook route is registered after `globalLimiter`/`cookieParser` but
  **before `express.json()`** with `express.raw({ type: "*/*", limit: "100kb" })`, because the
  signature (`X-Razorpay-Signature`, HMAC over the exact raw bytes, `timingSafeEqual`) cannot
  be checked on re-serialised JSON; being before `requireCsrfHeader` (the handler ends the
  request) is what exempts it from the CSRF header the gateway cannot send; and
  `globalLimiter`'s `skip` exempts `/api/payments/webhook` (see "Rate limiting"). It answers
  200 for handled, ignored and unknown-order events, 400 for a bad/missing signature, and
  **any other failure as 5xx so the gateway redelivers** (safe: settlement is idempotent).
- **Settlement: `settleCaptured` in `payments.service.ts`, called by both paths, in two
  transactions on purpose.** Transaction A (`lockPayment` = `SELECT ... FOR UPDATE` on the
  `RidePayment` row, fresh read under it, already-`SETTLED` -> return unchanged; amount check;
  `createRideWithin(tx, ...)` from `rides.service.ts`; mark `RIDE_CREATED` with `rideId`,
  `gatewayPaymentId`, `paidAt`; audit `PAID`) creates the ride and marks it paid **together**.
  `createRideWithin` is the body of `createRide` factored out to run in the caller's
  transaction, and **re-validates everything at settlement time** (vehicle still the
  caller's and `APPROVED` (changing a vehicle's capacity resets it to `PENDING`, so a capacity
  change after paying is caught here), the paid seats still equal to the capacity
  (`settleCaptured` passes `totalSeats: current.seats` into `createRideWithin`, so
  `assertVehicleCanServeRide` throws a `ValidationError` -> refund even if an admin has
  re-approved the vehicle with the new capacity; without this pin the ride would take the
  vehicle's *current* capacity),
  departure still in the future via `rideInputFrom`; the stored payload is *not* re-run through `createRideSchema`,
  which would re-apply its transforms to already-transformed output). If it fails for a
  business reason, A **rolls back** and transaction B (`markForRefund`) re-locks the row,
  re-checks it is still `CREATED`/`EXPIRED` (a concurrent call may have settled it) and sets
  `REFUND_PENDING` + `failureReason` + audit `REFUND_REQUESTED`. Why two: in Postgres an error
  inside a transaction aborts it, so nothing more can be written in A; and a rolled-back ride
  creation must **not** take the status change with it (the money was taken, the row must say
  so). **Only `AppError`/`ZodError` count as a business failure.** Anything else (DB down,
  a bug) is rethrown untouched, the row stays `CREATED`, `verify` returns 500 and the webhook
  gets a 5xx and is redelivered; turning such an error into a refund would refund a payment
  that could have been settled on retry. After a commit with a ride, `invalidateSearchCache()`
  runs (the search-cache rule for any ride insert); the refund call happens after the
  commits, never inside a transaction.
- **Lock order is `RidePayment` -> `Ride` -> `Vehicle`** (it extends the Ride -> Booking and
  Ride -> Vehicle orders): settlement locks the payment, then `createRideWithin` locks the
  vehicle before inserting the new ride. Nothing locks a payment while holding a ride.
  **Idempotency:** a webhook retry, or `verify` racing the webhook, is serialised by the
  payment row lock; the second caller sees `SETTLED` and returns the same view. One payment
  makes exactly one ride (`rideId` is unique too).
- **Refunds** (`issueRefund`): only a `REFUND_PENDING` row with a `gatewayPaymentId`, in
  full (`toPaise(row.amount)`), `idempotencyKey` = the row id, gateway call outside any
  transaction, then a locked write of `REFUNDED` + `gatewayRefundId` (if a concurrent call
  already wrote it, nothing happens). A gateway failure leaves `REFUND_PENDING` (logged); the
  response to the driver still says the ride wasn't posted and is being refunded. **Never
  after a ride exists:** nothing in the code refunds a `RIDE_CREATED` row.
- **Sweep job** (`paymentSweep.job.ts`, built on the new generic `lib/periodicJob.ts`
  `startPeriodicJob`: one run at once, then every 5 minutes; failures logged, the loop
  continues; stop waits for an in-flight run; started/stopped by `src/background.ts` next to
  the ride expiry job, so in the web process or `worker.ts`; Postgres-only, independent of the
  broker). `sweepPayments`: `CREATED` rows older than 24 h -> `EXPIRED` (cosmetic, a late
  payment still settles); `REFUND_PENDING` rows not updated for 60 s (younger ones may still
  be in the hands of the request that made them) get `issueRefund` again.
- **Gateway layer** (`src/lib/payments.ts`, shaped like `sms.ts`). `PaymentGateway`:
  `createOrder`, `verifyCheckoutSignature`, `parseWebhook`, `refund`, `publicKeyId`.
  `PAYMENT_DRIVER=console|razorpay` (default `console`). `razorpay` is plain `fetch` with
  basic auth (no SDK), 10 s timeout, needs `RAZORPAY_KEY_ID`/`RAZORPAY_KEY_SECRET`/
  `RAZORPAY_WEBHOOK_SECRET` and `env.ts` refuses to boot without them (the webhook secret
  should differ from the key secret). A gateway failure becomes a 502 `PaymentGatewayError`, cause
  logged only. `console` keeps nothing (made-up `order_dev_...`/`rfnd_dev_...` ids) and signs
  with public constants `CONSOLE_KEY_ID`/`CONSOLE_KEY_SECRET`/`CONSOLE_WEBHOOK_SECRET`, so
  the integration tests and the dev form need no account; `server.ts` warns if it is used with
  `NODE_ENV=production`. **`POST /api/ride-payments/:id/dev-pay`** signs the console checkout
  server-side (`devPay`) and runs the ordinary `verifyPayment` path, so signature check and
  settlement are the real ones; `devPayOnly` makes it a 404 unless the driver is `console`
  **and** `NODE_ENV` is not `production`. The form shows its "Simulate payment (dev)" button
  only for a console-driver checkout.
- **Env vars and flags.** `REQUIRE_PLATFORM_FEE` (default on; the same pattern as
  `REQUIRE_APPROVED_VEHICLE`: only `vitest.config.ts` sets it `false`, `server.ts` warns at boot
  if off; **never off in production**). `PLATFORM_FEE_PER_SEAT` (rupees, decimal string with at
  most 2 decimals, > 0, default `"10"`, a placeholder: **the real rate is the owner's to set**,
  `render.yaml` prompts for it with `sync: false`). `PAYMENT_DRIVER`, `RAZORPAY_KEY_ID`,
  `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` (`.env.example` and `render.yaml`, where the
  driver is `razorpay`). `refuseWhenFeeRequired` (exported from `payments.routes.ts`, mounted on
  `POST /api/rides` after `requireRole("DRIVER")` and before `validateBody`) throws 402
  `PaymentRequiredError` while the flag is on, so no route creates a ride without payment;
  cancel, complete, bookings and `PATCH` edit are unchanged. The one change to edit is the
  vehicle rule (409 for a different vehicle, "Vehicles and admin verification"). Since the
  suite runs with `REQUIRE_PLATFORM_FEE=false`, existing ride tests still post directly;
  `paymentsHttp.test.ts` flips `env.REQUIRE_PLATFORM_FEE` in-process to test the 402.
- **Frontend.** `PostRidePage` shows the fee for the chosen vehicle (`PlatformFeeNotice`, from
  `fetchFeeQuote`: display only) and the button "Pay ... and post ride". Submit: `createRidePayment(body)`, then
  `openCheckout` (loads `checkout.razorpay.com` on demand; on success calls
  `verifyRidePayment`) or, for a console checkout, waits for the dev button. The result
  decides what the driver sees: `RIDE_CREATED` -> My rides; `REFUND_PENDING`/`REFUNDED` -> a
  notice with the failure reason and "being refunded"; `EXPIRED` -> try again; still `CREATED`
  -> polls `GET /:id` every 3 s for up to 2 minutes ("Waiting for your UPI approval"). If the
  driver closes Checkout the form stays filled and the **same payment is reused** while the
  body is identical and the row is `CREATED`. **Double-submit guard:** `inFlight` is a `useRef`
  twin of the `busy` state (`disabled` only applies after a re-render, so a fast second submit
  would create a second payment); it is taken at submit and held *while Checkout is open*
  (released only by `onDismiss`, or at the end of `settle` after a paid result), which is the
  fix in the last frontend commit. `EditRideForm` shows the ride's vehicle read-only.
- **Existing data.** Nothing had been released when this landed, and all existing rides were
  mock data (owner's statement), so there is no deploy runbook. The migration
  `20261215100000_add_ride_payments` backfills one mock `RIDE_CREATED` row for **every
  existing ride of every status** (`gatewayOrderId` `mock_<rideId>`, no gateway payment id,
  `payload` null, 10.00/seat as at the time of writing, `paidAt` = the ride's `createdAt`, the
  vehicle from the `RideVehicle` snapshot). `prisma/seed.ts` does the same for each seeded
  ride and deletes the demo drivers' payment rows *before* their rides (`rideId` is `SetNull`,
  deleting rides first would orphan the rows). Rides made with the flag off (the test suite)
  have no payment row; nothing depends on one existing.
- **Going live checklist (not done; owner's).** (1) A verified Razorpay business account (KYC);
  test mode works without one. (2) Register the webhook in the Razorpay dashboard:
  `https://<api-host>/api/payments/webhook`, for payment events (the code acts on
  `payment.captured`), with the secret you put in `RAZORPAY_WEBHOOK_SECRET`. (3) Keep
  **auto-capture** on in the account (Account & Settings > Payments Capture): the design relies
  on `payment.captured`, and orders are created with no capture flag. (4) Set
  `PLATFORM_FEE_PER_SEAT` to the real rate. (5) **GST / tax treatment of the fee, and whether
  a carpooling platform may charge it under the applicable law, are unchecked: someone
  qualified must confirm before real money flows. This is NOT done.** (6) The Razorpay refund
  behaviour in `src/lib/payments.ts` is **unverified against a live account**: the
  `X-Refund-Idempotency` header, and the "already refunded" check, which matches Razorpay's
  400 description text containing "fully refunded" (their docs give no error code), then lists
  `/payments/:id/refunds` for the existing refund id. Try a refund in test mode first.
- **Known limits.** (1) A second *distinct* gateway payment captured on an order that is
  already settled (e.g. a UPI collect pending past the form's 2-minute poll, then the driver
  pays again on the reused order) is **not refunded**: `settleCaptured`'s `SETTLED` branch
  returns the settled view unchanged but, when the row's `gatewayPaymentId` differs from the
  captured one, logs at error level ("needs a manual refund": `ridePaymentId`, `orderId`,
  `gatewayPaymentId`, `duplicatePaymentId`, `amountPaise`, `status`), so someone must refund it
  by hand in the gateway dashboard. Re-delivery of the *same* payment id logs nothing. Whether
  to auto-refund it still needs an owner decision.
  (2) An amount-mismatch refund uses the **row's** amount, not the captured amount. (3) A
  refund that permanently fails is retried every 5 minutes forever, with only an error log.
  (4) No admin payments screen (payments are visible in the database and the audit log). (5)
  Trying it end to end against Razorpay needs an account in test mode; locally use the console
  driver. (6) Deferred, deliberately: a driver subscription (needs recurring UPI mandates,
  renewals and a lapsed state), rider coupons, a wallet, and a percentage-of-fare fee (it has
  an edit-the-price-after-paying loophole and is ambiguous with stopovers). The fee is per
  seat of the approved vehicle, which cannot be gamed by editing the price or route.
  (7) The webhook is mounted before `pinoHttp`, so gateway deliveries are not request-logged
  (settlement errors still are). (8) `createPayment` calls the gateway before inserting the
  row, so a failed insert leaves an orphan, unpaid gateway order (harmless: nobody pays it).
- **Tests** (strict TDD, no exemption): unit `platformFee`, `payments` (gateway drivers,
  signatures), `periodicJob`, `prismaClient`; integration `payments`, `paymentsHttp` (402,
  ownership 404s, webhook signature, console `dev-pay`), `paymentSweep`,
  `rideEditVehicle`, with shared helpers in `tests/integration/paymentFixtures.ts`; web:
  `PostRidePage.test.tsx`, `PlatformFeeNotice.test.tsx`. `resetDb()` deletes `RidePayment` before users.

### Testing

- **Running the integration suite empties the dev database** (`resetDb()` wipes every
  user/ride/booking in the same `ride_sharing` DB `npm run dev` uses). Re-seed with
  `npm run db:seed` afterwards.
- **`resetDb()` refuses non-local databases.** It calls `assertLocalDatabase(env.DATABASE_URL)`
  (`src/lib/dbTarget.ts`, host must be `localhost`/`127.0.0.1`/`[::1]`) before deleting anything,
  so a mis-pointed `.env` can no longer empty a hosted database (the suite did empty the
  production Neon DB on 2 Dec).
- **Seeding production.** `prisma/seed.ts` calls `resolveSeedSettings` (`prisma/seedSettings.ts`)
  before it connects. A local `DATABASE_URL` behaves as always (password `password123`, or
  `SEED_PASSWORD` if set). A non-local one is refused unless `--confirm-production` is passed
  *and* `SEED_PASSWORD` is at least 12 characters, so no known password is left on a hosted
  database. The exact command:

  ```bash
  DATABASE_URL="<neon url>" DIRECT_URL="<neon direct url>" SEED_PASSWORD="<12+ chars>" npm run db:seed -- --confirm-production
  ```

  Notes: a shell `DATABASE_URL` beats `.env` for the seed (it loads dotenv without
  `override`). The seed is not purely additive: the demo users are upserted (with
  `update: {}`, so an account that already exists keeps its old password), but on **every
  run** the demo drivers' rides, bookings and vehicles are deleted and recreated, along
  with the S3 objects of their old vehicle documents. That also removes any bookings real
  riders made on those demo rides, and the audit rows about those rides, bookings and
  vehicles (matched by `entityId`). On a **non-local** database that `entityId` match is the
  *only* audit cleanup (`auditCleanupWhere` in `seedSettings.ts`), so the real admin's and
  every other account's own audit rows (`actorId`) are never deleted by a re-run; on
  localhost the broader cleanup, which also clears audit rows by the seeded users as
  actors, still applies. Between seed runs nothing removes the demo rides: they are
  visible to and bookable by real riders. The two pending demo vehicles upload placeholder
  documents to whatever `S3_*` points at (skipped if unset). The admin stays
  `admin@example.com` with the supplied password. Apart from the demo drivers' rides,
  vehicles and the bookings on those rides (including real riders'), and the audit rows
  about them, nothing is deleted. The same run also deletes and rewrites those drivers'
  `RidePayment` rows (a mock `RIDE_CREATED` row per ride, `gatewayOrderId` `mock_<rideId>`, at
  a rate of 10 per seat), so on a hosted database the demo rides show as paid, with no
  real money behind them.

  Operator warnings for a production run:
  - **Demo emails bounce.** Seeded `SCHEDULED` demo rides with confirmed demo riders are
    auto-completed by `closeExpiredRides` after they depart, which sends "ride completed"
    emails to `@example.com` addresses through the real SMTP provider (bounces, uses up the
    daily quota, hurts sender reputation).
  - **Existing demo accounts keep their old password.** The upsert uses `update: {}`, so if a
    demo email already exists (an old `password123` row, or someone who signed up with that
    public address) it keeps its password and roles, although the summary still says the
    password is the one you supplied.
  - **Shell history.** The command above puts the database URL and `SEED_PASSWORD` inline, so
    both land in your shell history; prefix it with a space (with `HISTCONTROL=ignorespace`)
    or read the values from a file or `read -s`.
  - **`prisma migrate reset` is not guarded.** `package.json` hooks the seed into Prisma, and
    `npx prisma migrate reset` (or accepting the reset prompt of `migrate dev`) aimed at a
    hosted database drops every table *before* the seed's guard runs. Never run either with a
    production `DATABASE_URL` in the environment.
  - **"Local" means the hostname only.** A tunnel to a hosted database on `localhost`, or a
    stray shell `DATABASE_URL` pointing at another project's local Postgres, counts as local;
    read the `Seeding <host>/<db>` line the seed prints before trusting a run.
- **Driver platform fee in tests.** `vitest.config.ts` sets `REQUIRE_PLATFORM_FEE=false`, so
  the existing suite keeps posting rides with `POST /api/rides`; the payments tests use the
  `console` gateway (no account) and `paymentsHttp.test.ts` turns the flag on in-process for the
  402 case. New files are listed in "Driver platform fee (UPI)". The seed writes a mock paid
  `RidePayment` for every ride ("Existing data" in that section), so a re-seed after the suite
  restores them.
- Integration tests (`tests/integration/*.test.ts`) hit a **real** Postgres via Supertest against the actual `app` — no mocking the database. Unit tests (`tests/unit/*.test.ts`) must never touch it.
- The SSE stream test (`tests/integration/inboxStream.test.ts`) starts the app on a real HTTP server (`app.listen(0)`) because Supertest can't consume an endless response; `IN_APP_NOTIFICATIONS_ENABLED` stays on in `vitest.config.ts` while email is off (see "In-app notifications (inbox + SSE)").
- `vitest.config.ts` sets `fileParallelism: false` because all integration test files share one database. Each integration file must clean up via the shared `resetDb()` helper in `tests/integration/testDb.ts`, which deletes rows in FK-safe order (children before parents) — extend that helper, not each test file's own `beforeEach`, whenever a new table gets a foreign key, or you'll get a cross-suite foreign-key-violation failure that only reproduces when the full suite runs in a particular order.
- This codebase follows strict TDD: a failing test is written and run first, then the minimal implementation, then refactor. Follow the same discipline for new endpoints.
- Exception: the Booking module deliberately skips this discipline — no automated tests were written for it beyond the one required concurrency test in `bookSeat`. This was a scoped, explicit decision for this module, not an oversight; see the Global Constraints section of [2026-10-09-booking-module.md](docs/superpowers/plans/2026-10-09-booking-module.md) for the reasoning.
- Exception: vehicle verification adds no automated tests (see "Vehicles and admin verification"); `tests/integration/testDb.ts` needs no change because `resetDb()` deletes rides before users — `RideVehicle.ride`, `Vehicle.owner` and `VehicleDocument.vehicle` cascade, while `RideVehicle.vehicle` is RESTRICT (safe only because rides go first).
- Exception: phone verification adds no automated tests (explicit decision, like Bookings and refresh tokens); it was verified by hand with the `console` SMS driver. The existing signup/login tests keep passing because `vitest.config.ts` sets `REQUIRE_PHONE_VERIFICATION=false` (no gate, no SMS), exactly like `REQUIRE_APPROVED_VEHICLE`.
- Exception: the search redesign (widening radius, `seats`, distance fields) adds no automated tests (explicit decision); it was verified by hand with curl; no rides integration test was changed (the existing search tests pass; the known failures above are unrelated).
