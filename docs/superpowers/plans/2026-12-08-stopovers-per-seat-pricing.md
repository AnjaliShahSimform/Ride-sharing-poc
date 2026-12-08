# Stopovers with per-seat, per-pair pricing and multi-seat booking — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A ride has 0–3 stopovers and a driver-set per-seat price for every pair of stops; a rider books 1–8 seats between any two stops at a price fixed at booking; seats are tracked per stretch of the route.

**Architecture:** Two new tables (`RideStop`, `RidePrice`) hold the route and price grid; `Ride`'s origin/dest/`estimatedCost` stay as denormalised copies of stop 0, stop n and pair (0,n). Booking takes the Ride row lock, sums overlapping confirmed bookings' `seats` per leg, and stores its own stretch snapshot, `unitPrice` and total `price`. Search matches on `RideStop` rows (pickup at stop i, drop at a later stop j) and checks seats per stretch.

**Tech Stack:** Express, Prisma/Postgres, Zod, Vitest + Supertest (backend); React/Vite/TanStack Query, Vitest + RTL (web).

**Spec:** [docs/superpowers/specs/2026-12-08-stopovers-per-seat-pricing-design.md](../specs/2026-12-08-stopovers-per-seat-pricing-design.md) — read it first; this plan only pins names, signatures and tests.

## Global Constraints

- **`.env`'s `DATABASE_URL` pointed at the Neon production database on 2026-12-08.** Before running anything, run `grep -E '^DATABASE_URL=' .env | sed 's/:[^:@]*@/:***@/'`. If the host is not `localhost`, **stop and ask the user to restore `.env` to the local URLs** (`localhost:5433/ride_sharing`, `DIRECT_URL` the same). Never run `npm test`, `npm run db:seed`, `prisma migrate dev|deploy|reset` against a non-local host. Raw `prisma` CLI commands need the explicit prefix `DATABASE_URL=postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public DIRECT_URL=postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public` (a stray shell `DATABASE_URL` points at another project).
- The integration suite empties the local `ride_sharing` database; re-seed with `npm run db:seed` at the end.
- Money is `Decimal` end to end; prices travel as strings matching `/^\d+(\.\d{1,2})?$/`, never JS numbers (total = `Prisma.Decimal.times(seats)`).
- Lock order is Ride → Booking and Ride → Vehicle. Booking takes the Ride row lock with `SELECT "id" FROM "Ride" WHERE "id" = ${id} FOR UPDATE` as its first statement.
- Stopovers: 0–3 (so 2–5 stops); every stop inside India; one price for every pair (i<j) and no others; each price inside `fareRange(haversine km of that pair)` (per seat, band numbers unchanged); monotonic: price(i→k) ≥ price(i→j) and ≥ price(j→k) whenever i<j<k.
- Seats per booking: integer 1–8, default 1. One confirmed booking per rider per ride (existing partial unique index stays). Cancel releases all of a booking's seats; no partial cancel.
- Booking request: optional `seats`, `fromStopId`, `toStopId` (both or neither), `expectedPrice` (per-seat). Omitted stop ids = whole trip; a body-less `POST` must still work. Price is always looked up server-side.
- Errors: both-or-neither stop ids, `from` not before `to`, bad `seats` → 400; a stop id not on this ride, `expectedPrice` mismatch, not enough free seats on the stretch → 409.
- Stop ids are never reused: editing a ride deletes and recreates its stops.
- `Ride.seatsAvailable` is a derived display value (free seats on the fullest leg), recomputed inside the booking/cancel transaction; no booking or search decision may read it.
- Search never selects vehicle or contact data; `RideStop` data in search results is allowed by the spec.
- Backend and `web/` share no imports: any change to fare numbers is made in both `src/lib/fare.ts` and `web/src/lib/fare.ts`.
- Add/refresh the `@swagger` JSDoc block of every route whose request or response shape changes.
- Work on branch `feat/stopovers-per-seat-pricing` (created in Task 1). Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Search from a later stop to an earlier one (Mumbai → Baroda on an Ahmedabad → Mumbai ride) must not match. Task 5.
2. A stop id from another ride, a deleted (pre-edit) stop id, `from` ≥ `to`, or only one stop id sent: 409 / 409 / 400 / 400, never a booking. Task 4.
3. `seats` 0, 9, 1.5 → 400; more seats than free on the stretch → 409 while a stretch that doesn't overlap is still bookable. Task 4.
4. Price grid with a missing, duplicate, extra, out-of-band or non-monotonic pair → 400 naming the pair. Task 2.
5. Cancelling a booking frees seats only on its own stretch; cancelling the ride cascades all bookings as before. Task 4.

