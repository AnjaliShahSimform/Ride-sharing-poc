# In-app notifications over SSE — design

Status: draft for approval. Date: 2026-12-09.

## 1. Intent

Today every important event (a booking, a cancellation, a ride finishing, a vehicle review)
reaches a user only as an **email**. The app itself shows nothing: a driver sitting on "My
rides" does not learn that a rider just booked until they refresh or read their mail.

The user wants BlaBlaCar-style in-app notifications: a **bell in the navbar** with an unread
count and a list, that **updates live** while the app is open, using **Server-Sent Events
(SSE)**. BlaBlaCar's own design is not public, so this is the standard inbox-plus-live-push
pattern, not a copy of theirs.

## 2. Goals, non-goals, anti-goals

Goals
- A stored **inbox** per user (the source of truth), shown in a navbar bell and a full page.
- **Live delivery** of new notifications to every open tab of that user over SSE.
- Notifications exist **if and only if** the change that caused them committed (same rule as
  the outbox and the audit log).
- Nothing is ever *only* live: a user who was offline, asleep (Render's free instance sleeps)
  or disconnected sees everything in the inbox on the next load.
- Same six events that send emails today, decided in the same place (`notify.ts`).

Non-goals (explicitly out of scope)
- Browser/OS push (Web Push), mobile push, SMS.
- Per-type notification preferences, muting, digests.
- Chat/messaging between users. Toast pop-ups (the bell badge is the live signal in v1).
- Replacing or changing the emails: they keep working exactly as now.
- Retention/cleanup of old notifications (no job in v1; the list is paginated).
- Server-side replay by `Last-Event-ID` (the inbox *is* the replay, see §5).

Anti-goals (would make this a failure even if it technically works)
- A notification for a change that rolled back, or a duplicate/ghost one.
- One user ever receiving another user's notification, on the stream or via the REST API.
- Contact details (phone numbers) stored in or pushed through notifications.
- A stalled or flooded server: unbounded open connections per user, a stream that never
  ends, or a reconnect storm.

## 3. Approaches considered

Delivery of an event to the web process that holds the user's connection:

1. **In-process emitter, plus Redis pub/sub when `REDIS_URL` is set (chosen).** On Render's
   free plan the worker runs inside the web process (`RUN_WORKER_IN_PROCESS=true`), so a plain
   in-process hub already reaches every connection. Redis pub/sub is used only when present,
   which covers the `docker-compose` layout where the worker is a separate process. Redis is
   already an optional, fail-open dependency in this codebase.
2. **Postgres `LISTEN/NOTIFY`.** No Redis needed, but it needs a long-lived connection on
   `DIRECT_URL` (Neon's pooled `DATABASE_URL` does not support it) and a new reconnect/
   health story. Rejected: more new machinery than option 1.
3. **Client polling every N seconds.** Simplest, but it is not SSE and it is not live.
   Rejected.

The user chose option 1.

## 4. Data model

New table `Notification` (additive migration; no backfill, past events cannot be rebuilt):

| column | type | notes |
|---|---|---|
| `id` | uuid, PK | |
| `userId` | FK → `User`, `onDelete: Cascade` | the recipient |
| `type` | text | one of the six types in §6; lets the UI pick an icon |
| `title` | text | short, final text (a snapshot, like `Booking.fromLabel`) |
| `body` | text | one sentence, final text |
| `link` | text | an in-app path the UI navigates to on click (e.g. `/bookings/mine`) |
| `readAt` | timestamptz, null | null = unread |
| `createdAt` | timestamptz, default now | |

Indexes: `(userId, createdAt DESC, id DESC)` for the list; a partial index on `(userId)
WHERE "readAt" IS NULL` for the unread count. Title/body/link are stored rendered, not
re-derived at read time, so a later rename or template change never rewrites history.
`tests/integration/testDb.ts`'s `resetDb()` must delete the table (extend the helper).

## 5. How it works

### 5.1 Writing (the inbox)
`notify.ts` already decides who gets which email inside the caller's transaction. Each of its
functions additionally writes one `Notification` row per recipient **in that same
transaction** through a new `addNotification(tx, userId, { type, title, body, link })`. A
flag `IN_APP_NOTIFICATIONS_ENABLED` (default on) exists as a kill switch only; it is
independent of `NOTIFICATIONS_ENABLED` (which `vitest.config.ts` turns off for email), so the
integration suite exercises the inbox. The call sites are the five that already call
`notify.ts`: `bookSeat`, `cancelBooking`, `transitionRide`, `closeExpiredRides` and the
vehicle review.

### 5.2 Publishing (live)
The live push must happen **after the transaction commits**, never inside it (same rule as
`invalidateSearchCacheAfter`): publishing inside would announce a notification that a
rollback then removes. `addNotification` records the new row for publication, and each of the
five transactions publishes its recorded rows once it has committed. The mechanism is the
builder's choice (for example a `WeakMap` keyed by the transaction client plus a wrapper
around the `$transaction` call); the requirement is "publish after commit, never on rollback".
A crash between commit and publish loses only the live push; the row is in the inbox.

### 5.3 The hub and Redis
A module-level hub keeps `Map<userId, Set<connection>>`.
- `publish(item)` with `REDIS_URL` set: `PUBLISH` on one channel with `{ userId, item }`. Every
  **web** process holds a subscriber connection (a duplicate of the shared client) and
  delivers received messages to its local connections, including a message it published
  itself (so there is exactly one delivery path, no double delivery). If the `PUBLISH` fails
  (Redis down, instant failure because the offline queue is disabled) fall back to delivering
  to local connections directly.
- Without Redis: deliver to local connections directly.
- The subscriber starts with the web server; the separate worker process only publishes.
- Known limit: with a separate worker **and** no Redis, a notification created by the expiry
  job (auto-complete) is not pushed live; it is in the inbox and appears on the next fetch.

### 5.4 The stream — `GET /api/notifications/stream`
- `requireAuth` (so an unverified phone is a 403 like everything else). Response headers:
  `Content-Type: text/event-stream`, `Cache-Control: no-cache, no-transform`,
  `Connection: keep-alive`, `X-Accel-Buffering: no`; flush headers immediately.
- On connect send `retry: 5000` and a comment line, then for every new notification:
  `event: notification`, `id: <notification id>`, `data: <the notification as JSON>`
  (`id, type, title, body, link, createdAt, readAt: null`).
- **Heartbeat:** a comment line (`: ping`) every 25 s so proxies (Render) do not close an idle
  connection.
- **Ends at token expiry.** The access cookie is a 15-minute JWT and `EventSource` cannot
  refresh it, so the server closes each stream when the JWT's `exp` passes. The client then
  reconnects (§5.6). A stream also ends on client disconnect (always clean up) and on server
  shutdown.
- **Cap:** at most 5 concurrent streams per user; a sixth connection evicts the oldest. Before
  closing the evicted stream the server sends `event: evicted` so the client can tell an
  eviction from a normal end (see §5.6: an evicted tab must not reconnect on its own, or six
  tabs would evict each other in a loop).
- Counts against `globalLimiter` once per connect only (it is a `GET`); it is not a
  "write", so `writeLimiter` does not apply.
- No server-side replay: the stream carries only what happens while connected.

### 5.5 REST (all `requireAuth`, user-scoped; add Swagger JSDoc)
- `GET /api/notifications` — paginated like `GET /api/bookings/mine`: `page`, `pageSize`
  (default 20, max 50, else 400), `{ items, total, page, pageSize }`, newest first, `id`
  tiebreak (`src/lib/pagination.ts`).
- `GET /api/notifications/unread-count` → `{ count }`.
- `POST /api/notifications/:id/read` — sets `readAt` if null; idempotent. A notification that
  is not the caller's is a **404** (never reveal that it exists). Done as one conditional
  `updateMany` scoped by `id` and `userId`.
- `POST /api/notifications/read-all` — marks all of the caller's unread rows read.
Module location: a new `src/modules/inbox/` following the routes/controller/service/schemas
pattern (the existing `src/modules/notifications/` is the email pipeline and stays as is);
`notify.ts` calls the inbox service.

### 5.6 The web client
- `Layout` renders a `NotificationBell` for every logged-in, phone-verified user, admins
  included (it is simply empty for them).
- A hook opens `new EventSource(API_BASE_URL + "/api/notifications/stream", { withCredentials:
  true })` while the user is logged in. On a `notification` event it increments the unread
  count and prepends the item in the react-query cache.
- **Reconnect.** `EventSource` does not retry after an HTTP error such as a 401, and the
  server ends every stream at token expiry, so on any `error`/close the client first calls
  `GET /api/notifications/unread-count` through `apiFetch` (which performs the shared token
  refresh on a 401), then opens a new `EventSource`, with a backoff (1 s doubling to 30 s,
  reset on a successful open). If the refresh fails the user is logged out as today; the
  stream is not retried.
- **When the client stops reconnecting** (so there is no storm). It does not reconnect on its
  own after an `evicted` event; it reopens only when the tab next becomes visible or gains
  focus, which is a user action and evicts some other tab's stream once, not in a loop. It
  also stops after 5 consecutive attempts that never reached "open" (for example a 403 for an
  unverified phone, or 429s), and again waits for the tab to become visible or focused. The
  catch-up fetches below still run on focus, so the bell stays correct without a stream.
- **Catch-up.** On every (re)open the client refetches the unread count, and the list if the
  panel is open; it does the same when the tab regains focus. This is what makes a missed live
  push harmless.
- **Bell UI.** A badge with the unread count (shows `9+` above 9, hidden at 0). Clicking opens
  a panel with the latest 10, unread ones marked, a "Mark all read" action and a "See all"
  link. Clicking an item marks it read and navigates to its `link`. A `/notifications` page
  shows the full paginated list (reuse `useListParams`, `useClampPage`, `Pagination`,
  `ListMessages`).
- Tabs are independent: each holds its own stream (hence the per-user cap).

## 6. Events and their text

Recipients and wording are the builder's to finalise in these terms (no phone numbers; names
and the stretch labels only; amounts as in the emails):

