# Bliss Backend (Express + BullMQ)

This is the internal service that handles all async processing: AI classification, portfolio valuation, Plaid sync, analytics aggregation, and insights generation. It is not publicly accessible -- all requests come from the API layer via `INTERNAL_API_KEY`.

## Module system: CommonJS

All files use `require()` / `module.exports`. **Never use `import` / `export` in this app.** This is the most common mistake when switching between apps.

## Directory structure

```
apps/backend/src/
  index.js              # Entry point: Redis init, worker startup, Express server, graceful shutdown
  app.js                # Express app: Helmet, CORS, routes, Sentry error handler
  config/
    classificationConfig.js   # All AI classification tuning constants (single source of truth)
  middleware/
    apiKeyAuth.js       # X-API-KEY header validation against INTERNAL_API_KEY
  routes/               # Express route handlers (all require apiKeyAuth)
    events.js           # POST /api/events -- event ingestion from API layer
    feedback.js         # POST /api/feedback -- user classification corrections
    similar.js          # GET /api/similar -- pgvector similarity search
    ticker.js           # GET /api/ticker/search, /api/ticker/profile -- symbol lookup
    pricing.js          # GET /api/pricing -- asset price lookup
    insights.js         # GET /api/insights -- financial insights
    securityMaster.js   # GET /api/security-master -- stock fundamentals
    adminRoutes.js      # POST /api/admin -- embedding regeneration
  services/             # Business logic
  workers/              # BullMQ job processors (8 workers + commitWorker helper)
  queues/               # BullMQ queue definitions (8 queues)
  utils/                # Logging, caching, hashing, encryption, Redis
  __tests__/
    unit/               # Jest unit tests (mocked dependencies)
    integration/routes/ # Jest + supertest (real Express + real Postgres, mocked queues)
    helpers/            # Tenant factory for test isolation
    setup/              # env.js (loads .env.test), sentry.js (mocks Sentry)
```

## Startup (`index.js`)

Controlled by `START_MODE` environment variable:

| Mode | What starts | Use case |
|------|-------------|----------|
| `all` (default) | Express server + all workers | Local development |
| `web` | Express server only | Production API instance (lightweight) |
| `worker` | All workers only | Production worker instance (high CPU/RAM) |

Startup sequence: validate env -> init Redis -> start workers (if applicable) -> start Express (if applicable). Shutdown: close workers -> disconnect Redis -> exit.

## Event-driven architecture

The API layer dispatches events via `POST /api/events`. The `eventSchedulerWorker` routes them to the appropriate queue:

| Event type | Target queue | Worker |
|------------|-------------|--------|
| `SMART_IMPORT_REQUESTED` | smart-import | smartImportWorker |
| `SMART_IMPORT_COMMIT` | smart-import | smartImportWorker (commit path) |
| `PLAID_INITIAL_SYNC`, `PLAID_SYNC_UPDATES` | plaid-sync | plaidSyncWorker |
| `PLAID_HISTORICAL_BACKFILL` | plaid-sync | plaidSyncWorker |
| `PLAID_TRANSACTION_RETRY` | plaid-processing | plaidProcessorWorker (no delay — user-initiated) |
| `MANUAL_PORTFOLIO_PRICE_UPDATED` | portfolio | portfolioWorker |
| `MANUAL_TRANSACTION_MODIFIED`, `MANUAL_TRANSACTION_CREATED` | portfolio | portfolioWorker |
| `TRANSACTIONS_IMPORTED` | portfolio | portfolioWorker |
| `PORTFOLIO_CHANGES_PROCESSED` | analytics | analyticsWorker |
| `CASH_HOLDINGS_PROCESSED` | analytics | analyticsWorker |
| `ANALYTICS_RECALCULATION_COMPLETE` | insights | insightGeneratorWorker |
| `TAG_ASSIGNMENT_MODIFIED` | analytics | analyticsWorker |
| `PORTFOLIO_STALE_REVALUATION` | portfolio | portfolioWorker (debounced 30min) |
| `TENANT_CURRENCY_SETTINGS_UPDATED` | portfolio | portfolioWorker |
| `CATEGORY_CLASSIFICATION_CHANGED` | analytics (`full-rebuild-analytics`, `analyticsOnly`) or portfolio (full `process-portfolio-changes` when `portfolioImpact`) | analyticsWorker / portfolioWorker |

