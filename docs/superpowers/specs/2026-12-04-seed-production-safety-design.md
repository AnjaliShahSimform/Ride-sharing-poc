# Production-safe seeding and a `resetDb()` guard

Status: approved (short design, small change).

## Intent
On 2 Dec the integration suite's `resetDb()` emptied the production Neon database, because `.env`
pointed at it. Production data is gone and users must re-register. The owner wants demo data back in
production, using the existing seeder (`prisma/seed.ts`), and wants the wipe to be impossible again.

## Goals
- `npm run db:seed` can run against a non-local database only when the operator opts in
  explicitly and supplies a strong password; localhost behaves exactly as today.
- `resetDb()` refuses to run against any non-local database.

## Non-goals / anti-goals
- No new seeder and no data import: real accounts cannot be restored (no password reset exists).
- Nothing in this work runs against Neon; the owner runs the seed themselves.
- No custom admin email, no "remove demo data" step (offered later, not built).
- Anti-goal: a production run must never leave a known password (`password123`) on a real database.

## Approaches
1. **Guard the existing seeder, share one host helper with `resetDb()` (chosen).** Reuses all demo data;
   one definition of "local".
2. A separate production bootstrap script: duplicates demo data or drops it; the owner wants demo data.
3. Remove demo data from production seeding: contradicts the request.

## Design
- **Helper** `src/lib/dbTarget.ts`: `isLocalDatabaseUrl(url: string): boolean` (host is `localhost`,
  `127.0.0.1` or `::1`; unparseable URL is treated as NOT local), `maskedDatabaseTarget(url: string): string`
  (host and database name, never credentials).
- **Seed** (`prisma/seed.ts`): a pure `resolveSeedSettings({ databaseUrl, argv, env })` in `prisma/seedSettings.ts`
  returns `{ password, local }` or throws. Local: password is `env.SEED_PASSWORD` if set, else `password123`.
  Non-local: requires `--confirm-production` in argv and `env.SEED_PASSWORD` of at least 12 characters that is not
  `password123`; otherwise it throws a message saying what is missing. `main()` prints the masked target before
  writing; the final summary prints the password only when `local`.
- **`resetDb()`** (`tests/integration/testDb.ts`) throws, before any delete, if `env.DATABASE_URL` is not local.
- **Docs:** a "Seeding production" note in CLAUDE.md with the exact command (shell `DATABASE_URL` beats `.env` for the
  seed; set `DIRECT_URL` too), the demo-rides-are-bookable warning, and the `S3_*` note for the pending-vehicle documents.

## Tests (TDD)
Unit tests (no database) for `isLocalDatabaseUrl`, `maskedDatabaseTarget` (no credentials leak) and
`resolveSeedSettings` (every refusal and the local default). `resetDb()`'s guard is covered by calling it with a
non-local URL injected through a small exported `assertLocalDatabase(url)` that it uses.

## Left to the builder
Exact error wording; where the helper's tests live (`tests/unit/`).
