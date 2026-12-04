# Production-safe seeding and `resetDb()` guard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let `npm run db:seed` run against a non-local database only with explicit opt-in and a strong password, and make `resetDb()` refuse to run against any non-local database.

**Architecture:** One pure helper (`src/lib/dbTarget.ts`) defines "local database" and masks connection strings; the integration-test cleanup and a pure seed-settings resolver (`prisma/seedSettings.ts`) both use it. `prisma/seed.ts` calls the resolver first and otherwise keeps its demo data and behaviour.

**Tech Stack:** TypeScript, Vitest (unit tests, no database), Prisma seed via `tsx`.

**Spec:** [docs/superpowers/specs/2026-12-04-seed-production-safety-design.md](../specs/2026-12-04-seed-production-safety-design.md)

## Global Constraints

- **Never run `npm test` (integration), `npm run db:seed` or anything that writes unless `.env`'s `DATABASE_URL` host is `localhost`.** Check first: `grep -E '^DATABASE_URL=' .env | sed 's/:[^:@]*@/:***@/'`. The integration suite deletes every user in whatever database `.env` names; on 2 Dec it emptied production.
- Nothing in this work connects to Neon or any remote database. Negative checks use an unreachable `.invalid` host and must refuse before any connection.
- Local database: host `localhost`, `127.0.0.1` or `::1`. An unparseable or empty URL is NOT local.
- Non-local seeding requires `--confirm-production` in argv and `SEED_PASSWORD` of at least 12 characters that is not `password123`. Local default stays `password123`; a local `SEED_PASSWORD` overrides it.
- A production run prints the masked target (host and database name, never credentials) before writing, and never prints the password.
- Unit tests (`tests/unit/*.test.ts`) must never touch a database.
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`.

## Review Focus

1. Lookalike hosts are not local: `localhost.example.com`, and a URL whose username or path says `localhost` but whose host is remote (`postgresql://localhost:pw@db.neon.tech/localhost`). Task 1.
2. Missing, empty or garbage `DATABASE_URL` is non-local, so both the seed and `resetDb()` refuse. Tasks 1 and 3.
3. Password boundary: 11 characters refused, 12 accepted; exactly `password123` refused for a non-local database. Task 3.
4. An empty-string `SEED_PASSWORD` counts as unset (local falls back to `password123`). Task 3.
5. The masked target never contains the username or password. Task 1.

## File Structure

- Create `src/lib/dbTarget.ts`: `isLocalDatabaseUrl`, `maskedDatabaseTarget`, `assertLocalDatabase`.
- Create `prisma/seedSettings.ts`: `resolveSeedSettings` (pure; imports only `src/lib/dbTarget.ts`).
- Modify `tests/integration/testDb.ts` (`resetDb`), `prisma/seed.ts`, `CLAUDE.md`.
- Create `tests/unit/dbTarget.test.ts`, `tests/unit/seedSettings.test.ts`.

---

### Task 1: Database target helper

**Files:**
- Create: `src/lib/dbTarget.ts`
- Test: `tests/unit/dbTarget.test.ts`

**Interfaces:**
- Produces:
  - `isLocalDatabaseUrl(url: string | undefined): boolean`
  - `maskedDatabaseTarget(url: string | undefined): string` — `host[:port]/database`, or `"(unparseable DATABASE_URL)"` when it cannot be parsed
  - `assertLocalDatabase(url: string | undefined): void` — throws `Error` whose message contains `"refusing to run"` and the masked target when the URL is not local

