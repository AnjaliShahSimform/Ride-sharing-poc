# In-app notifications over SSE Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A stored per-user notification inbox, shown in a navbar bell and a full page, that updates live over Server-Sent Events, fed by the same six events that send emails today.

**Architecture:** `notify.ts` writes one `Notification` row per recipient inside the caller's transaction. After the transaction commits, the row is published through an in-process hub (and Redis pub/sub when `REDIS_URL` is set) to that user's open SSE streams. The inbox is the source of truth and the replay: the web client refetches the unread count on every (re)connect and on tab focus, so a missed live push is harmless.

**Tech Stack:** Express + Prisma/Postgres + optional Redis (`redis` npm client), Vitest + Supertest; React + Vite + TanStack Query + Tailwind, Vitest + Testing Library.

**Spec:** [docs/superpowers/specs/2026-12-09-in-app-notifications-sse-design.md](../specs/2026-12-09-in-app-notifications-sse-design.md) (binding; this plan argues from it).

## Global Constraints

- Work on a branch `feat/in-app-notifications-sse`, never on `main`. Commit the spec and this plan on it first.
- Integration tests wipe the DB and refuse non-local databases. `.env` and the shell `DATABASE_URL` currently point at **Neon**. Before running any integration test or `prisma migrate dev`, the controller must get the user's OK to back up `.env` outside the repo and point it at local Postgres (`postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public`, `docker compose up -d db`), and restore it byte-identical at the end. Raw `prisma` commands need `DATABASE_URL=...5433...` prefixed explicitly (a shell var beats `.env`). Never run anything that writes to Neon.
- `notify.ts` stays the only place that decides who gets which notification; emails are unchanged.
- A notification row exists if and only if the causing change committed (written inside the same transaction); the live push happens only after commit, never on rollback.
- Notification text never contains a phone number.
- The stream endpoint is `requireAuth` only (a `GET`, so `writeLimiter` does not apply). Max **5** concurrent streams per user; the oldest gets `event: evicted` then is closed. Heartbeat comment every `SSE_HEARTBEAT_MS` (default 25000). Each stream ends when its JWT's `exp` passes.
- Redis stays optional and fail-open; the server must boot with it absent or down.
- Lock order is untouched: only inserts are added, no new row locks on `Ride`/`Booking`/`Vehicle`.
- Errors are `AppError` subclasses (`NotFoundError` etc.); async handlers use `asyncHandler`; input validated with Zod; new routes get `@swagger` JSDoc.
- Strict TDD for new endpoints; unit tests never touch the DB; extend `resetDb()` for the new table.
- `web/` shares no imports with `src/`.

## Review Focus

Behaviours the spec implies that no happy-path test would catch, most likely first; each has its test in the owning task.

1. **A rolled-back booking leaves no notification and pushes nothing** (e.g. the 409 "not enough seats" path). Task 6.
2. **Another user's notification id** on `POST /:id/read` is a 404 and the row stays unread; read-all touches only the caller's rows. Task 2.
3. **Stream cleanup:** a client disconnect, token expiry or eviction leaves no leaked connection or timer; server shutdown is not blocked by open streams (`server.close` never calls back while an SSE response is open). Tasks 3, 4, 5.
4. **No eviction/reconnect storm:** an `evicted` tab does not reconnect until visible again; 5 failed opens in a row stop the retries. Task 7.
5. **Duplicate or lost live delivery:** with Redis a message is delivered exactly once (via the subscriber), and falls back to local delivery if `PUBLISH` throws. Task 5.

---

### Task 1: Data model, env flags, test helper

**Files:**
- Modify: `prisma/schema.prisma`, `src/config/env.ts`, `tests/integration/testDb.ts`
- Create: `prisma/migrations/20261209100000_add_notifications/migration.sql`
- Test: `tests/integration/inbox.test.ts` (created here, extended by later tasks)

