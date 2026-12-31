# Bliss -- Architecture

## High-Level Overview

Bliss is a self-hostable financial dashboard built as a monorepo with
three application services, one PostgreSQL database (with pgvector), and a Redis
instance for job queues and caching.

![Bliss Architecture](/images/blissarchitecture.svg)

**Key properties:**

- The **Next.js API** is the only service exposed to the browser. It handles
  authentication, serves REST endpoints, manages file uploads, and owns the
  Prisma ORM layer.
- The **Express Backend** is an internal service. It runs long-lived BullMQ
  workers for async processing (AI classification, Plaid sync, portfolio
  valuation, analytics). It is never called directly by the browser.
- **PostgreSQL 16** stores all application data. The pgvector extension powers
  embedding-based similarity search for transaction classification.
- **Redis 7** acts as the message broker for BullMQ and provides ephemeral
  caching.

### Architectural Decisions

#### The Backend Runtime — Express.js

> *"Bliss uses Express.js for the worker backend. While newer edge-frameworks offer faster micro-benchmarks, we deliberately chose a battle-tested, highly predictable runtime to orchestrate our financial ledgers and BullMQ queues. In personal finance, reliability is a feature, and saving two milliseconds on an HTTP route is meaningless when orchestrating deterministic P&L math and LLM pipelines. We spent our innovation tokens on pgvector and AI; we chose rock-solid stability for the server."*

#### Vector Search — pgvector over a Separate Vector DB

> *"We embed transaction classification vectors directly in PostgreSQL via pgvector rather than running a dedicated vector database like Pinecone or Qdrant. A personal finance app has thousands of embeddings per tenant, not millions — well within what an IVFFlat index handles with sub-millisecond latency. Keeping vectors in Postgres means they participate in the same transactions, backups, and tenant-scoped queries as every other table. One fewer service to deploy, monitor, and secure — and for a self-hosted product, that simplicity is a feature."*

#### Job Queue — BullMQ over Kafka or SQS

> *"Financial pipelines need reliable exactly-once-ish delivery, not high-throughput streaming. BullMQ on Redis gives us persistent queues, configurable retries with exponential backoff, repeatable cron jobs, and a dead-letter pattern — all with zero additional infrastructure beyond the Redis instance we already run for caching. For a self-hosted product, asking users to stand up Kafka or connect to SQS would be a non-starter."*

#### Single Prisma Schema — Shared Across Services

> *"Both the Next.js API and the Express backend import the same `prisma/schema.prisma`. This eliminates schema drift between services and means every migration is atomic — there is no coordination problem. The trade-off is tighter coupling at the ORM layer, but for a monorepo where both services are deployed together, this is a net win."*

---

## Monorepo Structure

```
bliss/
|
+-- apps/
|   +-- api/            Next.js Pages Router (ESM, "type": "module")
|   +-- backend/        Express + BullMQ (CJS, require())
|   +-- web/            React SPA -- Vite, shadcn/ui, Tailwind CSS
|   +-- docs/           Nextra 4 documentation site (port 3002)
|
+-- packages/
|   +-- shared/         Dual ESM/CJS package (built with tsup)
|                       - encryption.js (AES-256-GCM helpers)
|                       - storage adapter (local / GCS)
|
+-- prisma/             Single Prisma schema shared by api and backend
|   +-- schema.prisma
|   +-- migrations/
|   +-- seed.js
|
+-- docker/             Dockerfiles for each service
+-- docker-compose.yml  Orchestrates all 5 containers
+-- scripts/            Dev and deployment helper scripts
+-- docs/               Canonical documentation (synced to apps/docs)
```

### Module System Split

| App          | Module System | Why                                         |
| ------------ | ------------- | ------------------------------------------- |
| apps/api     | ESM           | Next.js 13+ default; `"type": "module"`     |
| apps/backend | CJS           | BullMQ worker sandboxing requires `require()`|
| packages/shared | Dual      | tsup builds both `.mjs` and `.cjs` outputs  |