| type | recipient | title | link |
|---|---|---|---|
| `BOOKING_CONFIRMED` | the rider | Booking confirmed — N seat(s), A → B, total ₹X | `/bookings/mine` |
| `BOOKING_RECEIVED` | the driver | New booking — "<rider> booked N seat(s) A → B" | `/rides/mine` |
| `BOOKING_CANCELLED` | whichever party did **not** cancel | "<other> cancelled the booking A → B" | driver: `/rides/mine`, rider: `/bookings/mine` |
| `RIDE_CANCELLED` | every confirmed rider | "<driver> cancelled the ride A → B" | `/bookings/mine` |
| `RIDE_COMPLETED` | every confirmed rider | ride completed, A → B | `/bookings/mine` |
| `VEHICLE_REVIEWED` | the vehicle's owner | vehicle approved / rejected (+ the admin's note when rejected) | `/vehicles/mine` |

A and B are the booking's own stretch labels, as in the emails. Notification text never
contains a phone number: the linked page already shows contact details to those entitled to
them.

## 7. Constraints and rules this must respect (from CLAUDE.md)
- Strict TDD for new endpoints; unit tests never touch the DB; extend `resetDb()`.
- Errors via `AppError` subclasses; async handlers in `asyncHandler`; Zod schemas for input.
- Lock order is untouched: the inbox writes add rows only, taking no new row locks on
  `Ride`/`Booking`/`Vehicle`.
