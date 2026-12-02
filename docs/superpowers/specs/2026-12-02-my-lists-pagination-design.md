# Pagination for "My rides" (driver) and "My bookings" (rider)

Status: approved (short design, small change).

## Intent
`GET /api/rides/mine` and `GET /api/bookings/mine` return every row as a bare array, and
`MyRidesPage` / `MyBookingsPage` render all of it. The lists grow without bound (the bookings
one also joins ride, driver and vehicle). Paginate both, server-side.

## Goals
- Both endpoints accept `page` / `pageSize` and return the admin envelope
  `{ items, total, page, pageSize }`.
- Both pages use the existing admin list machinery (`useListParams`, `useClampPage`,
  `Pagination`): page and size live in the URL query string.

## Non-goals
- Status filters or search on these two pages.
- Changing admin lists, or moving the admin components out of `components/admin/`.

## Approaches
1. **Server-side pagination reusing the admin envelope and hooks (chosen).** One pattern across
   the app, bounded queries, URL-addressable pages.
2. Client-side slicing of the full array: no API change, but the query and payload stay
   unbounded, which is the actual problem.
3. Cursor pagination: better for infinite scroll, but the admin lists already use page numbers
   and these lists are small enough that offset paging is fine.

## Design
- **Shared schema:** `src/lib/pagination.ts` exports a Zod `pageQuerySchema`
  (`page` default 1; `pageSize` default 20, max 50) and a helper for `skip`/`take`.
  Admin keeps its own schema (default 50, max 200); not touched.
- **Rides:** `getMyRides(driverId, { page, pageSize })` runs `findMany` (+ `include: { vehicle: true }`
  as today) and `count` for `{ driverId }`, ordered `createdAt desc, id desc`.
- **Bookings:** `getMyBookings(riderId, { page, pageSize })` likewise for `{ riderId }`, same ordering;
  the response mapping (contact and vehicle only for `CONFIRMED`) is unchanged and applied to `items`.
- **Routes:** `validateQuery(pageQuerySchema)` on both; Swagger blocks updated to the envelope and
  the two query params. The old bare-array response is removed (only our frontend consumes it).
- **Frontend:** both pages call `useListParams([])`, query key includes `list.query`, render
  `<Pagination noun="rides" | "bookings" />`, and call `useClampPage`. Cancel / complete / edit
  refetch by the `["rides","mine"]` / `["bookings","mine"]` prefix, which still matches.
- **Docs:** CLAUDE.md gets a line noting these two lists are paginated.

## Tests (TDD)
- Integration: change the `GET /api/rides/mine` test to expect the envelope; add paging tests
  (second page, no overlap, `total`, bad `pageSize` is a 400) for rides and bookings.
- Frontend: update `MyRidesPage.test.tsx` mocks to the envelope. Its "cancels a ride and refetches
  the list" test already fails on `main` (unrelated); not in scope to fix.

## Left to the builder
Exact Swagger wording, test fixtures, and the empty-state copy on a past-the-end page.