**Interfaces:**
- Produces: Prisma model `Notification` (`id` uuid pk; `userId` FK → `User` `onDelete: Cascade`; `type`, `title`, `body`, `link` text; `readAt` nullable timestamptz; `createdAt` default now) and `User.notifications Notification[]`; `env.IN_APP_NOTIFICATIONS_ENABLED: boolean` (default `true`); `env.SSE_HEARTBEAT_MS: number` (default `25000`).

- [ ] **Step 1: Write the failing test** in `tests/integration/inbox.test.ts` (`beforeEach(resetDb)`):
  `it("deleting a user deletes their notifications")` — create a user and a `prisma.notification.create({ data: { userId, type: "RIDE_COMPLETED", title: "t", body: "b", link: "/bookings/mine" } })`, delete the user, expect `prisma.notification.count()` to be `0`.
- [ ] **Step 2: Run** `npx vitest run tests/integration/inbox.test.ts` — Expected: FAIL (`prisma.notification` is undefined).
- [ ] **Step 3: Add the model to `schema.prisma`** and write the migration SQL by hand: the table, an index `(userId, createdAt DESC, id DESC)`, and a partial index `ON "Notification" ("userId") WHERE "readAt" IS NULL` (follow the precedent of `20261015120000_one_confirmed_booking_per_rider`: a partial index Prisma cannot express is declared only in the migration, with a comment saying so). Apply it with `DATABASE_URL=<local> npx prisma migrate deploy`, then `npm run prisma:generate`.
- [ ] **Step 4: Add the env vars** in `src/config/env.ts` following the existing boolean pattern (`IN_APP_NOTIFICATIONS_ENABLED` defaults true; `SSE_HEARTBEAT_MS` a positive int coerced, default 25000). Add `await prisma.notification.deleteMany()` to `resetDb()` before `user.deleteMany()`.
- [ ] **Step 5: Run** the test file — Expected: PASS. Also `npx tsc -p tsconfig.json --noEmit`.
- [ ] **Step 6: Commit** `feat(notifications): Notification table and in-app env flags`.

---

### Task 2: Inbox service and REST API

**Files:**
- Create: `src/modules/inbox/types.ts`, `inbox.service.ts`, `inbox.controller.ts`, `inbox.routes.ts`, `inbox.schemas.ts`
- Modify: `src/app.ts` (mount `app.use("/api/notifications", inboxRouter)` with the other routers, before the 404 handler)
- Test: `tests/integration/inbox.test.ts`

**Interfaces:**
- Consumes: `pageQuerySchema`/`PageQuery`/`Paged`/`pageArgs` from `src/lib/pagination.ts`; `env.IN_APP_NOTIFICATIONS_ENABLED`.
- Produces (`types.ts`):
  ```ts
  export type NotificationType = "BOOKING_CONFIRMED" | "BOOKING_RECEIVED" | "BOOKING_CANCELLED"
    | "RIDE_CANCELLED" | "RIDE_COMPLETED" | "VEHICLE_REVIEWED";
  export interface NewNotification { type: NotificationType; title: string; body: string; link: string }
  export interface NotificationItem { id: string; type: NotificationType; title: string; body: string;
    link: string; createdAt: string /* ISO */; readAt: string | null }
  ```
- Produces (`inbox.service.ts`): `addNotification(tx: Prisma.TransactionClient, userId: string, input: NewNotification): Promise<void>` (inserts one row; a no-op when `IN_APP_NOTIFICATIONS_ENABLED` is false); `listNotifications(userId: string, query: PageQuery): Promise<Paged<NotificationItem>>`; `countUnread(userId: string): Promise<number>`; `markRead(userId: string, id: string): Promise<void>` (throws `NotFoundError` when no row with that `id` and `userId`); `markAllRead(userId: string): Promise<{ updated: number }>`; `toItem(row): NotificationItem`.
- Produces (HTTP, all `requireAuth`): `GET /api/notifications` (paginated envelope, newest first, `id` tiebreak), `GET /api/notifications/unread-count` → `{ count }`, `POST /api/notifications/:id/read` → 204, `POST /api/notifications/read-all` → `{ updated }`. `:id` must be a uuid (a non-uuid is a 400, via a Zod param schema or the same guard the other routers use).

