# Bliss

Bliss is a multi-tenant personal finance platform. It ingests bank transactions (Plaid or CSV), classifies them with a 4-tier AI pipeline, tracks investment portfolios with real-time pricing, and generates AI-powered financial insights.

## Architecture overview

Monorepo with four services behind a single `.env` file:

| Service | Stack | Port | Module system | Role |
|---------|-------|------|---------------|------|
| `apps/api` | Next.js 15 (Pages Router) | 3000 | ESM | Auth (NextAuth), REST API routes, Prisma ORM |
| `apps/backend` | Express + BullMQ | 3001 | **CJS** | Workers, async pipelines, internal API |
| `apps/web` | React 18 + Vite | 8080 | ESM | SPA with shadcn/ui, TanStack Query, Tailwind, react-i18next (5 locales: en/es/fr/pt/it) |
| `apps/docs` | Next.js 15 + Nextra | 3002 | ESM | Documentation site |
| `packages/shared` | tsup (dual ESM/CJS) | -- | Dual | Encryption (AES-256-GCM), storage adapters, `portfolio` (passive income projection engine, asset class classifier, ETF look-through) |

**Communication flow:** Browser -> API (15-min access JWT + rotating refresh token in httpOnly cookies, see "Sessions" below) -> Backend (via `INTERNAL_API_KEY` header). Backend workers process async jobs via Redis/BullMQ queues. AI agents and other systems call the API with **integration tokens** (`Authorization: Bearer bliss_…`, see below) — directly or through the **MCP server** at `POST /api/mcp`.

**Database:** PostgreSQL with the pgvector extension. Single Prisma schema at `prisma/schema.prisma` shared by API and backend. 65+ migrations.

**⚠️ Version skew — dev/CI may be behind your deployment.** `docker-compose.yml` and both CI jobs pin `pgvector/pgvector:pg16`, so the test suite has never run against a major version above 16. Managed Postgres providers routinely provision something newer, so check what yours actually runs (`SHOW server_version`) — a `pg_dump` from a 16 client against a newer server refuses outright, which is usually how people find out. The least-covered code in the repo is exactly the code most exposed to a major-version difference: the raw-SQL `vector(768)` paths that Prisma does not model and that no migration declares. Treat a pgvector or planner-sensitive change as untested against your deployment until CI runs that major version too.

Bumping the compose image is **not** a drop-in change: a `PGDATA` directory initialised by PG16 will not start under PG18 (`database files are incompatible with server`), so every existing self-host volume needs a dump/restore or `pg_upgrade` first.

**Multi-tenancy:** Query-level isolation. Every Prisma query must include `tenantId`. No RLS. (Sole deliberate exception: the global `SignupInvite` table — see "Invite-only sign-up".)

## Critical rules

### Module systems -- never mix

- `apps/api` -- ESM: `import` / `export`
- `apps/backend` -- **CJS: `require()` / `module.exports`**
- `apps/web` -- ESM: `import` / `export`
- `packages/shared` -- Dual (built via tsup)

This is the single most common mistake. Check the app you are editing before writing any import/export.

### Design tokens -- never use raw Tailwind colors

All semantic colors in `apps/web` must use design tokens from `src/index.css`. **Never** use `green-500`, `red-600`, `amber-100`, `blue-700`, etc. in JSX.

| Token | Hex | Use for |
|-------|-----|---------|
| `positive` | #2E8B57 | Success, gains, synced |
| `negative` | #E5989B | Losses, negative amounts |
| `warning` | #E09F12 | Caution, pending |
| `destructive` | #E5989B | Errors, delete actions |
| `brand-primary` | #6D657A | Brand accents |
| `brand-deep` | #3A3542 | Primary text |

Badge pattern: `bg-positive/10 text-positive border-positive/20`. Allowed raw Tailwind: only gray scale, white, black.

Charts use `dataviz-1` through `dataviz-8` tokens via `buildGroupColorMap()` and `getGroupColor()` from `src/lib/portfolio-utils.ts`. Debt groups always use negative-family colors. Never hardcode hex in charts.

### Database changes require migrations

```bash
pnpm exec prisma migrate dev --schema=prisma/schema.prisma --name your_migration_name
```

Never modify the schema without creating a migration. Both API and backend reference the schema via relative path.

**⚠️ Exception — never run `migrate dev` once `TransactionEmbedding`/`GlobalEmbedding` hold real rows.** Both models' `embedding vector(768)` column is intentionally absent from `schema.prisma` — Prisma has no native pgvector type, so the column only exists as a comment (`// embedding column managed via raw SQL migration: vector(768)`) plus hand-written SQL in `prisma/migrations/`. Because the column isn't declared anywhere in the schema, `migrate dev`'s auto-diff concludes it shouldn't exist and will propose `DROP COLUMN "embedding"` on both tables — silently destroying every stored embedding. **This is not specific to Prisma Accelerate or any managed hosting** — a self-hosted Docker Compose Postgres instance hits the identical trap the moment those tables are populated. If `migrate dev` ever prompts to drop `embedding`, answer no. Instead:
1. Hand-write the migration SQL yourself (see `prisma/migrations/20260731120000_add_plaid_transaction_retry_count/migration.sql` for a minimal example, or `prisma/migrations/20260224230000_fix_pgvector_missing_columns/migration.sql` for one touching the vector columns directly — use `IF NOT EXISTS` guards for anything touching pgvector state).
2. Apply it with `pnpm exec prisma migrate deploy --schema=prisma/schema.prisma` instead of `migrate dev` — `deploy` applies migration files literally, with no interactive auto-diff, so it never triggers the false-positive drop.

### Heavy work goes in workers, not route handlers

Use BullMQ queues for any CPU-intensive or long-running operation. API routes should validate, enqueue, and return `202 Accepted`.

### Integration tokens: classify every new API route

