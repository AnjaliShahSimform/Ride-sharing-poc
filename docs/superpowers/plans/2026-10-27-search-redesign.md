# Search Redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The backend chooses the search radius (widening 10→25→50→100 km, nearest first, with distances and a `seats` filter), and the rider search screen and place picker are rebuilt on Photon.

**Architecture:** `findMatchingRides` in `rides.service.ts` loops over radius steps, running the existing indexed bounding-box query per step, then applies a circular haversine check and nearest-first ranking in memory. On the frontend, `LocationPicker` swaps Nominatim for Photon (new `web/src/lib/photon.ts`), gains visible states, keyboard support and opt-in current-location/recent-places features, and `SearchRidesPage` becomes the stacked layout "B".

**Tech Stack:** Express + Prisma + Zod (backend), React + Vite + Tailwind + TanStack Query (web), Photon (`https://photon.komoot.io/api/`).

**Spec:** [docs/superpowers/specs/2026-10-27-search-redesign-design.md](../specs/2026-10-27-search-redesign-design.md). Read it, especially "Calls made while writing this".

## Global Constraints

- **No new automated tests** (owner's explicit decision). Verify with `npx tsc -p tsconfig.json --noEmit`, `cd web && npm run build`, the **existing** suites, and the manual checks in each task. If an existing test breaks, fix that one test minimally.
- Do **not** `git commit` unless the owner asks; leave changes staged/unstaged.
- Steps `10, 25, 50, 100` km; stop at the first step with **>= 5** rides counted after date, `seats` and circular filters; candidate fetch **300** per step, soonest first; final cap **100**; ranking = (pickup + drop-off distance) ascending, ties by `departureTime` ascending. Constants live together at the top of the search code.
- `seats`: integer 1..8, default 1, otherwise 400. `radiusKm` is removed; clients that still send it are ignored (never a 400).
- Distance fields `pickupDistanceKm` / `dropDistanceKm`: numbers rounded to 1 decimal, computed in memory, **never selected from the database** and no `include`/`select` added to the search query (vehicle data must not reach search or the Redis cache).
- Search stays an indexed bounding-box query; cache key drops radius, gains `seats`; invalidation is unchanged.
- Photon: `bbox=68,6.5,97.5,37.5` (same rectangle as `src/lib/indiaBounds.ts`), `lang=en`, coordinates arrive as `[lng, lat]`; call from the browser. `src/` and `web/` share no imports, so the India rectangle is repeated in `web/`.
- `LocationPicker` is shared with `PostRidePage` and `EditRideForm`: they must keep working unchanged; new features are opt-in props.
- Typing in a picker clears its lat/lng; minimum query length 3; debounce ~400 ms.

## Review Focus

Checked manually (no automated tests), most likely to bite first:
1. Photon down, rate-limited or offline: the picker shows "Couldn't reach the map service. Try again.", never "No places found" and never silence.
2. A route with nothing within 100 km: search returns `[]` (200), no error.
3. `seats=0`, `seats=9`, `seats=abc`: 400; omitted `seats`: behaves as 1.
4. `localStorage` unavailable or throwing (private window): picker still works, recent places just don't appear.
5. A ride in the corner of a bounding box but farther than the step radius is not returned by that step, and reported distances never exceed the step that found them.

---

### Task 1: Backend: widening search with distances and `seats`

**Files:**
- Modify: `src/modules/rides/rides.schemas.ts:83-94` (`searchRidesQuerySchema`)
- Modify: `src/modules/rides/rides.service.ts:15`, `:78-125` (`searchRides`, `findMatchingRides`, constants)
- Modify: `src/modules/rides/rides.routes.ts:85-100` (Swagger block above `GET /search`)

**Interfaces:**
- Consumes: `distanceKm(lat1, lng1, lat2, lng2): number` from `src/lib/fare.ts` (haversine, km); `withSearchCache(key, fn)` unchanged.
- Produces: `searchRides(query: SearchRidesQuery): Promise<RideSearchResult[]>` where `RideSearchResult = Ride & { pickupDistanceKm: number; dropDistanceKm: number }` (`Ride` from `@prisma/client`); `SearchRidesQuery` now has `seats: number` and no `radiusKm`. Task 3 relies on the response JSON having `pickupDistanceKm` and `dropDistanceKm`.

- [ ] **Step 1: Schema.** In `searchRidesQuerySchema` remove `radiusKm`, add `seats: z.coerce.number().int().min(1).max(8).default(1)`. Keep the object non-strict so a stray `radiusKm` is dropped silently.
- [ ] **Step 2: Constants.** Replace the single `MAX_SEARCH_RESULTS` constant with a group near it: `SEARCH_RADIUS_STEPS_KM = [10, 25, 50, 100] as const`, `MIN_RESULTS_TO_STOP = 5`, `CANDIDATE_LIMIT = 300`, `MAX_SEARCH_RESULTS = 100`.
- [ ] **Step 3: Cache key.** In `searchRides`, replace `query.radiusKm` with `query.seats` in the key array.
- [ ] **Step 4: Rewrite `findMatchingRides(query): Promise<RideSearchResult[]>`.** Keep today's "never list departed rides" clamp (`from`). For each radius in `SEARCH_RADIUS_STEPS_KM`: run the existing `prisma.ride.findMany` (same `where` boxes, built from that radius) with `seatsAvailable: { gte: seats }` replacing `{ gt: 0 }`, `orderBy: { departureTime: "asc" }`, `take: CANDIDATE_LIMIT`; map each ride to add unrounded pickup/drop distances using `distanceKm`; keep rides where both distances are `<= radius`; if the kept count is `>= MIN_RESULTS_TO_STOP` or this is the last step, sort by (pickup + drop) then `departureTime`, take `MAX_SEARCH_RESULTS`, round the two distance fields to 1 decimal (`Math.round(x * 10) / 10`) and return. Rank on the unrounded values. Extract the per-radius box into a small local helper rather than repeating the `KM_PER_DEGREE_LAT` math.
- [ ] **Step 5: Swagger.** In the block above `ridesRouter.get("/search", ...)`: delete the `radiusKm` parameter, add `seats` (integer, 1..8, default 1, "only rides with at least this many free seats"), describe the 200 response as the `Ride` schema plus `pickupDistanceKm` and `dropDistanceKm` (`allOf`), and say the radius is chosen by the server (10/25/50/100 km, nearest first). Mention a 400 for a bad `seats`.
- [ ] **Step 6: Type-check.** Run `npx tsc -p tsconfig.json --noEmit`. Expected: no output (exit 0). Fix any caller still passing `radiusKm` (the only other reference is the existing test, which is left as is: the param is ignored).
- [ ] **Step 7: Run the existing rides tests.** `npx vitest run tests/integration/rides.test.ts` (this empties the dev DB; run `npm run db:seed` afterwards). Expected: PASS. The "excludes a ride whose origin is outside the search radius" test uses Delhi vs Ahmedabad (~780 km), so widening to 100 km must still exclude it; if any test fails, minimally fix only that test.
- [ ] **Step 8: Manual check (Review Focus 2, 3, 5).** `docker compose up -d db`, `npm run db:seed`, `npm run dev`. Log in with a cookie jar: `curl -c /tmp/j -H 'Content-Type: application/json' -H 'X-Requested-With: XMLHttpRequest' -d '{"email":"<a seeded rider email, see prisma/seed.ts>","password":"password123"}' localhost:3000/api/auth/login`. Then `curl -b /tmp/j 'localhost:3000/api/rides/search?originLat=<seeded ride origin lat>&originLng=<lng>&destLat=<dest lat>&destLng=<lng>'` returns rides with `pickupDistanceKm`/`dropDistanceKm` of about 0.0. Shift the origin about 30 km away and confirm the same ride now appears (widened to 50) with a distance near 30 and never above 50. Try `seats=0`, `seats=9`, `seats=abc` (expect 400), `seats=7` (expect `[]` or only rides with 7+ free seats), and a far-away route in the sea or another country's coordinates inside India's rectangle with no rides (expect `200 []`). Confirm `radiusKm=5` is accepted and ignored.
- [ ] **Step 9: CLAUDE.md.** In "Money and matching", replace the radius description: backend chooses the radius in steps, `seats`, distance fields, candidate cap and ranking. In "Testing", add the exception "search redesign adds no automated tests (explicit decision)". Do not commit.

---

### Task 2: Frontend: Photon place picker

**Files:**
- Create: `web/src/lib/photon.ts`
- Create: `web/src/lib/indiaBounds.ts` (repeat of `src/lib/indiaBounds.ts` with a "keep in sync" comment)
- Create: `web/src/lib/recentPlaces.ts`
- Modify: `web/src/components/LocationPicker.tsx` (full rewrite, same exported names)

**Interfaces:**
- Consumes: nothing from other tasks.
- Produces: `LocationValue { label: string; lat: string; lng: string }` (unchanged export); `LocationPicker` props: existing `label, labelValue, latValue, lngValue, onChange, required` plus optional `showCurrentLocation?: boolean` and `showRecent?: boolean`; `searchPhoton(query: string, signal: AbortSignal): Promise<LocationValue[]>` (throws on non-OK response or network failure, lets `AbortError` through); `getRecentPlaces(): LocationValue[]`, `addRecentPlace(place: LocationValue): void`. Task 3 uses `showCurrentLocation` and `showRecent` on the search page.

- [ ] **Step 1: `web/src/lib/indiaBounds.ts`.** Export `INDIA_BBOX = "68,6.5,97.5,37.5"` (minLng,minLat,maxLng,maxLat, Photon's order) with a comment pointing at `src/lib/indiaBounds.ts`.
- [ ] **Step 2: `web/src/lib/photon.ts`.** `searchPhoton` requests `https://photon.komoot.io/api/?q=<encoded>&limit=5&lang=en&bbox=<INDIA_BBOX>` with the abort signal; on `!res.ok` throw an `Error`; parse GeoJSON `features`; drop any whose `properties.countrycode` isn't `"IN"`; map to `LocationValue` with `lat = String(coordinates[1])`, `lng = String(coordinates[0])`. Build `label` as `[name, city ?? district ?? county, state]`, removing empty and consecutive-duplicate parts, joined with ", " (e.g. "Sola Bridge BRTS, Ahmedabad, Gujarat"; fall back to `street` if `name` is missing). De-duplicate results with identical labels.
- [ ] **Step 3: `web/src/lib/recentPlaces.ts`.** Key `"recentPlaces"` in `localStorage`; `getRecentPlaces` returns `[]` on any error or malformed JSON; `addRecentPlace` puts the place first, removes an entry with the same lat/lng, keeps at most 5, swallows every error. Every storage access is inside `try/catch`.
- [ ] **Step 4: Rewrite `LocationPicker`.** Keep today's behaviour: typing calls `onChange({ label: text, lat: "", lng: "" })`, minimum 3 characters, ~400 ms debounce with `AbortController`, the two hidden inputs, `autoComplete="off"`. Add: a status of `idle | loading | ok | empty | error` rendered inside the dropdown as "Searching…", "No places found" and "Couldn't reach the map service. Try again." (`role="status"`/`alert` as fitting); a non-abort rejection from `searchPhoton` sets `error`. Keyboard: ArrowDown/ArrowUp move an active index, Enter selects it (and doesn't submit the form while the list is open), Escape closes; use `role="combobox"`, `aria-expanded`, `aria-activedescendant`. A `mousedown` listener on `document` closes the list when clicking outside the component's ref. `showCurrentLocation`: a small button inside the field row labelled "Use my location" (shows "Locating…" while busy) that calls `navigator.geolocation.getCurrentPosition` and selects `{ label: "Current location", lat, lng }`; keep the exact messages "Your browser doesn't support location access." and "Couldn't get your location. Search for it below.". `showRecent`: when the input is focused and empty, list `getRecentPlaces()` under a "Recent" heading; selecting any place calls `addRecentPlace`. Selecting a suggestion calls `onChange` with its `LocationValue`.
- [ ] **Step 5: Build.** `cd web && npm run build` then `npm test`. Expected: both succeed (no web test mentions the picker). `PostRidePage` and `EditRideForm` need no edit.
- [ ] **Step 6: Manual check (Review Focus 1, 4).** `cd web && npm run dev`, open `/rides/new` (log in as a seeded driver). Type "sola bridge": see "Searching…" then suggestions with short labels; arrow keys + Enter select; Escape and an outside click close. Type "zzzzqqqq": "No places found". In DevTools Network, set Offline (or block `photon.komoot.io`) and type: the "Couldn't reach…" message appears. In DevTools, make `localStorage.getItem` throw (`Storage.prototype.getItem = () => { throw new Error('x') }`) and confirm the picker still works. Confirm `PostRidePage`'s own "Use my current location" link still works and `EditRideForm` still opens and edits.

---

### Task 3: Frontend: search screen layout B

**Files:**
- Modify: `web/src/pages/SearchRidesPage.tsx`

**Interfaces:**
- Consumes: `LocationPicker` with `showCurrentLocation` and `showRecent` (Task 2); backend response fields `pickupDistanceKm`, `dropDistanceKm` and query param `seats` (Task 1).
- Produces: nothing for other tasks.

- [ ] **Step 1: State and params.** Remove `radiusKm`, `geoError`, `locating` and the `useCurrentLocation` function (the picker owns it now). Add `seats` state (number, default 1). `SubmittedParams` loses `radiusKm` and gains `seats: string`; `handleSubmit` sends `seats: String(seats)`. Add optional `pickupDistanceKm?: number; dropDistanceKm?: number` to `RideResult`.
- [ ] **Step 2: Form (layout B).** One stacked card: Origin picker (`label="Leaving from"`, `showCurrentLocation`, `showRecent`), Destination picker (`label="Going to"`, `showRecent`), then one row with the optional date input (keep the "Leave empty to see all upcoming rides." hint) and a Seats control (− / number / +, clamped 1..8, buttons with `aria-label`s), then the full-width Search button. Remove the radius field.
- [ ] **Step 3: Results.** Above the list: "`{n}` ride(s) · nearest first". Each card keeps today's content (route, `toLocaleString()` time, seats, `fareLabel`, Book button for riders) and adds a line "`{pickupDistanceKm}` km from your pickup · `{dropDistanceKm}` km from your drop" (render only when both are numbers). Keep the booking logic, error and success banners and empty state ("No rides match your search.") as they are.
- [ ] **Step 4: Build and tests.** `cd web && npm run build && npm test`. Expected: success.
- [ ] **Step 5: Manual check.** With backend and web dev servers running and seeded data, log in as a seeded rider, open `/rides`: there is no radius box; "Use my location" sits inside Leaving from; pick two places, set seats to 2, search: cards show the distances and the heading; a second search focused on an empty field shows Recent places; booking a ride still works and refreshes the list. Check at phone width (about 375 px) that nothing scrolls sideways.
- [ ] **Step 6: CLAUDE.md.** In "Money and matching" update the picker and search-page description (Photon replaces Nominatim; states, keyboard, recent places, opt-in props) and remove the sentence about the Nominatim `countrycodes=in` filter being the exact one (India is now enforced by Photon's `bbox` plus the `countrycode` check). Do not commit.
