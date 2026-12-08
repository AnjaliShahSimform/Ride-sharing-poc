# Stopovers with per-seat, per-pair pricing

Status: draft for review (full design; this is a project, not a small change).

## Intent and why

Today a driver posts one origin, one destination and one **total** trip fare (`Ride.estimatedCost`).
Every confirmed rider pays an equal share, recomputed on each join or cancel (`recalculateShares`). The
first rider is quoted the whole fare, and the quote drops as others join; each change triggers a "your
share may change" email. The owner finds this confusing and wants:

1. **The real price shown up front and never changing** (BlaBlaCar-style: a fixed price per seat).
2. **Intermediate stops** on a ride, with a rider able to board and alight at any two stops.
3. **A separate price for every pair of stops**, entered by the driver (decided: "B", the full pair
   grid). Example, Ahmedabad → Baroda → Surat → Mumbai gives six prices: A→B, A→S, A→M, B→S, B→M, S→M.
   The owner's words: Ahmedabad→Mumbai and Ahmedabad→Baroda should not cost the same.

## Goals

- A rider sees, before booking, the exact per-seat price for their pickup stop and drop stop, and can
  book 1 to 8 seats at once for that stretch (total = seats × price). It is fixed at booking and never
  recalculated.
- A driver posts a ride with 0 to 3 stopovers and sets a per-seat price for every pair of stops.
- Search finds a ride when the rider's pickup is near one of its stops and the rider's drop is near a
  **later** stop. Results show that pair's price and the seats free on that stretch.
- Seats are tracked per stretch: a seat freed by someone who alights at Baroda can be sold again
  Baroda → Mumbai. Overbooking any stretch is impossible, including under concurrent bookings.
- A ride with no stopovers behaves like today's ride: one pair, one price.

## Non-goals

- No payments, platform fee or commission (see `pricing-no-payments-no-commission` decision; still true).
- No per-stop departure times: only the origin departure time exists, and a rider boarding at a stop
  is told so in the UI. (Likely follow-up.)
- No routing/road distance: stop-to-stop distances stay straight-line (haversine).
- No rider holding two bookings on one ride (the one-confirmed-booking-per-rider index stays).
- No change to vehicle verification, auth, phone verification, rate limiting.

## Anti-goals (would make it a failure even if it "works")

- A booked rider's price changes after booking, or a stale price on screen is silently honoured at a
  different amount.
- Two riders end up on the same seat for any overlapping stretch.
- Vehicle data or contact details leak into search results or the Redis search cache.

## Constraints from the codebase

- Money is `Decimal` end to end; prices travel as validated strings, never JS numbers.
- Lock order stays **Ride → Booking** (and Ride → Vehicle). The race-safe booking guarantee is the
  project's core requirement.
- Every state change writes its `AuditLog` row and any email's `OutboxEvent` in the same transaction.
- Search is cached (60 s, generation counter); `createRide`/`editRide`/`bookSeat`/`cancelBooking`
  already invalidate it, and stops/prices change only through those paths.
- Fare band (`src/lib/fare.ts`, mirrored in `web/src/lib/fare.ts`; the packages share no imports, change
  both).
- India-only coordinates for every stop.
- Existing production data (Neon, currently demo seed data) must migrate without loss.

## Approaches considered

**Price entry** (owner chose): (A) price per consecutive leg, rider pays the sum; (B) price per pair of
stops, as BlaBlaCar does. **B chosen.** Costs more boxes for the driver (n(n+1)/2) but lets a driver
price a full trip below the sum of its parts. Mitigation: the form pre-fills every pair with a
suggestion, so the driver only edits what they disagree with.

**Seat tracking** (my call):
1. *One seat counter per leg* with atomic conditional updates on every leg a booking covers. Race-safe,
   but a second source of truth to keep in step, and rebuilding on edit/cancel is fiddly.
2. *Derive occupancy from confirmed bookings under the Ride row lock* **(chosen).** Inside the booking
   transaction: lock the Ride row (`SELECT … FOR UPDATE`, status SCHEDULED), count confirmed bookings
   overlapping each leg the new booking covers, refuse if any leg is full, insert. All bookings of one
   ride serialise on that lock (fine at POC scale; different rides never contend). One source of truth.
