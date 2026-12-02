# Admin Rides: Bookings and Layout Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On the admin "All rides" page, stop the table being cut off, show how many riders booked each ride, and let an admin expand a ride to see every rider's details.

**Architecture:** `GET /api/admin/rides` gains a `bookedCount` per ride from one grouped query; a new admin-only `GET /api/admin/rides/:id/bookings` returns one ride's bookings with rider contact. The web admin pages get a wider container (the root cause of the cut-off table is `Layout`'s narrow `max-w-3xl` main column), and each ride row expands to a panel that loads the bookings on demand.

**Tech Stack:** Express + Prisma (backend), React + Tailwind + TanStack Query (web).

**Spec:** Agreed in conversation on 2026-10-27 (no separate document; summary below). Related: [CLAUDE.md](../../../CLAUDE.md) "Admin module".

## Global Constraints

- The admin module stays **read-only**; every route stays behind `requireRole("ADMIN")` (inherited from `adminRouter.use(...)`).
- **No new automated tests** (owner's explicit decision). Verify with `npx tsc -p tsconfig.json --noEmit`, `cd web && npm run build && npm test`, and the manual checks below.
- Do **not** `git commit` unless the owner asks.
- `bookedCount` = bookings with status `CONFIRMED`, from **one** grouped query for the page's ride ids (no query per ride).
- Bookings endpoint: every booking on the ride (confirmed and cancelled), oldest first with `id` tiebreak; returns `name`, `email`, `phone` of the rider for all of them (admin sees contact for cancelled too, owner-approved); 404 `NotFoundError("Ride not found")` for an unknown ride.
- Only `/admin/*` pages get the wider container; rider and driver pages keep `max-w-3xl`.
- Vehicle column becomes compact (make + model on one line, plate beneath in small text); on narrow screens the table keeps its horizontal scroll.
- Update the Swagger JSDoc for both routes and CLAUDE.md's "Admin module".

## Review Focus

1. A ride with no bookings: the expanded panel says "No bookings yet", not an empty box.
2. Unknown or malformed ride id on the bookings endpoint: 404, never 500.
3. A non-admin (rider/driver) calling either endpoint: 403.
4. A failed bookings fetch inside the panel shows an error message in the panel and doesn't break the table.
5. A page of rides where some have bookings and some don't: `bookedCount` is `0`, never missing or `undefined`.

---

### Task 1: Backend: `bookedCount` and the ride bookings endpoint

**Files:**
- Modify: `src/modules/admin/admin.service.ts:61-70` (`getAllRides`) and add a new function
- Modify: `src/modules/admin/admin.controller.ts`
- Modify: `src/modules/admin/admin.routes.ts:44-75` (Swagger for `/rides`, new route after it)

**Interfaces:**
- Consumes: `NotFoundError` from `src/lib/AppError.ts`; `prisma` from `src/lib/prisma`.
- Produces: each item of `GET /api/admin/rides` has `bookedCount: number`; `getRideBookings(rideId: string): Promise<AdminRideBooking[]>` with `AdminRideBooking = { id: string; status: "CONFIRMED" | "CANCELLED"; costShare: Prisma.Decimal (JSON string); createdAt: Date; cancelledAt: Date | null; rider: { id: string; name: string; email: string; phone: string } }`; route `GET /api/admin/rides/:id/bookings` returning that array. Task 2 consumes both.

- [ ] **Step 1: `getAllRides`.** After the existing `findMany`/`count`, run `prisma.booking.groupBy({ by: ["rideId"], where: { rideId: { in: <item ids> }, status: "CONFIRMED" }, _count: { _all: true } })` (skip it when there are no items) and return items as `{ ...ride, bookedCount: counts.get(ride.id) ?? 0 }`. Keep the `Paged` envelope.
- [ ] **Step 2: `getRideBookings(rideId: string)`.** Throw `NotFoundError("Ride not found")` if `prisma.ride.findUnique({ where: { id: rideId }, select: { id: true } })` is null; otherwise `prisma.booking.findMany({ where: { rideId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id, status, costShare, createdAt, cancelledAt, rider: { select: { id, name, email, phone } } } })`. No pagination (bounded by the ride's seats).
- [ ] **Step 3: Controller and route.** Add `getRideBookingsHandler(req, res)` calling the service with `req.params.id`, `res.status(200).json(...)`. In `admin.routes.ts` add `adminRouter.get("/rides/:id/bookings", asyncHandler(getRideBookingsHandler))` right after `/rides`, with a Swagger block (tag Admin, `cookieAuth`, path param `id`, 200 array of bookings with the fields above, 403 non-admin, 404 unknown ride). In the `/rides` block, add `bookedCount` to the description of the extra per-ride fields.
- [ ] **Step 4: Type-check.** `npx tsc -p tsconfig.json --noEmit`. Expected: exit 0, no output.
- [ ] **Step 5: Manual check (Review Focus 2, 3, 5).** `docker compose up -d db`, `npm run db:seed`, `npm run dev`. Log in as admin with a cookie jar (`admin@example.com` / `password123`, headers `Content-Type: application/json` and `X-Requested-With: XMLHttpRequest`). `curl -b /tmp/j 'localhost:3000/api/admin/rides?pageSize=5'`: every item has an integer `bookedCount` (0 for rides with no bookings). `curl -b /tmp/j localhost:3000/api/admin/rides/<a ride id>/bookings`: array (may be `[]`), riders include `email` and `phone`. `.../rides/not-a-real-id/bookings` → 404. Log in as a seeded rider and call both URLs → 403.

---

### Task 2: Frontend: wide admin layout and expandable rider details

**Files:**
- Modify: `web/src/components/Layout.tsx:85` (main container width)
- Create: `web/src/components/admin/RideBookingsPanel.tsx`
- Modify: `web/src/pages/admin/AdminRidesPage.tsx`

**Interfaces:**
- Consumes: `bookedCount` on each admin ride and `GET /api/admin/rides/:id/bookings` returning `AdminRideBooking[]` (Task 1); existing `apiFetch`, `ListLoading`, `ListError`, `formatVehicle`.
- Produces: `RideBookingsPanel({ rideId }: { rideId: string })` component used only by `AdminRidesPage`.

- [ ] **Step 1: Layout.** In `Layout`, read the path with `useLocation()` and render `<main className={`mx-auto px-6 py-8 ${pathname.startsWith("/admin") ? "max-w-7xl" : "max-w-3xl"}`}>`. Nothing else in `Layout` changes.
- [ ] **Step 2: `RideBookingsPanel`.** `useQuery<AdminRideBooking[]>({ queryKey: ["admin", "rides", rideId, "bookings"], queryFn: () => apiFetch(`/api/admin/rides/${rideId}/bookings`) })` (define the `AdminRideBooking` interface in this file with the fields from Task 1, dates as strings). Render: loading text; a `role="alert"` error line on failure (Review Focus 4); "No bookings yet" for an empty list (Review Focus 1); otherwise a compact table with columns Rider (name), Email, Phone, Status (green "Confirmed" / gray "Cancelled" badge), Fare share (`₹{costShare}`), Booked (`toLocaleString()`), Cancelled (`toLocaleString()` or "—").
- [ ] **Step 3: `AdminRidesPage`.** Add `bookedCount: number` to `AdminRide`. Add `expandedId` state (`string | null`, one open at a time). Vehicle cell: two lines, `{colour} {make} {model}` and, beneath in `text-xs text-gray-500`, the plate (use the `VehicleSummary` fields directly; keep `formatVehicle` import only if still used). Add a "Riders" column showing a button `{bookedCount} booked` (with a chevron) with `aria-expanded`, toggling `expandedId`. Wrap each ride in a keyed `React.Fragment`: the existing row, then, when expanded, a second `<tr>` whose single `<td colSpan={8}>` holds `<RideBookingsPanel rideId={ride.id} />`. Update `EmptyRow colSpan` to 8. Keep the `overflow-x-auto` wrapper.
- [ ] **Step 4: Build and tests.** `cd web && npm run build && npm test`. Expected: both succeed (`Layout.test.tsx` should be unaffected; if it needs a router context change for `useLocation`, it already renders inside a router, fix minimally if not).
- [ ] **Step 5: Manual check.** With backend and `cd web && npm run dev` running, log in as admin and open `/admin/rides`: all columns including Status are visible at normal desktop width with no sideways scroll; rows are compact. A ride with bookings shows `N booked`; clicking expands the rider table with email, phone, status, fare share and times; clicking again collapses it; opening a ride with none shows "No bookings yet". Check `/rides` as a rider is still narrow, and the admin Users page also uses the wider container. At phone width the table still scrolls sideways inside its box.
- [ ] **Step 6: CLAUDE.md.** In "Admin module", note `bookedCount` on `/rides`, the new `GET /api/admin/rides/:id/bookings` (full rider contact, confirmed and cancelled), and that `Layout` widens admin pages. Do not commit.