- [ ] **Step 1: Write failing tests** (helpers: sign up users with `request.agent(app)` as `bookings.test.ts` does; insert rows with `prisma.notification.create` / `addNotification` inside `prisma.$transaction`):
  - `"lists only the caller's notifications, newest first, paginated"` — 3 rows for A, 1 for B; `GET ?pageSize=2` as A → `items.length 2`, `total 3`, `page 1`, items ordered by `createdAt` desc; none belong to B.
  - `"pageSize above 50 is a 400"`.
  - `"unread-count counts only the caller's unread rows"`.
  - `"POST /:id/read sets readAt once and is idempotent"` — first call 204 and `readAt` set; second call 204 and `readAt` unchanged.
  - `"marking someone else's notification read is a 404 and leaves it unread"`.
  - `"read-all marks only the caller's unread rows"` — returns `{ updated: 2 }`; B's row still unread.
  - `"every route requires login"` — 401 without the cookie.
- [ ] **Step 2: Run** — Expected: FAIL (404 on the routes).
- [ ] **Step 3: Implement** the files above. `markRead` is one `updateMany({ where: { id, userId, readAt: null }, data: { readAt: new Date() } })`; if `count` is 0, check existence scoped to `userId` and throw `NotFoundError` only if absent (so a repeat call is idempotent). `markAllRead` is one scoped `updateMany`. Routes: `inboxRouter.use(requireAuth, writeLimiter)` like `bookings.routes.ts`; add `@swagger` JSDoc for each route and a `Notification` schema.
- [ ] **Step 4: Run** the test file and `npx tsc --noEmit` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(inbox): notification list, unread count and mark-read endpoints`.

---

### Task 3: The connection hub

**Files:**
- Create: `src/modules/inbox/hub.ts`
- Test: `tests/unit/inboxHub.test.ts` (unit; no DB)

**Interfaces:**
- Consumes: `NotificationItem` from `types.ts`.
- Produces:
  ```ts
  export const MAX_STREAMS_PER_USER = 5;
  export interface SseEvent { event: string; id?: string; data: string }
  export interface StreamConnection { send(e: SseEvent): void; close(): void }
  export function addConnection(userId: string, conn: StreamConnection): () => void; // returns remove()
  export function deliver(userId: string, item: NotificationItem): void;
  export function closeAllConnections(): void;
  export function connectionCount(userId?: string): number;
  ```

- [ ] **Step 1: Write failing tests** with fake `StreamConnection`s (`vi.fn()` send/close):
  - `"deliver sends a notification event to every connection of that user only"` — `send` called with `{ event: "notification", id: item.id, data: JSON.stringify(item) }`; another user's connection not called.
  - `"remove() unregisters; a later deliver does not reach it"`; `connectionCount` drops.
  - `"a sixth connection evicts the oldest: it gets an evicted event and is closed"` — oldest `send` called with `{ event: "evicted", data: "{}" }` then `close` called; `connectionCount(user)` stays 5.
  - `"closeAllConnections closes every connection and empties the hub"`.
  - `"a throwing send does not stop delivery to the others and drops that connection"`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/inboxHub.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** `hub.ts` with a module-level `Map<string, Set<StreamConnection>>` (insertion order gives "oldest").
- [ ] **Step 4: Run** — Expected: PASS.
- [ ] **Step 5: Commit** `feat(inbox): in-process SSE connection hub with per-user cap`.

---

### Task 4: The SSE stream endpoint

**Files:**
- Create: `src/modules/inbox/stream.ts`
- Modify: `src/modules/inbox/inbox.routes.ts` (add `GET /stream` with `@swagger` JSDoc), `src/lib/jwt.ts` (add `exp?: number` to `JwtPayload`), `src/config/env.ts` only if Task 1 did not already expose `SSE_HEARTBEAT_MS`
- Test: `tests/integration/inboxStream.test.ts` (real HTTP)

**Interfaces:**
- Consumes: `addConnection`, `StreamConnection` (Task 3); `env.SSE_HEARTBEAT_MS` (read at connect time, so a test can change it); `req.user.exp` (seconds).
- Produces: `streamHandler(req: Request, res: Response): void`, wired as `GET /api/notifications/stream` behind `requireAuth`. Behaviour: headers `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`, `Connection: keep-alive`, `X-Accel-Buffering: no`, `res.flushHeaders()`; writes `retry: 5000\n\n` then `: connected\n\n`; each `SseEvent` written as `event:`/`id:`/`data:` lines and a blank line; a `: ping` comment every heartbeat; ends the response when `exp` passes; on `req` `close` it removes the connection and clears both timers.

- [ ] **Step 1: Write failing tests.** Start the app with `app.listen(0)` in `beforeAll` (close in `afterAll`); get the cookie by signing a user up with supertest and reading `set-cookie`; open the stream with `http.get({ port, path, headers: { Cookie } })` and read chunks:
  - `"responds with SSE headers and an initial retry hint"`.
  - `"a delivered notification arrives as an event with its id"` — call `deliver(userId, item)` from the hub; expect a chunk containing `event: notification`, `id: <id>` and the JSON.
  - `"emits a heartbeat comment"` — set `(env as { SSE_HEARTBEAT_MS: number }).SSE_HEARTBEAT_MS = 50`; expect `: ping` within ~300 ms (restore afterwards).
  - `"ends the stream when the token expires"` — sign a token with `jsonwebtoken` and `env.JWT_SECRET`, `expiresIn: 2`, same payload shape; the response `end`s within ~3 s.
  - `"a client disconnect removes the connection"` — after `req.destroy()`, `connectionCount(userId)` becomes 0 (poll up to 1 s).
  - `"a sixth stream evicts the first, which receives evicted"`.
  - `"requires login"` — 401 without a cookie.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement** `streamHandler`; the heartbeat and expiry timers must be cleared on every exit path (close, expiry, eviction, shutdown).
- [ ] **Step 4: Run** the new file plus `tests/integration/inbox.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(inbox): GET /api/notifications/stream (SSE)`.

---

### Task 5: Bus (Redis fan-out), post-commit collector, shutdown

**Files:**
- Create: `src/modules/inbox/bus.ts`, `src/modules/inbox/publishAfterCommit.ts`
- Modify: `src/modules/inbox/inbox.service.ts` (`addNotification` hands the new item to the collector), `src/server.ts` (start the subscriber; end streams before `server.close`)
- Test: `tests/unit/inboxBus.test.ts` (mocks `src/lib/redis` with `vi.mock`), `tests/integration/inbox.test.ts`

**Interfaces:**
- Consumes: `deliver`, `closeAllConnections` (Task 3); `redis` and `closeRedis` from `src/lib/redis.ts`; `addNotification` (Task 2).
- Produces:
  ```ts
  export const INBOX_CHANNEL = "inbox:notifications";
  export function publishAfterCommit<T>(work: () => Promise<T>): Promise<T>;
  export async function publishNotification(userId: string, item: NotificationItem): Promise<void>; // never throws
  export async function startInboxSubscriber(): Promise<void>;
  export async function stopInboxSubscriber(): Promise<void>;
  ```
- `publishAfterCommit(work)` runs `work` with a collector bound to that async call (suggested mechanism: `AsyncLocalStorage`); items passed to `addNotification` during `work` are collected; after `work` resolves each is passed to `publishNotification`; if `work` rejects nothing is published. Nested calls share the outermost collector. A call to `addNotification` outside any `publishAfterCommit` still writes its row and publishes nothing (the inbox covers it).

- [ ] **Step 1: Write failing tests.**
  - Unit (`inboxBus.test.ts`): `"without Redis, publishNotification delivers locally"`; `"with Redis, it PUBLISHes on INBOX_CHANNEL and does not deliver locally"`; `"if PUBLISH throws it falls back to local delivery"`; `"a subscriber message {userId,item} is delivered exactly once"`; `"a malformed subscriber message is ignored"`.
  - Integration (`inbox.test.ts`): `"publishAfterCommit publishes after the work resolves"` and `"publishes nothing when the work rejects"` — register a fake connection via `addConnection`, run a `prisma.$transaction` that calls `addNotification` inside `publishAfterCommit`, assert `send` called once after resolve and zero times after a thrown error (the row is also absent after the throw).
  - `"the collector survives a Prisma interactive transaction"` — the first test above already proves the context crosses `prisma.$transaction`; if it does not with `AsyncLocalStorage`, switch mechanism rather than weaken the test.
- [ ] **Step 2: Run** — Expected: FAIL.
- [ ] **Step 3: Implement.** `startInboxSubscriber`: when `redis` exists, create `redis.duplicate()`, connect without blocking boot (failure logged, never thrown), subscribe to `INBOX_CHANNEL` once it is ready (the shared client has `disableOfflineQueue`, so a subscribe while disconnected throws; subscribe from the `ready` event), parse `{ userId, item }` and call `deliver`. `stopInboxSubscriber` unsubscribes and closes it. In `server.ts` call `startInboxSubscriber()` after `app.listen` (not inside `startBackgroundJobs`, which also runs in the worker, where there are no streams), and call `closeAllConnections()` and `stopInboxSubscriber()` at the top of `shutdown()` before `server.close`.
- [ ] **Step 4: Run** the unit and integration files plus `npx tsc --noEmit` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(inbox): redis bus, publish-after-commit collector, clean shutdown`.

