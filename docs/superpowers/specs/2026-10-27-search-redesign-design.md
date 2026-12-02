# Search redesign: backend-chosen radius and a better search screen

Date: 2026-10-27. Status: draft for review.

This is piece 1 and 2 of a four-piece effort. The other two are **not** part of
this document and each gets its own design later, in this order:
3. Rider chooses how many seats to book (changes `bookSeat`, cost splitting).
4. Intermediate stops on a ride (changes matching, availability, pricing).

## Why

Today a rider must type a "search radius (km)" before searching. Big
ride-sharing apps never ask this: the rider says where from, where to, and
when, and the system decides how far to look. Separately, the place-picker is
frustrating to use: it uses OpenStreetMap's Nominatim, which is a geocoder and
not built for type-as-you-go (the public server's policy asks apps not to use it
that way); and every failure (rate-limited, offline, no match) looks identical
to "nothing found" because errors are swallowed and returned as an empty list.

## Goals

- The rider never sees or sets a radius. The backend decides how far to look.
- Rides closest to the rider's pickup and drop-off appear first, and each result
  says how far it starts and ends from what the rider asked for.
- Finding a place feels reliable: clear loading / empty / error states,
  keyboard use, short readable names, "use my location", recent places.
- A rider can say how many seats they need, and only rides with that many free
  seats are listed.

## Non-goals

- No map view.
- No stops along the way (piece 4).
- No multi-seat **booking**. The seat count on the search screen only filters;
  `POST /api/rides/:id/bookings` still books one seat (piece 3).
- No road-distance routing. Distances are straight-line (haversine).
- No new database columns or migrations.

## Anti-goals (a failure even if it technically works)

- Vehicle data reaching `GET /api/rides/search` or the Redis search cache
  (the rule in CLAUDE.md "The snapshot is a separate table on purpose"). The new
  distance fields are computed in memory and never selected from the database.
- A slower or non-indexed search. Every query must stay the indexed bounding-box
  query that exists today.
- Search results that are stale for longer than they are today.

## Decisions (made with the project owner)

**Backend search**
- `radiusKm` is removed from the API and the search page. Clients that still
  send it are ignored (the query schema is a non-strict Zod object, so unknown
  keys are dropped); do not turn this into a 400.
- The backend **widens in steps: 10, 25, 50, 100 km**, and stops at the first
  step that returns at least **5** rides. If even 100 km returns fewer, return
  what was found. These numbers are the owner's chosen defaults; keep them as
  named constants in one place.
- Pickup and drop-off use the same radius at each step (as today). Each step is
  the existing indexed query: status/seats/time range ANDed with the origin and
  destination lat/lng boxes (`KM_PER_DEGREE_LAT`, longitude scaled by
  `cos(latitude)`), so worst case is four indexed queries.