## File Structure

- Create `src/lib/routePricing.ts` (pure grid rules), `src/modules/bookings/occupancy.ts` (pure seat math), `src/modules/bookings/bookings.schemas.ts`, `src/modules/rides/rideRoute.ts` (route read/write helpers).
- Modify `prisma/schema.prisma` + new migration, `rides.schemas.ts`, `rides.service.ts`, `rides.routes.ts`, `bookings.service.ts`, `bookings.controller.ts`, `bookings.routes.ts`, `admin.service.ts`, `admin.routes.ts`, `notifications/notify.ts`, `notifications/templates.ts`, `prisma/seed.ts`, `CLAUDE.md`.
- Web: create `web/src/lib/stops.ts`, `web/src/components/StopsPriceEditor.tsx`; modify `PostRidePage.tsx`, `EditRideForm.tsx`, `FareHint.tsx`, `lib/fare.ts`, `SearchRidesPage.tsx`, `MyBookingsPage.tsx`, `MyRidesPage.tsx`, `components/admin/RideBookingsPanel.tsx`, `pages/admin/AdminRidesPage.tsx`.
- Tests: `tests/unit/routePricing.test.ts`, `tests/unit/occupancy.test.ts`, `tests/integration/stops.test.ts` (create/edit/search), `tests/integration/bookings.test.ts` (extend), web tests next to each changed component.

---

### Task 1: Schema, migration and backfill

**Files:**
- Modify: `prisma/schema.prisma`; create `prisma/migrations/20261208120000_add_ride_stops_and_prices/migration.sql`
- Test: manual DB checks (migration), `npx tsc` after `prisma generate`

**Interfaces:**
- Produces Prisma models: `RideStop { id, rideId, position Int, label, lat Float, lng Float }` (unique `(rideId, position)`, index `(lat, lng)`, `onDelete: Cascade`); `RidePrice { rideId, fromPosition Int, toPosition Int, price Decimal(10,2) }` (`@@id([rideId, fromPosition, toPosition])`, cascade); `Ride.stops RideStop[]`, `Ride.prices RidePrice[]`; `Booking` loses `costShare` and gains `seats Int`, `fromPosition Int`, `toPosition Int`, `fromLabel String`, `toLabel String`, `unitPrice Decimal(10,2)`, `price Decimal(10,2)` (renamed from `costShare`).