AI agents, scripts and other systems authenticate with `Authorization: Bearer bliss_<prefix>_<secret>` (#84). `withAuth` turns a token into a normal `req.user` acting as the admin who created the integration, with the role capped (`READ_ONLY` → `viewer`, `READ_WRITE` → `member`, **never `admin`**), so existing viewer/admin checks apply unchanged. A central denylist in `apps/api/utils/integrationPolicy.js` (also applied by the root `apps/api/middleware.js`) refuses sessions, users, integrations, the Plaid connection lifecycle and account/category/tenant writes — except the exact, method-scoped `INTEGRATION_WRITE_ALLOWED` pairs (`POST /api/accounts`, `POST /api/banks`, #98); never add a prefix-style entry there. **Every new route under `apps/api/pages/api` must be added to `apps/api/__tests__/unit/middleware/integrationRouteMatrix.data.ts`** with its expected token outcome — `integrationRouteMatrix.test.ts` fails otherwise. Add the route to `INTEGRATION_DENYLIST` if a token must not reach it, and never re-read the caller's own `User` row (and its `role`) by `req.user.id` in a token-reachable route. Tokens are stored as SHA-256 hash + public prefix only. See [`docs/specs/api/23-integrations-api.md`](docs/specs/api/23-integrations-api.md) and the guide [`docs/guides/connecting-ai-agents.md`](docs/guides/connecting-ai-agents.md).

### MCP coverage: every token-reachable route needs a tool or an exclusion

The MCP server (#89) wraps the REST API. **A new route (or method) that an integration key can reach must be wrapped by an MCP tool (`apps/api/lib/mcp/tools/*.js`, listed in the tool's `wraps`) or added to `apps/api/lib/mcp/exclusions.js` with a reason** — `apps/api/__tests__/unit/mcp/coverage.test.ts` fails otherwise. After changing tools, regenerate the tool reference with `pnpm --filter @bliss/api mcp:reference` (a test fails when `docs/guides/mcp-tool-reference.md` is stale). MCP tools never contain business logic or Prisma access: they call REST routes over loopback.

### Sessions: short access token + rotating refresh token (#156)

Sign-in, sign-up and Google sign-in all go through `startSession()` in `apps/api/services/session.service.js` — never call `jwt.sign` in a route. The access JWT lives **15 min** (cookie `token`, `Path=/`, claims include `auth_time` + `iat_ms`); the refresh cookie `bliss_rt` (`Path=/api/auth`) rotates on every `POST /api/auth/refresh`. A session (`UserSession`, one row per device, SHA-256 hashes only, UA/IP encrypted) ends after **7 days idle** or **15 days** absolute. Reusing a rotated token outside the 10 s grace window revokes the whole family, whatever User-Agent it carries (#78). `withAuth` refuses access tokens older than `User.sessionsRevokedAt` (password change, "Sign out of all other devices") — immediate, no Redis needed. Creating an integration or key and approving an OAuth connection call `requireRecentAuth()` (`utils/recentAuth.js`, sign-in within 15 min, else `403 REAUTH_REQUIRED`). Session-changing routes — plus signin, signup and OAuth consent approve/deny (#78) — use `requireTrustedOrigin()` (`utils/trustedOrigin.js`). **NextAuth is Google-only glue** (#78): no credentials provider, a 5-min cookie, and `google-token` refuses a cookie older than 5 min, older than `sessionsRevokedAt`, or already exchanged; sign-out clears it. **Rate limits key on the real client IP** (`utils/clientIp.js`): the socket address unless `TRUST_PROXY_IP_HEADER` names the trusted proxy header (Railway: `x-real-ip`; Compose: unset); every 429 is `{ code: 'RATE_LIMITED' }` with CORS headers. Sign-in is also throttled per account (`signinAccount`). The `UserSession` migration is hand-written: **`migrate deploy` only.** The new `/api/auth/*` routes are denylisted (`D/D` in the route matrix), not MCP-excluded. See [`docs/specs/api/01-user-identity.md` §1.5h](docs/specs/api/01-user-identity.md#15h-session-lifecycle-156).

### Encryption

Sensitive fields (transaction descriptions, account numbers, Plaid access tokens) are encrypted at rest with AES-256-GCM. Prisma middleware handles encrypt/decrypt transparently. The `@bliss/shared` encryption module is the single implementation.

**Review text (#184):** `PlaidTransaction` (`name`, `merchantName`, `classificationReasoning`, `processingError`) and `StagedImportRow` (`description`, `details`, `rawData`, `updateDiff`) are encrypted with one shared salt (`sharedSalt: true` in `encryptedFields`), so bulk reads stay fast. Consequences: never match on these fields in SQL (read, then compare: `utils/reviewText.js`, `utils/likeMatch.js`), never read or write the two models nested under another one (the extension is top-level only), and use `encryptField()` in any raw-client script. `REVIEW_ENCRYPTION_WRITES=off` is a temporary upgrade switch. Existing rows: `apps/api/scripts/encrypt-review-data.mjs`. See [`docs/guides/upgrade-encrypted-review-data.md`](docs/guides/upgrade-encrypted-review-data.md).

### Logging: never transaction text (#184)

No log line may contain a description, merchant name, raw import row, AI reason or third-party error message, at any level. Use `@bliss/shared/log-safety`: `describeError(err)` instead of `err`, `err.message` or `err.stack`; `safeSymbol(symbol)` for a holding's symbol (it is `<category>:<description>` without a ticker); `throw new SafeError(...)` for our own messages that may be logged or stored. Log ids, counts and codes, never a whole payload. `logSafety.static.test` in each app enforces it.

## Quick start

```bash
# Docker (recommended)
./scripts/setup.sh          # generates secrets, creates .env
docker compose up --build   # postgres, redis, api, backend, web

# Local development
cp .env.example .env
./scripts/setup.sh
pnpm install
createdb bliss && psql bliss -c 'CREATE EXTENSION IF NOT EXISTS vector;'
pnpm exec prisma migrate deploy --schema=prisma/schema.prisma
pnpm exec prisma db seed
pnpm dev                    # starts all 3 services
```

Open http://localhost:8080. `./scripts/setup.sh` prompts for an LLM provider (Gemini / OpenAI / Anthropic) and its API key — the LLM is **required** for AI classification and financial insights. Plaid and Twelve Data keys remain optional and degrade gracefully.

## Testing

| Scope | Command | Framework | Notes |
|-------|---------|-----------|-------|
| All | `pnpm test` | -- | 6,357 tests |
| API | `pnpm test:api` | Vitest (ESM) | 2,867 tests (unit + integration) |
| Backend | `pnpm test:backend` | Jest (CJS) | 1,766 tests (unit + integration) |
| Frontend | `pnpm test:web` | Vitest + RTL | 1,724 tests |

Coverage thresholds: 70% lines, 70% functions, 60% branches.

**Integration tests** use `createIsolatedTenant()` for tenant isolation with cascade teardown. External APIs (LLM providers, Twelve Data, Plaid) are mocked; Postgres and Redis are real.

**Backend mocking convention:** Declare `jest.mock()` calls before `require()` imports. Use `jest.clearAllMocks()` in `beforeEach`.

## Project structure

```
bliss/
  apps/
    api/                  # Next.js API + auth
      pages/api/          # Route handlers (auth, accounts, transactions, plaid, portfolio, ...)
      lib/                # Shared API logic
      utils/              # Helpers (14+ files)
      __tests__/          # Vitest tests (unit + integration)
    backend/              # Express workers
      src/
        routes/           # Internal REST endpoints
        services/         # Business logic (classification, pricing, portfolio, analytics)
        workers/          # BullMQ consumers (9 workers; `commitWorker.js` is a helper called by smartImportWorker)
        queues/           # Queue definitions
        config/           # Classification thresholds, constants
        middleware/       # apiKeyAuth
        utils/            # Encryption, logger, Redis, portfolio calculator
        __tests__/        # Jest tests
    web/                  # React SPA
      src/
        pages/            # Route pages (dashboard, accounts, transactions, ...)
        components/       # UI components (shadcn/ui in components/ui/)
        hooks/            # 40+ custom React hooks (use-*.ts)
        contexts/         # AuthContext
        lib/              # Utility modules (portfolio-utils, etc.)
    docs/                 # Nextra documentation site
      content/            # MDX/Markdown pages, guides
      public/openapi/     # OpenAPI YAML specs
  packages/shared/        # Encryption + storage adapters
  prisma/                 # Schema + 65+ migrations + seed
  docker/                 # Dockerfiles + nginx config
  scripts/                # setup.sh
  docs/                   # Architecture, config, specs, OpenAPI
```

## Key subsystems

### AI classification pipeline (4-tier waterfall)

Transaction classification flows through tiers until one succeeds:

1. **Exact Match** -- O(1) in-memory cache per tenant, backed by the `DescriptionMapping` table (SHA-256 hash → categoryId). Confidence: `1.0`
2. **Vector Match (tenant)** -- pgvector cosine similarity on `TransactionEmbedding` (768-dim embeddings from the configured provider — Gemini or OpenAI). Threshold: `reviewThreshold` (default 0.70)
3. **Vector Match (global)** -- Cross-tenant `GlobalEmbedding` table, discounted by `0.92x`. A suggestion only: it **never auto-promotes or auto-confirms** (`isAutoPromotable()` in `classificationConfig.js`), since any tenant's corrections write that table (#78 M2)
4. **LLM** -- configured LLM provider via `services/llm/` factory (Gemini `gemini-3-flash-preview` / OpenAI `gpt-4.1-mini` / Anthropic `claude-sonnet-4-6`), temperature 0.1, confidence hard-capped at `0.90`. The 0.86–0.90 band is the **ABSOLUTE CERTAINTY** tier — only valid when the merchant is a globally recognized brand AND the Plaid hint matches AND the amount is typical, and is the single path that lets an LLM classification auto-promote at the default `autoPromoteThreshold` of 0.90. The model can also return `categoryId: null` (`LLM_UNKNOWN`) when no category fits with confidence ≥0.30, surfacing genuinely ambiguous transactions to manual review instead of guessing.

Thresholds are per-tenant (`Tenant.autoPromoteThreshold`, `Tenant.reviewThreshold`). Config constants live in `apps/backend/src/config/classificationConfig.js` and must stay in sync with Prisma schema defaults.

**Plaid classification failures (all tiers exhausted with an error, e.g. an LLM timeout)** go through a two-phase retry in `plaidProcessorWorker.js` rather than silently vanishing: one silent auto-retry (`PlaidTransaction.classificationRetryCount`), then a terminal `promotionStatus: 'FAILED'` — visible in Transaction Review and the notifications badge, with a manual `POST /api/plaid/transactions/:id/retry` action. See [`docs/specs/backend/08-plaid-integration.md`](docs/specs/backend/08-plaid-integration.md#classification-failure--retry).

**Feedback loop:** User corrections update the in-memory cache + `DescriptionMapping` table immediately (via `addDescriptionEntry()` write-through), then asynchronously generate/upsert embeddings.

### Portfolio processing pipeline

Event-driven multi-stage pipeline:

```
Transaction change -> eventSchedulerWorker -> portfolioWorker
  -> Stage 1: Portfolio initialization, FIFO lot calculation, USD PnL with historical FX
  -> Stage 2 (parallel): cashProcessor, analyticsWorker, valuationEngine
```

Key patterns:
- `originalScope` and `portfolioItemIds` must thread through the entire pipeline
- USD is the intermediary currency for all cross-rate conversions
- FIFO with historical FX rates: each buy lot records the buy-date rate
- Price fetching uses a 4-stage waterfall: memory cache -> live API -> 7-day DB lookback -> manual value fallback
- Debts (`SIMPLE_LIABILITY`, `AMORTIZING_LOAN`) are never valued by the valuation engine. `debt-processor.js` is the only writer of their balance, holdings and history (negative values); any job that takes item ids must route through `valueItems()` in `portfolioWorker.js` (#191)

**Nightly revaluation:** A `revalue-all-tenants` BullMQ cron runs at 4 AM UTC (after securityMaster refreshes prices at 3 AM). It enqueues per-tenant `value-all-assets`, `process-simple-liability`, and `process-amortizing-loan` jobs. `process-cash-holdings` is intentionally excluded — it would cascade into a full analytics rebuild via `CASH_HOLDINGS_PROCESSED`, and `value-all-assets` already handles cash via forward-fill. This prevents history gaps when no transactions occur for days. Full `value-all-assets` runs are deduplicated per tenant via BullMQ `deduplication` (`fullValuationDedupOpts()` in `queues/portfolioQueue.js`). Concurrent full valuations of the same tenant race each other's delete/rebuild, so any new enqueue site must use it. Don't use a fixed `jobId`: completed jobs are retained for 24h. Admin `_rebuildMeta` rebuilds are exempt. The `GET /api/portfolio/history` endpoint also has an on-access staleness check that fires a `PORTFOLIO_STALE_REVALUATION` event as a fallback for self-hosters.

### MCP server for AI agents (#89)

`POST /api/mcp` in `apps/api` is a tools-only [MCP](https://modelcontextprotocol.io) server for Claude Code, Claude Desktop (via `mcp-remote`) and other MCP clients. See [`docs/specs/api/24-mcp-server.md`](docs/specs/api/24-mcp-server.md) and the guide [`docs/guides/using-bliss-with-claude-mcp.md`](docs/guides/using-bliss-with-claude-mcp.md).

- **Transport:** `@modelcontextprotocol/sdk` (pinned) Streamable HTTP, **stateless JSON mode** — a new `McpServer` + transport per request, no `Mcp-Session-Id`, so any replica answers. `GET`/`DELETE` → 405.
- **Auth:** integration keys only (cookie sessions / user JWTs → 401). Read-only keys may POST here thanks to an **exact-path** allowance (`VIEWER_POST_ALLOWED = ['/api/mcp']` in `utils/integrationPolicy.js`). `tools/list` is role-filtered: Read-only → 22 read tools, Read & write → all 42.
- **Execution model:** every tool (`lib/mcp/tools/*.js`: reference, workspace setup, transactions, analytics, plaid review queue, imports review, portfolio, subscriptions) calls existing REST routes **over loopback** (`http://127.0.0.1:$PORT`, override `MCP_LOOPBACK_URL`) with the caller's own key, forwarding the client IP for the rate limiters. withAuth, the denylist, tenant scoping, decryption and events therefore apply to every tool call. REST errors map to one-line tool errors (`isError: true`).
- **Shaping:** opaque cursors (default 50 / max 100), `{ value, currency }` money, signed transaction amounts (+ in / − out), ISO dates, hashes/raw payloads stripped; default pages < 25k chars, 50k hard cap that drops `nextCursor` when it trims.
- **Workspace setup (#98):** `create_bank` (idempotent, `created: true|false` from the route's 201/200) and `create_account` (manual accounts; `accountNumber` required, encrypted, never echoed — `accountNumberLast4` only; owners default to the connecting admin; integration callers get `409 ACCOUNT_EXISTS` for the same bank + currency + name). They reach the routes through `INTEGRATION_WRITE_ALLOWED` — a method-scoped exact-path allowance (`POST /api/accounts`, `POST /api/banks`) checked before the denylist; `PUT`/`DELETE /api/accounts` stay denied.
- **Out of scope by design:** file upload, Plaid connection management, account/bank edits and deletes, category/tenant/currency-rate writes, `fullScan`. `search_transactions` has no text filter (descriptions are encrypted with per-value PBKDF2 keys).
- **OAuth for custom connectors:** Claude Cowork / claude.ai / Claude Desktop and Gemini connectors can't send a header, so `apps/api` also runs an OAuth 2.1 server (PKCE S256, RFC 9728/8414 discovery via `/.well-known/*` rewrites, dynamic client registration limited by `OAUTH_ALLOWED_REDIRECT_HOSTS`, refresh rotation with reuse detection, RFC 7009 revoke). Every 401 from `/api/mcp` carries a `WWW-Authenticate … resource_metadata` challenge. **The access token is an integration key**: consent at `/oauth/consent` (web, admins only) creates an Integration with `oauthClientId` + `connectionExpiresAt` (default 90 days) whose single ApiKey is re-keyed on each refresh, so everything above applies unchanged and Settings → Integrations revokes it. `/api/oauth` is on `INTEGRATION_DENYLIST` (a key never mints a key). See [`docs/specs/api/25-oauth.md`](docs/specs/api/25-oauth.md).
- **Observability:** `integration_request` log lines carry `mcpTool` (from the sanitised `x-bliss-mcp-tool` header); one `mcp_tool_call` line per tool call.
- **Coverage:** 86 token-reachable REST operations, 69 wrapped, 17 excluded (`lib/mcp/exclusions.js`), enforced by `__tests__/unit/mcp/coverage.test.ts`.

### Processing status (#100)

Per-tenant "is my data still updating?" status, so users and agents can tell when background work after a write (or a bank sync, import or nightly run) has settled. See [`docs/specs/backend/23-activity-tracking.md`](docs/specs/backend/23-activity-tracking.md), [`docs/specs/api/26-activity-api.md`](docs/specs/api/26-activity-api.md), [`docs/specs/frontend/26-processing-status.md`](docs/specs/frontend/26-processing-status.md).

- **Redis only, observational only.** `apps/backend/src/utils/activityTracker.js` is the single writer of `activity:v1:{tenantId}` (one entry per job, 24 h TTL) and `activity:v1:{tenantId}:last` (`lastCompletedAt` per type, no TTL). It uses a Lua script (queued = set-if-absent; finished entries are never overwritten) over a dedicated fail-fast connection. Every hook is synchronous fire-and-forget, so a tracker failure never fails, retries or slows a job. No Prisma, no new queues, workers, crons or tables.
- **Central hooks:** `trackQueue()` in every `queues/*Queue.js` factory (`'waiting'` → queued) and `trackWorker()` in every worker start function (active / progress / completed / **final-attempt-only** failed, via `isFinalAttempt` from `workerFailureReporter.js`). **A new queue or worker must call `trackQueue` / `trackWorker` and map its jobs in `config/activityMap.js`**, or its work is invisible. `debounceService` drops the entry of a job it removes; `job.reportProgress` (own property, like `heartbeat`) reports done / total.
- **Shared contract:** `@bliss/shared/activity` (keys, types, stages, triggers, stall clocks, pure `summarize()`). `stalled` is derived on read and is display-only. `_trigger` (`nightly` / `agent` / `bank_sync` / `import`) is forwarded through the event chain; the API stamps `agent` on integration-key writes (`utils/eventOrigin.js`).
- **Read path:** `GET /api/activity` (all roles + read-only keys; one Redis pipeline, `available: false` when Redis is down — unknown is not idle) and the MCP read tool `get_processing_status`. `PROCESSING_FAILED` notification signal. Web: header chip (hidden when idle; insights excluded), a banner on the 10 report pages that refreshes them when work settles, and the admin **Settings → Processing** tab (the rebuild history moved there from Maintenance).

### Invite-only sign-up (#99)

`SIGNUP_MODE=invite_only` lets an operator host Bliss for a known group. Unset / empty / `open` (the default) changes nothing; **any other value fails closed to invite_only** with a boot warning (`apps/api/utils/signupMode.js` is the only reader, evaluated per request).

- **Gate on both tenant-creating paths, never on sign-in:** `POST /api/auth/signup` (checked **before** the existing-user check, so a registered email without an invite gets the same `403 SIGNUP_INVITE_REQUIRED` as an unknown one — no account-existence oracle) and the create branch of `AuthService.findOrCreateGoogleUser` (→ `/auth?error=signup_invite_required`).
- **`SignupInvite` is a global table — the one deliberate exception to "every query includes `tenantId`"** (an invite exists before its tenant). `email` is deterministically encrypted like `User.email` (registered in `encryptedFields` **and** `ROTATION_COVERAGE`), so always go through `services/signupInvite.service.js`, which normalizes (trim + lowercase, no dot/plus folding) on every read and write. A plaintext SQL insert never matches.
- **Single-use, atomic:** consumed inside the tenant `$transaction` by a conditional `updateMany … usedAt: null` requiring `count === 1`; concurrent sign-ups create at most one tenant. `usedByTenantId` → `Tenant` `onDelete: SetNull`.
- **Operator tooling only (no UI, no MCP):** `GET|POST|DELETE /api/admin/invites` (`ADMIN_API_KEY`, also on `INTEGRATION_DENYLIST`) and `apps/api/scripts/manage-invites.mjs add|list|revoke` over HTTP. The SPA reads the public `GET /api/auth/signup-mode` → `{ inviteOnly }` only.
- Logs never carry the plaintext email: `signup_invite_rejected { path, emailFp }`, `signup_invite_consumed { inviteId, tenantId, path }`.

See [`docs/specs/api/01-user-identity.md`](docs/specs/api/01-user-identity.md#invite-only-gate-99) and [`docs/specs/api/11-admin-api.md`](docs/specs/api/11-admin-api.md#invite-only-sign-up-allowlist).

### Installable PWA (#155)

`apps/web` installs to the home screen (iOS Add to Home Screen, Chrome one-tap). See [`docs/specs/frontend/28-pwa.md`](docs/specs/frontend/28-pwa.md).

- **App-shell-only service worker** (vite-plugin-pwa `generateSW`, `src/lib/pwa/sw-config.ts`): no runtime caching, `/api/*` never served or stored by it, so no financial data in Cache Storage. Registered in production builds only.
- **Updates never strand an installed app:** a waiting build is applied on launch (first 10 s, before input), otherwise a "New version available — Reload" toast; nginx serves `index.html`, `sw.js`, `manifest.webmanifest` and `version.json` `no-cache`. A CDN in front of the web service must respect that.
- Offline, the app shell shows "You're offline" instead of any figures. No third-party scripts in `index.html`.
- Retiring the PWA needs a self-unregistering `sw.js` (kill switch in the spec), not just removing the plugin.

### Smart import (CSV/XLSX)

Adapter-driven pipeline: detect format -> stage rows -> AI classify -> user review -> commit.

- 30+ preconfigured global adapters for major banks (US, UK, Spain, France, EU, Brazil, Canada, Australia) plus 2 generic fallbacks
- Adapters matched by header intersection against `matchSignature`, sorted by specificity (more headers = higher priority)
- Four amount strategies: `SINGLE_SIGNED`, `SINGLE_SIGNED_INVERTED` (e.g. Amex), `DEBIT_CREDIT_COLUMNS`, `AMOUNT_WITH_TYPE`
- Deduplication via SHA-256 hash of `(date + description + amount + accountId)`
- Bliss Native CSV adapter enables direct import without AI classification
- Batch commit (200 rows/batch) with tag resolution via `resolveTagsByName()`
- **Row cleanup (#184):** a finished import deletes its resolved rows (`finalizeCommit()`), unresolved ones expire after 30 days (`StagedImport.rowsExpireAt`, daily `cleanup-staged-rows` job at 2 AM UTC)

### Plaid integration

Two-worker system: `plaidSyncWorker` (IO-bound fetch) -> `plaidProcessorWorker` (CPU-bound classification).

- Incremental sync via cursor-based pagination
- Hash-based dedup catches manual-entry duplicates
- Raw payloads encrypted with AES-256-GCM in `PlaidTransaction.rawJson`
- Plaid category hints are passed to the LLM provider as additional context

### Enable Banking (EU PSD2 bank sync, #132)

Second bank-feed provider for EU banks (Revolut ES first), feeding the **same** Plaid review pipeline. See [`docs/specs/backend/24-enable-banking.md`](docs/specs/backend/24-enable-banking.md), [`docs/specs/api/27-enable-banking-api.md`](docs/specs/api/27-enable-banking-api.md), the guide [`docs/guides/enable-banking.md`](docs/guides/enable-banking.md).

- **Reuses the Plaid tables:** `PlaidItem.provider` (`'PLAID'` default | `'ENABLE_BANKING'`) + the `EnableBankingAccount` side table. Synthetic keys from the stable `identification_hash`: `Account.plaidAccountId` / `PlaidTransaction.plaidAccountId` = `eb:<hash>`, `plaidTransactionId` = `eb:<hash>:<entry_reference>`, so reconnects never re-key history and `createMany skipDuplicates` is the dedupe. Booked transactions only.
- **Label rule:** hash and promote with `bankTxLabel(tx, provider)` from `@bliss/shared/bank-tx-label` (Enable Banking = remittance text), never a hard-coded `merchantName || name`. Plaid-SDK routes answer `400 WRONG_PROVIDER` for Enable Banking items.
- **Sync** runs on the `plaid-sync` queue (`ENABLE_BANKING_SYNC`, `ENABLE_BANKING_SYNC_ALL` job schedulers at `ENABLE_BANKING_SYNC_TIMES`, Madrid, always registered), within a Redis per-account daily budget (`ENABLE_BANKING_DAILY_BUDGET`), one `PlaidSyncLog` row per run. `/api/enablebanking` is on `INTEGRATION_DENYLIST`; the callback is authenticated by a signed single-use `state`.
- **Per-tenant credentials (#148):** each tenant brings its own Enable Banking app (5 accounts in restricted mode). `EnableBankingCredential` (1:1 with Tenant; `appId` + `privateKey` encrypted and in `ROTATION_COVERAGE`; the key is **write-only**, never selected for a response) and the append-only `EnableBankingCredentialEvent` history, managed by tenant admins at `GET|PUT|DELETE /api/enablebanking/credentials` + `POST …/verify` (Settings → Bank sync). Always resolve the client with `getTenantEnableBanking(tenantId)` (API `utils/enableBanking.js`, backend `services/enableBanking/client.js`): per call from the DB, cached per `tenantId:credentialId:version`; null → `404 NOT_ENABLED` (status and the connection GET excepted). No credential = connections **paused** (derived, never stored: skipped with no log and no status change). Save probes `GET /application`; a confirmed app change moves live connections to `LOGIN_REQUIRED` / `APP_CHANGED`. A sync 401/403 that the probe confirms marks the credential `INVALID` (admin-only `ENABLE_BANKING_CREDENTIALS_INVALID` signal), never the connection. The env vars `ENABLE_BANKING_APP_ID` / `_PRIVATE_KEY(_PATH)` are retired (boot warning only). Key parsing: `parsePrivateKey()` (server, authority) and `apps/web/src/lib/pem.ts` (browser pre-check), both tested against `packages/shared/test-fixtures/enablebanking-keys/`.
- Both migrations are hand-written (partial unique index for the joint-account guard): **`migrate deploy` only.**

### eToro copy trading (#143)

A tenant admin connects an eToro account with a **Read** key pair; Bliss follows the value and composition of the user's own **copies** (CopyTrader) and looks through them like ETFs. See [`docs/specs/backend/25-etoro-copy-trading.md`](docs/specs/backend/25-etoro-copy-trading.md), [`docs/specs/api/28-etoro-api.md`](docs/specs/api/28-etoro-api.md).

- **Never transactions.** Nothing from eToro creates, changes or suggests a transaction. The user's own recorded deposits stay the cost basis.
- **Own tables, not Plaid's:** `EtoroConnection` (keys encrypted, in `encryptedFields` + `ROTATION_COVERAGE`, never returned: `keyLast4` only), `EtoroCopy` (per mirror: value, mapped holdings), `EtoroCopyValue` (tenant-scoped daily value, not `AssetPrice`). Hand-written migration: **`migrate deploy` only.** Per-account keys only (no operator key); a tenant's data serves that tenant only.
- **Copy Trading category** (`COPY_TRADING` hint, group Funds): the ticker is the copied investor's eToro username, never a market symbol (never sent to Twelve Data). **Link rule, never stored:** same tenant + the connection's account + `lower(symbol) = parentUsername`.
- **Sync:** `ETORO_SYNC` / `ETORO_SYNC_ALL` on the `plaid-sync` queue (03:30 UTC), via `@bliss/shared/etoro` (read-only client, `RateLimit-*` pacer). Must never reach `twelveDataService` (static test). A 401/403 is probed with `GET /me` before `NEEDS_RECONNECT`.
- **Valuation:** `COPY_TRADING` strategy. eToro's value is a **total** (not × quantity), via USD, forward-filled; MANUAL behaviour before the first eToro day, so history before the connection never changes.
- **Look-through:** `deriveCopyComposition()` / `mapEtoroInstrument()` in `@bliss/shared` (computed on read, fixed eToro exchange table, US variants like `AMZN.RTH` fold into the plain listing). Asset class `COPY_TRADE` (never a user override: `OVERRIDE_ASSET_CLASSES`). Passive income projects zero for copies.
- `/api/etoro` is on `INTEGRATION_DENYLIST`; agents see copies through `get_equity_analysis` only.

### Analytics pipeline

Event-driven aggregation into `AnalyticsCacheMonthly` and `TagAnalyticsCacheMonthly`:

- Two job modes: `full-rebuild-analytics` (bulk) and `scoped-update-analytics` (incremental)
- Pass 1: Date range discovery + currency rate pre-fetching
- Pass 2: Transaction processing with multi-dimensional aggregation (year, month, currency, country, type, group)
- Tag analytics computed in parallel -- multi-tagged transactions create one entry per tag

### Insights engine (v1 — tiered architecture)

AI-generated financial insights with 4 cadence tiers (DAILY was retired in v1.1 — single-transaction deltas inflated into dramatic percentage changes and MONTHLY already covered the same observations with a full-period comparison):

| Tier | Cadence | Model | Purpose |
|------|---------|-------|---------|
| MONTHLY | 2nd of month | Pro (`INSIGHT_MODEL`) | Monthly health check with MoM + YoY |
| QUARTERLY | 3rd day after Q close | Pro | Seasonal trends, deep analysis |
| ANNUAL | Jan 3rd | Pro | Comprehensive year-in-review |
| PORTFOLIO | Weekly Mon 5 AM | Pro | Equity analysis via SecurityMaster |

The daily 6 AM UTC cron is retained purely as a scheduling heartbeat for the calendar-gated tiers. All tiers use the configured LLM provider's insight model — defaults are `gemini-3.1-pro-preview` (Gemini), `gpt-4.1` (OpenAI), `claude-sonnet-4-6` (Anthropic). Override via `INSIGHT_MODEL`.

- 16 financial lenses across 6 categories (SPENDING, INCOME, SAVINGS, PORTFOLIO, DEBT, NET_WORTH)
- **Passive income & asset classes (#80):** `PASSIVE_INCOME_OUTLOOK` (PORTFOLIO/QUARTERLY/ANNUAL) is fed by `project()` → `summarize()` from `@bliss/shared/portfolio` via the backend `loadPassiveIncomeInputs` (twin of the API's `loadInputs()`); `asOf` comes from the period (Monday of the PORTFOLIO week, day after the quarter/year) so the dedup hash stays stable. Portfolio lenses use the #79 classifier: asset-class mix + fixed income, sector allocation over the whole equity book (stocks/REITs by sector; ETFs split only when `etfComposition` exists — optional, usually absent — otherwise counted as unclassified, never a sector), stocks-only P/E. `PASSIVE_INCOME_SETUP` action deep-links to `/reports/passive-income`. See [`docs/specs/backend/15-insights-engine.md`](docs/specs/backend/15-insights-engine.md#1542-passive-income-summary-80)
- Data completeness gating: each tier checks period coverage before generation
- Additive persistence: old insights preserved, not replaced. Dedup by `(tenantId, tier, periodKey, dataHash)`
- TTL retention: MONTHLY=2y, QUARTERLY=5y, ANNUAL=forever, PORTFOLIO=1y
- Metadata enrichment: `actionTypes`, `relatedLenses`, `suggestedAction` for future goal integration
- User can manually trigger any tier via POST `/api/insights` with `{ tier, year, month, quarter, force }`

### Subscriptions & recurring charges

Dedicated **Subscriptions** page (`/subscriptions`) listing detected recurring
charges, one row per merchant, with cadence, native + display-currency amount,
next-expected-charge date, active/lapsed status, and a monthly + annual
recurring-spend total. Detection is deterministic (no LLM) and runs in
`subscriptionDetectionWorker` over committed `Transaction` rows (so CSV imports
are covered exactly like Plaid):

- **Tier A — category signal.** Transactions in a category with the new
  `Category.isRecurring = true` boolean. One occurrence qualifies. Chosen over
  reusing `processingHint = 'RECURRING'` (a scalar that can't compose with
  `API_STOCK` etc.); `isRecurring` is user-toggleable on the Categories page.
- **Tier B — bounded interval heuristic.** Non-recurring spending categories,
  6-month window, row-cap guarded: ≥3 regular occurrences at a stable amount →
  WEEKLY/MONTHLY only.
- **Learning loop.** Per-merchant `CONFIRMED` / `DISMISSED` `RecurringCharge`
  rows (keyed by a hash of the normalized merchant) are honoured every run.
- **Durable identity.** `RecurringCharge.chargeKey` is assigned once at row
  creation (`sha256("<merchantKey>")`, or `sha256("<merchantKey>#<band>")` for an
  amount band) and never re-derived. Detection reconciles each run's transaction
  groups to existing rows **by `chargeKey`** (with `contributingTransactionIds`
  overlap as a tiebreaker), so merges and band split/un-split changes fold
  deterministically instead of re-hashing the descriptor.
- **Manual merge & rename.** `merge` sets `RecurringCharge.mergedIntoHash` **and
  repoints `chargeKey`** to the target's, folding one merchant's charges into
  another's row persistently (chains resolved; the merged group is never
  re-split; `unmerge` reverses it). Dismissing a merge target is blocked (`409
  MERGE_TARGET_HAS_DEPENDENTS`) until its folded rows are unmerged. The
  one-directional legacy retire is replaced by `chargeKey` reconciliation:
  colliding decided rows resolve to the strongest, losers deleted with the
  decision promoted. `RecurringCharge.userLabelLocked` (set by `rename`) stops
  the detector overwriting a user-chosen `merchantLabel`. Both mirror
  `userCadenceLocked`.
- **Close amounts & manual split (#138).** `splitBySeries()` splits two exact
  amounts on one merchant that are both charged in ≥2 of the same months
  (Apple-billed €22.00 / €22.99), even within the drift tolerance; a price
  change never splits. `split` sets `RecurringCharge.splitByAmount` — a marker
  row, persisted like a merge tombstone (never emitted or pruned, shown under
  "All" with `unsplit`) that forces a split by amount every run.
  `firstChargedAt` is sticky: the worker keeps `min(stored, detected)`.

Nightly incremental scan (5 AM UTC, 6-month window). "Scan now" on the page
(30-min cooldown). "Full history scan" in Settings → Maintenance widens Tier A
to 48 months and stamps `Tenant.subscriptionsFullScanAt`. See
[`docs/specs/backend/21-subscriptions-detection.md`](docs/specs/backend/21-subscriptions-detection.md).

### Passive income projection

`/reports/passive-income` projects dividends, bond coupons, net rent, cash interest and Allowance / Government Welfare streams for the next 12/24/36 months next to the last 12 months of actual "Passive Income" group income. See [`docs/specs/backend/22-passive-income.md`](docs/specs/backend/22-passive-income.md).

- **Computed on read, never stored.** `GET /api/portfolio/passive-income` → `apps/api/services/passiveIncome.service.js` (`loadInputs()`: Prisma reads + FX) → the pure `project()` in **`@bliss/shared/portfolio`** (dual build; the backend `require`s it too). Saving terms/streams triggers **no job**.
- **`IncomeTerms`** — one model for all user-entered income data. Owner is exactly one of `assetId` (1:1, asset income) or `categoryId` (N streams per eligible Passive Income category), **or neither when detached** (`orphanedAt`). Enforced by the raw CHECK `IncomeTerms_owner_check` in the hand-written migration. Rates are stored as percentages.
- **Stock/ETF dividends** replay `SecurityMaster.recentDividends` (last 12 months, trusted only) at ex-date + 14 days each year; an empty trusted list is a trusted zero (accumulating ETFs). A `dividendPerUnit` override wins; `isDistributing = false` projects zero.
- **Terms survive re-keying**: before the rebuild prune in `process-portfolio-changes`, `income-terms-preserver.js` moves `IncomeTerms`/`DebtTerms` to a single clear new item (same category + same account or symbol) or **detaches** the IncomeTerms — never silently deletes them. Intentional deletions still cascade.
- The Income Terms modal opens from Portfolio holdings rows, Manage Assets (`/assets`) and the Passive Income page.
- **Grouped breakdown (#83).** `project()` also returns `groups` (`groupItems()`: one row per symbol + asset class — cash therefore per currency — with per-account `children`, MIXED source/frequency, most severe status), `upcomingPaymentsGrouped` and `missingGroups`; `kpis.coverage` counts groups (`coverageByHolding` keeps the old count). The flat `items` are unchanged. The page has a "By holding / By account" toggle (localStorage). Terms stay per holding: group edits fan out via `applyToSymbol` (every type except cash `INTEREST`, same asset class, open positions, each target keeps its currency) and `DELETE ?applyToSymbol=true`; the income-terms GET returns `siblings` for the modal's Mixed step.

### Equity Analysis: asset classes & ETF look-through

`/reports/equity-analysis` groups stock + ETF holdings by sector, industry, country or **asset class**. The page is equity-only (it matches its KPI cards); the whole-portfolio breakdown lives on the Portfolio page and bond details on Passive Income. See [`docs/specs/api/06-portfolio-api.md`](docs/specs/api/06-portfolio-api.md#67-equity-analysis).

- **One classifier**: `classifyAssetClass()` in **`@bliss/shared/portfolio`** (13 classes: STOCK, INDEX_ETF, SECTOR_ETF, BOND_ETF, REIT, FUND, COPY_TRADE, GOV_BOND, CORP_BOND, REAL_ESTATE, CRYPTO, CASH, OTHER; `COPY_TRADE` is automatic for eToro Copy Trading holdings and never a user override — `OVERRIDE_ASSET_CLASSES`). The API uses it now and backend insights (#80) must `require` the same function — never re-derive classes locally.
- **Override**: `PortfolioItem.assetClassOverride` (String, validated against `ASSET_CLASSES`, not an enum), set via `PUT /api/portfolio/items/:assetId/asset-class`; carried to the replacement item by `income-terms-preserver.js` on a re-keying rebuild.
- **Look-through**: `lookThrough()` (shared) spreads each ETF across its sectors / countries by weight for the sector and country views (remainder → "Other", no data → "Diversified", bond ETFs → "Fixed Income"); industry is never looked through. `?lookThrough=false` restores the #77 buckets. Computed on read — no stored aggregates.

### Security master

Nightly refresh (3 AM UTC) of stock **and ETF** fundamentals from Twelve Data:

- Profile, earnings, dividends, quote data (41 credits per stock; ETFs skip `/earnings` → 21 credits, and never store the profile's sector/industry/country — Equity Analysis shows them as "Diversified", P/E stays stock-only)
- `recentDividends` (last-12-month ex-date + amount list) stored for the passive income replay
- `refresh-tenant-securities` (deduplicated per tenant) fetches missing/stale symbols when a portfolio update creates new stock/ETF items (`newSecuritySymbols` on `PORTFOLIO_CHANGES_PROCESSED`) and as a step of Maintenance "Full rebuild"; Maintenance "Refresh my securities data" (`security-data` scope) forces it for all of the tenant's symbols
- `etfComposition` (sector weights, country allocation, asset allocation from `/etfs/world/composition`, ~1 credit) refreshed weekly for ETFs inside `refreshSymbol()`; drives the asset class and look-through below
- Computed fields: trailing EPS, P/E ratio, annualized dividend yield
- Paced by the shared Twelve Data credit budget (#150) at FUNDAMENTALS priority (admin bulk refresh: BACKGROUND)
- `refresh-lookthrough-watchlist` (#143, BACKGROUND, Sun 2 AM UTC + after an eToro sync that finds unknown symbols) refreshes symbols held only inside eToro copies, so their look-through has sector/country data
- 7-day cache on profile data, checked before live API calls

## BullMQ workers reference

| Worker | Queue | Concurrency | Purpose |
|--------|-------|-------------|---------|
| `eventSchedulerWorker` | events | 1 | Routes typed events to appropriate queues |
| `smartImportWorker` | smart-import | 1 | CSV parse, dedup, classify, stage; `cleanup-staged-rows` (cron 2 AM UTC, #184); also dispatches `commit-smart-import` jobs to `commitWorker` |
| `plaidSyncWorker` | plaid-sync | 1 | Incremental Plaid transaction fetch |
| `plaidProcessorWorker` | plaid-processing | 1 | Classify and persist Plaid transactions |
| `portfolioWorker` | portfolio | 5 | FIFO lots, PnL, valuation, cash holdings, **nightly revaluation (4 AM UTC)** |
| `analyticsWorker` | analytics | 1 | Spending/tag analytics aggregation |
| `insightGeneratorWorker` | insights | 1 | Tiered AI insights: 6 AM UTC scheduling heartbeat that auto-triggers monthly/quarterly/annual on their calendar windows, portfolio intel (Mon 5 AM) |
| `securityMasterWorker` | security-master | 1 | Nightly stock + ETF fundamentals refresh (cron 3 AM UTC); tenant-scoped `refresh-tenant-securities`; eToro look-through watchlist (Sun 2 AM UTC) |
| `subscriptionDetectionWorker` | subscription-detection | 1 | Recurring-charge detection: nightly `detect-all-tenants` (cron 5 AM UTC) fans out one incremental `detect-tenant` per tenant; on-demand `detect-tenant` (incremental/full) from the Subscriptions page + Settings → Maintenance |

**Schedule chain:** securityMaster (3 AM, prices) -> portfolioWorker (4 AM, revaluation) -> portfolioIntel (Mon 5 AM, equity insights) + subscriptionDetection (5 AM, recurring charges — read-only over `Transaction`, no cascade) -> insightGenerator (6 AM, auto-triggers monthly/quarterly/annual when their calendar window is open).

All workers route their `worker.on('failed', ...)` handler through `reportWorkerFailure` in `apps/backend/src/utils/workerFailureReporter.js`. The helper only calls `Sentry.captureException` on the **final** exhausted retry attempt — intermediate retries are logged at `warn` level. This prevents false alarms when BullMQ recovers from transient errors (Prisma Accelerate cold starts, Redis blips, Plaid race conditions). Never call `Sentry.captureException` directly from `worker.on('failed')`. Graceful shutdown: close workers before Redis disconnect.

## Environment variables

All services read from a single `.env` file at the repo root. Run `./scripts/setup.sh` to generate secrets.

**Required:** `DATABASE_URL`, `POSTGRES_PASSWORD`, `REDIS_URL`, `REDIS_PASSWORD`, `ENCRYPTION_SECRET`, `JWT_SECRET_CURRENT`, `NEXTAUTH_SECRET`, `INTERNAL_API_KEY`, `NEXTAUTH_URL`, `BACKEND_URL`, `NEXT_PUBLIC_API_URL`, `FRONTEND_URL`

**Optional integrations (degrade gracefully):**
- Google OAuth: `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` — enables Google Sign-In; email/password auth works without it
- Sign-up: `SIGNUP_MODE` (`open` default | `invite_only`; unknown values fail closed to `invite_only`). Invites are managed with `ADMIN_API_KEY` (see "Invite-only sign-up")
- Plaid: `PLAID_CLIENT_ID`, `PLAID_SECRET`, `PLAID_ENV`, `PLAID_WEBHOOK_URL`, `PLAID_HISTORY_DAYS`
- eToro copy trading (#143): no env vars — each tenant admin adds their own eToro Read key in Settings
- Enable Banking (#132): credentials are per tenant (Settings → Bank sync, #148), no env vars; optional server-wide `ENABLE_BANKING_REDIRECT_URL`, `ENABLE_BANKING_SYNC_TIMES`, `ENABLE_BANKING_DAILY_BUDGET` — on both API and backend. `ENABLE_BANKING_APP_ID` / `ENABLE_BANKING_PRIVATE_KEY(_PATH)` are retired and ignored
- AI (required): `LLM_PROVIDER` (gemini|openai|anthropic), `EMBEDDING_PROVIDER` (required when `LLM_PROVIDER=anthropic`), `GEMINI_API_KEY` / `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` (matching your provider), optional overrides `EMBEDDING_MODEL` / `CLASSIFICATION_MODEL` / `INSIGHT_MODEL`
- Market data: `TWELVE_DATA_API_KEY` (also the default FX-rate source — see below)
- Currency / FX rates: `CURRENCY_PROVIDER` (`TWELVE_DATA` default | `CURRENCYLAYER`). Twelve Data reuses `TWELVE_DATA_API_KEY`; `CURRENCYLAYER_API_KEY` is optional/legacy, only needed when `CURRENCY_PROVIDER=CURRENCYLAYER`
- Storage: `STORAGE_BACKEND`, `LOCAL_STORAGE_DIR`, `GCS_BUCKET_NAME`, `GCS_SERVICE_ACCOUNT_JSON`
- Key rotation: `ENCRYPTION_SECRET_PREVIOUS`, `JWT_SECRET_PREVIOUS`
- Upgrade switch (#184, temporary): `REVIEW_ENCRYPTION_WRITES` (`off` = store new review text readable), on both API and backend
- Observability: `SENTRY_DSN`, `SENTRY_ORG`, `SENTRY_PROJECT`

Integration tokens (#84) need **no** environment variables — admins create them in Settings → Integrations. The MCP server (#89) needs none either; `MCP_LOOPBACK_URL` is an optional override for hosts where the API can't reach itself on `127.0.0.1:$PORT`, and `OAUTH_ISSUER_URL` / `OAUTH_ALLOWED_REDIRECT_HOSTS` optionally tune its OAuth server.

See `.env.example` for the full reference.

## Deployment

Docker Compose orchestrates 5 services: postgres (with pgvector), redis, api, backend, web (nginx).

For production PaaS (e.g., Railway), the backend supports `START_MODE` env var:
- `web` -- API-only instance (lightweight, highly available)
- `worker` -- Worker-only instance (high CPU/RAM, no HTTP)
- `all` (default) -- Both in same process (local dev, or a single-instance Railway deploy)

Reference production topology (API + web + backend + Postgres/pgvector + Redis all on Railway's private network) and DB-migration steps: [`docs/guides/multi-tenant-deployment.md`](docs/guides/multi-tenant-deployment.md).

## Documentation reference

Detailed specs live in `docs/` and are organized by layer:

- `docs/architecture.md` -- Full system design
- `docs/configuration.md` -- Environment variable reference
- `docs/guides/` -- How-to guides (Docker setup, imports, portfolios, etc.)
- `docs/specs/api/` -- API endpoint specifications (21 spec files)
- `docs/specs/backend/` -- Backend service specifications (15 spec files)
- `docs/specs/frontend/` -- Frontend component specifications (20 spec files)
- `docs/openapi/` -- OpenAPI/Swagger definitions (24 YAML files)

When working on a specific feature, read the relevant spec file(s) for full context on data models, business rules, and edge cases.