---

### Task 6: Wire the six events

**Files:**
- Modify: `src/modules/notifications/notify.ts`, `src/modules/bookings/bookings.service.ts` (`bookSeat`, `cancelBooking`), `src/modules/rides/rides.service.ts` (`cancelRide`/`completeRide` via `transitionRide`, and the per-ride transaction in `closeExpiredRides`), `src/modules/vehicles/vehicles.service.ts` (vehicle review)
- Test: `tests/integration/inboxEvents.test.ts`

**Interfaces:**
- Consumes: `addNotification`, `publishAfterCommit` (Tasks 2, 5). `notify.ts`'s function signatures do not change; each now also calls `addNotification` for the same recipients it emails (rider for `BOOKING_CONFIRMED`; driver for `BOOKING_RECEIVED`; the party who did not cancel for `BOOKING_CANCELLED`; every confirmed rider for `RIDE_CANCELLED`/`RIDE_COMPLETED`; the owner for `VEHICLE_REVIEWED`).
- Produces: each of the five service entry points runs its transaction inside `publishAfterCommit(() => ...)` (compose with the existing `invalidateSearchCacheAfter`, which already wraps `bookSeat`/`cancelBooking`/`cancelRide`/`completeRide`). Texts and links follow spec §6: titles carry the booking's own stretch (`fromLabel`/`toLabel`) and seats where the email does; `BOOKING_CANCELLED` links the driver to `/rides/mine` and the rider to `/bookings/mine`; ride events and booking events for riders link `/bookings/mine`; `BOOKING_RECEIVED` links `/rides/mine`; `VEHICLE_REVIEWED` links `/vehicles/mine` and includes the admin's note when rejected. **No phone number in any title or body.**