The shared package exposes conditional exports so that `apps/api` resolves the
ESM entry and `apps/backend` resolves the CJS entry, with no runtime import
mismatch.

---

## Service Communication

### Browser --> API (apps/web --> apps/api)

```
  React SPA                      Next.js API
  (Vite, :5173 dev)              (:3000)
       |                              |
       +--- fetch / axios ----------->|
       |    Cookie: jwt=...           |
       |                              +--- withAuth middleware
       |                              |    validates JWT
       |<-------- JSON response ------+    scopes by tenantId
```

- The SPA calls the API via `fetch` or `axios`. Base URL is set by
  `NEXT_PUBLIC_API_URL`.
- Authentication is handled by JWT tokens stored in httpOnly cookies (issued
  by NextAuth.js).
- Every API route that requires auth wraps its handler with `withAuth`, which
  decodes the JWT, loads the User/Tenant from the database, and attaches them
  to `req.user`.

### API --> Backend (apps/api --> apps/backend)

```
  Next.js API                    Express Backend
  (:3000)                        (:3001)
       |                              |
       +--- POST /api/events -------->|   Header: x-api-key
       |    { type, payload }         |
       |                              +--- eventSchedulerWorker
       |                              |    routes event to queue
       |                              |
       +--- GET  /api/similar ------->|   Vector search proxy
       +--- POST /api/feedback ------>|   Classification feedback
```

- Internal HTTP calls from the API to the Backend.
- Protected by a shared secret (`INTERNAL_API_KEY`) sent in the `x-api-key`
  header.
- The primary pattern is event-based: the API posts a typed event to
  `BACKEND_URL/api/events`, and the `eventSchedulerWorker` routes it to the
  correct BullMQ queue.
- A few routes are called directly for synchronous responses (e.g.,
  `/api/similar` for vector search).

### Backend Workers (Internal)

Workers consume jobs from BullMQ queues. They never receive direct HTTP traffic
from the browser. Communication flow:

```
  API posts event
       |
       v
  eventSchedulerWorker            (queue: events)
       |
       +---> smart-import ---------------> smartImportWorker
       |                                    (also runs commit-smart-import via commitWorker)
       +---> plaid-sync -----------------> plaidSyncWorker
       +---> plaid-processing -----------> plaidProcessorWorker
       +---> portfolio ------------------> portfolioWorker
       +---> analytics ------------------> analyticsWorker
       +---> subscription-detection -----> subscriptionDetectionWorker

  insights and security-master have no event route: insightGeneratorWorker and
  securityMasterWorker run on their own nightly/weekly schedules (see
  Scheduled Jobs) and on direct requests.
```

### AI agents --> API (apps/api)

```
  Claude / script / other system        Next.js API (:3000)
       |                                      |
       +-- Authorization: Bearer bliss_... -->|  withAuth turns the token into req.user
       |   (REST routes, or POST /api/mcp)    |  role capped: Read-only -> viewer,
       |                                      |  Read & write -> member (never admin)
       |                                      |
       +-- OAuth 2.1 (PKCE) ----------------->|  /oauth/consent (admins) issues an
           claude.ai / Cowork / Desktop       |  integration key as the access token
```

- AI agents and other systems authenticate with **integration tokens**
  (`bliss_<prefix>_<secret>`), created by tenant admins in Settings -->
  Integrations. Tokens are stored as a SHA-256 hash plus a public prefix, and can
  be revoked individually.
- A central denylist refuses what a token must never reach: sessions, users,
  integrations, the Plaid connection lifecycle, and account, category and tenant
  writes.
- The **MCP server** (`POST /api/mcp`) is a stateless, tools-only layer over the
  REST API. Every tool calls an existing route over loopback with the caller's
  own key, so authentication, tenant scoping, decryption and event dispatch apply
  unchanged. Read-only keys see 21 read tools; Read & write keys see all 38.
