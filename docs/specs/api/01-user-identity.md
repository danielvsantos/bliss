# 1. User Identity & Tenant Management (API)

This document traces the user identity and authentication flow from the API perspective. It covers the endpoints for user registration, sign-in, session handling, and the relationship between Users and Tenants.

---

## 1.1. `pages/api/auth/signup.js` - User & Tenant Creation Endpoint

This is the primary endpoint for new user registration. It's a critical, all-in-one handler that creates the core data structures for a new user.

### Responsibilities:
- **Origin guard (#78 R7)**: Rejects a request whose `Origin` (or, without one, `Referer`) is not a trusted frontend origin with `403 UNTRUSTED_ORIGIN` (`requireTrustedOrigin`, §1.5h) — a cross-site form POST must not create a tenant and sign the victim's browser into it.
- **Request Validation**: Performs comprehensive validation on the request body, checking for the presence and format of `email`, `password` (at least `PASSWORD_MIN_LENGTH` = 8 characters, `utils/passwordPolicy.js`), and `tenantName`.
- **Conflict Resolution**: Checks if a user with the provided email already exists to prevent duplicate accounts. The duplicate response is deliberately **non-confirming** — see "Account-existence disclosure" below.
- **Relational Data Validation**: If `countries`, `currencies`, or `bankIds` are provided, it validates that all provided IDs exist in the database.
- **Transactional Creation**: It uses a Prisma `$transaction` to ensure that the creation of a new `Tenant`, the associated `User`, and all relational records (like `TenantCountry`, `TenantCurrency`, `TenantBank`) are created atomically. If any step fails, the entire transaction is rolled back.
- **Password Hashing**: It calls out to an `AuthService` to hash the user's password before storing it in the database.
- **Token Generation**: Generates and signs a new JWT with `user.id`, `user.email`, `tenant.id`, and a `jti: uuidv4()` claim.
- **Session Issuance**: Calls `services/session.service.js → startSession(res, user, req)`, which sets the 15-minute access cookie and the rotating refresh cookie (see [§1.5h Session lifecycle](#15h-session-lifecycle-156)). No token is included in the response body.

### Account-existence disclosure

Signup previously returned `409 Conflict` with `"User with this email already exists"`. Because signup is public on production by design (friends can join), that turned the endpoint into an account-existence oracle for any address an attacker cared to try.

A duplicate now returns the **same status and body shape as a successful signup** (`201`, `{ message: "Signup successful", user: { ... } }`) and creates nothing.

**Residual, accepted risk:** no auth cookie is set on that path, so a determined attacker can still distinguish the two cases by the absence of `Set-Cookie`. Closing it completely would mean either issuing a session for an account that does not exist, or removing auto-login from signup entirely. Recorded here so it is a decision, not an oversight.

**Client handling.** `AuthContext.signUp` checks whether a session actually materialised after the 2xx and, when it did not, surfaces "We could not sign you in automatically. Please try signing in with your password." That message is intentionally generic: it reads identically whether the address was taken or something else went wrong, so it does not reintroduce the oracle it exists to close. Without it the user would land on a protected page unauthenticated and be bounced with no explanation.

### Invite-only gate (#99)

When `SIGNUP_MODE=invite_only` (any unknown non-empty value is treated the same: fail closed; `utils/signupMode.js` is the only reader and evaluates per request), only an email with an **unused `SignupInvite`** may create a tenant. Open mode (unset / empty / `open`) never touches `SignupInvite`.

- **Ordering — before the existing-user check.** Right after the email-format check, `hasUnusedInvite(normalizedEmail)` runs. With no unused invite the route returns `403 { error: 'Sign-up on this instance is by invitation only.', code: 'SIGNUP_INVITE_REQUIRED' }` and creates nothing. Running it *first* keeps the account-existence disclosure fix intact: a registered email without an invite and a never-seen email get a byte-identical 403. (Placed after the duplicate check, registered → fake 201 vs unknown → 403 would be an oracle again.) A registered email *with* an unused invite still gets the fake 201, and the invite stays unused.
- **Same body for every rejection**: not listed, already used, revoked, or registered. It never echoes the list or the email.
- **Single-use, atomic.** Inside the tenant `$transaction`, immediately after `tx.tenant.create`, `consumeInviteInTx` runs `updateMany({ where: { email, usedAt: null }, data: { usedAt: now, usedByTenantId: tenant.id } })` and requires `count === 1`. Under READ COMMITTED a concurrent sign-up with the same invite blocks on the row lock, re-evaluates the predicate after the first commits, matches 0 rows and throws `InviteRequiredError`. Its whole transaction rolls back and the route returns the same 403 (no Sentry report: it is an expected outcome). Any later failure in the transaction also rolls the consumption back.
- **Matching**: `normalizeEmail()` only (trim + lowercase). No dot or plus-tag folding.
- **Rate limiting**: `rateLimiters.signup` runs before the gate, so rejected attempts count against it.
- **Logs**: `signup_invite_rejected { path: 'credentials', emailFp }` (`emailFp` = first 8 hex of SHA-256 of the normalized email) and `signup_invite_consumed { inviteId, tenantId, path }`. Never the plaintext email.

The invite list itself is managed by the operator through [`/api/admin/invites`](11-admin-api.md#invite-only-sign-up-allowlist).

### Claim mode (#162)

`SIGNUP_MODE=claim` is open until the first tenant exists, then behaves exactly like `invite_only` (same checks, responses and logs). Both tenant-creating paths use one gate, `services/signupGate.service.js`: `getSignupGate()` before the transaction and `admitTenantInTx()` immediately after `tx.tenant.create`. `open`, `invite_only` and unknown values never read or write the claim table.

- **`InstanceClaim`** is a global table with at most one row (`id` = 1, enforced by the primary key and a raw `CHECK`): `claimedAt`, `claimedByTenantId?`. The tenant id has **no foreign key**, so the record survives the deletion of the claiming tenant and may name a tenant that no longer exists. `NULL` means only "already in use when claim mode was turned on".
- **The insert is the lock.** `admitTenantInTx` runs `INSERT … ON CONFLICT DO NOTHING` (`createMany` + `skipDuplicates`). One row inserted: this sign-up holds the claim, unless another tenant already exists (created by an ungated replica), in which case it is refused and rolled back. No row inserted: already claimed, so the invite is consumed as usual. A concurrent sign-up waits on the insert until the first one commits (it then needs an invite) or rolls back (it gets the claim).
- **Existing tenants count as claimed.** With no row but at least one tenant, `readClaimState()` inserts the row with a `NULL` tenant. It runs on every check and at API startup (`recordExistingInstance()` in `instrumentation.js`), so the instance stays closed even if all tenants are deleted before the next sign-up attempt.
- **Fails closed.** Database errors are never caught by the gate: email sign-up returns `500`, Google redirects with `oauth_failed`, no tenant is created. The claim state is not cached.
- An invited email that makes the claim keeps its invite unused.
- **Logs**: `instance_claimed { tenantId, claimedAt, path }` after commit and `instance_claim_recorded { reason: 'already_in_use' }`. No email or fingerprint.

### Security & Encryption
- **Password Hashing**: User passwords are not stored directly. They are hashed with **scrypt** (`N=2^17, r=8, p=1`) and a unique 16-byte random salt per user, via `services/password.js` behind `AuthService`. See §1.2 for the storage format and the migration from the previous PBKDF2 scheme.
- **Email Encryption**: The `User.email` field is encrypted at rest in the database using AES-256-GCM. This is handled transparently by a Prisma middleware. The encryption is **searchable**, meaning the email is encrypted deterministically, allowing for lookups while keeping the raw data secure.

### Data Flow & Logic:
1.  Receives a `POST` request with user and tenant data.
2.  Performs a series of validation checks. Fails with `400 Bad Request` on malformed input. In invite-only mode, an email without an unused invite gets `403 SIGNUP_INVITE_REQUIRED` here, **before** the duplicate check (see "Invite-only gate"; the same applies in claim mode once the instance is claimed). A duplicate email does **not** produce a distinguishing response — see "Account-existence disclosure" above.
3.  Initiates a `prisma.$transaction`.
4.  **`Tenant` Creation**: A new `Tenant` record is created with the `tenantName`, a default `plan` of 'FREE', and `plaidHistoryDays` set from the `PLAID_HISTORY_DAYS` environment variable (defaults to `1` if not set). This controls how many days of historical transactions are fetched on initial Plaid sync. In invite-only mode the invite is consumed right after (`usedAt`, `usedByTenantId`), in the same transaction; in claim mode the first tenant takes the claim there instead.
5.  **`User` Creation**: A new `User` is created.
    - The `password` is hashed via `AuthService.hashPassword()`.
    - The `email` is automatically encrypted by the Prisma middleware before being saved.
    - `relationshipType` is hardcoded to 'SELF'.
    - It's linked to the newly created `tenant.id`.
6.  **Relational Linking**: `TenantCountry`, `TenantCurrency`, and `TenantBank` records are created in bulk (`createMany`) to link the new tenant to the validated IDs.
7.  **JWT Generation**: A JWT is signed with `user.id`, `user.email`, `tenant.id`, and `jti: uuidv4()`.
8.  **Role assignment**: `AuthService.createUser()` is called with `role: 'admin'` — signup always creates a tenant owner.
9.  The transaction is committed.
10. `startSession(res, user, req)` sets the access + refresh cookies (§1.5h).
11. Returns `201 Created` with `{ message: "Signup successful", user: userWithTenant }` where `userWithTenant` is the user object with the `tenant` nested inside (i.e., `{ ...user, tenant }`). **The `token` field is not in the response body.**

### Dependencies:
- **`../../../services/auth.service`**: The next file to investigate. This service encapsulates the logic for password hashing, which is a critical security function.
- **`prisma`**: Heavy interaction with the Prisma client to perform database operations.

---

## 1.2. `services/auth.service.js` - The Authentication Service

This service class centralizes the core logic for user authentication and management, acting as a dedicated layer between the API route handlers and the database for security-related operations.

### Responsibilities:
- **Password Hashing**: Provides a static `hashPassword` method that delegates to `services/password.js`. It generates a cryptographically secure salt and returns `{ hash, salt }`, where `salt` is always `null` — the scrypt salt lives inside the returned PHC string.
- **Password Verification**: Provides `verifyPassword` (format-detecting) and `verifyAndUpgrade` (verify + transparent rehash). Every credential login path calls `verifyAndUpgrade`.
- **User Record Management**: Contains methods for finding, creating, and updating user records (`findUserByEmail`, `createUser`, `findOrCreateGoogleUser`). These methods abstract away the direct Prisma calls from the API handlers.
- **OAuth Logic**: Includes logic for handling Google OAuth sign-ins (`findOrCreateGoogleUser`), which involves checking for an existing user, updating their provider information, or creating a new user and tenant if they are signing in for the first time.

### Password Hashing (scrypt)

**Algorithm:** scrypt, `N=2^17 (131072), r=8, p=1`, 64-byte key, 16-byte random salt.

**Why scrypt and not argon2id or bcrypt.** scrypt is built into Node. The dependency tree has no `bcrypt`/`node-gyp`, and keeping it that way means none of the three Alpine images needs a compiler toolchain. scrypt is memory-hard and OWASP-approved; argon2id is stronger but would add a native build dependency to all three Dockerfiles.

**Storage format.** A PHC-style string in the existing `User.passwordHash` column:

```
$scrypt$N=131072,r=8,p=1$<salt-base64>$<hash-base64>
```

`User.passwordSalt` is `null` for scrypt rows. **No Prisma migration was required**: both columns are already `String?`, the encryption middleware covers only `User.email`, and the validation extension constrains only `User.name`.

**Parameters are parsed from the stored string, never from the current constants.** That is what makes a future work-factor change a one-line edit rather than a second lockout — every hash already in the database stays verifiable at whatever parameters it was written with. There is deliberately **no environment variable** for the work factor.

**`maxmem` is mandatory.** At `N=2^17, r=8` a single hash needs `128 x N x r` = 128 MiB, and Node caps scrypt at 32 MiB unless `maxmem` is passed as a call argument. Without it every login throws `ERR_CRYPTO_INVALID_SCRYPT_PARAM`. Peak memory is structurally bounded: `apps/api` runs at Node's default `UV_THREADPOOL_SIZE` of 4, so at most four hashes are ever in flight.

**Always async.** `crypto.scrypt`, never `scryptSync` — a synchronous call would block the event loop for the full hash duration on every login.

### Migration from PBKDF2-1,000

The previous scheme was PBKDF2-HMAC-SHA512 at **1,000 iterations** with a hex digest and the salt in `User.passwordSalt`. OWASP guidance for that construction is 210,000; Bliss's own encryption module already used 100,000 for key derivation. A stolen `User` table was cheap to crack offline.

**There is no migration script, and there cannot be one.** PBKDF2 is one-way: nothing can re-derive a scrypt hash without the plaintext. Rehash-on-login is the only mechanism that works, and it is also the only one that serves self-hosters, who do not have their users' plaintexts.

| Aspect | Behaviour |
|---|---|
| Format detection | A leading `$` means scrypt. Anything else is a legacy PBKDF2 hex digest, read together with `passwordSalt`. No version column. |
| Dual-format verify | `verifyPassword` handles both. A legacy row that stopped verifying would be a total lockout for every pre-existing user, so the legacy branch has dedicated tests including one against a real seeded database row. |
| Upgrade trigger | A successful login through `AuthService.verifyAndUpgrade`. |
| Write policy | **Best-effort.** The rehash write is wrapped in its own try/catch that logs and swallows. The user supplied the correct password and the old hash still verifies, so a failed write must not fail the login — the next login simply retries. |
| Idempotence | Structural, not a guard: `needsRehash` returns `false` for anything already in scrypt format, so a second login is a no-op rather than a re-encode. |
| Comparison | `crypto.timingSafeEqual`, **length-guarded**. It throws on unequal buffer lengths, and legacy and scrypt digests differ in length — an unguarded compare would crash on exactly the rows this path exists to keep working. |

Operator sign-off query — after each user has logged in once, this must return 0:

```sql
SELECT count(*) FROM "User"
WHERE "passwordHash" IS NOT NULL AND "passwordHash" NOT LIKE '$scrypt$%';
```

### Key Functions:
- **`hashPassword(password)`** — 16-byte random salt, async `crypto.scrypt` at the parameters above, returns `{ hash, salt: null }`.
- **`verifyPassword(password, hash, salt)`** — detects the format and verifies against either. Returns `false` (never throws) for malformed, absent or mismatched-length input.
- **`verifyAndUpgrade(user, plaintext)`** — verifies, then rehashes to scrypt if the stored hash is legacy. Called from `signin.js` — the only email/password sign-in path since #78 R1 removed NextAuth's credentials provider.
- **`needsRehash(storedHash)`** — `true` only for a non-scrypt, non-empty hash.
- **`findOrCreateGoogleUser({ email, name, googleId, emailVerified })`**:
    - Returns `{ user, isNew }` (not just the user object).
    - `isNew: true` when a brand-new `Tenant` + `User` pair are created (first-time Google sign-in with an unknown email).
    - `isNew: false` for a returning Google user.
    - The `isNew` flag is used downstream to route the user to `/onboarding` (new) or `/` (returning) after the OAuth flow completes.
    - **Throws** with `.code` set to one of two constants — see "Google sign-in restrictions" below.

### Google sign-in restrictions

Two rules, both of which close account-takeover paths rather than adding friction for its own sake.

**1. `email_verified` must be `true`** (`AuthService.GOOGLE_EMAIL_UNVERIFIED`).

The check is `emailVerified !== true` — a strict identity test, so a truthy-but-not-boolean claim (the string `"true"`, the number `1`) does not pass. Without it, anyone able to present a Google profile carrying a victim's address could claim that address. `profile()` in `[...nextauth].js` carries `profile.email_verified` through explicitly; before this it was dropped there and never reached the check.

**2. A Google sign-in whose email matches a non-Google account is rejected** (`AuthService.GOOGLE_ACCOUNT_EXISTS`).

The previous behaviour absorbed any matching account — `if (existingUser.provider !== 'google')` then `update({ provider: 'google', providerId })`. That meant a Google identity that had never proved control of a password account silently took it over.

The rejection leaves the row **completely untouched**: no provider conversion, no write of any kind. The account remains reachable by its owner with their password, and the message says exactly that, because "sign in with your password" is only actionable if the user is told it is the problem.

Deliberately **no account-linking UI**. Letting a user *deliberately* link an existing password account to Google is a separate feature with its own authentication requirements; it is out of scope here.

**Surfacing the rejection.** The `signIn` callback catches both and returns a redirect URL with a distinct code per reason:

| Thrown code | Redirect | Auth-page message |
|---|---|---|
| `GOOGLE_ACCOUNT_EXISTS` | `?error=google_account_exists` | "An account with this email already exists. Sign in with your password instead." |
| `GOOGLE_EMAIL_UNVERIFIED` | `?error=google_email_unverified` | "Your Google account's email address is not verified…" |
| `SIGNUP_INVITE_REQUIRED` (#99) | `?error=signup_invite_required` | "This email hasn't been invited to this Bliss instance. Ask the person who runs it for an invite." |
| anything else | `?error=oauth_failed` | "Sign-in with Google failed. Please try again." |

`apps/web/src/pages/auth/index.tsx` reads `?error=` and renders the mapped message, translated across all five locales. This was not previously possible: `auth/callback.tsx` wrote the param but the auth page never read it, so every OAuth failure arrived as silence.

The param is read **during render**, not in an effect. `AuthCard` is mounted from two layouts and `useIsDesktop` resolves after the first paint, so the initial card unmounts and a fresh one replaces it — an effect that consumed the param would clear it on the first card and leave the second with nothing to show.

**3. Invite-only mode gates only the create branch** (`AuthService.SIGNUP_INVITE_REQUIRED`, #99).

A returning Google user returns from the existing-user branch before the gate, whatever `SIGNUP_MODE` is. In the create branch, after the `email_verified` check, an invite-only instance requires an unused `SignupInvite` for the normalized Google email (else it logs `signup_invite_rejected { path: 'google' }` and throws). The invite is consumed inside the tenant `$transaction` with the same conditional `updateMany` as credentials sign-up; a lost race throws the same code. Claim mode uses the same two points. See §1.1 "Invite-only gate" and "Claim mode".

### Email normalization

Every read and write of `User.email` passes through `utils/normalizeEmail.js`: `trim()` then `toLowerCase()`. Deliberately **not** full RFC normalization — no dot stripping, no plus-tag removal, because those change identity semantics (`a.b@x.com` and `ab@x.com` are the same mailbox at Gmail and different mailboxes almost everywhere else).

This matters more here than in most codebases because `User.email` is `{ searchable: true }` — deterministic encryption whose salt and IV derive from a SHA-256 of the plaintext. The ciphertext is a pure function of the exact plaintext bytes, so `A@x.com` and `a@x.com` produce entirely different ciphertexts and never match each other in a `WHERE` clause.

Consequence: **missing one call site produces a login that works for some users and not others** — a data-dependent failure invisible to fixtures written in lowercase. The closed set is `signup.js`, `signin.js`, and three `AuthService` methods (`findUserByEmail`, `createUser`, `findOrCreateGoogleUser`, the last via the first two).

**Migration for existing rows:** `apps/api/scripts/normalize-user-emails.mjs`. A SQL `LOWER()` would lowercase the base64 *ciphertext* and corrupt every row beyond recovery, so the script decrypts, lowercases and re-encrypts each row with its own self-contained crypto helpers, the same way `rotate-encryption-key.mjs` does.

- **Dry run is the default**; `--apply` is the opt-in. This inverts the rotation script's convention on purpose, because a collision here is destructive.
- **Pre-flight duplicate check.** `User.email` is `@unique`, so two rows differing only in case would collide the moment both are lowercased. The script reports them and exits non-zero having written nothing, rather than applying a partial migration and failing halfway.
- Aborts if any row fails to decrypt with the current key, and refuses to run while `ENCRYPTION_SECRET_PREVIOUS` is set (an in-flight rotation).
- Idempotent: a second run reports zero rows needing change.

### Role Assignment:
- **`createUser(data, role = 'member')`**: Accepts an optional `role` parameter (default `'member'`). `signup.js` passes `role: 'admin'` since signup always creates a tenant owner. Users created via `POST /api/users` can be assigned any role (`'admin'`, `'member'`, or `'viewer'`), defaulting to `'member'`.
- **`findOrCreateGoogleUser` (updated)**: Now passes `role: 'admin'` when creating a new `User` + `Tenant` pair (first-time Google sign-in). Existing users retain their current role.

### Security Note:
The service salts and hashes every password and never stores plaintext. Hashing itself lives in `services/password.js` so the algorithm, its parameters and the dual-format migration are in one auditable place rather than spread across the routes that call it.

---

## 1.3. `pages/api/auth/signin.js` - User Sign-In Endpoint

This endpoint handles the authentication process for existing users.

### Responsibilities:
- **Throttling (#78 R1/R3)**: two limiters. `rateLimiters.signin` (5 / 5 min) is keyed on the **real client IP** (`utils/clientIp.js`: the socket address unless `TRUST_PROXY_IP_HEADER` names a trusted proxy header — §1.3a). `rateLimiters.signinAccount` (10 failures / 15 min, successful sign-ins don't count) is keyed on `acct:` + SHA-256 of the normalised email, runs **before** the user lookup (unknown emails count too, no enumeration oracle) and stops rotating IPs from guessing one account. Either answers `429 { error, code: 'RATE_LIMITED' }` with CORS headers (§1.3a).
- **Origin guard (#78 R7)**: `requireTrustedOrigin` — a cross-origin request (including a cross-site form POST, i.e. login CSRF) gets `403 UNTRUSTED_ORIGIN` before any lookup.
- **Request Validation**: It validates that the `email` and `password` fields are present in the request body and that the email is in a valid format. Sign-in never checks the new-password minimum, so an existing shorter password still signs in.
- **User Lookup**: It queries the database to find a user matching the provided email. Because the email is encrypted, this lookup is handled seamlessly by the Prisma middleware, which encrypts the search term before querying the database.
- **Password Verification**: It uses the `AuthService.verifyPassword` method to securely compare the provided password with the stored hash and salt.
- **Token Generation**: Signs a new JWT with `userId`, `tenantId`, `email`, and `jti: uuidv4()`.
- **Cookie Issuance**: Calls `setAuthCookie(res, token)`. The token is **not** in the response body.
- **Security**: To prevent username enumeration, it returns a generic "Invalid credentials" message for both non-existent users and incorrect passwords.

### Data Flow & Logic:
1.  Receives a `POST` request with `email` and `password`.
2.  Performs validation checks. Fails with `400 Bad Request` if data is missing or malformed.
3.  Looks up the `User` in the database by `email`. If no user is found, it fails with a `401 Unauthorized` error.
4.  Calls `AuthService.verifyPassword()` with the incoming password and the user's stored `passwordHash` and `passwordSalt`.
5.  If verification fails, it returns a `401 Unauthorized` error. If verification **throws** (e.g. `ERR_OUT_OF_MEMORY` from scrypt, #78 R9), the error is logged (`password_verify_error`), reported to Sentry and answered `500 Authentication failed` — never "Invalid credentials".
6.  Signs a new JWT with a `jti: uuidv4()` claim.
7.  Calls `startSession(res, user, req)` to set the access + refresh cookies (§1.5h).
8.  Returns `200 OK` with `{ user }` only — **no `token` field in the response body**.

### Dependencies:
- **`AuthService`**: Relies on the service for the critical password verification step.
- **`prisma`**: Used to find the user in the database.

## 1.3a. Client IP and rate-limit responses (#78 R3, D8)

- **One resolver:** `utils/clientIp.js → clientIp(req)` is used by every rate limiter, by `apiKeys.requestIp` (integration-key `lastUsedIp`, `UserSession.ipAddress`) and by the MCP loopback forwarder. It returns the **socket address** (`::ffff:a.b.c.d` normalised). A client-supplied header is honoured only when:
  - `TRUST_PROXY_IP_HEADER=x-real-ip` (header used as-is) or `x-forwarded-for` (the **rightmost** entry — the one the trusted proxy appended); or
  - the socket is loopback (`127.0.0.1` / `::1`): the API calling itself for MCP tools, forwarding the agent's IP in `x-real-ip`.
- **Deployment settings:** Docker Compose publishes the API directly → leave `TRUST_PROXY_IP_HEADER` unset. Railway's edge overwrites `X-Real-IP` with the real client address → `TRUST_PROXY_IP_HEADER=x-real-ip` (set it **before** deploying, or every user shares the proxy's bucket). When the variable is unset and a non-loopback request carries `X-Real-IP`, the API logs `trust_proxy_header_ignored` once per process.
- **429 responses:** every limiter answers `429 { error, code: 'RATE_LIMITED' }` with the same CORS headers a normal response gets (`setCorsHeaders`, `utils/cors.js`) plus `Access-Control-Expose-Headers: RateLimit-Reset, Retry-After`, so a cross-origin SPA can read it (routes call the limiter before `cors()`; without this the browser reported a CORS error). `OPTIONS` preflights are never counted.
- **Auth buckets:** `signin` (IP, 5 / 5 min) and `signinAccount` (account, 10 failures / 15 min) on sign-in; `reauth` (per user, 5 / 5 min) on `POST /api/auth/reauth`; `signout` (IP, 30 / 5 min) — sign-out and step-up no longer share the sign-in bucket.

---

## 1.4. `pages/api/auth/session.js` - Session Validation Endpoint

This `GET` endpoint validates a user's JWT and returns their current session information.

### Responsibilities:
- **Token Extraction**: Uses the `withAuth` wrapper, which accepts the JWT from **either** `req.cookies.token` (HttpOnly cookie) **or** the `Authorization: Bearer <token>` header (fallback). Cookie takes precedence.
- **Token Verification**: `withAuth` uses `jwt.verify` against `JWT_SECRET_CURRENT` (with `JWT_SECRET_PREVIOUS` rotation fallback).
- **Denylist Check**: `withAuth` calls `isRevoked(decoded.jti)` — returns 401 if the token has been server-side revoked (e.g. after sign-out).
- **User Hydration**: Fetches the full user record from the database, selecting `id`, `email`, `name`, `profilePictureUrl`, `provider`, `role`, and the related `tenant` object.
- **Session Response**: Returns the sanitized user object including `provider` and `profilePictureUrl` fields. `email` is auto-decrypted by Prisma middleware.

### Data Flow & Logic:
1.  `withAuth` reads the token from cookie or Bearer header. Returns `401 Unauthorized` if absent or invalid.
2.  `withAuth` verifies the token with `jwt.verify()` and checks the denylist. Returns `401` on failure.
3.  Queries `User` by `userId` (selecting `id`, `email`, `name`, `profilePictureUrl`, `provider`, `role`, `tenant`). Returns `404` if user no longer exists.
4.  Returns `200 OK` with `{ user: { id, email, name, role, tenant, profilePictureUrl, provider } }`.

### Dependencies:
- **`jsonwebtoken`**: For verifying the JWT.
- **`prisma`**: For fetching the user record.
- **`utils/denylist.js`**: For checking whether the token's `jti` has been revoked.

---

## 1.5. Visual Flow: Sign-Up Sequence Diagram

The following diagram illustrates the complete sign-up flow, from the user's interaction with the UI to the creation of records in the database.

```mermaid
sequenceDiagram
    participant User
    participant AuthPage as AuthPage.tsx
    participant AuthContext as AuthContext.tsx
    participant APIClient as api.ts
    participant SignupAPI as /api/auth/signup
    participant AuthService as AuthService.js
    participant Database

    User->>AuthPage: Fills and submits registration form
    AuthPage->>AuthContext: calls signUp(formData)
    AuthContext->>APIClient: calls api.signup(data)
    APIClient->>SignupAPI: POST /api/auth/signup (withCredentials: true)
    SignupAPI->>AuthService: hashPassword(password)
    AuthService-->>SignupAPI: {hash, salt}
    SignupAPI->>Database: $transaction: CREATE Tenant, User (role: admin), Relations
    Database-->>SignupAPI: created objects
    SignupAPI->>SignupAPI: startSession() — access + refresh HttpOnly cookies
    SignupAPI-->>APIClient: 201 Created {message, user: userWithTenant} — no token in body
    APIClient-->>AuthContext: response
    AuthContext-->>AuthPage: success
    AuthPage->>User: navigate to /onboarding
```
---

## 1.5a. `pages/api/auth/signup-mode.js` — Public Sign-Up Mode Flag (#99, #162)

`GET /api/auth/signup-mode`; `405` for any other method.

| Mode and state | Response | `Cache-Control` |
|---|---|---|
| `open`, `invite_only`, unknown value | `200 { inviteOnly }` | `public, max-age=60` |
| `claim`, unclaimed | `200 { inviteOnly: false, claimable: true }` | `no-store` |
| `claim`, claimed | `200 { inviteOnly: true }` | `public, max-age=60` |
| `claim`, state unreadable | `503 { error }` | `no-store` |

- Public and unauthenticated: the SPA is a static bundle and cannot read `SIGNUP_MODE`, so the auth page asks here to decide which notice to show.
- Returns nothing beyond the table above: no counts, no emails, no workspace ids, no version or environment details (unlike the admin-only `/api/runtime`).
- Outside claim mode there is no database access and no rate limiter. Claim mode reads the database, so it is limited to 100 requests per 5 minutes per address (`rateLimiters.signupMode`, `429`). Integration tokens are refused by the `/api/auth` denylist entry.
- Informational only: `signup.js` and `findOrCreateGoogleUser` enforce the gate themselves.

---

## 1.5b. `pages/api/auth/signout.js` — Sign-Out Endpoint

A **stateful** sign-out endpoint that actively revokes the caller's session server-side.

### Responsibilities:
- Does **not** use `withAuth` — reads the JWT directly from `req.cookies.token` and decodes it with `jwt.decode()` (not `jwt.verify()`).
- Rejects a request whose `Origin` (or, without one, `Referer`) is not the frontend: `403 UNTRUSTED_ORIGIN` (§1.5h).
- If a token is present and decodable, extracts the `jti` and `exp` claims.
- Calls `addToDenylist(jti, remainingTtl)` — immediately invalidates the token in Redis even before natural expiry.
- Calls `revokeSession(req, res)` (#156): revokes this device's `UserSession` (`revokedReason: 'signout'`) when the `bliss_rt` cookie matches it, and clears **both** cookies (`token` on `Path=/`, `bliss_rt` on `Path=/api/auth`).
- Clears the NextAuth (Google) cookie under both names, `next-auth.session-token` and `__Secure-next-auth.session-token` (`clearNextAuthCookies`, #78 R2), so it cannot be exchanged for a new session.
- Rate-limited by its own `rateLimiters.signout` bucket (30 / 5 min per IP), so sign-outs never lock out sign-in (#78 R11).
- Returns `200 OK` with `{ message: 'Signed out successfully' }`. The SPA also clears the persisted query cache (`clearPersistedQueryCache()`, #155).

### Behaviour:
- Accepts `POST` requests only.
- **Authentication is NOT required** — the endpoint uses `jwt.decode()` (not `jwt.verify()`), so it works even with an expired or invalid token. If no token is present or decoding fails, the endpoint still succeeds by clearing the cookie.
- Token decoding errors are caught silently (non-fatal) — the cookie is always cleared regardless.
- Token revocation is permanent (until natural expiry) — replaying the old token will be rejected by `isRevoked(jti)` in `withAuth`.

### Security Note:
Sign-out is now fully server-driven. The client no longer needs to manage token deletion from `localStorage` — the cookie is HttpOnly and cleared by the server.

---

## 1.5c. Category Seeding at Sign-Up

When a new user/tenant is created via `POST /api/auth/signup`, the signup handler automatically seeds the new tenant with a canonical set of default categories sourced from `lib/defaultCategories.js`.

### How it works:
1. `lib/defaultCategories.js` exports a static array of category objects — each with `name`, `group`, `type`, and optionally `processingHint` and `portfolioItemKeyStrategy`.
2. After the `User` and `Tenant` records are created inside the Prisma `$transaction`, a `prisma.category.createMany()` call inserts all default categories, each tagged with the new `tenantId`.
3. The same list is referenced by the database seed script (`prisma/seed.js`) to populate development/test databases with a consistent category structure.

### Why this matters:
- Ensures every new tenant has a working category set without any manual setup.
- The `processingHint` values on investment/debt categories are required for backend workers to correctly classify and aggregate portfolio items.
- Changes to the default category list in `lib/defaultCategories.js` affect both new tenant signups and re-seeding of the development database.

---

## 1.5d. `pages/api/auth/[...nextauth].js` — NextAuth Catch-All Handler

This file is the NextAuth v4 configuration. It handles the full Google OAuth redirect/callback chain as well as providing the CSRF endpoint required by the frontend to initiate OAuth.

### Architecture — Two-Layer Design:
The NextAuth handler is created **once at module load** via the 1-argument invocation:
```js
const nextAuthHandler = NextAuth({ ...options });
```
The default export is then a **custom `async function handler(req, res)`** that wraps `nextAuthHandler`. This wrapper exists solely to inject CORS headers so that the separate Vite frontend (running on a different port/origin) can call `GET /api/auth/csrf` cross-origin.

### CORS Wrapper Behaviour:
- Sets `Access-Control-Allow-Origin: ${FRONTEND_URL}` (from `process.env.FRONTEND_URL`).
- Sets `Access-Control-Allow-Credentials: true` — **required** so browsers send and receive the `next-auth.csrf-token` cookie cross-origin.
- Allows `GET, POST, OPTIONS` methods.
- Responds to `OPTIONS` preflight requests immediately with `200`.
- Delegates all other requests to `nextAuthHandler(req, res)`.

### Providers:
| Provider | Purpose |
|---|---|
| `GoogleProvider` | OAuth 2.0 sign-in/sign-up via Google. Profile maps `sub → id`, `picture → image`, adds `googleId`. |

There is **no credentials provider** (#78 R1): `POST /api/auth/callback/credentials` verifies nothing. Email/password sign-in goes through the rate-limited `/api/auth/signin` only, and NextAuth is Google glue.

**Session lifetime:** `session.maxAge` is **300 s** (`GOOGLE_EXCHANGE_WINDOW_S`, `utils/googleExchange.js`). The NextAuth cookie only has to survive the Google round-trip to `google-token`; it is never a Bliss session (#78 R2).

### Callbacks:
- **`signIn({ user, account, profile })`**: For the Google provider, calls `AuthService.findOrCreateGoogleUser({ email, name, googleId, emailVerified })` which returns `{ user: googleUser, isNew }`. Mutates NextAuth's transient `user` object in-place: sets `user.id`, `user.tenantId`, `user.isNew`. A thrown error is mapped through `GOOGLE_ERROR_CODES` (`google_account_exists`, `google_email_unverified`, `signup_invite_required`, else `oauth_failed`) to a `${FRONTEND_URL}/auth?error=<code>` redirect.
- **`jwt({ token, user })`**: On first sign-in (when `user` is present), persists `id`, `tenantId`, `email`, `name`, `isNew` and **`signedInAt`** (ms, #78 R2) into the NextAuth JWT cookie. Subsequent requests (where `user` is absent) return the token unchanged. `signedInAt` exists because NextAuth re-issues `iat` on every `/api/auth/session` read, so `iat` cannot anchor a time window.
- **`session({ session, token })`**: Copies `id`, `tenantId`, `email`, and `name` from the JWT token back onto `session.user` (used only if a NextAuth session is ever read directly; the app primarily uses the `google-token` bridge).

### `pages` Config:
Both `signIn` and `error` pages are set to `${FRONTEND_URL}/auth` — pointing to the Vite application, not a Next.js page. This ensures any NextAuth redirect (e.g., OAuth errors) lands on the frontend's auth route.

### `isNew` Flag Propagation:
```
findOrCreateGoogleUser() → { user, isNew }
  └─ signIn callback: user.isNew = isNew
       └─ jwt callback:  token.isNew = user.isNew
            └─ google-token.js: nextAuthToken.isNew → redirect query param &isNew=<bool>
                 └─ /auth/callback (frontend): routes to /onboarding or /
```

### ESM / Module-Interop Note:
Because Next.js compiles ESM modules through webpack, the Google provider may not export a default function in all evaluation contexts. The file uses a defensive interop pattern:
```js
const GoogleProvider = GoogleProviderImport.default || GoogleProviderImport;
```

---

## 1.5e. `pages/api/auth/google-token.js` — Google OAuth → Custom JWT Bridge

This `GET`-only endpoint is the final step in the server-side Google OAuth chain. It is called by NextAuth as the `callbackUrl` after a successful Google consent.

### Purpose:
Converts a short-lived NextAuth session cookie into the application's standard custom JWT, then redirects the browser to the frontend callback page.

### Request:
- **Method**: `GET` only (405 for anything else).
- **Caller**: NextAuth's internal redirect mechanism (not called directly by the frontend).
- **Cookie**: Requires the `next-auth.session-token` cookie to be present (set by NextAuth after the Google callback).

### Behaviour:
1. Calls `getToken({ req, secret: process.env.NEXTAUTH_SECRET })` from `next-auth/jwt` to verify and decode the NextAuth JWT cookie.
2. If the token is missing or has no `id` field → redirect to `${FRONTEND_URL}/auth?error=oauth_failed`.
3. Looks up the user in the database via `prisma.user.findUnique({ where: { id: token.id } })`.
4. If the user is not found → redirect to `${FRONTEND_URL}/auth?error=oauth_failed`.
4a. **Single-use check (#78 R2, `googleExchangeRejection`)** — redirect to `?error=oauth_failed` without touching any session (`authenticatedAt` / `auth_time` unchanged) when the token's `signedInAt`:
   - is missing or older than **5 minutes** (`GOOGLE_EXCHANGE_WINDOW_S`) — so a leftover cookie can neither sign in nor satisfy step-up;
   - is not later than `User.sessionsRevokedAt` — password change and "sign out of all other devices" invalidate any cookie copied before them;
   - is not later than the newest `UserSession.authenticatedAt` of the user (revoked rows included) — every successful exchange writes one, so a replay is refused. Side effect: a password sign-in of the same account inside the window also voids a pending Google cookie; the user repeats Google sign-in.
   Rejections log `google_exchange_rejected { reason, userId }`. The NextAuth cookie is cleared (both names) on **every** outcome.
5. Reads the `bliss_rt` cookie (`findLiveSession`) and calls `reauthenticate(req, res, user, { session })` (#156):
   - a live session of the **same** user on this browser (the Google step-up of §1.5h) → its `authenticatedAt` becomes now and a new access cookie is issued; its 15-day cap is unchanged;
   - otherwise → `startSession` (access + refresh cookies); a live session of a **different** user on this browser is revoked (`user_switch`).
   The access JWT payload is `{ jti, userId, tenantId, email, auth_time, iat_ms }` — no `role` field.
6. Not Origin-guarded: this is a top-level GET navigation from NextAuth, authenticated by the NextAuth JWT.
7. Reads `nextAuthToken.isNew ?? false`.
8. Redirects to: `${FRONTEND_URL}/auth/callback?isNew=${isNew}`. **The `token` is NOT in the redirect URL.**

### Error Handling:
- Any uncaught exception is captured by `Sentry.captureException(error)` and the browser is redirected to `${FRONTEND_URL}/auth?error=oauth_failed`.

### Dependencies:
- `next-auth/jwt` (`getToken`) — reads the NextAuth cookie.
- `jsonwebtoken` (`jwt.sign`) — issues the custom application JWT.
- `prisma` — looks up the user record.
- `@sentry/nextjs` — exception reporting.

---

## 1.5f. Google OAuth — Full Sequence Diagram

```mermaid
sequenceDiagram
    participant User
    participant AuthPage as AuthPage.tsx
    participant AuthContext as AuthContext.tsx
    participant CSRF as GET /api/auth/csrf
    participant Signin as POST /api/auth/signin/google
    participant Google as Google OAuth
    participant Callback as /api/auth/callback/google
    participant AuthService as AuthService.js
    participant GoogleToken as GET /api/auth/google-token
    participant FrontendCB as /auth/callback (Vite)

    User->>AuthPage: Clicks "Sign in/up with Google"
    AuthPage->>AuthContext: signInWithGoogle()
    AuthContext->>CSRF: GET /api/auth/csrf (credentials: include)
    CSRF-->>AuthContext: {csrfToken} + sets csrf cookie
    AuthContext->>Signin: form POST {csrfToken, callbackUrl}
    Note over AuthContext,Signin: Full browser navigation — React unmounts
    Signin-->>Google: 302 → consent screen
    Google-->>Callback: redirect with auth code
    Callback->>AuthService: findOrCreateGoogleUser({email, name, googleId})
    AuthService-->>Callback: {user, isNew}
    Callback-->>GoogleToken: 302 (callbackUrl)
    GoogleToken->>GoogleToken: getToken() → validate NextAuth cookie
    GoogleToken->>GoogleToken: jwt.sign({userId, tenantId, email, jti})
    GoogleToken->>GoogleToken: setAuthCookie(res, token) — HttpOnly cookie set
    GoogleToken-->>FrontendCB: 302 ?isNew=<bool> — NO token in URL
    FrontendCB->>FrontendCB: checkSession() — browser sends cookie automatically
    FrontendCB->>FrontendCB: user state populated
    alt isNew === true
        FrontendCB->>User: navigate to /onboarding
    else returning user
        FrontendCB->>User: navigate to /
    end
```

---

## 1.5g. `pages/api/auth/change-password.js` — Password Update Endpoint

Allows authenticated users to change their password. Only available for credential-based accounts (not OAuth-only).

### Responsibilities:
- **Authentication**: Requires a valid JWT session via `withAuth`.
- **Rate Limiting**: Strict limit of 3 attempts per 15-minute window via `rateLimiters.changePassword`.
- **Current Password Verification**: Verifies the user's current password before allowing a change, using `AuthService.verifyPassword()`.
- **Password Policy Enforcement**: New password must be at least 8 characters.
- **Credential Update**: Hashes the new password via `AuthService.hashPassword()` and updates `passwordHash` + `passwordSalt` in the database.

### Request:
- **Method**: `PUT` only (405 for anything else).
- **Authentication**: Required (`withAuth` wrapper).
- **Body**:
  ```json
  {
    "currentPassword": "string",
    "newPassword": "string",
    "confirmPassword": "string"
  }
  ```

### Validation Flow:
1. Rejects if any of the three fields are missing (`400`).
2. Rejects if `newPassword.length < PASSWORD_MIN_LENGTH` (8, `utils/passwordPolicy.js`, shared with signup and admin "add user", #78 R10) (`400`).
3. Rejects if `newPassword !== confirmPassword` (`400`).
4. Fetches user's `passwordHash` and `passwordSalt` from the database.
5. Rejects if user has no `passwordHash` — OAuth-only account (`400`).
6. Calls `AuthService.verifyPassword(currentPassword, hash, salt)`. Rejects if false (`401`).
7. Calls `AuthService.hashPassword(newPassword)` to produce new `{ hash, salt }`.
8. `revokeAllAndRestart()` (#156): in one transaction stores the new hash and salt, sets `User.sessionsRevokedAt = now` and revokes every `UserSession` of the user (`password_change`); then starts a fresh session for this device.
9. Returns `200 OK` with `{ message: "Password updated successfully" }`.

Before step 1 the request's `Origin` (or `Referer`) must be the frontend (`403 UNTRUSTED_ORIGIN`).

### Response Codes:
| Code | Condition |
|------|-----------|
| `200` | Password updated successfully |
| `400` | Missing fields, password too short, passwords don't match, or OAuth-only account |
| `401` | Current password is incorrect |
| `405` | Wrong HTTP method |
| `429` | Rate limit exceeded |
| `500` | Unexpected server error |

### Session Behaviour:
Every **other** device is signed out on its next request (its access token predates `sessionsRevokedAt`, its refresh token's family is revoked) — with or without Redis. The device that made the change gets a new session and stays signed in.

### Dependencies:
- **`AuthService`**: `hashPassword()` and `verifyPassword()` for credential operations.
- **`prisma`**: `user.findUnique()` to fetch credentials, `user.update()` to save new hash.
- **`@sentry/nextjs`**: Exception capture on unexpected errors.

---

## 1.5h. Session lifecycle (#156)

Every sign-in (password, sign-up, Google) starts a **session**: a short access JWT plus a rotating refresh token. An active user signs in at most once per 15 days, on the web and in the installed PWA (#155). One module issues and checks everything: `services/session.service.js`.

### Tokens and lifetimes (server-side constants, no env vars)

| | Value | Where |
|---|---|---|
| Access JWT | 15 min (`ACCESS_TTL_S`), cookie `token`, `Path=/`, `Max-Age=900` | claims `{ jti, userId, tenantId, email, auth_time, iat_ms }` |
| Refresh token | `<sessionId>.<secret>` (16 + 32 random bytes, base64url), cookie `bliss_rt`, HttpOnly, `Path=/api/auth` | `Max-Age` = idle expiry − now |
| Idle timeout | 7 days without a refresh (`IDLE_TTL_MS`) | `UserSession.idleExpiresAt` |
| Absolute cap | 15 days after sign-in (`ABSOLUTE_TTL_MS`), never extended | `UserSession.absoluteExpiresAt` |
| Recent sign-in window | 15 min (`REAUTH_WINDOW_S`) | `auth_time` claim |

Both cookies share the SameSite / Secure / Domain rules of `utils/cookieUtils.js` (`SameSite=None; Secure` cross-origin, `Lax` same-origin, `COOKIE_DOMAIN`). Helpers append to `Set-Cookie`, so the two cookies never overwrite each other.

### `UserSession` (one row per signed-in device, hand-written migration `20261026120000_add_user_sessions`)

`id` (the random session id), `tenantId`, `userId`, `tokenHash` (SHA-256 hex of the current secret), `previousTokenHash`, `rotatedAt`, `authenticatedAt` (real sign-in or step-up; refresh never moves it), `absoluteExpiresAt`, `idleExpiresAt`, `lastUsedAt`, `revokedAt`, `revokedReason` (`signout | reuse | password_change | sign_out_others | user_switch`), `userAgent` (a "browser on OS" summary) and `ipAddress` — both **encrypted** (`encryptedFields` + `ROTATION_COVERAGE`), never logged. Cascades from `User` and `Tenant`. `User.sessionsRevokedAt` is the per-user revocation instant.

Only hashes are stored: raw tokens never appear in the DB, logs or responses. The first lookup is by the unguessable session id (like `ApiKey.prefix`); every later read and write is scoped by that row's `tenantId` + `userId`.

Pruning: on every sign-in and refresh, that user's rows past their idle or absolute expiry, or revoked more than a day ago, are deleted (fire-and-forget, user-scoped). The table holds about 15 days of history.

### `POST /api/auth/refresh`

Authenticated by `bliss_rt` only; Origin-guarded; `rateLimiters.refresh` (60 / 5 min / IP — a separate, roomier limiter than signin, because a 429 here is a forced sign-in). Decision table for presented token P and family F:

| Condition | Result |
|---|---|
| No / malformed cookie, F missing, idle- or absolute-expired, user gone | `401 SESSION_EXPIRED`, both cookies cleared |
| F revoked | `401 SESSION_REVOKED`, both cookies cleared |
| `hash(P) = F.tokenHash` | **rotate** atomically (`updateMany … tokenHash: hash(P), revokedAt: null`); new access + refresh cookies; `idleExpiresAt = min(now + 7 d, absoluteExpiresAt)`. A lost race (count 0) re-reads F and falls through |
| `hash(P) = F.previousTokenHash`, ≤ 10 s since rotation | **grace**: new access cookie only (the concurrent request already stored the successor in the shared cookie jar). Never a second family, never a new refresh token |
| `hash(P) = F.previousTokenHash`, > 10 s since rotation | **reuse** (#78 R8). The "lost response → rotate again" branch is gone: it was gated only on the user-agent summary ("Chrome on Windows"), which a thief can copy. A client that truly lost a rotation response and retries after 10 s is signed out — rare (Web Locks + the shared cookie jar), and failing closed is the PRD's choice. Watch `refresh_token_reuse` volume after deploy |
| anything else | **reuse**: revoke F (`reuse`), clear both cookies, `401 SESSION_REVOKED`, log `refresh_token_reuse { tenantId, userId, sessionId }` (never the token) |

`findLiveSession` (signout, reauth, sign-out-others, the Google step-up) applies the same rule: the current token, or the previous one only within 10 s of the rotation (#78 R8), so a rotated-out cookie can't act for the session indefinitely.

Because the session id travels with the token, any stale token of a family maps back to it, so reuse anywhere in the chain revokes the family. A cookie naming another session's id is handled as a stolen token of that session (only a holder of one of its tokens can know the id).

### Revocation

- **Immediate, Redis-independent:** `withAuth` already loads the `User` row; it rejects an access token whose `iat_ms` (legacy tokens: `iat` × 1000) is older than `User.sessionsRevokedAt` with `401 SESSION_REVOKED`. The Redis `jti` denylist (signout) is unchanged and still fail-open.
- **Signout** (§1.5b): revokes this device's family, denylists the `jti`, clears both cookies.
- **Change password** (§1.5g): `sessionsRevokedAt = now` + revoke every family, then a fresh session for this device.
- **`POST /api/auth/sessions/revoke-others`** ("Sign out of all other devices", Settings → General): authenticated by the refresh cookie, not `withAuth`, so **every role** (viewers too) can use it; Origin-guarded; `rateLimiters.changePassword`. One transaction sets `sessionsRevokedAt = now` and revokes every other family (`sign_out_others`); this device gets an access token minted at that same instant and stays signed in. `200 { revoked: n }`; `401 SESSION_EXPIRED` without a live session.

### Recent sign-in (`utils/recentAuth.js`)

Creating an integration (`POST /api/integrations`), creating a key (`POST /api/integrations/:id/keys`) and approving an OAuth connection (`POST /api/oauth/requests/:id/approve`) require `now − auth_time ≤ 15 min`, otherwise `403 { code: 'REAUTH_REQUIRED' }` before any DB access. Refresh carries `auth_time` forward and never resets it; a legacy token (no `auth_time`) is never recent.

`/api/auth/reauth` (withAuth):
- `GET` → `200 { recent, methods }`, `methods` ⊆ `['password', 'google']` (password when the user has one; Google when the user is a Google account and Google is configured).
- `POST { password }` (Origin-guarded, `rateLimiters.signin`, `AuthService.verifyPassword`) → `200 { ok: true }`: the family's `authenticatedAt` becomes now and a new access cookie is set; the absolute cap is unchanged. Without a live family (a legacy token) a new session is started. Wrong password → `401 REAUTH_FAILED` with no cookie or session change; Google-only account → `400 NO_PASSWORD`.
- Google step-up: the SPA repeats Google sign-in with `prompt=select_account` and a remembered return path; `google-token.js` bumps the same family (§1.5e). This proves a live Google session rather than a fresh credential — accepted.

### Origin guard (`utils/trustedOrigin.js`)

Refresh, signout, change-password, sessions/revoke-others, `POST reauth` — and, since #78 R7, **signin, signup and OAuth consent approve/deny** — accept a request only when `Origin` is the frontend (the CORS allow-list, `utils/allowedOrigins.js`); without `Origin`, the `Referer` origin must match; with neither → `403 UNTRUSTED_ORIGIN`. Required because the cookies are `SameSite=None` in cross-origin deployments.

### Integration keys

All new routes are under `/api/auth`, which `INTEGRATION_DENYLIST` already refuses for every method; they are classified `D/D` in `integrationRouteMatrix.data.ts`. Denied routes are not reachable operations, so they are **not** listed in `lib/mcp/exclusions.js` (the MCP coverage test rejects exclusions for unreachable routes).

### Web client (`apps/web/src/lib/api.ts`)

The 401 interceptor refreshes once and retries the request once. Concurrent 401s (e.g. the resume refetch, #155) share one in-flight refresh (and `navigator.locks` serialises tabs); a request sent before the latest successful refresh just retries. The refresh call uses a bare axios instance and never re-enters the interceptor. Auth credential routes (`refresh`, `signin`, `signup`, `signout`, `reauth`) never trigger a refresh or `auth:session-expired`. A **429 from refresh** (#78 R11) fails the original request but never fires `auth:session-expired` — being rate-limited says nothing about the session. The session check refreshes too, but stays silent when that fails. `auth:session-expired` fires once until the next successful sign-in.

### Rollout

No forced logout: legacy 24 h tokens keep working until they expire (and count as "not recent"); the user then signs in once and moves to the new flow. Rolling back to code that ignores `bliss_rt` signs every user out once within 15 minutes; the schema change is additive.

---

## 1.6. Tenant & User Management Endpoints

While the `signup` endpoint handles the initial creation, the ongoing management of tenants and users is handled by dedicated RESTful endpoints.

### `pages/api/tenants.js` - Tenant Management
- **`GET /api/tenants`**: Fetches the current user's tenant record, including its related countries, currencies, and banks.
- **`PUT /api/tenants?id={id}`**: This is the key method used by the onboarding and settings pages. It updates the tenant's name, plan, and its associated countries, currencies, and banks. It performs this update within a Prisma transaction to ensure atomicity.
- **Event Emission**: Crucially, after a successful `PUT` request, it compares the list of currencies before and after the update. If they have changed, it dispatches a `TENANT_CURRENCY_SETTINGS_UPDATED` event to the backend service. This is the hook that triggers analytics and portfolio recalculations.
- **`DELETE /api/tenants?id={id}`**: Permanently deletes a tenant and all associated data. The handler verifies tenant ownership (`user.tenantId === id`) and performs a cascading delete within a single Prisma `$transaction`. The deletion sequence removes: join tables (AccountOwner, DebtTerms, PortfolioHolding, PortfolioValueHistory), AI/import models (TransactionEmbedding, StagedImport, ImportAdapter), tags (TransactionTag, Tag), transactions, portfolioItems, accounts, categories, analytics caches (AnalyticsCacheMonthly, AnalyticsCacheDaily, CashFlowCacheDaily, Insights, AuditLogs), tenant relations (TenantCountry, TenantCurrency, TenantBank), PlaidItems, all Users, and finally the Tenant itself. Returns `204 No Content` on success. Errors are logged to Sentry.

### `pages/api/users.js` - User Management
- **`GET /api/users`**: Fetches all users in the tenant (or a single user by ID). Returns the `role` field on each user object.
- **`POST /api/users`** *(Admin only)*: Creates a new user with login credentials. Returns `403 Forbidden` if `req.user.role !== 'admin'`.
  - **Required fields**: `email` (valid format), `password` (min `PASSWORD_MIN_LENGTH` = 8 characters, like signup and change-password — #78 R10).
  - **Optional fields**: `name`, `role` (`'admin'`, `'member'`, or `'viewer'`; defaults to `'member'`), `relationshipType`, `preferredLocale`, `profilePictureUrl`, `birthDate`.
  - Hashes the password via `AuthService.hashPassword()` (scrypt — see §1.2) before storage.
  - Sets `provider: 'credentials'` so the user can sign in immediately.
  - Returns `409 Conflict` if a user with the same email already exists in the tenant.
- **`PUT /api/users?id={id}`**: Updates user details. Accepts an optional `role` field (`'admin'`, `'member'`, or `'viewer'`). Only admins may set the `role` field; non-admins receive `403`.
- **`DELETE /api/users?id={id}`** *(Admin only)*: Removes a user. Returns `403` if not admin. Prevents self-deletion and deletion of the last user in a tenant.

### Role-Based Access Control

Three user roles with increasing restrictions:

| Role | Permissions |
|------|-------------|
| `admin` | Full access. Can create/edit/delete users, change roles, modify tenant settings. |
| `member` | Standard access. Can perform all financial operations (transactions, imports, portfolio). Cannot manage other users' roles. |
| `viewer` | **Read-only access.** All non-GET requests are blocked at the `withAuth` middleware level with `403 Forbidden: "Viewer accounts are read-only"`. Intended for demo accounts and external stakeholders who need visibility without write access. |

The viewer role enforcement is implemented as a blanket check in `withAuth.js` — it runs before any route-specific logic, ensuring no write operation can bypass it regardless of the endpoint.

### Third credential type: integration tokens (#84)

Besides the session JWT (cookie or Bearer), `withAuth` accepts **integration tokens** — `Authorization: Bearer bliss_<prefix>_<secret>` — for AI agents, scripts and other systems. They are checked **before** the cookie/JWT path, and a request carrying one ignores the cookie. A valid token hydrates `req.user` as the tenant admin who created the integration, with the role capped: `READ_ONLY` → `viewer`, `READ_WRITE` → `member`, never `admin`. The viewer rule and every admin check above therefore apply unchanged, and a central denylist (`utils/integrationPolicy.js`) refuses `/api/auth/*`, `/api/users*`, `/api/integrations*`, the Plaid connection lifecycle and account/category/tenant writes with `403 NOT_AVAILABLE_TO_INTEGRATIONS`. `req.user` also carries `authType: 'integration'`, `integrationId` and `apiKeyId`. Full spec: [`23-integrations-api.md`](./23-integrations-api.md).

### `pages/api/tenants/settings.js` - Tenant Settings *(Admin only)*
- **`GET /api/tenants/settings`**: Returns tenant-level settings including `autoPromoteThreshold`, `reviewThreshold`, and `portfolioCurrency`.
- **`PUT /api/tenants/settings`**: Updates tenant-level settings. Accepts `autoPromoteThreshold` (0.0–1.0), `reviewThreshold` (0.0–1.0), and `portfolioCurrency` (validated against tenant's TenantCurrency list). Returns `403 Forbidden` if `req.user.role !== 'admin'`.

---

## 1.7. `pages/api/onboarding/progress.js` — Onboarding Progress API

Tracks and updates the user's onboarding progress. The progress state is stored as a JSON object on the `Tenant` model.

### `GET /api/onboarding/progress`

Returns the tenant's current onboarding state.

**Response** (`200 OK`):

```json
{
  "onboardingProgress": {
    "checklist": {
      "connectBank": { "done": false, "skipped": false },
      "reviewTransactions": { "done": false },
      "exploreExpenses": { "done": false },
      "checkPnL": { "done": false }
    },
    "setupFlow": {
      "step1_profile": { "completedAt": "2026-03-01T11:00:00.000Z" },
      "step2_connect": { "completedAt": "2026-03-01T11:05:00.000Z" }
    },
    "checklistDismissed": false
  },
  "onboardingCompletedAt": "2026-03-01T12:00:00.000Z"
}
```

### `PUT /api/onboarding/progress`

Updates a specific onboarding step.

**Request Body:**

```json
{
  "step": "connectBank",
  "data": {}
}
```

**Valid Steps:**

| Category | Steps |
|----------|-------|
| Checklist items | `connectBank`, `reviewTransactions`, `exploreExpenses`, `checkPnL` |
| Setup flow | `step1_profile`, `step2_connect` |
| Special | `setupComplete` (sets `onboardingCompletedAt`), `dismissChecklist` |
| Deprecated | `setPortfolioCurrency` — accepted silently but ignored (returns current progress unchanged) |

**Behaviour:**
- Checklist items are stored as objects with `{ done: boolean, skipped?: boolean }`, not simple booleans. Marking a step sets `done: true` and merges any additional fields from `data`.
- Setup flow steps are stored as objects with `{ completedAt: "<ISO timestamp>", ...data }`.
- `setupComplete` additionally sets `Tenant.onboardingCompletedAt` to the current timestamp.
- `dismissChecklist` sets `checklistDismissed: true` — hides the checklist from the dashboard.
- `setPortfolioCurrency` is deprecated — the endpoint accepts it silently for backward compatibility but returns the current progress without any changes.
- The `data` field is optional and merged into the step object (e.g., passing preferences during setup steps).
- **Server-side auto-correction on GET**: The GET endpoint auto-corrects data-backed checklist items — if accounts exist, `connectBank.done` is set to `true`; if transactions exist, `reviewTransactions.done` is set to `true`. The deprecated `setPortfolioCurrency` key is stripped from the response.

**Response** (`200 OK`): The updated `onboardingProgress` object.

### Data Model Additions

```prisma
model Tenant {
  // ... existing fields ...
  onboardingProgress   Json?
  onboardingCompletedAt DateTime?
}
```

### Auth & Security
- **Authentication**: JWT via `withAuth`.
- **Tenant scoping**: All operations use `req.user.tenantId`.
- **Rate limiting + CORS**: Standard middleware applied.
