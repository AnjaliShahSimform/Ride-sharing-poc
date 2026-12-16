# Sign in with Google — design

Date: 2026-12-10. Status: draft for approval.

## 1. Intent

Make signup and login friendlier: a visitor can press "Sign in with Google" instead of
typing a name, email and password. Password login stays exactly as it is.

Why now: the user asked for it as a usability improvement. Nothing else (fraud, SSO, a
compliance need) is driving it, so the simplest safe design wins.

## 2. Goals, non-goals, anti-goals

**Goals**
- A returning Google user is logged in with one click and gets the same `token` /
  `refresh_token` cookies as a password login.
- A new Google user fills one short form (role + phone), then goes through the existing
  phone OTP, and lands on the same home page a password signup would.
- Works for riders and drivers, on `/login` and `/signup`.

**Non-goals (later, separately)**
- Facebook login (the schema below is provider-neutral so it is cheap to add).
- Phone-OTP login.
- "Connect Google" / "Disconnect" on the Profile page, or merging two accounts.
- Setting or resetting a password (there is no password reset today; unchanged).
- Google One Tap / auto-prompt. Only the explicit button.
- ADMIN login via Google (see anti-goals).

**Anti-goals — failure even if it technically works**
- An existing password account must never be taken over or merged by a Google login that
  merely has the same email. Password signup does not verify email ownership, so email
  match proves nothing about the password-account holder.
- No half-created accounts: nothing is written for a new Google user until they have
  supplied a role and a phone.
- The temporary "signup ticket" must never work as a session or as an access token.
- No new way around the phone-verification gate: a Google-created account is unverified
  until the OTP is entered, like any other.

## 3. Constraints from the existing system