- [ ] **Step 1: Write failing tests** (sign up users, post a ride, drive the real endpoints, then read `prisma.notification`):
  - `"booking a seat notifies the rider (BOOKING_CONFIRMED) and the driver (BOOKING_RECEIVED)"` — one row each, correct `userId`, `type`, `link`, `readAt` null.
  - `"a rider cancelling notifies the driver; a driver cancelling a booking notifies the rider"`.
  - `"cancelling a ride notifies every confirmed rider"`; `"completing a ride notifies every confirmed rider"` (move `departureTime` into the past with `prisma.ride.update`).
  - `"closeExpiredRides auto-completion notifies the riders"`.
  - `"a vehicle review notifies the owner"` (create the vehicle with Prisma and call the admin review endpoint with its `reviewVersion`; if documents are needed, insert `VehicleDocument` rows directly).
  - `"no notification title or body contains a phone number"` — across all rows above, assert no `/\d{10}/` match and not the test users' phones.
  - `"a booking that fails with 409 (no seats left) creates no notification and delivers nothing"` — register a fake hub connection for the rider first.
  - `"a successful booking is delivered live to the registered connection after commit"` — proves the collector context crosses the real service path.
- [ ] **Step 2: Run** `npx vitest run tests/integration/inboxEvents.test.ts` — Expected: FAIL.
- [ ] **Step 3: Implement** as described; keep each notification text to one sentence and share a small helper for the stretch/seats wording rather than copy-pasting.
- [ ] **Step 4: Run** the whole backend suite `npm test`. Expected: the new tests pass; the only failures are the known pre-existing ones (rides "completes the driver's own scheduled ride", four `admin.test.ts` `.length` tests).
- [ ] **Step 5: Commit** `feat(inbox): notify the six events in-app, published after commit`.