3. *Per-seat allocation (seat numbers)*: rejected, riders don't pick seats.

**Search** (my call): (1) keep matching on `Ride.origin*`/`dest*` only, which can't find a mid-route
pickup; (2) **match on stops** (chosen): origin and destination are stops 0 and n, so one path covers
every pickup/drop.

## Design

### Data model (additive migration)

- **`RideStop`**: `id`, `rideId`, `position` (0..n, 0 = origin, n = destination), `label`, `lat`, `lng`;
  unique `(rideId, position)`; index `(lat, lng)`. Cascades with the ride. Ids are never reused: an
  edit deletes and recreates the rows.
- **`RidePrice`**: `rideId`, `fromPosition`, `toPosition` (from < to), `price Decimal(10,2)`; unique
  `(rideId, fromPosition, toPosition)`. Exactly one row per pair; creation and edit require all of them.
- **`Ride`** keeps `originLat/Lng/Label`, `destLat/Lng/Label` as a denormalised copy of stops 0 and n
  (admin lists, ride lists, existing indexes), written in the same transaction as the stops.
  `estimatedCost` stays and now means **the per-seat price for the full trip** (pair 0 → n); written with
  the price rows. `totalSeats` is unchanged. `seatsAvailable` stays only as a **derived display value**
  ("seats free on the fullest stretch"), recomputed in the booking/cancel transaction; it is no longer
  consulted by booking or search decisions.