- Redis stays optional and fail-open; the web server must boot with it absent or down.
- `web/` shares no imports with `src/`; its URL/headers are duplicated on purpose.
- Update CLAUDE.md (a section like the other modules) and the Swagger JSDoc.
- Deploy is additive (a new table, no change to existing ones), so old code can run against
  the new schema and no ordering runbook is needed beyond running the migration.

## 8. Testing
- **Backend integration:** each of the six events writes the right row(s) for the right
  user(s) with no phone number in the text; a failed/rolled-back booking writes none; list is
  paginated and user-scoped; unread-count; read and read-all; marking another user's
  notification is a 404 and changes nothing; the migration applies on the existing schema.
- **Hub unit tests:** fan-out to all of a user's connections and only theirs; cleanup on
  close; the 5-connection cap sends `evicted` to and closes the oldest; Redis path delivers
  once (and falls back locally when the publish fails).
- **One real-HTTP stream test:** open the stream, book a seat, receive the event; the stream
  is closed at token expiry; the heartbeat is emitted (use a short interval in the test).
- **Frontend:** the bell badge and cap, mark-read on click, mark-all, live item via a mocked
  `EventSource`, reconnect after an error calls the refresh call before reopening, an
  `evicted` event does not reconnect until the tab is visible again, and 5 failed opens in a
  row stop the retries.
- No browser end-to-end automation is required, but a by-hand check (two browsers: rider
  books, driver's bell updates without a refresh) is part of finishing.

## 9. Left to the builder
File and function names beyond §5.5's module; the exact SSE write helper; the post-commit
mechanism (§5.2); backoff constants; the visual style of the bell and panel (match the existing
Tailwind navbar); the exact notification sentences within §6.

## 10. Known limits
- No retention job; the table grows. A cleanup of old read items is the follow-up.
- A separate worker without Redis does not push live (§5.3).
- A server crash between commit and publish drops that one live push (the inbox has it).
- One stream per open tab, so a user with many tabs holds up to 5 connections (the cap).