**Critical:** `originalScope` and `portfolioItemIds` must be threaded through the entire pipeline from event source to final worker. Dropping these breaks scoped (incremental) updates.

**Critical:** Every non-admin `value-all-assets` enqueue must pass `fullValuationDedupOpts(tenantId)` (from `queues/portfolioQueue.js`). With portfolio concurrency 5, two full valuations for one tenant run side by side and race each other's delete/rebuild of `PortfolioValueHistory`/`PortfolioHolding`. See `docs/specs/backend/06-portfolio-processing.md` → *Full-valuation deduplication*.

## Workers reference

| Worker | Queue | Concurrency | Lock duration | Key job types |
|--------|-------|-------------|---------------|---------------|
| `eventSchedulerWorker` | event-scheduler | 1 | default | Routes events to queues |
| `smartImportWorker` | smart-import | 1 | 600s | `process-smart-import`, `commit-smart-import` (commit logic in `commitWorker.js`, loaded lazily), `cleanup-staged-rows` (cron 2AM UTC + at start, #184) |
| `plaidSyncWorker` | plaid-sync | default | default | `plaid-sync-job`, `ENABLE_BANKING_SYNC(_ALL)`, `ETORO_SYNC` / `ETORO_SYNC_ALL` (eToro copies, #143, cron 3:30 AM UTC; `workers/handlers/etoroSync.js`) |
| `plaidProcessorWorker` | plaid-processor | 1 | 600s | `process-plaid-transactions` |
| `portfolioWorker` | portfolio | 5 | 300s | `process-portfolio-changes`, `process-cash-holdings`, `recalculate-portfolio-item`, `recalculate-portfolio-items`, `process-simple-liability`, `process-amortizing-loan`, `value-portfolio-items`, `value-all-assets`, `generate-portfolio-valuation`, `revalue-all-tenants` (cron 4AM UTC) |
| `analyticsWorker` | analytics | 1 | 300s | `full-rebuild-analytics`, `scoped-update-analytics` |
| `insightGeneratorWorker` | insights | 1 | 600s | `generate-all-insights` (cron 6AM UTC), `generate-tenant-insights` |
| `securityMasterWorker` | security-master | 1 | 1800s | `refresh-all-fundamentals` (cron 3AM UTC, stocks + ETFs), `refresh-single-symbol`, `refresh-all-from-table`, `refresh-tenant-securities` (deduplicated per tenant), `refresh-lookthrough-watchlist` (eToro copy symbols, #143, Sun 2AM UTC + after a sync, BACKGROUND) |

## Worker implementation pattern

All workers follow this structure:

```javascript
const { Worker } = require('bullmq');
const { getRedisConnection } = require('../utils/redis');
const logger = require('../utils/logger');
const { reportWorkerFailure } = require('../utils/workerFailureReporter');

const processJob = async (job) => {
  const { name, data } = job;
  switch (name) {
    case 'job-type-1': return await handleJobType1(data);
    case 'job-type-2': return await handleJobType2(data);
    default: throw new Error(`Unknown job: ${name}`);
  }
};

const startWorker = () => {
  const worker = new Worker(QUEUE_NAME, processJob, {
    connection: getRedisConnection(),
    concurrency: N,
  });
  // Retry-aware failure reporting: `worker.on('failed', ...)` fires on EVERY
  // failed attempt. The helper downgrades intermediate retries to `warn` and
  // only reports to Sentry on the final exhausted attempt. Bypassing this
  // helper (calling `Sentry.captureException` directly in `on('failed')`)
  // causes false alarms whenever BullMQ recovers from a transient error.
  worker.on('failed', (job, err) => {
    reportWorkerFailure({
      workerName: WORKER_NAME,
      job,
      error: err,
      extra: { /* worker-specific context */ },
    });
  });
  return worker; // returned for graceful shutdown
};
```

### Processing status — MANDATORY wiring (#100)

Every queue factory calls `trackQueue(instance)` and every worker start function calls `trackWorker(worker, QUEUE_NAME)` (from `utils/activityTracker.js`), and every tenant job name is mapped in `config/activityMap.js`. Otherwise the job never shows in the user's processing status. The tracker is fire-and-forget and never throws. Forward `_trigger` from `job.data` into any event a handler emits. See `docs/specs/backend/23-activity-tracking.md`.

### Twelve Data credit budget — MANDATORY wiring (#150)

Every Twelve Data call draws from one Redis-backed credits-per-minute budget (`utils/twelveDataBudget.js`, `TWELVE_DATA_CREDITS_PER_MINUTE`) shared by all backend processes, served by priority: INTERACTIVE > VALUATION > FUNDAMENTALS > BACKGROUND (`config/twelveDataCredits.js`, which also holds the per-endpoint cost table). **A new worker or route that can reach `twelveDataService` (directly or via stock/crypto/currency/price services) must run inside a priority context**: wrap the processor with `withTwelveDataPriority(PRIORITIES.X, processor)` or the router with `twelveDataRouteContext(PRIORITIES.X)` (`utils/twelveDataContext.js`). `__tests__/unit/workers/twelveDataPriorityCoverage.test.js` fails otherwise. New endpoints go in `CREDIT_COSTS`. Never add a sleep or a call throttle of your own.

### Failure reporting — MANDATORY pattern

All workers **must** use `reportWorkerFailure` from `src/utils/workerFailureReporter.js`
inside their `worker.on('failed', ...)` handler. Never call `Sentry.captureException`
directly from that event — BullMQ fires `failed` on every retry, which produces false
alarms for transient errors (Prisma Accelerate P6008 cold starts, P6004 query timeouts,
Redis blips, Plaid race conditions).

The helper:
- Logs every attempt (intermediate attempts at `warn`, final at `error`)
- Only calls `Sentry.captureException` when `attemptsMade >= opts.attempts`
- Threads standard context (worker name, jobId, tenantId, attemptsMade) automatically
- Accepts a `extra` object for worker-specific Sentry context

Direct inline `Sentry.captureException` calls inside a worker's business logic
(e.g. for per-record failures that don't bubble to the `failed` event) are fine and
don't need the helper — those are real failures the caller decided to keep processing
past.

## Services reference

**AI classification:**

| Service | Purpose |
|---------|---------|
| `categorizationService.js` | 4-tier waterfall: exact match -> vector match (tenant) -> vector match (global) -> LLM |
| `services/llm/` | Provider-agnostic LLM factory. Resolves primary + embedding adapters at module load based on `LLM_PROVIDER` / `EMBEDDING_PROVIDER`. Public API: `generateEmbedding()`, `classifyTransaction()`, `generateInsightContent()`, `isRateLimitError()`. Contains `geminiAdapter.js`, `openaiAdapter.js`, `anthropicAdapter.js`, plus `baseAdapter.js` (shared retry/timeout) and `jsonExtractor.js` (robust parsing for Anthropic). See `docs/specs/backend/20-llm-provider-abstraction.md`. |

**Market data:**

| Service | Purpose |
|---------|---------|
| `twelveDataService.js` | Twelve Data API: stock/fund/crypto prices, profiles, earnings, dividends, FX. Every request goes through `tdGet()` and the shared credit budget (#150) |
| `stockService.js` | Stock/ETF price dispatch |
| `cryptoService.js` | Crypto pair prices (e.g., `BTC/EUR`) |
| `currencyService.js` | Exchange rate lookups |
| `priceService.js` | Unified price fetching (delegates to appropriate provider) |
| `securityMasterService.js` | SecurityMaster table: upsert profile (ETF sector/country ignored), compute fundamentals (P/E, dividend yield, `recentDividends`), stock/ETF symbol selection (global and per tenant) |

**Import & processing:**

| Service | Purpose |
|---------|---------|
| `adapterEngine.js` | CSV/XLSX adapter detection by header intersection, amount strategy dispatch |
| `debounceService.js` | 5-second debounce window for job consolidation. Every scope-bearing field must be merged via `DEBOUNCE_MERGERS` (eventSchedulerWorker) — never only the newest event's value (#92) |
| `insightService.js` | 7-lens financial analysis: data gathering, LLM prompt, validation |
| `plaid.js` | Pre-configured Plaid client |

## Classification config (`config/classificationConfig.js`)

Single source of truth for all AI tuning constants:

| Constant | Value | Purpose |
|----------|-------|---------|
| `EXACT_MATCH_CONFIDENCE` | 1.0 | Fixed score for description cache hits |
| `GLOBAL_VECTOR_DISCOUNT` | 0.92 | Discount on cross-tenant vector matches |
| `EMBEDDING_DIMENSIONS` | 768 | Embedding output dimension (all providers project/configure to 768 for pgvector compatibility) |
| `DEFAULT_AUTO_PROMOTE_THRESHOLD` | 0.90 | Auto-confirm above this confidence |
| `DEFAULT_REVIEW_THRESHOLD` | 0.70 | Hold for review below this confidence |
| `TOP_N_SEEDS` | 10 | Phase 1 seed interview size |
| `PHASE2_CONCURRENCY` | 5 | Max concurrent LLM calls |

**LLM provider defaults** (adapters in `services/llm/`):

| Provider | Embedding | Classification | Insights |
|---|---|---|---|
| Gemini   | `gemini-embedding-001` (projected to 768-dim) | `gemini-3-flash-preview` | `gemini-3.1-pro-preview` |
| OpenAI   | `text-embedding-3-small` (projected to 768-dim) | `gpt-4.1-mini` | `gpt-4.1` |
| Anthropic | *(not supported — use Gemini or OpenAI via `EMBEDDING_PROVIDER`)* | `claude-sonnet-4-6` | `claude-sonnet-4-6` |

Each slot is overridable via `EMBEDDING_MODEL` / `CLASSIFICATION_MODEL` / `INSIGHT_MODEL` env vars. Provider selection is controlled by `LLM_PROVIDER` and (for Anthropic users) `EMBEDDING_PROVIDER`. See `docs/specs/backend/20-llm-provider-abstraction.md`.

These defaults must stay in sync with `Tenant.autoPromoteThreshold` and `Tenant.reviewThreshold` in `prisma/schema.prisma`.

## Caching utilities

| Utility | Strategy | Key details |
|---------|----------|-------------|
| `descriptionCache.js` | In-memory + DB write-through, O(1) | Per-tenant map of SHA-256(description) -> categoryId, backed by `DescriptionMapping` table. 10-min refresh, 25k entries cap |
| `categoryCache.js` | In-memory | Per-tenant category list. 5-min refresh, 500 tenants cap |
| Adapter cache | Redis | 5-min TTL, invalidated on adapter changes |

## Portfolio processing (`workers/portfolio-handlers/`)

Strategy pattern for asset valuation:

```
portfolioWorker
  -> process-portfolio-changes.js    # FIFO lot calculation, USD PnL with historical FX
  -> income-terms-preserver.js       # Moves/detaches IncomeTerms before the rebuild prune (#77)
  -> recalculate-portfolio-item.js   # Re-derive lots/PnL for a single portfolio item
  -> cash-processor.js               # Transaction-date-only cash holdings
  -> debt-processor.js               # Only writer of debt balances + history, both kinds (#191)
  -> asset-aggregator.js             # Aggregates asset-level summaries
  -> valuation/
      -> index.js                    # Orchestrator: fetch-once, process-in-memory
      -> price-fetcher.js            # 4-stage waterfall: cache -> API -> DB lookback -> manual
      -> holdings-calculator.js      # Compute holdings and gains
      -> strategies/
          -> API_STOCK.js            # Twelve Data stock prices
          -> API_CRYPTO.js           # Twelve Data crypto pairs
          -> API_FUND.js             # Twelve Data fund prices
          -> MANUAL.js               # User-supplied manual values
```

## Logging

Winston-based structured logging:

```javascript
const logger = require('./utils/logger');
logger.info('Event enqueued', { tenantId, jobName });
logger.warn('Falling back to next classification tier', { tenantId });
logger.error('Classification failed', { error: describeError(err) }); // @bliss/shared/log-safety
```

**Never log a description, merchant, raw row, bare `symbol`, `err.message` or a whole payload (#184)**: see the root `CLAUDE.md`; `__tests__/unit/logSafety.static.test.js` fails otherwise.

JSON format with timestamps. Console-only transport (writes to stdout for the platform's log collector to capture). Level configurable via `LOG_LEVEL` env var. Never add file transports — container PaaS platforms capture stdout, and unrotated file transports silently fill the ephemeral disk and cause Winston to swallow logs after a few days.

## Testing

**Framework:** Jest (CJS) with supertest for integration.

**Run tests:**
```bash
pnpm test:backend       # all tests
pnpm test:coverage      # with coverage report
```

**Coverage:** 70% lines/functions, 60% branches. Excludes `index.js` and `app.js`.

**Unit tests** mock all external dependencies (Prisma, Redis, BullMQ, Gemini, Twelve Data). Declare `jest.mock()` calls **before** `require()` imports. Use `jest.clearAllMocks()` in `beforeEach`.

**Integration tests** use real Express (via supertest) + real Postgres (`bliss_test` DB). BullMQ queues and external APIs are mocked. Tests use `createIsolatedTenant()` with cascade teardown.

**Test setup:** `env.js` loads `.env.test` first (overrides), then `.env`. `sentry.js` globally mocks `@sentry/node`.

## Prisma client (`prisma/prisma.js`)

Same pattern as the API app: Prisma 6 `$extends` with encrypt -> validate -> execute -> decrypt pipeline. The encryption config comes from `@bliss/shared/encryption`.

## Health & diagnostics endpoints

- `GET /health` -- Redis ping + uptime (no auth required). **This is the path Railway polls as the backend service's deploy health check — it must stay unauthenticated and must not be given a payload that is expensive to produce.**
- `GET /health/metrics` -- Cache statistics (no auth required)
- `GET /api/runtime` -- **requires `apiKeyAuth`.** Node version, platform/arch, libc flavour (glibc vs musl), `START_MODE`, and the resolved versions of tracked dependencies. Answers "what is this instance *actually* running", which a green build does not prove: a stale layer cache, a platform-pinned runtime, or a `pnpm.overrides` entry that silently failed to apply all produce a successful deploy on the wrong versions.

  Authenticated deliberately. Exact runtime and dependency versions are information disclosure — they turn an untargeted scan into a targeted CVE lookup against a host already known to be vulnerable. Do not move this onto `/health`.

  ```bash
  curl -H "x-api-key: $INTERNAL_API_KEY" https://<backend>/api/runtime
  ```

  Also reports the **worker** service, which is the only way its runtime can ever be observed: on Railway the backend is deployed twice (`START_MODE=web` and `START_MODE=worker`), and the worker never calls `app.listen()`, so it has no HTTP surface. It publishes to Redis instead via `utils/workerHeartbeat.js`, refreshed every 60s with a 180s TTL. An `absent` worker in the response means the process is down or wedged — liveness information Bliss has no other way to surface.

  Adding a package to `TRACKED_PACKAGES` in `utils/runtimeInfo.js`: transitives need a `via` parent, because pnpm's isolated `node_modules` only makes a service's own dependencies resolvable from its root. Version lookup falls back to walking up from the resolved entry point, since packages with an `exports` map (e.g. `openai`) reject `require('<pkg>/package.json')` outright.

  The API layer aggregates this with its own runtime and the frontend's build stamp at `GET /api/runtime` on `apps/api` — that is the one to curl, since the backend has no public domain.

All routes under `/api/*` require the `apiKeyAuth` middleware (checks `X-API-KEY` against `INTERNAL_API_KEY`, compared in constant time with a length guard).