- `User.phone` and `User.passwordHash` are NOT NULL today; signup requires a role
  (`DRIVER`/`RIDER`); a new account is gated to `/verify-phone` until the OTP passes
  (`phoneVerification.service.ts`, `requireAuth`'s `phoneVerified` claim).
- Sessions are an httpOnly 15-minute `token` cookie plus a rotating `refresh_token`
  cookie; mutating requests need `X-Requested-With: XMLHttpRequest`. API and web are
  separate Render deployables (cross-site cookies in production). All reused as is.
- `User.email` is unique and is the login identity.
- `web/` shares no code with `src/` (values like the client id are configured twice).
- Strict TDD in this repo; integration tests use the real Postgres and never the network.

## 4. Approaches considered

**A. Google button in the page; ID token POSTed to our API (chosen — my recommendation).**
Google Identity Services renders the button and returns a signed ID token to JavaScript.
The browser POSTs it to `POST /api/auth/google`; the server verifies it with
`google-auth-library` and issues our normal cookies. No redirects, so the CSRF header and
cookie model work unchanged. Config: one OAuth client id.

**B. Server-side redirect (authorization-code flow).** The API redirects to Google and
handles a callback. Needs `state`/PKCE handling and cookie-setting during a cross-site
redirect on two Render domains. More moving parts for the same result. Rejected.

**C. Phone OTP login instead of Google.** Rejected for now: costs an SMS per login,
real SMS delivery to India is unconfirmed (Twilio trial / DLT), an unauthenticated "send
code" endpoint invites SMS pumping, and phones are not unique in existing data, so "log
in by phone" is ambiguous. Listed as a later follow-up.

**Existing-email policy (decided as my call; user did not object): refuse.**
If Google's verified email already belongs to an account that has no Google identity
linked, the API answers 409 "An account with this email already exists. Sign in with your
password." instead of linking. Auto-linking was rejected because of the first anti-goal.
This also means an ADMIN account can never be reached through Google. A Profile-page
"Connect Google" (after logging in with the password) is the follow-up that removes the
friction.

## 5. Design

### 5.1 Data

New table `AuthIdentity` (Prisma model), one row per linked external login:

| column | notes |
|---|---|
| `id` | uuid |
| `userId` | FK to `User`, `onDelete: Cascade` (so `resetDb()`'s `user.deleteMany()` needs no change) |
| `provider` | string, `"google"` for now |
| `subject` | the provider's stable user id (Google's `sub`) |
| `email` | email as the provider reported it at link time (informational) |
| `createdAt` | |

`@@unique([provider, subject])`; `@@index([userId])`.

`User.passwordHash` becomes nullable (`String?`). A Google-only user has `NULL`.
`login()` must treat a null hash as "invalid email or password" (same generic 401 as a
wrong password — it must not call `bcrypt.compare` on null, and must not reveal that the
account is Google-only). `passwordHash` is referenced only in `auth.service.ts`.

One migration, additive: create `AuthIdentity`, `ALTER COLUMN "passwordHash" DROP NOT
NULL`. Safe while old code still runs (no Google users exist until the new code ships).
Run through `npm run prisma:migrate` (see the CLAUDE.md `DATABASE_URL` gotcha).

### 5.2 API

All under `/api/auth`, behind a new per-IP `googleLimiter` (name `google`; suggested
20 per 15 minutes — builder's call; remember the limiter counts failed requests too) and
the existing global CSRF-header middleware. None needs `requireAuth`.

**`POST /api/auth/google`** body `{ idToken: string }`.
1. Verify the ID token (§5.3). Bad/expired/wrong-audience token → 401. `email_verified`
   not true → 401 ("Your Google email is not verified").
2. Look up `AuthIdentity (google, sub)`.
   - **Found** → load the user, issue cookies exactly as `login()` does (signed token with
     the DB-derived `phoneVerified` claim, delete expired refresh rows, issue a refresh
     token). Response `200 { status: "LOGGED_IN", user }`. A user who never finished phone
     verification is just sent to `/verify-phone` by the existing gate.
   - **Not found, email already on a `User`** → 409. No cookies. The match is
     **case-insensitive** (`findFirst` with `email: { equals, mode: "insensitive" }`),
     because password signup and login do not normalise case and the unique index is
     case-sensitive: `Anjali@Gmail.com` and `anjali@gmail.com` must count as the same
     person here. The message depends on the existing account: if it has a password, "An
     account with this email already exists. Sign in with your password."; if it has no
     password (it is itself a Google-only account, so Google must have reissued a
     different `sub` for the same email), "This email is already registered with a
     different Google sign-in. Please contact support." — the password advice would be a
     dead end.
   - **Not found, email free** → write nothing; respond `200 { status: "NEEDS_PROFILE",
     signupToken, profile: { name, email } }`.

**`POST /api/auth/google/complete`** body `{ signupToken, role: "DRIVER"|"RIDER", phone }`
(role and phone validated with the same rules and the same `normaliseIndianMobile` as
`signupSchema`; reuse those pieces, don't copy them).
1. Verify the signup ticket (§5.4); invalid/expired → 400 "Your Google sign-in expired.
   Please try again."
2. In one transaction create the `User` (name from the ticket, email from the ticket,
   `passwordHash: null`, `roles: [role]`, the normalised phone) and its `AuthIdentity`.
   Re-run the same case-insensitive email check inside the transaction before inserting
   (the DB unique index alone would miss a case difference), and also catch a unique
   violation on email → 409 (same messages as above); on `(provider, subject)` → 409 (the
   ticket was already used). A new Google user's email is stored lowercased. A truly
   simultaneous password signup in a different case could still slip past; accepted for a POC.
3. Issue cookies and send the OTP exactly as `signup()` does (best effort, same
   `REQUIRE_PHONE_VERIFICATION` switch). Response `201 { user }`.

Both responses use the existing public-user shape (`toPublicUser`). Swagger `@swagger`
JSDoc blocks are required on both routes (repo rule).

### 5.3 Verifying the Google ID token

New `src/lib/googleVerifier.ts` wraps `google-auth-library`'s
`OAuth2Client.verifyIdToken({ idToken, audience: env.GOOGLE_CLIENT_ID })` and returns
`{ sub, email, emailVerified, name }`, throwing `UnauthenticatedError` for anything
invalid. It is the only module that touches the library, so tests mock this one module.
Library does signature (Google's rotating public keys), `iss`, `aud` and `exp` checks.
`name` falls back to the email's local part if Google sent none; trimmed, max 100 chars.
No `nonce` is used: the request is a JSON POST carrying our CSRF header, which a
cross-site page cannot forge.

`GOOGLE_CLIENT_ID` is optional in `env.ts`. Unset: both endpoints answer 503 (same style
as the unconfigured-S3 behaviour) and the web hides the button.

### 5.4 The signup ticket

A short-lived JWT (15 minutes) holding `{ sub, email, name }`, created only by
`/google`, consumed only by `/google/complete`. It is signed so the client cannot alter
the identity it claims. It must be impossible to use as an access token: sign it with a
distinct `audience`/purpose claim that `verifyToken` (the session verifier) rejects and
that the ticket verifier requires — or with a separately derived key. Either is fine;
a test must prove a ticket is refused by `requireAuth`'s verifier and an access token is
refused as a ticket. Not stored server-side; single use is enforced by the
`(provider, subject)` unique constraint.

### 5.5 Web (`web/`)

- A `GoogleSignInButton` component: loads `https://accounts.google.com/gsi/client` once
  (dynamic script tag, no new npm dependency; a small local type declaration for
  `window.google.accounts.id`), calls `initialize({ client_id, callback })` and
  `renderButton`. Client id comes from a new build-time `VITE_GOOGLE_CLIENT_ID`; without
  it the component renders nothing.
- Placed on `LoginPage` and `SignupPage` under an "or" divider. Both call the same
  handler: POST the credential to `/api/auth/google`, then
  - `LOGGED_IN` → invalidate `currentUser`, navigate to `/verify-phone` if
    `phoneVerified === false`, else `homePathFor(roles)` (same as `LoginPage` today);
  - `NEEDS_PROFILE` → navigate to a new route `/google-signup`, passing `signupToken` and
    `profile` in **router state** (not the URL, not localStorage);
  - errors (incl. the 409) show in the page's existing `role="alert"` box.
- New `GoogleSignupPage` (`/google-signup`, public like login/signup): "Almost done",
  shows the Google name and email read-only, role radio (Rider default, as signup), phone
  field, submit → `/api/auth/google/complete` → same navigation as `SignupPage`. If
  opened with no router state (refresh), redirect to `/login`. Expired ticket → show the
  message with a link back to `/login`.
- `apiFetch`'s `NO_REFRESH_PATHS` gets the two new paths (a 401 there means "bad Google
  token", not "access cookie expired").
- Login for a Google-only user who tries a password gets the ordinary "Invalid email or
  password"; the Google button is on the same screen.

### 5.6 Configuration and rollout

- Backend `GOOGLE_CLIENT_ID`; web `VITE_GOOGLE_CLIENT_ID` (same value; a client id is
  public, not a secret, and there is no client secret in this flow). Add both to
  `.env.example`, `render.yaml` (`sync: false`) and the docs.
- Owner must create an OAuth 2.0 Web client in Google Cloud Console with Authorized
  JavaScript origins `http://localhost:5173` and the deployed web URL, and an OAuth
  consent screen. Until the consent screen is "In production", only listed test users can
  sign in — worth saying in the docs. This step cannot be done by the builder.
- Deploy API before web (the new web needs the new endpoints; the old web against the new
  API simply has no button). Migration is additive.
- The web host's headers: `render.yaml` sets none and `web/index.html` has no CSP today, so
  Google's script and button iframe load without changes; if a CSP is added later it must
  allow `accounts.google.com`.

## 6. Testing

Following the repo's TDD rule (tests first):
- Unit: `googleVerifier` with `google-auth-library` mocked (valid; wrong audience;
  `email_verified` false; garbage); signup-ticket sign/verify including the cross-use
  checks in §5.4. Never touch the network.
- Integration (real Postgres, `googleVerifier` mocked): new user → `NEEDS_PROFILE` and **no
  rows written**; complete → user + identity created, cookies set, phone OTP path
  honoured, `passwordHash` null; returning user → `LOGGED_IN` with cookies; email already
  on a password account → 409 and no identity row; admin email → 409; unverified Google
  email → 401; same email in a different letter case as a password account → 409; email on
  a Google-only account under a different `sub` → 409 with the "different Google sign-in"
  message; replayed ticket → 409; expired/forged ticket → 400; Google-only user
  attempting password login → 401 (no crash); unconfigured `GOOGLE_CLIENT_ID` → 503.
- Web (Vitest + RTL): `GoogleSignInButton` (renders nothing without a client id; passes
  the credential up), the Login/Signup handler's three outcomes, `GoogleSignupPage`
  (submits, redirects without state).
- Existing suites must keep passing; `resetDb()` needs no change thanks to the cascade
  (state this in the plan; do not skip checking it).

## 7. Docs to update on completion

`CLAUDE.md` (new "Sign in with Google" section, the `passwordHash` nullability, env vars,
the refuse-on-existing-email decision and its reason), Swagger blocks, `.env.example`,
`render.yaml`.

## 8. Known limits

- A Google user with a different email than their password account becomes a second,
  separate account.
- Existing password signup/login still treat email case-sensitively (pre-existing, out of
  scope here); only the new Google checks are case-insensitive. Lowercasing emails at
  password signup/login would be a separate change with a data migration.
- A wrong phone at Google signup cannot be corrected (same as password signup).
- No way to add a password to a Google-only account, or Google to a password account,
  until the Profile follow-up exists.
- Someone can still enter another person's phone at the "Almost done" step (same
  SMS-pumping/limits as password signup; per-IP `googleLimiter` plus the existing
  per-user OTP caps).

## 9. Left to the builder

Exact limiter numbers; the ticket-separation mechanism (audience claim vs derived key);
file layout under `src/modules/auth/`; copy/styling of the button and the "Almost done"
page; how the Google script load is stubbed in web tests.

## 10. Calls I made (not decided by the user)

- Refuse, don't link, on an existing email (§4).
- Provider-neutral `AuthIdentity` table instead of a `googleSub` column.
- Signup ticket instead of creating a half-built account.
- Name comes from Google, not editable on the "Almost done" form (editable later on
  Profile).
- OTP login and Facebook deferred.
- Email collision checks for Google are case-insensitive; password-side email handling is
  left untouched (builder check, question 1).
- A separate 409 message for "email belongs to a Google-only account with another `sub`"
  (builder check, question 2).