- Results are ranked **nearest first**: ascending sum of pickup distance and
  drop-off distance, ties broken by soonest `departureTime`. Distances are
  haversine, computed in memory over the candidates only. The cap of 100
  results stays (see "Calls made" for how it interacts with ranking); with the
  bounding box being a square, apply the real circular
  radius check (haversine <= current step's radius) so a ride in the box's
  corner is not reported at a distance larger than the step that found it.
- Each result gains `pickupDistanceKm` and `dropDistanceKm` (numbers, one
  decimal place). They are additive fields on the existing ride object.
- New optional query param `seats` (integer, 1..8, default 1): only rides with
  `seatsAvailable >= seats` are returned. Today's filter is `seatsAvailable > 0`.
- The Redis cache key drops the radius and gains `seats`. The widening happens
  inside the cached function, so a repeated identical search is one cache hit.
  Invalidation is unchanged (generation counter, see CLAUDE.md "Search cache").
- The rider-only search page and the open-to-any-authenticated-user backend
  endpoint stay as they are.

**Search screen** (layout "B", chosen by the owner from two wireframes)
- A stacked form card: Leaving from, Going to, Date (optional, as today), Seats
  (a small +/- control, default 1, same 1..8 range). Then a Search button.
  Results list below.
- Each result card shows: departure time, route labels, total fare (via the
  existing `fareLabel`), seats left, and two lines "X km from your pickup" and
  "Y km from your drop". A heading like "12 rides - nearest first" sits above.
- The radius input is gone.

**Place picker** (owner chose Photon, key-free)
- Replace Nominatim with **Photon** (`https://photon.komoot.io/api/`), a free
  OpenStreetMap-based service built for search-as-you-type. No API key. It is a
  shared public server with no uptime promise; acceptable for a POC and noted as
  a known limit.
- Verified against the live service on 2026-10-27: `bbox=68,6.5,97.5,37.5`
  (the same rectangle as `src/lib/indiaBounds.ts`; keep the two in sync) and
  `lang=en` are accepted; GeoJSON features come back with coordinates as
  `[lng, lat]`; properties include `name`, `street`, `district`, `city`,
  `county`, `state`, `country`; the response sends `Access-Control-Allow-Origin: *`
  so it can be called directly from the browser, as Nominatim is today.
- Visible states: "Searching...", "No places found", and "Couldn't reach the map
  service. Try again." A failed or non-OK response must no longer look like an
  empty result.
- Keyboard: arrow keys move through suggestions, Enter selects, Escape closes;
  clicking outside closes the list.
- Short labels, e.g. "Sola Bridge, Ahmedabad, Gujarat", built from the Photon
  properties instead of Nominatim's long `display_name`. The exact format is the
  builder's call as long as it is short and distinguishes same-named places.
- "Use my current location" moves inside the Leaving from field (it exists today
  as a link above it; behaviour and the existing geolocation error message stay).
- Recent places: the last few picked places are remembered in the browser
  (`localStorage`, wrapped in try/catch, page works without it) and offered when
  the field is focused and empty. Per-browser only; never sent to the server.
- Keep the existing rules: typing invalidates the selected lat/lng (a stale pair
  must never be searched), a minimum query length and debounce stay, and the
  PostRidePage / EditRideForm that also use `LocationPicker` keep working
  (the component is shared, so its props/contract change must be applied to
  every caller). Rides remain India-only; the backend bounds check is unchanged.

**Tests (explicit decision)**: the owner asked for **no new automated tests**
for this work, as with Bookings, rate limiting, notifications, refresh tokens
and phone verification. The one existing integration test that sends
`radiusKm: 20` (`tests/integration/rides.test.ts`) must still pass; if removing
the radius changes what it asserts, fix that single test minimally and do not
add new ones. Verify by running the existing suites and by hand. This is an
exception to the project's usual TDD rule and CLAUDE.md should say so.
Note: running the integration suite empties the dev database (re-seed with
`npm run db:seed` afterwards).

## Calls made while writing this (not from the owner; please check them)

- **Cap vs ranking.** The database no longer decides the final 100. At each
  step it fetches a bounded candidate set (up to 300 rides, soonest first, same
  indexed query), the service applies the circular distance check and ranks
  nearest-first in memory, and then returns the top 100. On a very busy
  route-only search at the wide steps the 300 can still cut off a distant-but-near
  ride; that is accepted for a POC.
- **What counts toward "at least 5".** The count is taken after every filter:
  date window, `seats`, and the circular distance check. Rides that only sit in
  the box's corners don't count, so widening isn't stopped early.
- **Shared picker scope.** The "Use my current location" button and the recent
  places list become opt-in features of `LocationPicker` (props), switched on
  only by the search page. `PostRidePage` and `EditRideForm` get the Photon swap,
  the states, keyboard support and short labels, but keep their own current
  behaviour otherwise; `PostRidePage`'s existing "Use my current location" link
  is left alone. Recent places are one shared list per browser, used by the
  search page's two fields.
- **Existing frontend tests.** If any existing `web/` test breaks, fix it
  minimally, as for the backend test. The web `Ride`/result type gets the two
  distance fields as optional so other screens sharing the type don't break.
- **Invalid `seats`.** `seats` outside 1..8 or non-integer is a 400 (unlike the
  ignored `radiusKm`).

## Constraints

- Matching stays an indexed query, not an in-memory filter (design spec 2026-09-26 §4).
- Money stays `Decimal`/string end to end; this work doesn't change it.
- `src/` and `web/` share no imports; anything repeated (India bounds) is
  changed in both places.
- Swagger JSDoc above `GET /api/rides/search` in `rides.routes.ts` must be
  updated: remove `radiusKm`, add `seats`, document the new response fields.
- `CLAUDE.md` sections to update when done: "Money and matching" (radius is now
  chosen by the backend, `seats`, distance fields, Photon replaces Nominatim,
  `LocationPicker` behaviour) and "Testing" (the exception above).

## Left to the builder

- Exact wording of the empty/error messages and the visual styling (Tailwind,
  matching the existing pages).
- The label format for places, and how many recent places to keep (suggest 5).
- How to structure the distance helper and where it lives (suggest `src/lib/`),
  and whether the haversine used by `src/lib/fare.ts` can be reused.
- Photon request details beyond those verified above (result `limit`, debounce
  tuning within today's ~400 ms).
- Whether to ignore or surface a rate-limit response from Photon beyond the
  "couldn't reach" message.

## Known limits

- Photon is a shared public server; heavy use may be throttled and there is no
  SLA. A key-based provider (LocationIQ, Geoapify) is the upgrade path.
- Straight-line distances can understate real road distance.
- One global cache generation still invalidates every cached search on any
  booking or ride change (unchanged).