---

### Task 7: Web data layer and stream hook

**Files:**
- Modify: `web/src/lib/api.ts` (export `apiUrl(path: string): string` = `API_BASE_URL + path`)
- Create: `web/src/lib/notifications.ts` (types mirroring the backend, duplicated on purpose), `web/src/hooks/useNotifications.ts`, `web/src/hooks/useNotificationStream.ts`
- Test: `web/src/hooks/useNotificationStream.test.tsx`, `web/src/hooks/useNotifications.test.tsx`

**Interfaces:**
- Produces: `NotificationItem` (as in Task 2) and `Paged<T>`; query keys `["notifications","unread"]` → `{ count: number }` and `["notifications","list", page, pageSize]`; `useUnreadCount(): UseQueryResult<{count:number}>`; `useNotificationList(page: number, pageSize: number)`; `useMarkRead(): (id: string) => Promise<void>` and `useMarkAllRead(): () => Promise<void>` (each `POST`s via `apiFetch`, then invalidates both query families); `useNotificationStream(enabled: boolean): void`.
- `useNotificationStream` behaviour (spec §5.6): when `enabled` and `typeof EventSource !== "undefined"`, open `new EventSource(apiUrl("/api/notifications/stream"), { withCredentials: true })`. On `notification`: add 1 to the cached unread count and invalidate the list queries. On `open`: reset the failure counter and backoff, and refetch the unread count (catch-up). On `error`/close: first `apiFetch("/api/notifications/unread-count")` (this performs the shared token refresh; if it throws, stop), then reopen after a backoff of 1 s doubling to 30 s. On an `evicted` event: close and do **not** reconnect until `document.visibilitychange` (visible) or `window` `focus`. After 5 consecutive attempts that never reached `open`, stop and wait for the same visibility/focus trigger. Visibility/focus also refetches the unread count and the lists. Cleanup on unmount closes the source and clears timers and listeners.

- [ ] **Step 1: Write failing tests** with a `FakeEventSource` class installed on `globalThis` (records instances, exposes `emit(type, data)`, `fail()`), `vi.useFakeTimers()`, and `apiFetch` mocked:
  - `"a notification event bumps the cached unread count and invalidates the list"`.
  - `"an error calls the unread-count fetch before reopening, after a 1s backoff"`, and `"the backoff doubles up to 30s and resets after an open"`.
  - `"an evicted event closes the source and does not reconnect"`, then `"it reconnects when the tab becomes visible"`.
  - `"five failed opens in a row stop the retries until the tab is visible again"`.
  - `"if the refresh call throws, no new EventSource is created"`.
  - `"does nothing when EventSource is undefined or enabled is false"`; `"unmount closes the source and clears timers"`.
  - `useMarkRead`: `"posts to /api/notifications/:id/read and refreshes the queries"`.
