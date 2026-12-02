# My rides / My bookings Pagination Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Paginate `GET /api/rides/mine` (driver) and `GET /api/bookings/mine` (rider) server-side and show pagination on `MyRidesPage` and `MyBookingsPage`.

**Architecture:** One small shared Zod schema + `Paged<T>` type in `src/lib/pagination.ts`; each service runs `findMany` (skip/take) + `count` and returns the admin envelope `{ items, total, page, pageSize }`. The two pages reuse the admin list machinery (`useListParams`, `useClampPage`, `Pagination`), so page and size live in the URL.

**Tech Stack:** Express 4, Prisma, Zod 3, Vitest + Supertest (backend); React, react-router, TanStack Query, Vitest + RTL (web).

**Spec:** [docs/superpowers/specs/2026-12-02-my-lists-pagination-design.md](../specs/2026-12-02-my-lists-pagination-design.md)

## Global Constraints

- Default `pageSize` 20, max 50, `page` default 1; both positive integers, else 400 (the admin schema's own 50/200 stays untouched).
- Order newest first: `createdAt desc, id desc` (the `id` tiebreak stops pages overlapping).
- The old bare-array response is removed; the envelope is exactly `{ items, total, page, pageSize }`.
- `/rides/mine` keeps `include: { vehicle: true }`; `/bookings/mine` keeps its mapping (driver contact and vehicle only for `CONFIRMED`), applied to `items`.
- Integration tests hit real Postgres (`resetDb()` wipes the dev DB; re-seed with `npm run db:seed` after). Postgres runs on port 5433: `docker compose up -d db`.
- Project TDD rule: failing test first, run it, then implement. Update Swagger `@swagger` blocks with the route change.
- Frontend `web/` and backend share no imports; the web `Paged<T>` type already exists in `web/src/hooks/useListParams.ts`.
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Review Focus

1. `?page=0`, `?pageSize=51`, `?pageSize=abc` → 400 (not a silent clamp or a 500). Tested in Tasks 1 and 2.
2. A page past the end → 200 with `items: []` and the true `total` (the frontend relies on this to clamp). Tasks 1 and 2.
3. `total` counts only the caller's rows, never other users'. Tasks 1 and 2.
4. Rows created in the same instant never repeat or vanish across pages. Task 1 (rides, identical `createdAt`).
5. Cancelling the only item on the last page lands the user on the previous page, not an empty list. Task 3.

## File Structure

- Create `src/lib/pagination.ts`: schema, `PageQuery`, `Paged<T>`, `pageArgs`.
- Modify `src/modules/rides/{rides.service,rides.controller,rides.routes}.ts`, `src/modules/bookings/{bookings.service,bookings.controller,bookings.routes}.ts`.
- Modify `tests/integration/rides.test.ts`, `tests/integration/bookings.test.ts`.
- Modify `web/src/pages/MyRidesPage.tsx` (+ its test), `web/src/pages/MyBookingsPage.tsx`; create `web/src/pages/MyBookingsPage.test.tsx`.
- Modify `CLAUDE.md` (one note).

---

### Task 1: Shared pagination helper + paginated `GET /api/rides/mine`

**Files:**
- Create: `src/lib/pagination.ts`
- Modify: `src/modules/rides/rides.service.ts` (`getMyRides`, ~line 175), `rides.controller.ts` (`getMyRidesHandler`), `rides.routes.ts` (`/mine` route + Swagger block)
- Test: `tests/integration/rides.test.ts` (the `describe("GET /api/rides/mine")` block at ~line 338)

**Interfaces:**
- Produces (`src/lib/pagination.ts`):
  - `pageQuerySchema` — `z.object({ page: coerce int positive default 1, pageSize: coerce int positive max 50 default 20 })`
  - `type PageQuery = z.infer<typeof pageQuerySchema>`
  - `interface Paged<T> { items: T[]; total: number; page: number; pageSize: number }`
  - `pageArgs(q: PageQuery): { skip: number; take: number }`
- Produces: `getMyRides(driverId: string, query: PageQuery): Promise<Paged<Ride & { vehicle: RideVehicle | null }>>` (inferred type is fine).

- [ ] **Step 1: Write the failing tests** in the `GET /api/rides/mine` describe block. Change the existing test to assert `res.body` has `total: 1`, `page: 1`, `pageSize: 20`, `items` of length 1 and `items[0]` matching `{ id: rideId, status: "CANCELLED" }` (the other driver's ride is excluded from `total`). Add:
  - `"returns the requested page without overlap"`: one driver posts 3 rides (`createRide`); `?page=1&pageSize=2` → 2 items, `total` 3; `?page=2&pageSize=2` → 1 item; the union of ids is 3 distinct ids.
  - `"keeps pages stable when rides share a createdAt"`: post one ride, read its `driverId`, then `prisma.ride.createMany` 3 more copies of its fields with an identical explicit `createdAt`; page through `pageSize=2` and assert the 4 ids across both pages are all distinct. (Import `prisma` from `src/lib/prisma`.)
  - `"returns an empty page past the end with the true total"`: 1 ride, `?page=5` → 200, `items` `[]`, `total` 1.
  - `"rejects invalid paging params"`: `?page=0`, `?pageSize=51`, `?pageSize=abc` each → 400.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run tests/integration/rides.test.ts -t "GET /api/rides/mine"`
Expected: FAIL (body is still an array).

- [ ] **Step 3: Create `src/lib/pagination.ts`** with the interface above; `pageArgs` returns `{ skip: (page - 1) * pageSize, take: pageSize }`.

- [ ] **Step 4: Implement `getMyRides(driverId, query)`** in `rides.service.ts`: `Promise.all` of `prisma.ride.findMany({ where: { driverId }, include: { vehicle: true }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...pageArgs(query) })` and `prisma.ride.count({ where: { driverId } })`; return `{ items, total, page: query.page, pageSize: query.pageSize }`. In `getMyRidesHandler` pass `req.query as unknown as PageQuery`. In `rides.routes.ts` add `validateQuery(pageQuerySchema)` to the `/mine` route (after `requireRole("DRIVER")`) and update its Swagger block: `page`/`pageSize` query params and the envelope response.

- [ ] **Step 5: Run to verify they pass**

Run: `npx vitest run tests/integration/rides.test.ts`
Expected: the new and changed `mine` tests PASS; no other rides test regresses (the search and cancel/complete failures listed in CLAUDE.md are pre-existing and unrelated).

- [ ] **Step 6: Type-check and commit**

```bash
npx tsc -p tsconfig.json --noEmit
git add src/lib/pagination.ts src/modules/rides tests/integration/rides.test.ts
git commit -m "feat(rides): paginate GET /api/rides/mine"
```

---

### Task 2: Paginated `GET /api/bookings/mine`

**Files:**
- Modify: `src/modules/bookings/bookings.service.ts` (`getMyBookings`, ~line 178), `bookings.controller.ts`, `bookings.routes.ts` (route + Swagger block)
- Test: `tests/integration/bookings.test.ts` (new `describe("GET /api/bookings/mine")`)

**Interfaces:**
- Consumes: `pageQuerySchema`, `PageQuery`, `Paged<T>`, `pageArgs` from Task 1.
- Produces: `getMyBookings(riderId: string, query: PageQuery): Promise<Paged<MyBookingView>>` where each item has the same fields as today (`id, rideId, status, costShare, createdAt, ride, driverContact, vehicle`).

- [ ] **Step 1: Write the failing tests** in a new describe, using the file's `signup` helper and `oneSeatRide`: a driver posts 3 rides, one rider books all 3 (`POST /api/rides/:id/bookings`), a second rider books one.
  - `"returns the rider's bookings as an envelope, newest first"`: `GET /api/bookings/mine` → `total` 3, `page` 1, `pageSize` 20, 3 items, the second rider's booking absent.
  - `"pages without overlap"`: `?pageSize=2` page 1 → 2 items, page 2 → 1, distinct ids.
  - `"still hides driver contact on a cancelled booking"`: cancel one (`PATCH /api/bookings/:id/cancel`); its item has `driverContact: null` and `vehicle: null`, a confirmed one has `driverContact` with `name` and `phone`.
  - `"returns an empty page past the end with the true total"` and `"rejects invalid paging params"` (`page=0`, `pageSize=51`, `pageSize=abc` → 400), as in Task 1.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run tests/integration/bookings.test.ts -t "GET /api/bookings/mine"`
Expected: FAIL (array body).

- [ ] **Step 3: Implement.** In `getMyBookings(riderId, query)` run `findMany({ where: { riderId }, include: { ride: { include: { driver: true, vehicle: true } } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], ...pageArgs(query) })` and `count({ where: { riderId } })` together, keep the existing `.map` unchanged on the rows, and return the envelope. Handler passes `req.query as unknown as PageQuery`; route gets `validateQuery(pageQuerySchema)` and an updated Swagger block (query params + envelope; keep the contact-only-when-CONFIRMED description).

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run tests/integration/bookings.test.ts`
Expected: PASS, including the existing last-seat race test.

- [ ] **Step 5: Type-check and commit**

```bash
npx tsc -p tsconfig.json --noEmit
git add src/modules/bookings tests/integration/bookings.test.ts
git commit -m "feat(bookings): paginate GET /api/bookings/mine"
```

---

### Task 3: Paginated `MyRidesPage`

**Files:**
- Modify: `web/src/pages/MyRidesPage.tsx`
- Test: `web/src/pages/MyRidesPage.test.tsx`

**Interfaces:**
- Consumes: `useListParams`, `useClampPage`, `Paged` from `web/src/hooks/useListParams.ts`; `Pagination` (`noun`, `page`, `pageSize`, `total`, `onPage`, `onPageSize`) from `web/src/components/admin/Pagination.tsx`; `ListLoading`/`ListError` from `components/admin/ListMessages`.
- Produces: nothing used later.

- [ ] **Step 1: Update and add failing tests.** `useListParams` needs a router, so wrap `renderPage()` in `MemoryRouter` (with `initialEntries` configurable, default `["/rides/mine"]`). Replace the bare `mockResolvedValue` calls with a small `mockApi(handlers)` helper that routes by URL: `/api/rides/mine?...` returns the envelope, `/api/rides/<id>/bookings` returns `[]`, and `PATCH` cancel returns `{ id, status: "CANCELLED" }`. (The nested `RideBookings` component also calls `apiFetch`; a sequence of `mockResolvedValueOnce` lets it steal responses, which likely explains the currently failing cancel test. If that test passes after this change, good; if not, leave it as the known failure.) Update the four existing tests to the envelope `{ items, total, page: 1, pageSize: 20 }`. Add:
  - `"requests page 1 with the default page size"`: first `apiFetch` call is `"/api/rides/mine?page=1&pageSize=20"`.
  - `"shows the range and moves to the next page"`: envelope `total: 45`; text `Showing 1–20 of 45 rides` is visible; clicking `Next` calls `apiFetch` with `"/api/rides/mine?page=2&pageSize=20"`.
  - `"jumps to the last real page when the page is past the end"` (Review Focus 5): start at `/rides/mine?page=3`; the mock returns `{ items: [], total: 25, page: 3, pageSize: 20 }` for page 3 and one item for page 2; assert `apiFetch` was called with `page=2`.

- [ ] **Step 2: Run to verify they fail**

Run: `cd web && npx vitest run src/pages/MyRidesPage.test.tsx`
Expected: FAIL (page still expects an array, no pagination UI).

- [ ] **Step 3: Implement.** In `MyRidesPage`: `const list = useListParams([] as const)`; `useQuery<Paged<MyRide>>({ queryKey: ["rides", "mine", list.query], queryFn: () => apiFetch(`/api/rides/mine?${list.query}`), placeholderData: keepPreviousData })`; call `useClampPage(data, list.page, list.pageSize, list.setPage)`; render `data.items` instead of `data`, the empty state when `data.total === 0`, and `<Pagination noun="rides" page={list.page} pageSize={list.pageSize} total={data.total} onPage={list.setPage} onPageSize={list.setPageSize} />` below the list. Existing `refetchQueries({ queryKey: ["rides", "mine"] })` calls stay (prefix match). Keep the existing loading/error messages. Mirror `AdminUsersPage.tsx`'s hook order (all hooks before the early returns).

- [ ] **Step 4: Run to verify they pass**

Run: `cd web && npx vitest run src/pages/MyRidesPage.test.tsx && npm run build`
Expected: tests PASS (except the known cancel test if it still fails for its pre-existing reason), build succeeds.

- [ ] **Step 5: Commit**

```bash
git add web/src/pages/MyRidesPage.tsx web/src/pages/MyRidesPage.test.tsx
git commit -m "feat(web): paginate My rides"
```

---

### Task 4: Paginated `MyBookingsPage` + docs

**Files:**
- Modify: `web/src/pages/MyBookingsPage.tsx`, `CLAUDE.md`
- Create: `web/src/pages/MyBookingsPage.test.tsx`

**Interfaces:**
- Consumes: same web helpers as Task 3.

- [ ] **Step 1: Write failing tests** in the new `MyBookingsPage.test.tsx` (same `MemoryRouter` + `QueryClientProvider` wrapper and URL-routed `apiFetch` mock as Task 3):
  - `"renders the rider's bookings and requests page 1"`: envelope with one booking (`ride.originLabel` "Ahmedabad"); text found; first call `"/api/bookings/mine?page=1&pageSize=20"`.
  - `"shows an explicit empty state"`: `total: 0` → `You haven't booked any rides yet.`
  - `"shows the range and moves to the next page"`: `total: 45` → `Showing 1–20 of 45 bookings`; clicking `Next` requests `page=2`.

- [ ] **Step 2: Run to verify they fail**

Run: `cd web && npx vitest run src/pages/MyBookingsPage.test.tsx`
Expected: FAIL.

- [ ] **Step 3: Implement** `MyBookingsPage` exactly as Task 3 does for rides: `useListParams([] as const)`, query key `["bookings", "mine", list.query]`, `/api/bookings/mine?${list.query}`, `keepPreviousData`, `useClampPage`, render `data.items`, `<Pagination noun="bookings" ... />`. The cancel handler's `refetchQueries({ queryKey: ["bookings", "mine"] })` stays.

- [ ] **Step 4: Add one note to `CLAUDE.md`** (under "Bookings and the audit trail"): `GET /api/rides/mine` and `GET /api/bookings/mine` are server-side paginated (`page`, `pageSize` ≤ 50, default 20, same `{ items, total, page, pageSize }` envelope as the admin lists, newest first with an `id` tiebreak; schema in `src/lib/pagination.ts`), and `MyRidesPage`/`MyBookingsPage` reuse `useListParams`/`Pagination`.

- [ ] **Step 5: Full verification**

Run, with Postgres up (`docker compose up -d db`):
```bash
npx tsc -p tsconfig.json --noEmit
npm test            # then: npm run db:seed
cd web && npm run build && npm test
```
Expected: type-check and build clean; backend failures limited to the ones CLAUDE.md lists as known; web tests fail only on `SignupPage` "submits the form…" (pre-existing on `main`) and, possibly, the `MyRidesPage` cancel test.

- [ ] **Step 6: Commit**

```bash
git add web/src/pages/MyBookingsPage.tsx web/src/pages/MyBookingsPage.test.tsx CLAUDE.md
git commit -m "feat(web): paginate My bookings, document paginated my-lists"
```