- [ ] **Step 1:** Run the `.env` check from Global Constraints. Then `git checkout -b feat/stopovers-per-seat-pricing` and commit the spec and this plan: `git add docs/superpowers && git commit -m "docs: stopovers and per-seat pricing design and plan"`.
- [ ] **Step 2:** Edit the schema as above. Generate without applying: `<DB prefix> npx prisma migrate dev --create-only --name add_ride_stops_and_prices`.
- [ ] **Step 3:** Hand-edit the generated SQL so existing data survives: `RENAME COLUMN "costShare" TO "price"` (not drop/add); add the new `Booking` columns nullable or defaulted, backfill (`seats=1`, `fromPosition=0`, `toPosition=1`, `fromLabel`/`toLabel` from the ride's `originLabel`/`destLabel`, `unitPrice = price`), then `SET NOT NULL` and drop the defaults; after creating the new tables, insert for every ride a stop 0 (origin columns) and stop 1 (dest columns) with `gen_random_uuid()::text` ids and one `RidePrice (0,1)` = `estimatedCost`.
- [ ] **Step 4:** Verify on a scratch copy: with the local DB seeded (`npm run db:seed`) **before** applying, apply with `<DB prefix> npx prisma migrate dev`, then check: `SELECT count(*) FROM "RideStop"` = 2 × rides, `"RidePrice"` = rides, no `Booking` row with NULL labels, `price = "unitPrice"` for all. Run `npm run prisma:generate`.
- [ ] **Step 5:** `npx tsc -p tsconfig.json --noEmit` is expected to FAIL on `costShare` usages in bookings/admin/seed (fixed by later tasks); note the list, do not fix here. Commit `prisma/` with `feat(db): add RideStop, RidePrice and per-booking seats/price`.

---

### Task 2: Price-grid rules and ride input validation

**Files:**
- Create: `src/lib/routePricing.ts`; modify `src/modules/rides/rides.schemas.ts`
- Test: `tests/unit/routePricing.test.ts`, `tests/integration/stops.test.ts` (validation cases)

**Interfaces:**
- Produces:
  - `interface StopPoint { label: string; lat: number; lng: number }`, `interface PairPrice { fromPosition: number; toPosition: number; price: string }`
  - `allPairs(stopCount: number): Array<[number, number]>` — every i<j, ordered by from then to
  - `checkPrices(stops: StopPoint[], prices: PairPrice[]): Array<{ message: string; pair?: [number, number] }>` — empty when valid
  - `createRideSchema` output type `CreateRideInput` now additionally carries `stops: StopPoint[]` (origin, stopovers, destination in order) and `prices: PairPrice[]`; `estimatedCost: string` is always present (derived from pair (0, n) when stopovers exist). Input accepts optional `stopovers: StopPoint[]` (max 3, default `[]`) and optional `prices`.

- [ ] **Step 1: Write failing unit tests** in `tests/unit/routePricing.test.ts` (stops Ahmedabad, Vadodara, Surat, Mumbai coordinates from `prisma/seed.ts`): `allPairs(4)` has 6 entries starting `[0,1],[0,2],[0,3],[1,2]…`; a full in-band monotonic grid → `[]`; missing pair, duplicate pair, pair with `toPosition <= fromPosition`, pair beyond the last stop, an unknown extra pair, a price below/above `fareRange` for that pair (message contains the allowed range), and `price(0→3)` below `price(0→1)` each yield an issue whose `pair` names it.
- [ ] **Step 2:** Run `npx vitest run tests/unit/routePricing.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Implement `src/lib/routePricing.ts`, reusing `distanceKm`, `fareRange`, `formatRupees` from `src/lib/fare.ts`. Compare prices with `Prisma.Decimal` or integer paise, not floats, for the monotonic rule.
- [ ] **Step 4:** Run the unit test → PASS.
- [ ] **Step 5: Write failing integration tests** in `tests/integration/stops.test.ts` for `POST /api/rides` (use the signup/agent helpers from `bookings.test.ts`): the old payload (no stopovers, `estimatedCost`, `totalSeats`) still returns 201; 3 stopovers returns 400; a stopover outside India → 400 on its path; stopovers without `prices` → 400; with a valid full grid → 201 and `estimatedCost` equals pair (0,n); a client `estimatedCost` that disagrees with pair (0,n) → 400; each Review Focus 4 case → 400 with `details` naming the pair.
- [ ] **Step 6:** Run it → FAIL. Extend `createRideSchema`: add `stopovers`/`prices`, make `estimatedCost` optional at the field level, add a `superRefine` (India check per stop, `checkPrices`, the estimatedCost rules from the spec's "Request shape") and a final `.transform` that builds `stops`, `prices`, `estimatedCost`. Keep the existing single-pair fare check path for the no-stopover case (a `prices`-less request is the single pair (0,1)).
- [ ] **Step 7:** Run `npx vitest run tests/unit/routePricing.test.ts tests/integration/stops.test.ts -t validation` and `npx tsc --noEmit` (only Task-1 `costShare` errors may remain). Commit `feat(rides): validate stopovers and per-pair price grid`.

---

### Task 3: Create and edit rides with stops; read shapes

**Files:**
- Create: `src/modules/rides/rideRoute.ts`; modify `rides.service.ts`, `rides.routes.ts` (swagger)
- Test: `tests/integration/stops.test.ts`

**Interfaces:**
- Consumes: `CreateRideInput` from Task 2.
- Produces in `rideRoute.ts`: `routeInclude` (`{ stops: { orderBy: { position: "asc" } }, prices: true }` as a Prisma include), `replaceRoute(tx: Prisma.TransactionClient, rideId: string, stops: StopPoint[], prices: PairPrice[]): Promise<void>` (deletes existing stop/price rows, creates new ones with fresh ids).
- `createRide`/`editRide` return the ride with `stops` and `prices`; `getMyRides` items include `stops` and `prices` too.

- [ ] **Step 1: Write failing tests:** creating a ride with stopovers returns `stops` (positions 0..n, with ids) and `prices`; `Ride.originLabel/destLabel/estimatedCost` mirror stop 0, stop n and pair (0,n); a no-stopover ride gets 2 stops and one price; `GET /api/rides/mine` items carry `stops`/`prices`; editing a ride (no bookings) with a different grid replaces it and **every stop id is different** from before; editing a ride that has a confirmed booking is still 409 (book via `prisma.booking.create` directly in the test with the new required columns).
- [ ] **Step 2:** Run → FAIL. Implement: in `createRideTransaction` and `editRideTransaction` call `replaceRoute` after the ride row write (edit: after the confirmed-booking check, preserving the Ride → Vehicle lock order); origin/dest columns and `estimatedCost` come from `input.stops[0]`, `input.stops.at(-1)` and `input.estimatedCost`; return `tx.ride.findUniqueOrThrow({ include: routeInclude })`; add `routeInclude` to `getMyRides`' include.
- [ ] **Step 3:** Update the swagger blocks for `POST/PATCH /rides` (new fields, response). Run `npx vitest run tests/integration/stops.test.ts tests/integration/rides.test.ts` → the new tests PASS; pre-existing failures documented in CLAUDE.md (completes-own-ride) may remain. Commit `feat(rides): create and edit rides with stopovers and a price grid`.

---

### Task 4: Seat occupancy, multi-seat segment booking, cancellation

**Files:**
- Create: `src/modules/bookings/occupancy.ts`, `src/modules/bookings/bookings.schemas.ts`
- Modify: `bookings.service.ts`, `bookings.controller.ts`, `src/modules/rides/rides.routes.ts` (the `POST /:id/bookings` route and swagger), `tests/integration/testDb.ts` only if an FK order problem appears
- Test: `tests/unit/occupancy.test.ts`, `tests/integration/bookings.test.ts`

**Interfaces:**
- Produces:
  - `legOccupancy(bookings: Array<{ fromPosition: number; toPosition: number; seats: number }>, legCount: number): number[]` (leg k runs stop k → k+1)
  - `freeSeatsOnStretch(totalSeats: number, occupancy: number[], from: number, to: number): number` (min free over legs `from..to-1`)
  - `freeSeatsOnFullestLeg(totalSeats: number, occupancy: number[]): number`
  - `createBookingSchema` (zod, accepts an undefined/empty body; `seats` int 1–8 default 1; `fromStopId`/`toStopId` uuid, both or neither; `expectedPrice` price string) and `type CreateBookingInput`
  - `bookSeat(rideId: string, riderId: string, input?: CreateBookingInput): Promise<Booking>`; the returned/serialised booking has `seats`, `unitPrice`, `price`, `fromPosition`, `toPosition`, `fromLabel`, `toLabel` and no `costShare`
- Removed: `recalculateShares`, `splitCost`, the `COST_RECALCULATED` audit write.

- [ ] **Step 1: Unit tests** (`occupancy.test.ts`): two 1-seat bookings A→B and B→C on a 3-stop ride give occupancy `[1,1]`; a 2-seat booking over all legs gives `[2,2]`; `freeSeatsOnStretch(1, [1,0], 1, 2) === 1` and `(1,[1,0],0,2) === 0`; `freeSeatsOnFullestLeg(3,[2,0]) === 1`. Run → FAIL; implement; run → PASS.
- [ ] **Step 2: Failing integration tests** in `bookings.test.ts` (ride helper posts a 1- or 2-seat ride with stopovers; keep the existing last-seat race test untouched and passing): (a) two riders race for the last seat of the same stretch → statuses `[201, 409]`; (b) 1-seat car, rider A books Ahmedabad→Baroda, rider B books Baroda→Mumbai concurrently → both 201; (c) overlapping stretches (A→Surat vs Baroda→Mumbai) → `[201, 409]`; (d) 2-seat car, a 2-seat and a 1-seat booking racing → exactly one wins and `ride.seatsAvailable` matches the derived value; (e) a booking returns `price == unitPrice × seats` for `seats: 2`; (f) Review Focus 2 and 3 cases with their status codes; (g) `expectedPrice` mismatch → 409, matching → 201; (h) body-less `POST` books the whole trip for 1 seat at pair (0,n); (i) cancelling the A→Baroda booking makes that stretch bookable again but leaves Baroda→Mumbai occupancy unchanged; cancelling the ride still cancels every booking.
- [ ] **Step 3:** Run → FAIL. Rewrite `bookSeatTransaction`: Ride row lock first; read the ride with `routeInclude`; status/departure checks and the already-booked fast path as today; resolve stop ids → positions (409 if not on this ride, 400 if `from >= to`); look up the pair's `RidePrice`; compare `expectedPrice`; load confirmed bookings, compute occupancy, 409 `Not enough seats available` if `freeSeatsOnStretch < seats`; create the booking with snapshots, `unitPrice`, `price = unitPrice.times(seats)`; update `Ride.seatsAvailable` with `freeSeatsOnFullestLeg` including the new booking; audit `CREATED` with `{ rideId, fromPosition, toPosition, seats, price }`; keep the P2002 → 409 mapping. In `cancelBookingTransaction` replace the `seatsAvailable` increment with the same Ride-lock-then-recompute pattern (still 409 if the ride isn't SCHEDULED) and delete the `recalculateShares` call. Wire `validateBody(createBookingSchema)` and pass `req.body` through the controller.
- [ ] **Step 4:** Update the swagger block for `POST /api/rides/{id}/bookings` and `GET /bookings/mine` shape later (Task 6). Run `npx vitest run tests/unit/occupancy.test.ts tests/integration/bookings.test.ts` → PASS. Commit `feat(bookings): book 1-8 seats between any two stops with a fixed price`.

---

### Task 5: Search on stops

**Files:** modify `src/modules/rides/rides.service.ts` (`findMatchingRides`), `rides.routes.ts` (swagger); test `tests/integration/stops.test.ts`.

**Interfaces:**
- Consumes: `legOccupancy`, `freeSeatsOnStretch` (Task 4), `routeInclude` (Task 3).
- Produces: `RideSearchResult = Ride & { pickupDistanceKm: number; dropDistanceKm: number; stops: RideStopDto[]; fromStop: RideStopDto; toStop: RideStopDto; unitPrice: string; seatsFree: number }`, where `RideStopDto = { id, position, label, lat, lng }`. Cache key unchanged.

- [ ] **Step 1: Failing tests** (no Redis in tests): an Ahmedabad → Mumbai ride via Baroda and Surat is found by Ahmedabad → Baroda with `fromStop.label === "Ahmedabad"`, `toStop.label === "Baroda"`, `unitPrice` = that pair's price, `seatsFree` correct; also by Baroda → Surat and by the full trip; **Mumbai → Baroda is not found** (Review Focus 1); on a 1-seat car with an Ahmedabad→Baroda booking, Baroda→Mumbai is listed with `seatsFree 1` and Ahmedabad→Baroda is not listed; `seats=2` hides stretches with one free seat; no vehicle or contact fields in a result; old single-leg ride search still works (existing search tests stay green).
- [ ] **Step 2:** Run → FAIL. Rewrite `findMatchingRides`: per radius step, `prisma.rideStop.findMany` where the stop is in the pickup box and its ride is `SCHEDULED`, `totalSeats >= seats`, in the date window (clamped to now) **and** has some stop in the drop box (relation filter), ordered by the ride's `departureTime`, `take: CANDIDATE_LIMIT`; load those rides with `routeInclude` plus their CONFIRMED bookings (`select` only `fromPosition, toPosition, seats`); in memory pick, per ride, the (pickup stop i, drop stop j>i) within the circle with `seatsFree >= seats` and the smallest pickup+drop distance; same widening, sort, caps and rounding as today. Do not read `seatsAvailable`.
- [ ] **Step 3:** Update swagger. Run `npx vitest run tests/integration/stops.test.ts tests/integration/rides.test.ts` → PASS. Commit `feat(search): match riders to any pair of stops with per-stretch seats`.

---

### Task 6: Read APIs, emails, admin

**Files:** modify `bookings.service.ts` (`getMyBookings`, `getRideBookings`), `admin.service.ts` + `admin.routes.ts` swagger, `notifications/notify.ts`, `notifications/templates.ts`, `rides.service.ts` (`transitionRide`, `closeExpiredRides` call sites); tests extend `bookings.test.ts` and `admin.test.ts`.

**Interfaces:**
- `GET /api/bookings/mine` items and `GET /api/rides/:id/bookings` items replace `costShare` with `seats`, `unitPrice`, `price`, `fromLabel`, `toLabel`; `AdminRideBooking` likewise. Contact rules unchanged.
- `notifyBookingCreated(tx, { ride, driver, rider, booking: { seats, price, fromLabel, toLabel }, seatsLeft })`; `notifyBookingCancelled` gains `segment: { fromLabel, toLabel }`; `notifyRideTransition(tx, { template, ride, driver, bookings: Array<{ rider: User; fromLabel: string; toLabel: string }> })`.
- Template vars: `BOOKING_CONFIRMED { riderName, driverName, driverPhone, seats, price, ride }` and `BOOKING_RECEIVED { driverName, riderName, riderPhone, seats, price, seatsLeft, ride }` where `ride.originLabel/destLabel` are the booking's segment labels; the "may change" sentence is deleted; cancel/complete emails use the segment labels.

- [ ] **Step 1: Failing tests:** `getMyBookings` and the driver list return the new fields and no `costShare`; the admin ride-bookings endpoint returns them; a unit test of `renderEmail("BOOKING_CONFIRMED", …)` contains "2 seats", the total price and never "may change". (Admin tests that assert `.length` on the envelope are known pre-existing failures; do not touch.)
- [ ] **Step 2:** Run → FAIL; implement the service, notify and template changes and update the three call sites to pass bookings with segment labels.
- [ ] **Step 3:** Update the affected swagger blocks. `npx tsc -p tsconfig.json --noEmit` still fails only in `prisma/seed.ts`. Run `npx vitest run tests/integration/bookings.test.ts tests/integration/admin.test.ts tests/unit` → no new failures. Commit `feat: show seats, stretch and fixed price in bookings, emails and admin`.

---

### Task 7: Seed and docs

**Files:** modify `prisma/seed.ts`, `CLAUDE.md`.

**Interfaces:** `RideSpec` gains optional `stopovers?: Place[]` and `prices?: Record<string, string>` (key `"i-j"`); a booking spec gains optional `from?: number`, `to?: number`, `seats?: number` (defaults whole trip, 1). `simulateRide` drops `recalc`/`COST_RECALCULATED`; each booking row gets `unitPrice` and `price = unitPrice × seats`; `seatsAvailable` comes from `legOccupancy`/`freeSeatsOnFullestLeg` of the CONFIRMED bookings at the end (a driver-cancelled ride keeps its old value, like the real transition); every ride writes its `RideStop` and `RidePrice` rows.

- [ ] **Step 1:** Update the seed: existing rides keep their `cost` as the single pair price (all already inside the band; assert it in a seed-time check); add two SCHEDULED Ahmedabad → Mumbai rides with Vadodara and Surat stopovers and full grids inside the band, one with a partial-stretch booking and one with a 2-seat booking. Booking audit `CREATED` details include stretch, seats and price.
- [ ] **Step 2:** Local only (Global Constraints check): `npm run db:seed` prints `Seeding localhost:5433/ride_sharing` and `Seed complete.`; spot-check with SQL that every ride has stops and a full pair grid and that `seatsAvailable` equals the derived value for every ride.
- [ ] **Step 3:** Update CLAUDE.md: replace the cost-split, `recalculateShares` and "may change" text; document `RideStop`/`RidePrice`, the Ride-row `SELECT … FOR UPDATE` booking lock (the old "no explicit lock" statement is no longer true), derived `seatsAvailable`, search-on-stops, the booking request fields and error codes, the per-seat fare band meaning, and that stops have no per-stop times. Update `docs/superpowers/specs` pointer in the Project section.
- [ ] **Step 4:** `npx tsc -p tsconfig.json --noEmit` clean; `npx vitest run tests/unit`. Commit `feat(seed): demo rides with stopovers; docs for stops and per-seat pricing`.

---

### Task 8: Web — posting and editing with stops

**Files:** create `web/src/lib/stops.ts`, `web/src/components/StopsPriceEditor.tsx`; modify `web/src/lib/fare.ts`, `components/FareHint.tsx`, `pages/PostRidePage.tsx`, `components/EditRideForm.tsx`; tests `web/src/lib/stops.test.ts`, `web/src/components/StopsPriceEditor.test.tsx`.

**Interfaces:**
- `stops.ts`: `allPairs(stopCount: number): Array<[number, number]>`; `suggestPrice(km: number): string` (₹3/km clamped into `fareRange`, whole rupees); `pairKey(i: number, j: number): string` (`"i-j"`).
- `StopsPriceEditor` props: `{ origin: LocationValue; dest: LocationValue; stopovers: LocationValue[]; onStopoversChange(next: LocationValue[]): void; prices: Record<string, string>; onPricesChange(next: Record<string, string>): void }`. It renders a `LocationPicker` per stopover (add up to 3, remove), and a price input per pair labelled "A → B" with a pre-filled suggestion and a `FareHint`; with no stopovers it shows the single price input only.
- Types in `stops.ts`: `RideStopDto`, `RidePriceDto` as in Task 5/3.

- [ ] **Step 1: Failing tests:** `allPairs(4)` has 6 entries; `suggestPrice` stays inside `fareRange`; `StopsPriceEditor` with 1 stopover shows 3 price inputs, adding a stopover adds inputs and removing one drops them, "Add stop" disappears at 3 stopovers; submit-shape test in the Post page: with no stopovers the POST body has `estimatedCost` and no `stopovers`; with two stopovers it has `stopovers` and a `prices` array of 6 `{ fromPosition, toPosition, price }` entries.
- [ ] **Step 2:** Run `cd web && npx vitest run` for these files → FAIL. Implement; reword `FareHint` to "Allowed price per seat" (per pair); mirror any numbers into `web/src/lib/fare.ts` (only wording changes; drop `fareLabel`'s equal-split text in Task 9). `EditRideForm` adopts `StopsPriceEditor` seeded from the ride's `stops`/`prices` in place of the raw lat/lng and cost inputs, and sends the same body shape.
- [ ] **Step 3:** `cd web && npx vitest run && npm run build` → PASS (the known SignupPage failure may remain). Commit `feat(web): post and edit rides with stopovers and a price per pair`.

---

### Task 9: Web — search, booking, my bookings, driver and admin views

**Files:** modify `SearchRidesPage.tsx`, `MyBookingsPage.tsx`, `MyBookingsPage.test.tsx`, `MyRidesPage.tsx`, `MyRidesPage.test.tsx`, `components/admin/RideBookingsPanel.tsx`, `pages/admin/AdminRidesPage.tsx`, `lib/fare.ts` (remove `fareLabel`); tests next to each.

**Interfaces:** consumes the Task 5/6 API shapes. Search card shows "{fromStop.label} → {toStop.label} · ₹{unitPrice} per seat · {seatsFree} seats left" and a muted "via {middle stops}" line plus "Departs {origin} at {time}"; the Book button reads "Book {seats} seat(s) · ₹{unitPrice × seats}" and POSTs `{ seats, fromStopId: fromStop.id, toStopId: toStop.id, expectedPrice: unitPrice }`; a 409 message is shown as returned (and the results are refetched). My bookings rows show "{fromLabel} → {toLabel} · {seats} seat(s) · ₹{price}"; My rides shows each ride's stop list ("Ahmedabad → Vadodara → Surat → Mumbai"); the driver's rider list and the admin panel show stretch, seats and price instead of cost share; `AdminRidesPage` labels `estimatedCost` as "full-trip price per seat".

- [ ] **Step 1: Failing tests:** the search card renders the matched stretch, unit price and seats left; clicking Book with the stepper at 2 POSTs the exact body above (assert `apiFetch` call); a 409 error message is shown; `MyBookingsPage` shows the stretch, seats and price (update the existing fixtures from `costShare` to the new fields); the admin panel row shows seats and price.
- [ ] **Step 2:** Run → FAIL. Implement; delete `fareLabel` and its usages.
- [ ] **Step 3:** `cd web && npx vitest run && npm run build`; backend `npx tsc -p tsconfig.json --noEmit`. Manual check against local dev (`npm run dev`, `cd web && npm run dev`, seeded data): post a 3-stop ride, book 2 seats Ahmedabad→Baroda as a rider, confirm the driver sees it, the email at http://localhost:8025 has the segment and fixed price, and Baroda→Mumbai still shows free seats. Commit `feat(web): search, book and view stretches with fixed per-seat prices`.

---

### After the last task

Run the full backend suite once against the local DB (`npx vitest run`) and re-seed (`npm run db:seed`); report any failures beyond the pre-existing ones listed in CLAUDE.md. Applying the migration to production Neon is a separate, deliberate step for the owner (deploy runs `migrate deploy`); do not run it from here.