- [ ] **Step 2: Run** `cd web && npx vitest run src/hooks` — Expected: FAIL.
- [ ] **Step 3: Implement.** Keep the reconnect logic in one small state machine inside the hook (refs for attempt count and timers); do not put it in components.
- [ ] **Step 4: Run** the hook tests and `cd web && npx tsc --noEmit` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(web): notification queries and SSE stream hook with bounded reconnect`.

---

### Task 8: Bell, panel, page, routes

**Files:**
- Create: `web/src/components/NotificationBell.tsx`, `web/src/pages/NotificationsPage.tsx`
- Modify: `web/src/components/Layout.tsx` (render the bell for any logged-in user, between the nav links and the profile chip), `web/src/main.tsx` (route `/notifications` inside the `Layout` children)
- Test: `web/src/components/NotificationBell.test.tsx`, `web/src/pages/NotificationsPage.test.tsx`; the existing `Layout.test.tsx` must keep passing (mock or stub the bell's data hooks there; `EventSource` is absent in jsdom and the hook must tolerate that)

**Interfaces:**
- Consumes: Task 7 hooks; `useListParams`, `useClampPage`, `Pagination`, `ListMessages` from the existing admin components; `NavLink`/`useNavigate` from react-router.
- Produces: `NotificationBell` (calls `useNotificationStream(true)` and `useUnreadCount()`); `NotificationsPage` (paginated list, page in the URL via `useListParams`).
- Behaviour: badge shows the unread count, `9+` above 9, hidden at 0, with an accessible label ("N unread notifications"). Clicking the bell toggles a panel (closes on outside click and Escape) listing the latest 10 (`useNotificationList(1, 10)`), unread items marked; each item shows title, body and relative time; clicking an item calls `markRead(id)` then navigates to its `link`. "Mark all read" calls `markAllRead`. "See all" links to `/notifications`. Empty state "No notifications yet". `NotificationsPage` shows the same item rendering with pagination, loading and error states like `MyBookingsPage`.

- [ ] **Step 1: Write failing tests** (mock `apiFetch`/the hooks module, `MemoryRouter`, `QueryClientProvider`):
  - `"shows no badge at 0, the count at 1..9, and 9+ above 9"`.
  - `"opens a panel with the latest notifications and an empty state"`.
  - `"clicking an item marks it read and navigates to its link"`.
  - `"Mark all read calls the API"`; `"See all links to /notifications"`; `"Escape closes the panel"`.
  - `NotificationsPage`: `"renders the paginated list and moves to page 2"`; `"shows an error message when loading fails"`.
  - `Layout.test.tsx`: still green with the bell present.
- [ ] **Step 2: Run** `cd web && npx vitest run` for those files — Expected: FAIL.
- [ ] **Step 3: Implement**, matching the Tailwind style of the existing navbar and pages; no toast, no sound.
- [ ] **Step 4: Run** `cd web && npm test` and `cd web && npm run build` — Expected: PASS except the known `SignupPage` "submits the form" failure.
- [ ] **Step 5: Commit** `feat(web): notification bell, panel and notifications page`.

---

### Task 9: Docs and end-to-end check

**Files:**
- Modify: `CLAUDE.md` (a new "In-app notifications (inbox + SSE)" section next to "Email notifications": data model, the post-commit rule, hub/Redis behaviour and the known limits from spec §10, the stream's cap/heartbeat/expiry/eviction rules, the web reconnect rules, new env vars, a line in the search-cache-style "adding a new write path" guidance: a new event must call `addNotification` inside the transaction and run under `publishAfterCommit`)
- Check: Swagger JSDoc present for all five routes (`/api-docs` renders them)

- [ ] **Step 1: Write the CLAUDE.md section** (concise, same register as its neighbours) and update the project-overview paragraph's list of completed features.
- [ ] **Step 2: By-hand check** (needs the local `.env` switch from Global Constraints; start `docker compose up -d db rabbitmq mailpit redis`, seed locally with `env -u DATABASE_URL -u DIRECT_URL npm run db:seed`, run both dev servers): in two browsers, log in as a driver and a rider; the rider books a seat; the driver's bell badge increments with no refresh and the item links to My rides; clicking it marks it read; reload keeps the state. Also: stop and restart the API, and the bell reconnects and shows the right count; open 6 tabs as one user and confirm the oldest stops reconnecting instead of looping. Report what was and wasn't verified.
- [ ] **Step 3: Run** the full backend and web suites; report the exact pass/fail counts and confirm the failures are only the known pre-existing ones.
- [ ] **Step 4: Commit** `docs: in-app notifications (inbox + SSE)`.
