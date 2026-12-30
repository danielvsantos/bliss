# 6. Portfolio Processing Pipeline (Backend)

This document provides a detailed specification of the backend portfolio processing pipeline. This system is responsible for creating and maintaining `PortfolioItem` records, calculating their daily historical values, and keeping their current state up-to-date.

## 6.1. High-Level Architecture

The portfolio processing system is a multi-stage, event-driven pipeline that runs asynchronously in the background. It is designed for robustness, performance, and extensibility. The architecture is centered around two main concepts:

1.  **Portfolio Initialization (`process-portfolio-changes.js`)**: The "what." This initial stage is responsible for creating and pruning `PortfolioItem` records so that they accurately reflect the assets and liabilities represented in the user's transaction history.
2.  **Cash Holdings, Analytics & Valuation (`cash-processor.js`, `analyticsWorker.js` & `valuation/index.js`)**: The "how much." This second stage is a multi-step process involving several workers to calculate the historical holdings and value of each `PortfolioItem`.

The entire process is orchestrated by the `eventSchedulerWorker`, which listens for events and enqueues the appropriate jobs in the `portfolioQueue` and `analyticsQueue`. **Key architectural change**: Cash holdings processing now occurs before analytics to ensure clean separation of concerns.

### Key Event Flows

#### Full Rebuild
Triggered by a bulk transaction import (`TRANSACTIONS_IMPORTED` event).
1.  **`process-portfolio-changes`**: Initializes/updates all `PortfolioItem` records.
2.  **`process-cash-holdings`**: Generates authoritative holdings for all CASH items (transaction-date-only strategy).
3.  **`full-rebuild-analytics`**: Rebuilds all analytics data for cross-currency reporting.
4.  **`value-all-assets` & the debt jobs**: The valuation engine and the debt processor (`process-simple-liability`, `process-amortizing-loan`) run in parallel to generate history for all non-cash items and value history for cash items. `value-all-assets` is deduplicated per tenant — see [Full-valuation deduplication](#full-valuation-deduplication).

#### Full-valuation deduplication
Every `value-all-assets` enqueue except admin rebuilds carries BullMQ's simple-mode deduplication option, keyed per tenant (`fullValuationDedupOpts(tenantId)` in `queues/portfolioQueue.js` → `deduplication: { id: 'value-all-assets:<tenantId>' }`). While a full valuation for that tenant is waiting, delayed, active or retrying, a second add is dropped and returns the existing job's id. The key is released as soon as the job completes or finally fails.

**Why:** a large history upload spread over several imports finishes several full cascades back to back. Each `ANALYTICS_RECALCULATION_COMPLETE (isFullRebuild)` used to enqueue its own `value-all-assets`. With the portfolio worker at `concurrency: 5`, those jobs ran side by side for the same tenant. Each one wiped and rebuilt the same history, raced the others' `deleteMany`/`createMany`, and re-fetched the same Twelve Data prices, because each run's price cache is job-local. In the logs, this showed up as repeated `Starting daily processing loop for <symbol>` lines and identical `[TwelveData] Price for <symbol> on <date>` fetches.

**Why not a fixed `jobId`:** the portfolio queue keeps completed jobs for 24 h (`removeOnComplete`). A fixed id would block every full revaluation for a tenant for a day after the first one completed. The deduplication key has no such retention.

| Enqueue site | Deduplicated? |
|---|---|
| `ANALYTICS_RECALCULATION_COMPLETE` (organic full cascade) — `eventSchedulerWorker.js` | Yes |
| `revalue-all-tenants` nightly cron — `portfolioWorker.js` (also keeps its date-scoped `jobId`) | Yes, same key |
| `ANALYTICS_RECALCULATION_COMPLETE` carrying `_rebuildMeta` (admin `full-portfolio` rebuild) | **No** — already single-flight via the rebuild lock, and dropping it would leave that lock held until its 1 h TTL because no job with `_rebuildMeta` would complete |
| `PORTFOLIO_STALE_REVALUATION` — debounced via `scheduleDebouncedJob` (30 min) | No (unchanged) |

**Known trade-off:** a cascade that arrives while a full valuation is already **active** is dropped rather than queued behind it. The running job fetched its asset list when it started. Assets it hasn't reached yet load their transactions lazily, so they still see the new data. Assets already processed, and brand-new portfolio items, only catch up on the next full valuation: the nightly 4 AM revaluation, the staleness check, or the next import. Per-item FIFO/PnL state (`process-portfolio-changes`) and analytics are not affected.

#### Scoped Update
Triggered by a manual transaction change (e.g., `MANUAL_TRANSACTION_MODIFIED` event).

**For Investment/Debt Transactions:**
1.  **`process-portfolio-changes`**: Links transaction to portfolio item
2.  **`process-cash-holdings`**: Processes cash impact (scoped)
3.  **`scoped-update-analytics`**: Recalculates analytics
4.  **`value-portfolio-items`**: Updates valuations; debts go to the debt processor (see 6.4.8)

For a debt, step 1 already runs the debt processor, so the balance is right as soon as that job ends.

**Deleting an Investment/Debt transaction (#94):** the event carries `isDeletion: true`, so the scheduler enqueues `process-portfolio-changes` with `deletedTransaction` (the row no longer exists). `handleDeletion` recalculates the item from its remaining transactions (quantity, FIFO lots, MANUAL auto-seeded prices) or prunes it when empty (income terms detached — see `22-passive-income.md`), then emits `PORTFOLIO_CHANGES_PROCESSED` with the deleted row's date scope, so steps 2–4 run as for an edit. Before #94 a delete only re-ran valuation (`recalculate-portfolio-items`): quantity stayed stale, emptied items lingered and cash/analytics never ran.

**For Simple Transactions (Expenses, Income, etc.):**
1.  **`process-cash-holdings`**: Direct cash processing (scoped)
2.  **`scoped-update-analytics`**: Recalculates analytics
3.  **`value-portfolio-items`**: Updates valuations if needed


#### Nightly Revaluation (Scheduled)
Triggered by the `revalue-all-tenants` BullMQ repeatable job at **4 AM UTC daily**.

This ensures portfolio history has no gaps even when no transactions occur for days. Without it, the history chart would show a cliff/drop because the last few days would have no `PortfolioValueHistory` records.

1.  **Orchestrator**: The `revalue-all-tenants` job queries all tenants with portfolio items and enqueues per-tenant valuation jobs with a 1-second delay between tenants.
2.  **Per-tenant jobs**: For each tenant, 3 jobs are enqueued:
    - `value-all-assets` (investments, assets, and cash — via forward-fill in the valuation engine)
    - `process-simple-liability` (simple debts)
    - `process-amortizing-loan` (amortizing loans)

    The two debt jobs rewrite every day of every debt, so a wrong stored value (such as the 0 balances from before #191) is repaired by the next nightly run.

**Important:** `process-cash-holdings` is intentionally excluded. Cash holdings haven't changed (no new transactions), and that job emits `CASH_HOLDINGS_PROCESSED` which cascades into a full analytics rebuild + a second valuation run. The `value-all-assets` job already handles cash assets via its forward-fill logic.
3.  **Idempotency**: The valuation engine deletes and rebuilds all history, so running it multiple times *sequentially* is safe. Concurrent runs for the same tenant are not safe: they race each other's delete/create. The nightly `value-all-assets` therefore shares the per-tenant deduplication key with the event cascade (see [Full-valuation deduplication](#full-valuation-deduplication)), in addition to its date-scoped `jobId`.

**Schedule chain**: securityMasterWorker (3 AM, refreshes prices) -> portfolioWorker (4 AM, revaluation) -> insightGeneratorWorker (6 AM, AI insights).

#### On-Access Staleness Check (Fallback)
The `GET /api/portfolio/history` endpoint checks if the most recent `PortfolioValueHistory` record is before today. If stale, it fires a `PORTFOLIO_STALE_REVALUATION` event (debounced at 30 minutes per tenant) to trigger revaluation. The response returns existing data immediately; the next fetch gets fresh data. This covers self-hosters where the nightly cron may not be running reliably.


## 6.2. Data Integrity Constraints

The following unique constraints protect against duplicate records from concurrent job execution (the portfolio worker runs with `concurrency: 5`):

- **`PortfolioItem`**: `@@unique([tenantId, symbol, accountId])` — each (tenant, symbol, account) triple maps to exactly one portfolio item. The `accountId` dimension means that holding AAPL in two different brokerage accounts creates two independent `PortfolioItem` rows with separate FIFO lot stacks and PnL tracking. This applies to all asset types — market-priced and manually-valued alike.
- **`PortfolioHolding`**: `@@unique([portfolioItemId, date])` — prevents duplicate holdings for the same asset on the same date. The `createMany({ skipDuplicates: true })` calls in the cash processor and valuation engine rely on this constraint.
- **`PortfolioValueHistory`**: `@@unique([assetId, date, source])` — prevents duplicate value history records. Debts are also protected by a row lock per item (see 6.4.7). The forward-fill logic in the valuation engine creates daily records; this constraint ensures idempotency.

## 6.3. Core Principle: Server-Side State and Currency Conversion

A foundational principle of the pipeline is that **all currency conversions and state calculations are performed by the backend workers**. To support this, the `PortfolioItem` model contains a set of nullable fields to store USD-denominated equivalents of its primary financial metrics:

- `costBasisInUSD`
- `currentValueInUSD`
- `realizedPnLInUSD`
- `totalInvestedInUSD`

These fields are calculated and maintained exclusively by the backend workers, providing a single source of truth for all valuations and ensuring high performance and accuracy for the frontend.

### 6.3.2. Schema: Multi-Market & Currency Fields

The `PortfolioItem` and `Transaction` models carry additional fields for multi-market support:

| Table | Field | Type | Purpose |
|-------|-------|------|---------|
| `PortfolioItem` | `accountId` | Int? | FK to the brokerage account; set for all transaction-derived items |
| `PortfolioItem` | `hasLotMismatch` | Boolean | `true` when FIFO produces a negative quantity (sell with no matching buy in this account). Set by `portfolioItemStateCalculator`. |
| `PortfolioItem` | `isin` | String? | ISIN code (e.g. `IE00BK5BQT80`), propagated from first transaction |
| `PortfolioItem` | `exchange` | String? | ISO-10383 MIC code (e.g. `XETR`) |
| `PortfolioItem` | `assetCurrency` | String? | Currency the asset trades in |
| `Transaction` | `isin` | String? | System-resolved ISIN |
| `Transaction` | `exchange` | String? | ISO-10383 MIC code |
| `Transaction` | `assetCurrency` | String? | Asset's trading currency |
| `AssetPrice` | `exchange` | String | Disambiguates prices across markets |

**AssetPrice unique constraint**: `@@unique([symbol, assetType, day, currency, exchange])`

**`AssetPrice.noData` flag**: When `getHistoricalPrice()` returns `null` for a date (holiday, market closure, data gap), the strategy files (`API_STOCK.js`, `API_CRYPTO.js`) upsert an `AssetPrice` record with `noData: true`. On subsequent valuation runs, Stage 1 of the pricing strategy detects this sentinel and returns `null` immediately without making an API call. The 7-day lookback (Stage 3) also skips `noData` records to avoid using them as forward-fill sources. This eliminates repeated failed API calls for the same known-bad dates across daily runs.

`process-portfolio-changes.js` propagates `isin`, `exchange`, and `assetCurrency` from the first transaction when creating new PortfolioItem records. An existing ticker-keyed holding also picks them up (scoped update: the edited transaction; full rebuild: the newest transaction carrying an exchange) when its `exchange` is missing or different, and `POST`/`PUT /api/transactions` write them on the holding upsert (#134). A ticker can exist on several exchanges (NVD is Nvidia on Xetra and a 2x short ETF on Nasdaq), so a holding without its MIC was priced with Twelve Data's default listing. Migration `20261012130000_backfill_portfolio_item_exchange` backfilled existing holdings and removed bare-symbol stock/fund prices no holding uses any more.

## 6.3. Stage 1: Portfolio Initialization (`process-portfolio-changes.js`)

This stage is handled by the `process-portfolio-changes.js` worker. Its primary responsibility is to ensure that there is a one-to-one correspondence between a unique asset (like a stock or a loan) and a `PortfolioItem` record in the database.

### 6.3.1. Logic

1.  **Asset Key Generation**: It uses the `asset-aggregator.js` utility to generate a consistent, unique key for each asset (e.g., the ticker `AAPL` for Apple stock). The key is **account-scoped**: the same ticker held in two different brokerage accounts generates two distinct keys (`AAPL::7` and `AAPL::12`), resulting in two independent `PortfolioItem` rows with separate FIFO lot stacks.
2.  **Transaction Grouping**: It groups all investment and debt transactions by this `symbol::accountId` key. All asset types — market-priced and manually-valued alike — are isolated per account, giving consistent FIFO lot tracking regardless of pricing strategy.
3.  **Upsert Logic**: It performs a non-destructive "upsert" using the three-part unique key `(tenantId, symbol, accountId)`. If a `PortfolioItem` for a given key does not exist, it is created. A key piece of business logic is the **Origination Transaction Rule**: an item is only created if there is at least one "buy" (debit) or "origination" (credit) transaction. This prevents erroneous items from being created from sell-only transactions.
4.  **Initial State Calculation**: Upon creation, it calls the `calculatePortfolioItemState` utility (`src/utils/portfolioItemStateCalculator.js`) to compute the complete initial state of the new item from its transaction history. This utility uses the same transaction normalization logic as the valuation engine to handle BUY/SELL transactions with missing quantities, ensuring consistent calculations across all pipeline stages. The calculation includes all native and USD-denominated fields (`costBasis`, `costBasisInUSD`, etc.). Critically, the USD-denominated `realizedPnLInUSD` is computed using **proper FIFO lot-matching with historical FX rates**: each buy lot records the BRL→USD (or other currency→USD) rate at the buy date, and each sell converts proceeds at the sell-date rate. The per-lot PnL in USD is `(salePrice × qty × sellRate) − (lotPrice × qty × buyRate)`, summed across all FIFO-consumed lots. This ensures accurate USD PnL even when the exchange rate fluctuates between buy and sell dates. The utility covers investments only: a new debt is valued by the debt processor once its transactions are linked.
5.  **Transaction Linking**: It ensures every transaction is linked via the `portfolioItemId` to its parent `PortfolioItem`. The lookup key is always `symbol::tx.accountId` — consistent with the grouping step.
6.  **Pruning**: It cleans up any "orphan" `PortfolioItem` records that are no longer referenced by any transactions.
7.  **Event Emission**: Upon completion, it emits a `PORTFOLIO_CHANGES_PROCESSED` event, which triggers the next stage of the pipeline.

## 6.4. Stage 2: Analytics, Valuation, and Specialized Processing

Once a `PortfolioItem` exists, its ongoing valuation is handled by a set of workers. This stage is complex and has several distinct parts that run in sequence and in parallel.

### 6.4.1. Cash Holdings Processor (`cash-processor.js`)

This worker is the **authoritative source of truth for CASH asset holdings**. It implements a transaction-date-only strategy, creating `PortfolioHolding` records only on dates with actual cash flow changes. (See `07-cash-holdings.md` for detailed specification).

### 6.4.2. Analytics Worker (`analyticsWorker.js`)

This worker handles cross-currency reporting and aggregation. It pre-calculates monthly analytics data and stores it in `AnalyticsCacheMonthly` for fast dashboard performance. (See `05-analytics.md` for more detail).

### 6.4.3. Valuation Engine (`valuation/index.js`)

This worker handles all `Investment` and `Asset` types via the `value-all-assets` job (alias: `generate-portfolio-valuation`). It is built on a "fetch once, process in memory" pattern. [[memory:3474704]]

1.  **Global Currency Pre-Fetching**: To avoid N+1 queries, the worker determines the global date range for all assets in the job and pre-fetches all required currency rates in a single, consolidated step.
2.  **Smart Deletion**: The worker partitions incoming assets into `cashAssets` and `nonCashAssets`.
    -   For `cashAssets`, it **only deletes `PortfolioValueHistory`**, preserving the holdings created by the cash processor.
    -   For `nonCashAssets`, it **deletes both `PortfolioHolding` and `PortfolioValueHistory`** for an idempotent rebuild.
3.  **Dual-Role Processing**:
    -   **For Cash**: It reads the existing `PortfolioHolding`s and transforms them into `PortfolioValueHistory` records with intelligent forward-filling to present day. The system skips days with zero balance and no activity for performance optimization, consistent with investment asset processing.
    -   **For Investments/Assets**: It orchestrates a full rebuild of both holdings and history.
4.  **Stateful, In-Memory Helpers**: It uses `holdings-calculator.js` and `price-fetcher.js`.
5.  **Event Timeline & Forward-Filling**: It constructs an "event timeline" of all dates with transactions or known prices. After processing the timeline, it intelligently forward-fills the asset's value up to the present day using the last known quantity.
6.  **Robust Date Iteration**: The worker uses a **UTC-based date iterator** to prevent bugs related to Daylight Saving Time. The date advancement occurs before any skip logic to prevent infinite loops when processing assets with zero quantities.
7.  **Date range capping for closed positions**: When `getHoldings(lastTxDate).quantity.isZero()`, the loop's `effectiveEndDate` is capped at `lastTxDate` rather than running to today. This prevents unnecessary processing for fully-sold/closed positions.
8.  **Price backfill for market-priced assets**: For `API_STOCK`, `API_CRYPTO`, and `API_FUND` (non-MANUAL) assets, a `lastKnownPrice` value is tracked. When `getPrice()` returns `null` (holiday, exchange closure, data gap) **and a real market price has been seen before**, the value is forward-filled from `lastKnownPrice` with `source = '<original>:BACKFILLED'`.
9.  **Pre-market cost basis fallback**: For backfillable assets where no real market price has been seen yet (e.g. pre-IPO stocks), the asset is valued at its running `costBasis` with `source = 'COST_BASIS_FALLBACK'`. This ensures valuations track what was actually paid rather than extrapolating a stale per-share price across additional purchases at different prices. Once TwelveData returns the first real price, `lastKnownPrice` is set and normal market pricing / backfill takes over.
10. **BullMQ lock duration**: The portfolio worker is configured with `lockDuration: 300_000` (5 minutes) to prevent `process-cash-holdings` jobs from losing their lock during long-running year-by-year rebuilds. BullMQ auto-renews the lock every `lockDuration / 2` (150 seconds).
7.  **Bulk Operations**: All new records are created using `createMany`. [[memory:3474701]]

### 6.4.4. Price Fetching (The Strategy Pattern)

The `price-fetcher.js` uses a dynamic **Strategy Pattern** to determine how to price an asset based on the `processingHint` on its category. Strategy files live in `valuation/strategies/` and are auto-discovered by the dynamic loader.

**Exchange-aware pre-fetch**: `createPriceFinder()` pre-fetches `AssetPrice` records into an in-memory map. When a `PortfolioItem` has an `exchange` set (e.g., `XPAR`), the query filters by that exchange, preventing price mixing for multi-listed symbols. When `exchange` is null, only bare-symbol rows (`exchange = ''`) are loaded, never another listing's (#134).

**No silent listing switch**: when a `time_series` call with `mic_code` fails, `twelveDataService.getHistoricalPrice` retries without it (some ETF MICs don't match Twelve Data's mapping) but only accepts that price when the listing currency Twelve Data reports matches the holding's `assetCurrency || currency`. Otherwise it returns `null` (no price, then forward-fill / cost basis) instead of a different instrument's price.

-   **`API_STOCK`**: Uses Twelve Data for real-time and historical stock pricing, with caching and 7-day look-back. Passes `portfolioItem.exchange` to the stock service for exchange disambiguation. Saves `AssetPrice` records with the exchange MIC code.
-   **`API_FUND`**: Follows the same 3-stage pricing as `API_STOCK`, plus a **Stage 4 manual fallback** — checks `manualValueMap` when API/DB lookups fail. Also passes exchange for disambiguation and saves it on `AssetPrice` records.
-   **`API_CRYPTO`**: Uses Twelve Data via `cryptoService.js` (currency pairs like `BTC/EUR`) with caching and 7-day look-back. The pair is constructed from the asset symbol + account currency. Does not use exchange disambiguation.
-   **`MANUAL`**: Exclusively uses user-provided prices and will never fall back to an API.

### 6.4.4a. Stock Pricing (`stockService.js`)

`stockService.js` delegates to Twelve Data (`twelveDataService.js`) for all `API_STOCK` and `API_FUND` pricing. Set `TWELVE_DATA_API_KEY` to enable. Without it, API-sourced prices are unavailable and the system falls back to the 7-day DB look-back or manual values.

Both `getHistoricalStockPrice(symbol, date, { exchange })` and `getLatestStockPrice(symbol, { exchange })` accept an optional `exchange` parameter (ISO-10383 MIC code), forwarded as `micCode` to Twelve Data for multi-listed symbol disambiguation.

### 6.4.4b. Twelve Data Service (`twelveDataService.js`)

A dedicated API client providing four methods:

| Method | Twelve Data Endpoint | Return Type |
|--------|---------------------|-------------|
| `getHistoricalPrice(symbol, date, { micCode })` | `GET /time_series` | `{ price: Decimal, source: 'API:TwelveData' }` or `null` |
| `getLatestPrice(symbol, { micCode })` | `GET /quote` | `number` or `null` |
| `searchSymbol(query)` | `GET /symbol_search` | `Array<{ symbol, name, exchange, country, currency, type, mic_code }>` |
| `getSymbolProfile(symbol, { micCode })` | `GET /profile` | `{ isin, exchange, name, currency, sector, type }` or `null` |

**Exchange disambiguation**: All price-fetching methods accept an optional `{ micCode }` parameter (ISO-10383 MIC code, e.g. `XPAR`, `XETR`). When provided, it is passed as `mic_code` to the Twelve Data API, ensuring the correct exchange's price is returned for multi-listed symbols like `AIR` (Airbus on Euronext vs. NYSE). When omitted, Twelve Data's default resolution applies (backward compatible).

**Rate limiting (#150)**: every Twelve Data call reserves its endpoint's credits from one Redis-backed sliding window of `TWELVE_DATA_CREDITS_PER_MINUTE` credits (default 377), shared by the web and worker processes. `portfolioWorker`, `analyticsWorker` and `insightGeneratorWorker` run at **VALUATION** priority (`withTwelveDataPriority` around the processor): served after interactive calls and imports, before the nightly fundamentals refresh. Waiting never fails a job. See `docs/configuration.md` → *Twelve Data credit budget*.

**Error handling**: All methods return `null` (or `[]` for search) on API errors. Errors are logged but do not throw.

**Environment variables**:

| Variable | Required | Description |
|----------|----------|-------------|
| `TWELVE_DATA_API_KEY` | Yes | API key for stock/ETF/fund pricing |

### 6.4.4c. Crypto Pricing (`cryptoService.js`)

A thin delegation layer over `twelveDataService.js` that constructs crypto currency pairs:

| Function | Delegates To | Pair Construction |
|----------|-------------|-------------------|
| `getHistoricalCryptoPrice(symbol, date, currency='USD')` | `twelveDataService.getHistoricalPrice(pair, date)` | `{symbol}/{currency}` e.g. `BTC/EUR` |
| `getLatestCryptoPrice(symbol, currency='USD')` | `twelveDataService.getLatestPrice(pair)` | `{symbol}/{currency}` e.g. `BTC/USD` |
| `searchCrypto(query, limit=10)` | `twelveDataService.searchSymbol(query)` | Filters for `type: 'Digital Currency'`, deduplicates by base symbol |

**Currency resolution**: The `currency` parameter comes from `portfolioItem.assetCurrency || portfolioItem.currency`, which for crypto assets is set to the account's currency when the user selects a ticker. This means prices are fetched directly in the user's account currency (e.g. `BTC/EUR` for a EUR account), avoiding extra FX conversion.

**End-to-end currency flow**:
1. **Frontend**: When user selects a crypto ticker, `assetCurrency` is set from the account's `currencyCode` (not from the search result)
2. **PortfolioItem**: `assetCurrency` stored on the item (e.g., `'EUR'`)
3. **Valuation worker** (`API_CRYPTO.js`): reads `portfolioItem.assetCurrency || portfolioItem.currency || 'USD'`
4. **Page-load live price** (`valuation.service.js`): sends `asset.assetCurrency || asset.currency` as `currency` query param

### 6.4.4d. Ticker Search Route (`src/routes/ticker.js`)

**`GET /api/ticker/search?q={query}&type={type}`**
- Auth: `apiKeyAuth` middleware
- When `type=crypto`: delegates to `cryptoService.searchCrypto()` which filters and deduplicates Twelve Data results for digital currencies
- Otherwise: delegates to `twelveDataService.searchSymbol()`
- Response: `{ results: [{ symbol, name, exchange, country, currency, type, mic_code }] }`

**`GET /api/ticker/profile?symbol={symbol}`**
- Auth: `apiKeyAuth` middleware
- Delegates to `twelveDataService.getSymbolProfile()`
- Response: `{ isin, exchange, name, currency, sector, type }` or 404

### 6.4.4e. Ticker Validation

Tickers must contain at least one letter (`/[a-zA-Z]/` regex). Pure numeric values are rejected to prevent phantom PortfolioItems and infinite price-fetch loops.

**Validation points** (7 layers):
1. `adapterEngine.js` — CSV parsing
2. `smartImportWorker.js` — native adapter
3. `asset-aggregator.js` — `generateAssetKey()` TICKER strategy
4. `pages/api/transactions/index.js` — POST/PUT
5. `pages/api/plaid/transactions/[id].js` — promote
6. `pages/api/imports/[id].js` — commit
7. `deep-dive-drawer.tsx` — pre-fill filtering

### 6.4.4f. Fund TICKER Fallback (`asset-aggregator.js`)

When `portfolioItemKeyStrategy: 'TICKER'` yields null for an Investment-type transaction that has a description (e.g., funds not on Twelve Data), the system falls back to `CATEGORY_NAME_PLUS_DESCRIPTION` grouping. This preserves backward compatibility.

### 6.4.4g. API_FUND Strategy (`strategies/API_FUND.js`)

A pricing strategy for funds and ETFs. Mirrors `API_STOCK.js` with two additional stages:

**Pricing stages**:
1. **Cache hit**: Check `forwardPriceCache` and `dbPriceMap`
2. **Live API call**: Call `getHistoricalStockPrice()` via Twelve Data — **skipped when `portfolioItem.source === 'MANUAL'`** (composite keys are not valid Twelve Data symbols)
3. **7-day DB lookback**: Scan `dbPriceMap` for prices within 7 days before target date
4. **Manual value fallback**: Check `manualValueMap` with unlimited lookback (not 7-day). Uses `mv.value` field. Forward-fills via `forwardPriceCache`

**MANUAL-source fund handling**: Funds without a ticker (e.g., Brazilian mutual funds) use the `TICKER` key strategy fallback, producing composite keys like `Funds:PIC 33/60`. These items get `source: 'MANUAL'` on the PortfolioItem. The cost-basis fallback in `valuation/index.js` is extended to cover `API_FUND` items with `source === 'MANUAL'`.

**Auto-seeding `ManualAssetValue`** (`process-portfolio-changes.js`): When a MANUAL-source PortfolioItem is created or updated with new deposits, `seedManualAssetValues()` creates records using running weighted-average pricing. On scoped updates, existing auto-seeded records (identified by `notes: 'Auto-seeded from purchase transaction'`) are deleted and re-created with updated averages.

### 6.4.4h. Price Service (`priceService.js`)

`getLatestPrice(symbol, assetType, currency, { exchange })` provides live pricing for portfolio page loads:

- Routes `API_FUND` to `getLatestStockPrice()` (same as `API_STOCK`), passing `{ exchange }` for disambiguation
- Passes `currency` to `getLatestCryptoPrice()` for `API_CRYPTO`
- DB fallback (`AssetPrice.findFirst`): filters by `exchange` when provided, ensuring the correct exchange's cached price is returned
- Source string: `'API:TwelveData'` for both stocks/funds and crypto

**In-process TTL cache**: `priceService.js` maintains a module-level `Map` (`_priceCache`) with a **60-second TTL**. Cache key: `${symbol}::${assetType}::${currency||''}::${exchange||''}`. On a cache hit the function returns immediately without calling TwelveData. Entries older than 2× TTL are lazily evicted on each write to keep memory bounded. This cache is intentionally in-process (not Redis) — prices are volatile and should never outlive a process restart on deploy.

**Live-miss (negative) cache**: when the live provider returns no price for an `API_STOCK` / `API_FUND` / `API_CRYPTO` key, the miss is remembered in `_liveMissCache` (same key) for **5 minutes**. During that window the provider is skipped and the lookup goes straight to the `AssetPrice` DB fallback, so an unpriceable symbol does not spend a TwelveData credit on every page load. A stored DB price is still returned when one exists.

`clearPriceCache()` (clears both caches) is exported for test isolation. Call it in `beforeEach` to prevent cross-test pollution from the module-level Map persisting between Jest tests.

### 6.4.5. Transaction Normalization (`transactionNormalizer.js`)

Before any holdings calculations can occur, the system normalizes transactions to handle common business scenarios where quantity information may be missing or incomplete. This normalization is critical for the proper functioning of all portfolio calculations.

**Business Rules:**
- **BUY Transactions with Zero Quantity**: When a BUY transaction (debit > 0) has `assetQuantity: 0`, it is normalized to `assetQuantity: 1`. This is common for fixed-amount fund purchases where the user specifies the dollar amount but not the number of shares.
- **SELL Transactions with Zero Quantity**: When a SELL transaction (credit > 0) has `assetQuantity: 0`, it is normalized to `assetQuantity: 1` and marked with `_isSellAll: true`. This flag signals a "unit-proxy sell" — the downstream calculators determine the actual quantity to sell using a **pro-rata** formula.

**Pro-Rata Sell Quantity (Unit-Proxy Model):**

When the `_isSellAll` flag is set, the system does NOT simply liquidate the entire position. Instead, it computes the sell quantity proportional to the withdrawal amount relative to the current cost basis:

```
quantityToSell = totalQuantity × (credit / currentCostBasis)
```

This correctly handles **multiple partial withdrawals** from pension plans, manually-tracked funds, and similar investments where quantity information is unavailable. The formula ensures:
- Each partial withdrawal sells a proportional fraction of units
- The final withdrawal (where `credit ≥ remaining costBasis`) closes the position completely
- Total realized PnL = total withdrawals − total deposits (as expected)

**Edge cases:**
- `currentCostBasis ≤ 0`: falls back to selling all remaining units (prevents division by zero)
- `credit ≥ currentCostBasis`: caps at `totalQuantity` (closes the position)
- Single full redemption: behaves identically to the original "sell all" logic

**Common Scenarios:**
- Mutual fund purchases: User invests $1,000 without knowing the exact share count
- Fund redemptions: User redeems part or all of their position without specifying the share count
- Pension plan withdrawals: Multiple partial redemptions over time
- Legacy transaction imports: Historical data may lack precise quantity information

**System Conventions:**
- All quantities in the system remain positive (the `_isSellAll` flag signals pro-rata sell behavior)
- The normalization occurs early in the pipeline and is used consistently by both the `holdings-calculator.js` and `portfolioItemStateCalculator.js`
- The system prevents infinite processing loops through proper date advancement in the valuation engine, regardless of transaction normalization scenarios

### 6.4.5b. Cross-Currency Conversion

When a portfolio item contains transactions in multiple currencies (e.g., an EUR-denominated fund with a BRL deposit), the system converts foreign-currency amounts to the portfolio item's currency before FIFO processing.

**Conversion formula** (using USD as intermediary):
```
crossRate = foreignCurrency→USD / itemCurrency→USD
convertedAmount = amount × crossRate
```

This applies to `debit`, `credit`, and `assetPrice` fields. The `assetQuantity` is preserved (it represents real units, not money). The conversion happens in:
- `calculatePortfolioItemState()` — pre-converts all transactions before passing to `calculateInvestmentState()` and the USD FIFO block
- `holdings-calculator.js` — converts the `amount` inline when `tx.currency !== asset.currency`

Both use the same `currencyRateCache` (keyed as `{date}_{currency}_USD`) that is pre-populated by `process-portfolio-changes.js` for all unique transaction currencies.

### 6.4.6. Holdings Calculation (Business Logic)

The `holdings-calculator.js` infers the transaction type from its financial properties. [[memory:3474697]] It uses an **Average Cost Basis** method and relies on the normalized transaction data from `transactionNormalizer.js`. 

**Key Processing Logic:**
- **BUY transactions**: Add to running quantity and cost basis
- **SELL transactions**: 
  - Regular sells use the normalized quantity
  - Unit-proxy sells (marked with `_isSellAll: true`) use the pro-rata formula: `soldQuantity = runningQuantity × (credit / runningCostBasis)`, capped at `runningQuantity`
  - Uses Average Cost Basis calculation for realized gains/losses
- **Performance Optimization**: The calculator is stateful and processes all transactions for an asset in memory to avoid N+1 database queries

### 6.4.7. Debt Processor (`debt-processor.js`)

`processDebts(job)` is the **only writer** of a debt's balance, daily holdings and value history, for both debt kinds (#191). Every route ends here: a saved, edited, moved or deleted transaction, an import, a bank sync, a manual value, a single-asset rebuild, a full rebuild and the nightly run. A "debt" is an item whose category `processingHint` is `SIMPLE_LIABILITY` or `AMORTIZING_LOAN` (`isDebtItem()` in `utils/debtSchedule.js`).

**Calculation.** The pure `buildDebtSchedule()` (`utils/debtSchedule.js`) returns one row per UTC day, from the start day to today inclusive. The stored balance is the last row, so balance and history cannot disagree. Credits are borrowings, debits are repayments; they are grouped by UTC day first, whatever time they carry.

| | Simple liability | Amortizing loan |
|---|---|---|
| Start | Day of the first credit | `DebtTerms.originationDate`, else the first credit |
| Amount borrowed (cost basis) | All credits to date | `DebtTerms.initialBalance`, else the first credit. Later credits don't count |
| Repayments | Every debit from the start day | Every debit from the start day |

- The balance never goes below 0, so an overpaid debt never counts as an asset. The overpayment is carried forward: borrow 1,000, repay 1,200, borrow 500 gives 1,000, then 0, then 300.
- Movements dated before the start day are ignored, in the balance and in history.
- There is no debt (all values 0, no holdings or history) when the item has no transactions, when it has neither a credit nor usable terms, or when the start day is in the future. Debt terms are kept.

**What is stored**

| Target | Values |
|---|---|
| `PortfolioHolding` (daily) | `quantity` 1, `costBasis` = borrowed to date, `totalValue` = −balance |
| `PortfolioValueHistory` (daily) | `nativeValue` = −balance, `valueInUSD` = −balance × that day's rate, `source` = `SYSTEM` |
| `PortfolioItem` | The last day's values; `costBasisInUSD` = each borrowing at its own day's rate; realized P&L and total invested 0 |

**Currency.** Rates come from the stored `CurrencyRate` rows (`getAllStoredRates()`), after one `getOrCreateCurrencyRate(today)` per currency and job. A day without a rate uses the nearest earlier one, else the first later one. A currency with no rate at all fails the debt; it is never stored as 0.

**Writes.** Each debt is rebuilt in one database transaction: lock the item (`FOR NO KEY UPDATE`, which does not block saving a transaction on it), read its transactions and terms, delete its holdings and history, insert the new rows, update the item. Runs for the same debt are therefore serialized, and the last one always has the newest data. If a debt fails, its previous values stay, the error is logged, and the other debts continue; the job resolves with `{ success: false, processed, failed }`.

### 6.4.8. Routing debts

`valueItems()` in `portfolioWorker.js` splits any list of items between the debt processor and the valuation engine. Every job that takes `portfolioItemIds` must use it. The valuation engine has no price for a debt: until #191, `value-portfolio-items` sent debts there, which deleted their records and stored a balance of 0. As a safety net, `generatePortfolioValuation` now ignores debts and logs an error.

## 6.5. Recalculate Portfolio Items (`recalculate-portfolio-items`)

This job is dispatched by the `eventSchedulerWorker` when individual portfolio items need revaluing (`MANUAL_PORTFOLIO_PRICE_UPDATED`). It only runs valuation — it never recomputes quantity/lots from transactions — so transaction deletes no longer use it (#94, see *Scoped Update*). It groups the provided `portfolioItemIds` by their processing type and dispatches them to the correct processors:

- **Investments** (default): sent to `generatePortfolioValuation`.
- **Debts** (`SIMPLE_LIABILITY`, `AMORTIZING_LOAN`): sent to `processDebts`.

Both run in parallel via `Promise.all`, through the same `valueItems()` helper as `value-portfolio-items`.

## 6.6. Debounced Job Scheduling

The `eventSchedulerWorker` uses `scheduleDebouncedJob()` from `debounceService.js` to consolidate rapid-fire events into a single job. This is used for all major job dispatches (portfolio changes, cash processing, analytics, revaluation). The debounce window is 5 seconds. During the window, array-type fields (e.g., `portfolioItemIds`, `scopes`, `needsCashRebuild`) are aggregated across events.

Every other field the job reads is merged too, via per-job-name field mergers (`DEBOUNCE_MERGERS` in `eventSchedulerWorker.js`, built from `mergers` in `debounceService.js`); a field without a merger takes the newest event's value. All call sites of one job name share a Redis key and must pass the same mergers. Before #92 only the aggregation key was merged, so writes within the window lost every earlier event's scope.

| Job | Field | Merge | Absent means |
|-----|-------|-------|--------------|
| `process-cash-holdings` | `scope` | earliest `year`; `currency` / `accountId` / `month` kept only when both agree (two currencies → all) | full cash rebuild |
| `process-cash-holdings` | `originalScope` | earliest `earliestDate`, per-dimension union of `filters` (a dimension missing on one side is dropped = unfiltered) | contributes nothing |
| `process-cash-holdings`, `scoped-update-analytics` | `portfolioItemIds` | union | contributes nothing |
| `process-cash-holdings`, `scoped-update-analytics`, `full-rebuild-analytics` | `_rebuildMeta` | kept from either side | — |
| `process-portfolio-changes` | `accountIds` | union | full rebuild (wins) |
| `process-portfolio-changes` | `dateScopes` | union | contributes nothing |

## 6.7. TAG_ASSIGNMENT_MODIFIED Event Routing

When tags are added to or removed from transactions, the API emits a `TAG_ASSIGNMENT_MODIFIED` event containing `tenantId` and `transactionScopes`. The `eventSchedulerWorker` routes this directly to `scoped-update-analytics` on the analytics queue, bypassing the portfolio pipeline. The analytics worker populates both regular and tag analytics in a single pass.

## 6.8. Supporting Workers

### 6.8.1. Transaction Import Worker (`importWorker`)

Before the portfolio can be processed, transactions must be present in the system. The `importWorker` is a specialized worker responsible for handling bulk CSV transaction imports. It uses a robust two-pass (validate, then write) streaming architecture and enqueues a `TRANSACTIONS_IMPORTED` event on success, which triggers the portfolio sync.

### 6.8.2. On-Demand Recalculation (`recalculate-portfolio-item.js`)

This is a lightweight worker triggered when a transaction is manually updated or deleted. Its role is nuanced and respects the separation of concerns.

- **For Investments**: It performs a full state recalculation by calling the `calculatePortfolioItemState` utility.
- **For Debt**: It does **not** perform any state calculations. For `Debt` items, it logs that it is skipping the asset and exits. This is critical because the authoritative calculation for `Debt` must be performed by the debt processor, which is triggered by separate events. This prevents this worker from overwriting the correct state with a simplified calculation.

## 6.9. Default Categories

| Code | Name | Group | Type | ProcessingHint | Key Strategy |
|------|------|-------|------|---------------|--------------|
| `FUNDS` | Funds | Funds | Investments | `API_FUND` (changed from `MANUAL`) | `TICKER` |
| `ETFS` | ETFs | Equities | Investments | `API_FUND` | `TICKER` |
| `COMMODITIES` | Commodities | Commodities | Investments | `API_STOCK` | `TICKER` |

The `Funds` hint change from `MANUAL` to `API_FUND` enables automatic pricing via Twelve Data. The `API_FUND` strategy has a graceful manual fallback for funds without resolvable tickers.

## 6.10. Portfolio Engine Tests

| Suite | File | Tests | What it covers |
|-------|------|-------|----------------|
| Unit | `cryptoService.test.js` | 11 | Twelve Data delegation, pair construction (`BTC/EUR`), dedup, search filtering |
| Unit | `API_CRYPTO.test.js` | 8 | 3-stage pricing, currency fallback chain, TwelveData source |
| Unit | `API_FUND.test.js` | 10 | Cache/API/lookback/manual stages, MANUAL source skip |
| Unit | `API_STOCK.test.js` | 6 | 3-stage pricing: cache → API → lookback |
| Unit | `priceService.test.js` | 9 | API_FUND routing, crypto currency threading |
| Unit | `twelveDataService.test.js` | 12 | All 4 API methods, weekend backtrack, error handling |
| Unit | `stockService.test.js` | 8 | Provider dispatch (TWELVE_DATA vs ALPHA_VANTAGE) |
| Unit | `portfolioItemStateCalculator.test.js` | 20 | Default assetQuantity=1, FIFO, pro-rata unit-proxy sells, multi-withdrawal, cross-currency conversion, non-USD FIFO realizedPnLInUSD with historical FX rates |
| Unit | `debtSchedule.test.js` | 21 | Debt balance per day for both kinds, every edge case, exchange-rate fallback |
| Unit | `valuation-debt-guard.test.js` | 2 | The valuation engine leaves debts alone |
| Integration | `debtProcessing.test.js` | 17 | Debts end to end: every route, repair of stored zeros, concurrency, currency, rollback, tenant isolation |
| Integration | `ticker.test.js` | 7 | Route auth, validation, response |
| Integration | `pricing.test.js` | 6 | API_FUND routing, price not found |