- [ ] **Step 1: Write the failing tests** in `tests/unit/dbTarget.test.ts`:
  - `isLocalDatabaseUrl` is true for `postgresql://postgres:postgres@localhost:5433/ride_sharing?schema=public`, `postgresql://u:p@127.0.0.1:5432/x`, `postgresql://u:p@[::1]:5432/x`.
  - false for `postgresql://u:p@ep-gentle-credit-b5w2l1v6.c-7.us-east-2.aws.neon.tech/neondb?sslmode=require`, `postgresql://u:p@localhost.example.com/x`, `postgresql://localhost:pw@db.neon.tech/localhost`, `""`, `undefined`, `"not a url"`.
  - `maskedDatabaseTarget("postgresql://neondb_owner:s3cret@db.neon.tech/neondb?sslmode=require")` equals `"db.neon.tech/neondb"` and contains neither `neondb_owner` nor `s3cret`; with a port it keeps it (`localhost:5433/ride_sharing`); `undefined` gives `"(unparseable DATABASE_URL)"`.
  - `assertLocalDatabase` does not throw for a localhost URL; for the Neon URL it throws with a message matching `/refusing to run/` and containing `db.neon.tech` but not the password.

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run tests/unit/dbTarget.test.ts`
Expected: FAIL (module `src/lib/dbTarget` not found).

- [ ] **Step 3: Implement `src/lib/dbTarget.ts`** with the three signatures above. Parse with `new URL`; compare `hostname` exactly against `localhost`, `127.0.0.1`, `[::1]`; any parse failure, `undefined` or empty string is non-local. Database name is the URL path without its leading slash.

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run tests/unit/dbTarget.test.ts && npx tsc -p tsconfig.json --noEmit`
Expected: all PASS, type-check clean.

- [ ] **Step 5: Commit**

```bash
git add src/lib/dbTarget.ts tests/unit/dbTarget.test.ts docs/superpowers/specs/2026-12-04-seed-production-safety-design.md docs/superpowers/plans/2026-12-04-seed-production-safety.md
git commit -m "feat: add database-target helper (local check, masked target)"
```

---

### Task 2: `resetDb()` refuses non-local databases

**Files:**
- Modify: `tests/integration/testDb.ts` (`resetDb`)

**Interfaces:**
- Consumes: `assertLocalDatabase(url)` from Task 1; `env.DATABASE_URL` from `src/config/env`.
- Produces: `resetDb(): Promise<void>` (signature unchanged — it is passed straight to `beforeEach`, which hands it a test-context argument, so it must stay parameterless).

- [ ] **Step 1: Confirm the current target is local** (Global Constraints check). If it is not localhost, stop and fix `.env` before continuing.

- [ ] **Step 2: Implement.** First line of `resetDb()` calls `assertLocalDatabase(env.DATABASE_URL)`, before any `deleteMany`. Add a one-line comment saying why (the 2 Dec wipe).

- [ ] **Step 3: Verify the guard fires without a database.** Run a one-off check with an unreachable remote URL, which must refuse before any query:

Run: `DATABASE_URL="postgresql://u:p@db.example.invalid:5432/x" npx vitest run tests/integration/bookings.test.ts 2>&1 | grep -E "refusing to run|Tests "`
Expected: output contains `refusing to run` and every test fails; no connection attempt reaches `db.example.invalid`. (`.env` overrides the shell for the app, so if this does not reproduce, rely on Task 1's `assertLocalDatabase` tests and record that in the ledger.)

- [ ] **Step 4: Verify normal operation still works** (local only):

Run: `npx vitest run tests/integration/bookings.test.ts`
Expected: all PASS.

- [ ] **Step 5: Commit**

```bash
git add tests/integration/testDb.ts
git commit -m "test: resetDb refuses to run against a non-local database"
```

---

### Task 3: Production-safe seed settings, seed wiring, docs

**Files:**
- Create: `prisma/seedSettings.ts`
- Modify: `prisma/seed.ts` (top constant `SEED_PASSWORD`, `main()` start, final summary), `CLAUDE.md`
- Test: `tests/unit/seedSettings.test.ts`

**Interfaces:**
- Consumes: `isLocalDatabaseUrl`, `maskedDatabaseTarget` from Task 1.
- Produces: `resolveSeedSettings(input: { databaseUrl: string | undefined; argv: string[]; env: Record<string, string | undefined> }): { password: string; local: boolean; target: string }` — throws `Error` with an actionable message on any refusal.

- [ ] **Step 1: Write the failing tests** in `tests/unit/seedSettings.test.ts` (local URL `postgresql://postgres:postgres@localhost:5433/ride_sharing`, remote URL `postgresql://u:p@db.neon.tech/neondb`):
  - local, no env, no flag → `{ password: "password123", local: true }`.
  - local with `SEED_PASSWORD: "another-pass"` → that password; local with `SEED_PASSWORD: ""` → `password123`.
  - remote without `--confirm-production` → throws mentioning `--confirm-production`.
  - remote with the flag, no `SEED_PASSWORD` → throws mentioning `SEED_PASSWORD`.
  - remote with the flag and an 11-character password → throws; 12 characters → `{ password, local: false }`; `"password123"` → throws.
  - remote with flag and password: `target` is `"db.neon.tech/neondb"` (no credentials); flag may appear anywhere in `argv`.
  - `databaseUrl: undefined` and `""` are treated as non-local (throw without the flag).

- [ ] **Step 2: Run to verify they fail**

Run: `npx vitest run tests/unit/seedSettings.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `resolveSeedSettings`** in `prisma/seedSettings.ts` per the Global Constraints rules; the error messages state exactly what is missing and how to supply it (the flag, or `SEED_PASSWORD` with at least 12 characters).

- [ ] **Step 4: Run to verify they pass**

Run: `npx vitest run tests/unit/seedSettings.test.ts`
Expected: all PASS.

- [ ] **Step 5: Wire into `prisma/seed.ts`.** Remove the `SEED_PASSWORD` constant; at the very start of `main()` call `resolveSeedSettings({ databaseUrl: process.env.DATABASE_URL, argv: process.argv, env: process.env })`, print `Seeding <target>` (masked), and use the returned `password` for hashing. In the final summary print `Password for all: …` only when `local` is true; otherwise print that the password is the one supplied via `SEED_PASSWORD`. The existing `.catch` already prints the error and exits 1.

- [ ] **Step 6: Verify refusals happen before any connection** (unreachable `.invalid` host; none of these may hang or connect):

Run:
```bash
DATABASE_URL="postgresql://u:p@db.example.invalid:5432/x" npm run db:seed 2>&1 | tail -3
DATABASE_URL="postgresql://u:p@db.example.invalid:5432/x" npm run db:seed -- --confirm-production 2>&1 | tail -3
DATABASE_URL="postgresql://u:p@db.example.invalid:5432/x" SEED_PASSWORD=short npm run db:seed -- --confirm-production 2>&1 | tail -3
```
Expected: the first mentions `--confirm-production`, the second and third mention `SEED_PASSWORD`; all exit non-zero immediately.

- [ ] **Step 7: Verify the local path is unchanged** (local DB only; Global Constraints check first):

Run: `npm run db:seed 2>&1 | tail -8`
Expected: prints `Seeding localhost:5433/ride_sharing`, `Seed complete.`, and `Password for all: password123`.

- [ ] **Step 8: Document in CLAUDE.md** (under "Testing", one short paragraph plus the command): the `resetDb()` guard; "Seeding production" — the exact command

```
DATABASE_URL="<neon url>" DIRECT_URL="<neon direct url>" SEED_PASSWORD="<12+ chars>" npm run db:seed -- --confirm-production
```

with these notes: a shell `DATABASE_URL` beats `.env` for the seed (it loads dotenv without `override`); the seed only touches the demo users' own rows; demo rides are visible to and bookable by real riders and nothing removes them; the two pending demo vehicles upload placeholder documents to whatever `S3_*` points at (skipped if unset); the admin stays `admin@example.com` with the supplied password.

- [ ] **Step 9: Type-check, full unit run, commit**

Run: `npx tsc -p tsconfig.json --noEmit && npx vitest run tests/unit`
Expected: clean; all unit tests PASS.

```bash
git add prisma/seedSettings.ts prisma/seed.ts tests/unit/seedSettings.test.ts CLAUDE.md
git commit -m "feat(seed): require explicit opt-in and a strong password for non-local databases"
```