- **`Booking`** gains `seats` (int, ≥ 1), `fromPosition`, `toPosition`, `fromLabel`, `toLabel`
  (snapshots, so a later edit or a cancelled booking still reads correctly), an immutable `unitPrice`
  (per seat) and `price` (the total, `seats × unitPrice`). `costShare` is replaced by these (column
  rename vs. new columns is the builder's call; the API exposes `seats`, `unitPrice`, `price`).
- **Migration of existing rows:** each ride gets stops 0 and 1 from its origin/dest columns and one
  price row equal to its current `estimatedCost` (treated as per-seat from now on). Each booking gets
  from 0, to 1, `seats = 1`, the ride's labels, and `unitPrice = price = costShare`. Past `COST_RECALCULATED` audit rows stay.

### Validation (`createRideSchema`, shared by create and edit)

- 0 to 3 stopovers, so 2 to 5 stops; each within India; no two consecutive stops identical.
- A full set of pair prices, no extras; each a decimal string, in the fare band for **that pair's**
  straight-line distance (`fareRange`, reinterpreted as a per-seat price; the 400 names the pair and the
  allowed range). Band numbers unchanged for now (my call, a one-line change if the owner wants a
  tighter per-seat ceiling).
- Monotonic: a longer trip never costs less than a trip it contains (price(A→C) ≥ price(A→B) and
  ≥ price(B→C)). My call, prevents nonsense grids.
- **Request shape (my call, from the builder check):** the old payload stays valid. Create/edit take an
  optional `stopovers` list (the intermediate stops only, default empty) and an optional `prices` grid.
  With **no** stopovers the client sends `estimatedCost` exactly as today and it is the single
  pair 0 → n price (now per seat). With stopovers, the full `prices` grid is required and `estimatedCost`
  is derived by the server from pair 0 → n (a client value that disagrees is a 400). So the existing
  rides/search/booking integration tests keep passing untouched.

### Booking

- `POST` booking body gains optional `fromStopId`, `toStopId` and `expectedPrice`; omitted stop ids
  mean the whole trip (0 → n), so a body-less booking works as today. The server resolves the stops'
  positions, looks the price up from `RidePrice` (never trusts the client's), and rejects with **409**
  if a stop id no longer exists or `expectedPrice` differs. Editing a ride replaces its stops wholesale
  with **new ids**, so a rider who searched before an edit can never be booked onto a different stretch
  that happens to carry the same price. The web client always sends all three. My call.
- **A booking takes N seats (owner's request, 1 to 8, default 1).** The body gains optional `seats`.
  The price is `seats × per-seat price`, computed on the server from `RidePrice` (never from the
  client). `expectedPrice` stays the **per-seat** price the rider saw, and a mismatch is the same 409.
  The occupancy check **sums** the `seats` of overlapping confirmed bookings instead of counting rows,
  and requires `occupied + seats <= totalSeats` on every leg the booking covers. A rider still has one
  confirmed booking per ride (the unique index stays); to change the number of seats they cancel and
  rebook. Cancelling releases all of the booking's seats; there is no partial cancel. Only the booker
  is a user: co-passengers are just a count (no names or contact details collected). Search's `seats`
  parameter is the same number, so the web client carries the Seats stepper's value from the search
  page into the booking request (the booking button shows "2 seats · ₹760"). The book request is
  refused with a 409 if fewer than `seats` seats are free on the stretch.
- In the transaction: Ride row lock (SCHEDULED) → ride/departure checks as today → existing
  one-booking-per-rider fast path → per-leg occupancy check (all legs from..to−1 must have a free seat)
  → insert booking with snapshots and price → recompute `seatsAvailable` → audit → outbox. The partial
  unique index remains the double-submit backstop (P2002 → 409).
- Cancel: same lock order; no redistribution of anything. `recalculateShares`, `splitCost` and the
  `COST_RECALCULATED` audit action are deleted.
- Race tests (written first): two riders, same stretch, last seat → exactly one wins; two riders on
  **disjoint** stretches of a 1-seat car → both win; two riders on **overlapping** stretches → one wins;
  a 2-seat booking and a 1-seat booking racing for the last 2 seats → exactly one wins, and total
  occupied seats never exceed `totalSeats` on any leg.

### Search

- Candidates: `RideStop` rows inside the pickup box (indexed), joined to SCHEDULED rides in the date
  window, for rides that also have a later stop inside the drop box; same widening radius steps (10, 25,
  50, 100 km), circle trim by haversine, candidate and result caps unchanged. If a ride has several
  qualifying (pickup stop, drop stop) pairs, use the one with the smallest pickup + drop distance.
- Seat filter is exact per stretch (grouped occupancy query over the candidates), replacing
  `seatsAvailable >= seats`.
- Each result carries the matched `fromStop`/`toStop` (position, label), `price`, free seats on that
  stretch, the existing `pickupDistanceKm`/`dropDistanceKm`, and the ride's full stop list. No vehicle,
  no contact data (unchanged rule). Cache key stays the same set of query params.
- The date filter applies to the ride's origin departure time (no per-stop times).

### Other surfaces

- **Emails:** booking-created (rider and driver) show the rider's segment, number of seats and fixed
  total price; the "may
  change" sentence is removed. Cancellation and completion emails use the booking's segment labels.
- **Driver views:** a ride's bookings list shows each rider's segment and price; My rides shows the stops.
  **Admin** ride-bookings panel shows segment and price; admin rides list shows the full-trip price.
- **Edit ride:** replaces stops and prices wholesale, only while no confirmed booking exists (same rule
  and lock order as today). The edit form adopts the same stops-and-prices editor as posting (replacing
  its raw lat/lng inputs).
- **Frontend:** Post/Edit: stop list (add/remove up to 3, `LocationPicker` per stop) plus a price grid
  pre-filled with suggestions and a per-pair `FareHint`. Search: result cards show "Baroda → Mumbai ·
  ₹380 · 2 seats left" and the ride's stops, and booking sends the shown pair and price. My bookings
  shows segment and price. `web/src/lib/fare.ts` mirrors any backend change.
- **Docs and seed:** CLAUDE.md sections on cost split, search, booking locking (an explicit
  `SELECT … FOR UPDATE` now exists), fare check and notifications are updated; the seed gets rides with
  stopovers and per-pair prices inside the band.

## Left to the builder

Table/column names and whether `costShare` is renamed or replaced; the price-suggestion formula for the
form; exact error wording; the grouped-occupancy SQL; file/plan decomposition and ordering (suggested:
schema + migration → validation → booking/race tests → search → emails/driver/admin → frontend → seed
and docs).