- Claude custom connectors cannot send a header, so the API also runs an
  **OAuth 2.1** server. Its access token is an integration key, which is why the
  rules above apply and Settings --> Integrations revokes it.
- See [Connecting AI Agents](/docs/guides/connecting-ai-agents) and
  [Use Bliss with Claude](/docs/guides/using-bliss-with-claude-mcp).

---

## Authentication Flow

```
  1. User signs up / signs in
     (credentials or Google OAuth via NextAuth.js)
                |
                v
  2. JWT issued containing:
     { userId, tenantId, email, role }
                |
                v
  3. JWT set as httpOnly cookie
     (secure, sameSite: lax)
                |
                v
  4. Every API request:
     withAuth middleware --> decode JWT --> load User --> attach req.user
                |
                v
  5. All database queries scoped by req.user.tenantId
     (multi-tenant isolation)
```

- NextAuth.js handles the OAuth/credentials flow and session management.
- JWTs are short-lived. Refresh is handled by NextAuth session callbacks.
- The `withAuth` higher-order function wraps API route handlers. It returns
  401 if the token is missing or invalid.
- Multi-tenancy is enforced at the query level: every Prisma `where` clause
  includes `tenantId` from the authenticated user.

---

## Database (PostgreSQL 16 + pgvector)

### Schema Overview

The database has 65+ migrations managed by Prisma. Key models:

```
  SignupInvite   (global, no tenant: the invite-only sign-up allowlist)

  Tenant
    |--- User (1:N)
    |--- Account (1:N)
    |     |--- Transaction (1:N)
    |
    |--- Category (1:N, hierarchical via parentId)
    |--- Tag (1:N)
    |
    |--- PortfolioItem (1:N)
    |     |--- PortfolioHolding (1:N)
    |     |--- PortfolioValueHistory (1:N)
    |     |--- ManualAssetValue (1:N)
    |     |--- DebtTerms (1:1)
    |
    |--- PlaidItem (1:N)
    |     |--- PlaidSyncLog (1:N)
    |
    |--- StagedImport (1:N)
    |     |--- StagedImportRow (1:N)
    |
    |--- TransactionEmbedding (1:N)
    |--- DescriptionMapping (1:N)
    |--- ImportAdapter (1:N)
    |--- AnalyticsCacheMonthly (1:N)
    |--- TagAnalyticsCacheMonthly (1:N)
    |--- Insight (1:N)

  Shared (not tenant-scoped)
    |--- Country / Currency / Bank (reference data)
    |     |--- TenantCountry / TenantCurrency / TenantBank (junction tables)
    |--- AssetPrice (historical prices by symbol + date)
    |--- CurrencyRate (historical FX rates by date + pair)
    |--- SecurityMaster (stock fundamentals from Twelve Data)
    |--- GlobalEmbedding (cross-tenant vector search)
```

### pgvector

The `TransactionEmbedding` table stores 768-dimensional vectors generated by
the configured embedding provider (Gemini `gemini-embedding-001` or OpenAI
`text-embedding-3-small`, both projected to 768 dims). An IVFFlat index
supports fast cosine similarity queries for the vector classification tier.

```sql
-- Simplified schema
CREATE TABLE "TransactionEmbedding" (
    id            SERIAL PRIMARY KEY,
    "tenantId"    INTEGER NOT NULL,
    description   TEXT NOT NULL,
    embedding     vector(768) NOT NULL,
    "categoryId"  INTEGER,
    "transactionId" INTEGER UNIQUE,
    UNIQUE ("tenantId", description)
);

CREATE INDEX ON "TransactionEmbedding"
    USING ivfflat (embedding vector_cosine_ops) WITH (lists = 100);
```

### Encryption at Rest

Sensitive fields are encrypted with AES-256-GCM before being written to the
database. This is handled transparently by Prisma middleware:

| Model                        | Encrypted Fields                                             | Searchable |
| ---------------------------- | ------------------------------------------------------------ | ---------- |
| User                         | email                                                        | Yes        |
| SignupInvite                 | email                                                        | Yes        |
| Account                      | accountNumber                                                | No         |
| Transaction                  | description, details                                         | No         |
| PlaidItem                    | accessToken                                                  | No         |
| PlaidTransaction             | name, merchantName, classificationReasoning, processingError | No (review text) |
| PlaidTransaction             | rawJson (encrypted by hand in the sync workers)              | No         |
| StagedImportRow              | description, details, rawData, updateDiff                    | No (review text) |
| RecurringCharge              | merchantLabel                                                | No         |
| EnableBankingAccount         | iban                                                         | No         |
| EnableBankingCredential      | appId, privateKey                                            | No         |
| EnableBankingCredentialEvent | appId                                                        | No         |
| EtoroConnection              | apiKey, userKey                                              | No         |
| UserSession                  | userAgent, ipAddress                                         | No         |

Not encrypted: amounts, dates, currencies, tickers, categories, and
`PortfolioItem.symbol`, which holds `<category>:<description>` for an investment
tracked without a ticker. Whoever runs the server holds `ENCRYPTION_SECRET`, so
this protects the database, its backups and the logs, not data from the host.

**Review text (#184).** Every other field uses a random salt per value, so each
read needs its own PBKDF2 run. The review tables are read hundreds of rows at a
time, so their fields share one fixed salt (`REVIEW_SALT`): the key is derived
once per process and a value then costs microseconds. The IV stays random, so
equal descriptions still give different ciphertext. All review ciphertext starts
with the same 20 characters (`REVIEW_CIPHERTEXT_PREFIX`), which is how code and
SQL tell it from a readable value. The salt is public, so it adds nothing to a
weak `ENCRYPTION_SECRET`. Json fields are serialised and stored as a JSON string.
The extension handles top-level queries only: never read or write these two
models nested under another one.

- Encryption uses `@bliss/shared/encryption`, which reads `ENCRYPTION_SECRET`
  from the environment.
- Dual-key rotation is supported: if `ENCRYPTION_SECRET_PREVIOUS` is set,
  reads attempt decryption with the new key first, then fall back to the
  previous key. Writes always use the current key.
- `encryptField()` / `decryptField()` read the field's entry in `encryptedFields`.
- The Prisma middleware intercepts `create`, `update`, and `findMany` operations
  to encrypt/decrypt automatically. Application code never handles ciphertext
  directly.

### Logging

Logs never carry a transaction description, a merchant name or a raw import row,
at any level (#184). `@bliss/shared/log-safety` provides:

- `describeError(err)` — name, code, HTTP status and stack frames. The message is
  kept only for a `SafeError`, because Prisma, provider and JSON errors quote
  their input.
- `SafeError` — for messages we write ourselves, with ids and counts only.
- `safeSymbol(symbol)` — hides the description part of `<category>:<description>`.

A static test in each app (`logSafety.static.test`) fails when a log call uses a
description, a raw error, a bare `symbol` or a whole payload, and
`reviewDataPrivacy.test.js` runs the real flows with marker descriptions. The
backend logger also replaces any raw `Error` it is given.

---

## AI Classification Pipeline (4-Tier Waterfall)

Every incoming transaction (Plaid or CSV import) is classified into a category
using a four-tier waterfall. Each tier is progressively more expensive:

```
  Transaction Description
          |
     [Tier 1: EXACT_MATCH]
     In-memory Map backed by DescriptionMapping table
     Keyed by SHA-256(normalize(description)), O(1) lookup
          |
     confidence >= autoPromoteThreshold? --YES--> classified
          |                                       source: EXACT_MATCH
          NO
          |
     [Tier 2: VECTOR_MATCH (tenant)]
     pgvector cosine similarity search on TransactionEmbedding
     768-dimensional vectors from the configured embedding provider
     (Gemini or OpenAI; Anthropic delegates to one of these)
     Top-1 result above reviewThreshold
          |
     similarity >= reviewThreshold? --YES--> classified
          |                                  source: VECTOR_MATCH
          NO
          |
     [Tier 3: VECTOR_MATCH (global)]
     Cross-tenant GlobalEmbedding table
     Same cosine search, discounted by 0.92x
          |
     adjusted similarity >= reviewThreshold? --YES--> classified
          |                                           source: VECTOR_MATCH
          NO
          |
     [Tier 4: LLM]
     Configured LLM provider (Gemini Flash / GPT-4.1-mini / Claude Sonnet 4.6)
     Routed through services/llm/ factory (see spec 20)
     Full transaction context + tenant categories
     Confidence hard-capped at 0.90; the 0.86–0.90 ABSOLUTE CERTAINTY band
     requires recognized brand + matching Plaid hint + typical amount.
     Model can also return categoryId=null (LLM_UNKNOWN) for ambiguous
     transactions instead of guessing.
          |
     --> classified
         source: LLM
```

### Feedback Loop

When a user overrides a classification (corrects a category), the system:

1. **Immediately** updates the in-memory exact-match cache and the `DescriptionMapping`
   table (write-through via `addDescriptionEntry()`), so the next identical
   description is classified instantly.
2. **Asynchronously** generates a new embedding via the configured embedding
   provider and upserts it into `TransactionEmbedding` (Tier 2), so similar
   descriptions benefit from the correction.

This creates a flywheel: the more the user corrects, the fewer LLM calls are
needed, and classification accuracy improves over time.

### Configurable Thresholds

Each tenant has two tunable thresholds on the `Tenant` model:

| Threshold              | Default | Purpose                                  |
| ---------------------- | ------- | ---------------------------------------- |
| autoPromoteThreshold   | 0.95    | Exact matches above this are auto-committed (no review needed) |
| reviewThreshold        | 0.70    | Vector matches above this are accepted; below triggers LLM     |

### Classification Sources

Every classified transaction records its `classificationSource`:

- `EXACT_MATCH` -- from the in-memory cache
- `VECTOR_MATCH` -- from pgvector similarity
- `LLM` -- from the configured LLM provider (via `services/llm/` factory)
- `USER_OVERRIDE` -- manually set by the user

---

## Storage Abstraction

File storage (CSV/XLSX uploads) uses a factory pattern:

```
  createStorageAdapter(config)
          |
          +-- STORAGE_BACKEND=local  --> LocalStorageAdapter
          |   Files in LOCAL_STORAGE_DIR (default: ./data/uploads)
          |
          +-- STORAGE_BACKEND=gcs    --> GCSStorageAdapter
              Files in GCS bucket (GCS_BUCKET_NAME)
```

Both adapters implement the same interface: `upload(key, buffer)`,
`download(key)`, `delete(key)`, `exists(key)`.

The shared package (`packages/shared`) exports the factory and both adapters.
File uploads use `formidable` for multipart parsing with `bodyParser: false` in
the Next.js API config. Temp files are cleaned up after upload completes.

---

## Queue System (Redis + BullMQ)

### Architecture

```
  Redis 7
    |
    +-- BullMQ Queues (reliable, persistent)
    |     events
    |     smart-import
    |     plaid-sync
    |     plaid-processing
    |     portfolio
    |     analytics
    |     insights
    |     security-master
    |     subscription-detection
    |
    +-- Cache (ephemeral)
          Description cache (in-memory, backed by DescriptionMapping table)
          Rate limit counters
```

### Worker Details

| Worker                      | Queue                  | Concurrency | Purpose                                                             |
| --------------------------- | ---------------------- | ----------- | ------------------------------------------------------------------- |
| eventSchedulerWorker        | events                 | 1           | Routes typed events to the appropriate queues                       |
| smartImportWorker           | smart-import           | 1           | CSV parse, dedup, classify, stage rows; also runs `commit-smart-import` (via `commitWorker`, a helper module, not a separate worker) |
| plaidSyncWorker             | plaid-sync             | 1           | Incremental transaction fetch from Plaid                            |
| plaidProcessorWorker        | plaid-processing       | 1           | Classify and persist Plaid transactions                             |
| portfolioWorker             | portfolio              | 5           | FIFO lots, P&L, valuation, cash holdings, nightly revaluation       |
| analyticsWorker             | analytics              | 1           | Compute and cache spending and tag analytics                        |
| insightGeneratorWorker      | insights               | 1           | Generate tiered AI financial insights                               |
| securityMasterWorker        | security-master        | 1           | Nightly stock and ETF fundamentals refresh                          |
| subscriptionDetectionWorker | subscription-detection | 1           | Recurring-charge detection (nightly and on demand)                  |

### Scheduled Jobs (Nightly Cron)

Four workers register BullMQ repeatable jobs that run on a nightly schedule:

| Job | Worker | Cron (UTC) | Purpose |
| --- | ------ | ---------- | ------- |
| `refresh-all-fundamentals` | securityMasterWorker | `0 3 * * *` (3 AM) | Refresh stock prices, profiles, earnings, dividends |
| `revalue-all-tenants` | portfolioWorker | `0 4 * * *` (4 AM) | Enqueue per-tenant portfolio revaluation (investments, cash, debts) |
| `detect-all-tenants` | subscriptionDetectionWorker | `0 5 * * *` (5 AM) | Enqueue per-tenant recurring-charge detection (6-month incremental window) |
| `generate-all-insights` | insightGeneratorWorker | `0 6 * * *` (6 AM) | Generate AI financial insights for all tenants |

The schedule chain is intentional: fresh prices (3 AM) feed into revaluation (4 AM), which feeds into insights (6 AM). The portfolio revaluation ensures history has no gaps even when no transactions occur for days. Subscription detection (5 AM) is read-only over `Transaction` and writes only `RecurringCharge` rows, so it triggers no downstream cascade. See `docs/specs/backend/21-subscriptions-detection.md`.

**On-access fallback:** The `GET /api/portfolio/history` endpoint also checks if the most recent history record is before today. If stale, it fires a `PORTFOLIO_STALE_REVALUATION` event to trigger revaluation for that tenant. This covers self-hosters where the nightly job may not be running reliably.

### Queue Patterns

- **Singletons**: Each queue is created once in `src/queues/` and imported by
  the corresponding worker. This avoids duplicate Redis connections.
- **Retries**: Jobs have configurable retry counts with exponential backoff.
- **TLS**: Supports TLS connections to Redis in production. Set
  `REDIS_SKIP_TLS_CHECK=true` for local development without TLS.

---

## Docker Architecture

### Compose Services

```yaml
services:
  postgres:     # PostgreSQL 16 + pgvector extension
  redis:        # Redis 7
  api:          # Next.js API (apps/api)
  backend:      # Express workers (apps/backend)
  web:          # nginx serving the React SPA (apps/web)
```

### Startup Order

```
  postgres ----+
               |--- api (runs prisma migrate deploy + seed, then starts)
  redis -------+
               |--- backend (connects to postgres + redis, starts workers)
               |
               +--- web (nginx, no dependencies beyond api being routable)
```

### Key Configuration

- **Shared volume** (`uploads_data`): Mounted in both `api` and `backend` so
  that uploaded files (written by the API during file upload) can be read by
  backend workers (during smart import processing).
- **Multi-stage Dockerfiles**: Each service uses a multi-stage build to
  minimize final image size (install deps, build, copy only production
  artifacts).
- **nginx SPA routing**: The `web` service serves static assets and falls back
  to `index.html` for client-side routing.

---

## Multi-Tenancy

### Isolation Model

Bliss uses **query-level tenant isolation** (shared database, shared schema). The one deliberate exception is the global `SignupInvite` table, which holds the optional invite-only sign-up allowlist and exists before the tenant it will create. It is reachable only through operator tooling (`ADMIN_API_KEY`), never through tenant-scoped routes or MCP:

```
  Request arrives
       |
       v
  withAuth extracts tenantId from JWT
       |
       v
  Every Prisma query includes:
  { where: { tenantId: req.user.tenantId, ... } }
       |
       v
  Response contains only the tenant's data
```

### What Is Scoped

- All user-created data: accounts, transactions, categories, tags, budgets,
  imports, embeddings, audit logs, Plaid connections, holdings.
- Per-tenant settings: classification thresholds, display currency, adapter
  configurations.

### What Is Shared

- Reference data: countries, currencies, supported banks, exchange rates.
- System configuration: feature flags, global rate limits.

There is no row-level security (RLS) in PostgreSQL. Isolation is enforced
entirely in the application layer through Prisma query scoping. Every query
that touches tenant data must include `tenantId` in its `where` clause.

---

## Internationalization

The frontend (`apps/web`) uses **react-i18next** for client-side internationalization. The API and backend operate in English — all user-facing text is translated on the client.

**Supported languages:** English (`en`), Spanish (`es`), French (`fr`), Portuguese (`pt`), Italian (`it`).

Translation files are TypeScript objects in `apps/web/src/i18n/locales/`. System category names (seeded from `defaultCategories.js`) are translated on the frontend using the stable `defaultCategoryCode` field as the i18n lookup key. Custom user-created categories are stored and displayed in whatever language the user entered them.

Language preference is auto-detected from the browser and persisted in `localStorage`. Users can switch via the language selector in the header.

See `docs/specs/frontend/00-design-system.md` section 12 for implementation details.

---

## Environment Variables

All services read from a single `.env` file at the repo root. Run `./scripts/setup.sh` to generate all required secrets. See [Configuration Reference](/docs/configuration) for the full table with defaults and descriptions.

### Required

| Variable            | Service(s)    | Purpose                              |
| ------------------- | ------------- | ------------------------------------ |
| DATABASE_URL        | api, backend  | PostgreSQL connection string          |
| POSTGRES_PASSWORD   | docker        | Postgres superuser password           |
| REDIS_URL           | backend       | Redis connection string               |
| REDIS_PASSWORD      | docker        | Redis password                        |
| ENCRYPTION_SECRET   | api, backend  | AES-256-GCM key (min 32 chars)       |
| JWT_SECRET_CURRENT  | api           | JWT signing secret                    |
| NEXTAUTH_SECRET     | api           | NextAuth.js session signing secret    |
| INTERNAL_API_KEY    | api, backend  | Shared secret for internal API calls  |
| NEXTAUTH_URL        | api           | Public URL of the API layer           |
| BACKEND_URL         | api           | Internal URL of the Express backend   |
| NEXT_PUBLIC_API_URL | web           | API base URL baked into the SPA       |
| FRONTEND_URL        | api           | Frontend URL for CORS whitelisting    |

### Optional — Integrations

| Variable                    | Default               | Purpose                            |
| --------------------------- | --------------------- | ---------------------------------- |
| PLAID_CLIENT_ID             | --                    | Plaid API client ID                  |
| PLAID_SECRET                | --                    | Plaid API secret                     |
| PLAID_ENV                   | sandbox               | Plaid environment                    |
| PLAID_WEBHOOK_URL           | --                    | Plaid webhook delivery URL           |
| LLM_PROVIDER                | gemini                | LLM provider: gemini \| openai \| anthropic |
| EMBEDDING_PROVIDER          | *(follows LLM_PROVIDER)* | Embedding provider override (required when LLM_PROVIDER=anthropic) |
| GEMINI_API_KEY              | --                    | Google Gemini API key                |
| OPENAI_API_KEY              | --                    | OpenAI API key                       |
| ANTHROPIC_API_KEY           | --                    | Anthropic API key                    |
| EMBEDDING_MODEL             | *(per-provider default)* | Override embedding model          |
| CLASSIFICATION_MODEL        | *(per-provider default)* | Override classification model     |
| INSIGHT_MODEL               | *(per-provider default)* | Override insights model           |
| TWELVE_DATA_API_KEY         | --                    | Stock prices, fundamentals, and FX rates (default) |
| CURRENCY_PROVIDER           | TWELVE_DATA           | FX-rate source: TWELVE_DATA \| CURRENCYLAYER (legacy) |
| CURRENCYLAYER_API_KEY       | --                    | Legacy FX rates (only when CURRENCY_PROVIDER=CURRENCYLAYER) |
| SENTRY_DSN                  | --                    | Sentry error tracking                |

### Optional — Infrastructure

| Variable                    | Default          | Purpose                            |
| --------------------------- | ---------------- | ---------------------------------- |
| ENCRYPTION_SECRET_PREVIOUS  | --               | Previous key for rotation           |
| JWT_SECRET_PREVIOUS         | --               | Previous JWT key for rotation       |
| STORAGE_BACKEND             | local            | "local" or "gcs"                    |
| LOCAL_STORAGE_DIR           | ./data/uploads   | Path for local file storage         |
| GCS_BUCKET_NAME             | --               | Google Cloud Storage bucket          |
| REDIS_SKIP_TLS_CHECK        | false            | Skip TLS verification (dev only)    |
| COOKIE_DOMAIN               | --               | Cookie domain for cross-subdomain   |
| SIGNUP_MODE                 | open             | "open" or "invite_only" (only invited emails can sign up; unknown values fail closed) |
| ADMIN_API_KEY               | --               | Operator credential (`x-admin-key`) for admin routes, including managing invites; fails closed when unset |

---

## Security Summary

| Layer                 | Mechanism                                          |
| --------------------- | -------------------------------------------------- |
| Transport             | HTTPS (TLS termination at nginx/load balancer)     |
| Authentication        | JWT in httpOnly cookies (NextAuth.js)              |
| Authorization         | Tenant-scoped queries; role field on User           |
| Internal services     | INTERNAL_API_KEY header                             |
| Data at rest          | AES-256-GCM on sensitive fields                     |
| Secrets management    | Environment variables (not committed to repo)       |
| Input validation      | Zod/Joi schemas on API routes                       |
| Rate limiting         | Per-route rate limiting middleware                   |
| File uploads          | formidable with size limits; temp file cleanup       |
| CSRF                  | httpOnly + sameSite cookie policy                    |
| Browser cache         | TanStack Query persister writes selected responses to `localStorage` in plaintext (see note below) |

### Client-side query persistence (`localStorage`)

The web SPA's TanStack Query client persists a whitelist of query responses to
the browser's `localStorage` via `persistQueryClient` (`apps/web/src/lib/providers.tsx`)
so the app repaints instantly on a hard reload before revalidating. The
whitelist is `metadata`, `accounts`, and the four portfolio query roots
(`portfolio-items`, `portfolio-holdings`, `portfolio-history`,
`equity-analysis`). This data is stored **unencrypted** on the user's device.

- It contains nothing beyond what the API already returns to the authenticated
  SPA — account names, category metadata, and computed portfolio valuations.
  Encrypted-at-rest fields (transaction descriptions, account numbers, Plaid
  tokens) are never in these payloads.
- Entries are evicted on cache GC (`gcTime` = 24 h) and are per-browser — never
  synced across devices or shared between tabs.
- Portfolio entries are additionally gated on a ~1 MB serialized-size cap
  (`PORTFOLIO_PERSIST_MAX_BYTES`); an oversized payload is not persisted.
- Self-hosters on shared machines should be aware that a portfolio net-worth
  figure may persist in `localStorage` after the tab is closed until GC or an
  explicit browser storage clear.
