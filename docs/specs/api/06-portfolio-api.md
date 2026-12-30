# 6. Portfolio API Endpoints

This document provides the specifications for the Portfolio API endpoints, which are responsible for serving portfolio data to the frontend.

## 6.1. General Principles

The Portfolio API is divided into four main endpoints, each serving a distinct purpose:

-   **`GET /api/portfolio/items`**: Fetches the current, real-time state of all portfolio items.
-   **`GET /api/portfolio/holdings`**: Retrieves historical, daily snapshots of portfolio holdings.
-   **`GET /api/portfolio/history`**: Provides aggregated historical data for performance charting.
-   **`GET /api/portfolio/equity-analysis`**: Returns stock and ETF holdings grouped by sector, industry, country or asset class (sector/country look through ETFs), enriched with SecurityMaster fundamentals.
-   **`PUT /api/portfolio/items/{assetId}/asset-class`**: Sets or clears a holding's asset class override.

All endpoints are authenticated and tenant-aware.

## 6.2. Get Portfolio Items

This is the primary endpoint for the portfolio dashboard, providing a real-time view of all assets and liabilities.

-   **Endpoint**: `/api/portfolio/items`
-   **Method**: `GET`

### 6.2.1. Logic

This endpoint fetches all `PortfolioItem` records for the user and enriches them with real-time data. A key aspect of its logic is how it determines the current value of an asset:

-   For assets with a `processingHint` of `API_STOCK`, `API_FUND`, or `API_CRYPTO`, it calls the `calculateAssetCurrentValue` service to get a live, up-to-the-minute price.
-   For all other assets (e.g., `MANUAL`), it trusts the `currentValue` field on the `PortfolioItem` model, which is calculated and updated by the backend valuation worker.

The API performs a final set of calculations to derive unrealized P&L and then restructures the data for the frontend.

**Debts have no investment P&L (#191)**: for items of category type `Debt`, `unrealizedPnL` and `unrealizedPnLPercent` are `0` in the `native`, `usd` and `portfolio` blocks. A debt has a positive cost basis (the amount borrowed) and a negative market value, so the investment formula would report −200% for an untouched debt. The MCP `get_portfolio_holdings` tool copies these fields.

**MANUAL-source skip**: When `asset.source === 'MANUAL'` (e.g., manually-tracked funds without real tickers), live price fetching is skipped entirely. The stored `currentValue` from the valuation worker is used as-is.

**Within-request live-price deduplication**: Per-account portfolio items mean the same ticker (e.g. `AAPL`) can appear in multiple rows — one per brokerage account. Without deduplication each row would fire its own request to the backend pricing endpoint, wasting TwelveData API credits and slowing the response. Before the enrichment loop, the endpoint performs a single **prefetch phase**:

1. Filter to API-priced assets (`API_STOCK`, `API_FUND`, `API_CRYPTO`) with `quantity > 0` and `source !== 'MANUAL'`.
2. Deduplicate by cache key: `${symbol}::${processingHint}::${assetCurrency||currency}::${exchange||''}`.
3. Fire one `calculateAssetCurrentValue()` call per unique key via `Promise.all`.
4. Store results in a `Map<cacheKey, Decimal|null>`.

The enrichment loop then reads from this map instead of making individual calls per item. Two items sharing the same (symbol, hint, currency, exchange) tuple receive the same live price — which is correct, since they track the same instrument.

**Cross-currency price handling**: When the live price comes back in a currency different from the account currency (e.g., AAPL trades in USD but account is EUR), the endpoint converts directly from price currency to avoid double-conversion:

```
priceCurrency = asset.assetCurrency || asset.currency

native block:  convert(marketValue, priceCurrency → asset.currency)
usd block:     convert(marketValue, priceCurrency → 'USD')
```

### 6.2.1a. Real-Time Pricing (`services/valuation.service.js`)

`calculateAssetCurrentValue(asset)` fetches live prices from the backend for portfolio page loads:

1. Builds URL: `GET /api/pricing/prices?symbol={symbol}&assetType={hint}&currency={currency}&exchange={exchange}`
2. Currency param: `asset.assetCurrency || asset.currency` (falls back to account currency for crypto)
3. Exchange param: `asset.exchange` (ISO-10383 MIC code, e.g. `XPAR`). Sent when available to disambiguate multi-listed symbols. The `exchange` field is selected from the `PortfolioItem` alongside `assetCurrency`.
4. Request timeout: 30 s (`PRICE_REQUEST_TIMEOUT_MS`) — on a cold cache the backend serialises Twelve Data calls (one every 200 ms), so the tail of a ~100-symbol prefetch starts after ~20 s
5. Cash (`processingHint === 'CASH'`) returns `1` without a pricing request
6. Returns `Decimal` price per unit, or `null` on any failure — callers (`items`, `equity-analysis`) then keep the stored nightly `currentValue`; cost basis is never substituted. A backend `404` means "no live price and no stored price" (expected for unpriceable symbols): it is logged at info level and recorded as a Sentry breadcrumb only. Timeouts (`ECONNABORTED`) are an expected result of the throttle and log a warning with no Sentry event. Backend 5xx and network errors are reported with `Sentry.captureException`.

### 6.2.2. Query Parameters

| Parameter               | Type     | Description                                              | Default |
|-------------------------|----------|----------------------------------------------------------|---------|
| `assetType`             | `string` | Filters items by the category `type`.                    |         |
| `source`                | `string` | Filters items by their data source.                      |         |
| `include_manual_values` | `string` | When `'true'`, includes the most recent `ManualAssetValue` record for each item. |         |
| `accountId`             | `string` | Filters by brokerage account ID. |         |
| `countryId`             | `string` | Filters by the ISO country code of the brokerage account (e.g. `"US"`, `"GB"`). Based on `Account.countryId`, not the equity's listed country. |         |

### 6.2.3. Response Format

The endpoint returns a wrapped object: `{ portfolioCurrency: string, items: PortfolioItem[] }`. Each item is structured with nested `native`, `usd`, and optional `portfolio` blocks. The `portfolio` block contains values converted to the tenant's `portfolioCurrency` (only present when `portfolioCurrency !== 'USD'`). This format eliminates the need for any currency conversion on the client side.

**Example `PortfolioItem` Response Object:**

```json
{
  "id": 123,
  "symbol": "AAPL",
  "currency": "USD",
  "quantity": 10,
  "accountId": 7,
  "hasLotMismatch": false,
  "category": {
    "name": "US Stocks",
    "group": "Stocks",
    "type": "Investments",
    "icon": "..."
  },
  "native": {
    "costBasis": 1500.00,
    "marketValue": 1800.00,
    "unrealizedPnL": 300.00,
    "unrealizedPnLPercent": 20.00,
    "realizedPnL": 50.00,
    "totalInvested": 1450.00
  },
  "usd": {
    "costBasis": 1500.00,
    "marketValue": 1800.00,
    "unrealizedPnL": 300.00,
    "unrealizedPnLPercent": 20.00,
    "realizedPnL": 50.00,
    "totalInvested": 1450.00
  }
}
```

The fields within the `native` and `usd` blocks are derived from the new `costBasisInUSD`, `currentValueInUSD`, `realizedPnLInUSD`, and `totalInvestedInUSD` fields on the `PortfolioItem` model, which are maintained by the backend workers.

## 6.3. Get Portfolio Holdings

This endpoint provides a paginated list of historical, daily `PortfolioHolding` records.

-   **Endpoint**: `/api/portfolio/holdings`
-   **Method**: `GET`

### 6.3.1. Query Parameters

| Parameter       | Type     | Description                                | Default |
|-----------------|----------|--------------------------------------------|---------|
| `ticker`        | `string` | Filters by the asset's symbol.             |         |
| `category`      | `string` | Filters by the category `name`.            |         |
| `categoryGroup` | `string` | Filters by the category `group`.           |         |
| `account`       | `number` | Filters by brokerage account ID.           |         |
| `countryId`     | `string` | Filters by the ISO country code of the brokerage account. |         |
| `page`          | `number` | The page number for pagination.            | `1`     |
| `pageSize`      | `number` | The number of items per page.              | `100`   |

## 6.4. Get Portfolio History

This endpoint provides aggregated historical data, primarily for use in the performance chart.

-   **Endpoint**: `/api/portfolio/history`
-   **Method**: `GET`
### 6.4.1. Logic

The endpoint fetches daily records from the `PortfolioValueHistory` table, aggregates the `valueInUSD` for each day based on the asset's category `type`, and returns a time-series array.

#### Staleness Check (Background Revaluation Trigger)

Before processing the main query, the endpoint checks if the most recent `PortfolioValueHistory` record for the tenant is before today's date. If stale, it fires a `PORTFOLIO_STALE_REVALUATION` event (via `produceEvent()`) in a fire-and-forget fashion. The response returns existing data immediately without waiting for revaluation; the next page load/refetch will have fresh data.

This check is non-blocking: errors are caught silently and never delay the GET response. The backend debounces the event at 30 minutes per tenant to prevent rapid re-triggers from multiple page refreshes.

**Purpose:** This serves as a fallback for self-hosters who may not have the nightly cron job running reliably. In typical deployments, the nightly `revalue-all-tenants` job (4 AM UTC) keeps history current and this check is a no-op.

### 6.4.2. Query Parameters

| Parameter    | Type     | Description                                                                 | Default                |
|--------------|----------|-----------------------------------------------------------------------------|------------------------|
| `from`       | `string` | The start date in ISO 8601 format.                                          | Earliest history record |
| `to`         | `string` | The end date in ISO 8601 format.                                            | Today                  |
| `type`       | `string` | Comma-separated category types to filter by (e.g., `Investments,Asset`).    |                        |
| `group`      | `string` | Comma-separated category groups to filter by.                               |                        |
| `accountId`  | `number` | Restricts history to a single brokerage account.                            |                        |
| `symbol`     | `string` | Restricts history to one holding: every item with this symbol (≤ 50 chars, trimmed). Combines with `accountId`. (#131) | |
| `itemId`     | `number` | Restricts history to one portfolio item (manual / symbol-less assets), still under the caller's tenant. (#131) | |
| `resolution` | `string` | Data resolution: `daily`, `weekly`, or `monthly`. Overrides auto-detection. |                        |

#### Holding scope (#131)

`symbol` and `itemId` are optional and **mutually exclusive** — passing both, a non-positive-integer `itemId` or a `symbol` over 50 characters returns `400`. Empty values are ignored. The scope is one more filter on the `asset` relation (`asset.symbol` / `asset.id`, next to `tenantId` and `accountId`) and applies to all three queries: the staleness probe, the earliest-record lookup and the `groupBy`.

- **Cross-account sum**: `symbol` without `accountId` sums that symbol's value across every account (and across currencies / exchanges, via `valueInUSD`, then converted once per date) — the same merge the holdings table does under "All accounts". With `accountId`, only that account's item is returned.
- **Late start**: without `from`, the default start is the holding's own first valuation, so a position opened partway through "ALL" has no leading zeros.
- **After close**: valuation stops writing history at the close date of a fully-closed position, so the response simply ends there (the web chart pads the zero step client-side).
- An unknown symbol or another tenant's `itemId` returns `200` with `history: []`. The response shape is unchanged — only the holding's category-type block / group is populated.
- The route and method are unchanged, so integration keys keep their existing `GET` access; the MCP `get_portfolio_history` tool accepts the same `symbol` / `itemId`.

### 6.4.3. Auto-Resolution System

When `resolution` is not explicitly provided, it is auto-detected based on the date range:

- **Daily** for ranges <= 90 days (all dates returned).
- **Weekly** for ranges up to ~5 years (5 × 366 days; Saturdays sampled, ≤ ~262 data points). "All" (no `from`) on a typical portfolio is therefore weekly.
- **Monthly** beyond that (last calendar day of each month).

Weekly and monthly responses always also sample (#137):

- the first and last day of the range;
- each holding's first and last valuation date in the range (a buy on day D shows at D, never back-dated to the previous sample);
- the trade days (`Transaction.transaction_date`) of stock / crypto / fund holdings (`processingHint` `API_STOCK`, `API_CRYPTO`, `API_FUND`) in scope, so a sell-off and a rebuy land on their own days. Each trade day D also adds D−1 when it is inside the range (#147), so on the linear chart a buy rises — and a sell-off drops — between D−1 and D rather than ramping from the previous weekly sample. Cash items are excluded. Above 400 distinct trade days in the range, trade days (and their D−1 days) are dropped and only the per-holding first/last dates are added, so trade sampling adds at most 800 dates.

This keeps Prisma query row counts bounded regardless of portfolio size.

### 6.4.4. Response Format

The endpoint returns a wrapped object: `{ portfolioCurrency: string, resolution: string, history: AggregatedPortfolioHistory[] }`. The `resolution` field indicates the effective resolution used (e.g., `'daily'`, `'weekly'`, `'monthly'`). Each history entry includes `totalUSD` and optional `totalPortfolioCurrency` (when `portfolioCurrency !== 'USD'`).

Debts are included as **negative** values in the `Debt` block and in the totals, with one value per day from the first borrowing (or loan start date) to today, so a day's total is net worth (#191). Filter with `type` to leave them out.

---

## 6.5. Manual Value Management

### `GET /api/portfolio/items/{assetId}/manual-values`
- **Responsibility**: Returns **all** `ManualAssetValue` records for a specific asset, ordered by `date` descending (newest first).
- **Response shape**: Each row is the full model — `id` (cuid string), `date`, `value` (serialized Decimal → string), `currency` (ISO 4217, stored per row), `notes` (nullable), `createdAt`, `updatedAt`. `createdAt` reflects when the row was keyed in and can differ from the backdated `date`. The frontend "Price history" modal consumes this endpoint directly.

### `POST /api/portfolio/items/{assetId}/manual-values`
- **Responsibility**: Adds a new manual price point for a specific asset. Accepts `date`, `value`, `currency`, and optional `notes`.
- **`value` is a per-unit price, never the position total.** The valuation engine (`strategies/MANUAL.js`) uses it as the price and multiplies by the holding's quantity, and auto-seeded rows store the buy price per unit. Submitting a statement total inflates market value by exactly `quantity`.
- **Response**: the created row plus `asset: { quantity }` (the holding's current quantity), so a caller can check `value × quantity` against the total it expected. The MCP `manage_manual_values` tool surfaces this as `currentQuantity` / `impliedMarketValue`.
- **Market-priced holdings are refused (#93)**: `API_STOCK` and `API_CRYPTO` never read manual values, and `API_FUND` only falls back to them after the live API and the 7-day price lookback both fail, so a manual value on a ticker-backed item (`source !== 'MANUAL'`) would be ignored. Those return `400 { code: 'MARKET_PRICED_ASSET' }`. Ticker-less funds (`source: 'MANUAL'`) and `MANUAL` assets are accepted.
- **Event Emission**: After successfully creating the `ManualAssetValue` record, it dispatches a `MANUAL_PORTFOLIO_PRICE_UPDATED` event to the backend. This event contains the `portfolioItemId`, which allows the `portfolioWorker` to efficiently target and recalculate only the affected item.

### `PUT /api/portfolio/items/{assetId}/manual-values/{valueId}`
- **Responsibility**: Updates an existing manual price point. `{valueId}` is the row's **cuid string** (not an integer). Any subset of `date`, `value`, `currency`, `notes` may be supplied. `value` is a per-unit price; the response includes `asset: { quantity }` like `POST`.
- **Event Emission**: Dispatches `MANUAL_PORTFOLIO_PRICE_UPDATED` after update.

### `DELETE /api/portfolio/items/{assetId}/manual-values/{valueId}`
- **Responsibility**: Removes a manual price point. `{valueId}` is the row's **cuid string**. Returns `204 No Content` on success.
- **Event Emission**: Dispatches `MANUAL_PORTFOLIO_PRICE_UPDATED` after deletion.

---

## 6.6. Debt Terms Management

### `GET /api/portfolio/items/{assetId}/debt-terms`
- **Responsibility**: Returns the `DebtTerms` record for a liability portfolio item (interest rate, principal, term, origination date).

### `POST /api/portfolio/items/{assetId}/debt-terms`
- **Responsibility**: Creates or upserts debt terms for a liability. Fields: `initialBalance`, `interestRate`, `termInMonths`, `originationDate`.
- **Validation**: All four fields are required. The asset must be of type `Debt`.

### `PUT /api/portfolio/items/{assetId}/debt-terms`
- **Responsibility**: Updates existing debt terms for a liability. Accepts partial updates (only changed fields).

---

## 6.7. Equity Analysis

### `GET /api/portfolio/equity-analysis`

Provides a breakdown of the user's stock holdings grouped by a configurable dimension, enriched with live prices and SecurityMaster fundamentals (P/E ratio, dividend yield, EPS, 52-week range).

- **Auth**: JWT (cookie-based), rate limited via `rateLimiters.portfolio`.
- **Query Parameters**:

| Parameter   | Type     | Description                                        | Default  |
|-------------|----------|----------------------------------------------------|----------|
| `groupBy`     | `string` | Grouping returned in `groups`: `sector`, `industry`, `country`, or `assetClass`. | `sector` |
| `lookThrough` | `string` | `false` shows every ETF as one `Diversified` bucket (pre-#79 behaviour). | `true` |
| `accountId`   | `number` | Restricts analysis to a single brokerage account.  |          |

- **Response**: `{ portfolioCurrency, lookThrough, lookThroughAvailable, summary: { totalEquityValue, holdingsCount, copyTradeCount, weightedPeRatio, weightedDividendYield, pendingSecurityDataCount }, groups, groupings: { sector, industry, country, assetClass }, holdings, pendingSecurityData }`. Stocks and ETFs only — a whole-portfolio composition and a bond summary were removed after #79 because the Portfolio and Passive Income pages already cover them.
  - Each group contains `name`, `totalValue`, `holdingsCount`, `weight`, and the `holdings` contributing to it. `groupings` carries every dimension so the client switches tabs without refetching.
  - `holdings` lists every equity holding **once** (largest first) — render rows from it, because with look-through an ETF sits in several groups. Each holding carries `assetClass`, `assetClassSource` (`OVERRIDE` | `AUTO`), `autoAssetClass`, `itemIds` (merged portfolio item ids) and, for ETFs, the normalized `composition`.
  - `lookThroughAvailable`: `true` when at least one ETF holding has composition data (non-empty sectors or countries). When `false`, look-through changes nothing and the web hides its switch.
  - `pendingSecurityData` (#93): symbols of ticker-backed `API_FUND` holdings with no SecurityMaster `assetType` yet — a fresh ETF buy before `refresh-tenant-securities` has run, or any fund on an instance without a Twelve Data key. They can't be told apart from mutual funds, so they are left out of the views; the web shows a notice and the MCP `get_equity_analysis` tool returns the list. Ticker-less (`MANUAL`-source) funds never get SecurityMaster data and are not listed.
- **Scope (equity views)**: `API_STOCK` items plus `API_FUND` items that SecurityMaster identifies as ETFs, plus eToro **Copy Trading** holdings (`COPY_TRADING` hint, #143), with positive quantity. Mutual funds, crypto and manual assets are excluded.
- **eToro copy trades (#143)**: each Copy Trading holding is its own copy row, never merged with another account's. Every copy row is returned in `copies` (always). With look-through on, a linked copy is **replaced in `holdings` and the groups by its own positions** (below); with it off, or for an unlinked copy (or one whose holdings are all unidentified), the copy row itself is in `holdings`.
  - **Row fields:** `assetType` and `assetClass` are `COPY_TRADE`, and `name` is `@<investor>`. `currentValue` is the stored value from the nightly eToro sync, with no live price. `sector`, `industry` and `country` are `Diversified`.
  - **Look-through.** A linked copy gets a `composition` (`sectors` / `countries`) and an `assetClassMix`, derived on read from the user's own copy holdings and SecurityMaster by `deriveCopyComposition()` ([backend spec 25 §25.5](../backend/25-etoro-copy-trading.md)). An ETF inside the copy is spread by its own composition: two-level look-through.
  - **Valuation fields.** `peRatio` / `dividendYield` are value-weighted over the holdings with data. `peCoverage` / `yieldCoverage` say what share of the copy they are based on, and the web labels it "based on N% of value" (R17). The row also carries `sectorCoveragePct`, `countryCoveragePct` and `unmappedPct`.
  - **Link status:** `copyTrade` (`{ linked: false }` or the status of the linked copy; see [eToro API](./28-etoro-api.md#link-rule)).
  - **Position rows (look-through on).** `explodeCopyHoldings()` gives one row per merged listing in the copy, one per non-equity instrument, one `CASH` row for the copy's cash and one `OTHER` row for unidentified instruments plus whatever eToro's percentages leave unaccounted for. Each row's `currentValue` is the copy's value × the position's weight, so the rows add up to the copy. A security row is described like a direct holding from SecurityMaster: name, sector / industry / country (`Unknown` without data; ETFs `Diversified` and looked through by their composition), P/E (stocks, `earningsTrusted`), yield (`dividendTrusted`), EPS, 52-week range, logo. Crypto, other instruments, cash and the unidentified share go to the `Other` remainder. Each row carries `viaCopies: [{ username, kind: SECURITY | INSTRUMENT | CASH | UNMAPPED, itemIds, currentValue }]`.
  - **One row per security** (`foldCopyPositions()`), the way holdings of one symbol in several accounts are one row. A copy's position in a security is added to the holding of that symbol held directly: its `itemIds`, quantity, asset class override and dividend terms stay; `currentValue` grows by the copy's share; `viaCopies` lists each copy and the value it holds; missing security fields are taken from the position. Without a direct holding, positions of several copies in one security join the first one (`key: copy:<SYMBOL>`, `itemIds: []`, `quantity: null`, automatic asset class with nothing to override). Cash, unidentified shares and non-equity instruments stay one row per copy, with their own `key`.
  - The Top 10 and the table therefore show where the money is, security by security.
  - **Asset-class view:** with look-through on, the position rows carry their own classes (stocks, ETFs, crypto, cash, …); with it off, the copy is one `COPY_TRADE` row.
  - **Sector and country views:** look-through off or an unlinked copy gives one `Diversified` bucket.
  - **Portfolio P/E and yield:** the summary's weighted P/E and yield count a copy only with its covered share of value (look-through off), or count its position rows that have data (on), which gives the same result.
  - **Summary:** `holdingsCount` counts the rows in `holdings`; `copyTradeCount` counts `copies`.
- **Asset classes (#79)**: every item is classified by the shared `classifyAssetClass()` in `@bliss/shared/portfolio` — the same function the backend uses — so the API and insights never disagree. Order (first match wins): user override → eToro Copy Trading category (`COPY_TRADING` hint) → `COPY_TRADE` (#143, see [backend spec 25](../backend/25-etoro-copy-trading.md)) → bond issuer type from `IncomeTerms` / government or corporate bond category → real estate, crypto, cash categories → SecurityMaster `REIT` → SecurityMaster `ETF` (`BOND_ETF` when composition bonds ≥ 50% or, without composition, a bond-like name; `SECTOR_ETF` when the largest sector ≥ 75%; else `INDEX_ETF`) → ETF category (`ETFS` code or `ETFs` group) with no SecurityMaster asset type yet → `INDEX_ETF` (#93) → `API_STOCK` → `STOCK` → `API_FUND` → `FUND` → `OTHER`. Commodities (API_STOCK hint) are `OTHER`.
- **ETF look-through (#79)**: for `sector` and `country`, `lookThrough()` from `@bliss/shared/portfolio` spreads each `INDEX_ETF` / `SECTOR_ETF` value by its `SecurityMaster.etfComposition` weights; `1 − Σweights` goes to `Other`. No composition (or an empty country list, e.g. QQQ) → `Diversified`. Bond ETFs go to `Fixed Income` so they never inflate an equity sector. `industry` is never looked through. Weighted P/E and dividend yield are unchanged.
- **Cross-account dedup**: When the same ticker is held in multiple brokerage accounts, the API merges those rows by symbol before grouping — quantities and market values are summed. SecurityMaster data (sector, P/E, etc.) is per-symbol and is therefore identical across accounts. An `OVERRIDE` asset class wins the merge. This ensures each ticker appears exactly once in `holdings` regardless of how many accounts hold it.

### `GET /api/portfolio/items/{assetId}/asset-class`

- **Responsibility**: The current classification of one item, for the Manage Assets asset class modal (#81): `{ assetClass, assetClassSource, autoAssetClass }`. Same inputs as `PUT` (category, SecurityMaster type/name/composition, income terms issuer type); 404 outside the tenant.

### `PUT /api/portfolio/items/{assetId}/asset-class`

- **Responsibility**: Sets or clears (`assetClass: null`) `PortfolioItem.assetClassOverride` (#79). Validated against `OVERRIDE_ASSET_CLASSES` (every class except `COPY_TRADE`, which is automatic for Copy Trading holdings, #143); the item must belong to the tenant (404 otherwise). `applyToSymbol: true` updates every holding of the same symbol in the tenant (the web always sends it, since Equity Analysis merges them).
- **Response**: `{ assetClass, assetClassSource, autoAssetClass, updatedCount }`.
- **No background job**: Equity Analysis classifies on read. A portfolio rebuild that re-keys the item carries the override to the replacement (`income-terms-preserver.js`).

---

## 6.8. Ticker Resolution

### `GET /api/ticker/search?q={query}&type={type}`
- **Responsibility**: Proxies ticker search to the backend service. All searches route to Twelve Data; `type=crypto` filters and deduplicates for digital currency symbols.
- **Auth**: JWT (cookie-based)
- **Response**: `{ results: [{ symbol, name, exchange, country, currency, type, mic_code }] }`

### Ticker Resolution Flow

1. User types in ticker input → frontend calls `GET /api/ticker/search?q={query}` (debounced 300ms)
2. Finance-API proxies to backend `GET /api/ticker/search?q={query}` (API key auth)
3. User selects from autocomplete → frontend stores `ticker`, `isin`, `exchange`, `assetCurrency`
4. Fields propagated through Transaction → PortfolioItem on upsert

### Ticker Validation

Multi-layer `/[a-zA-Z]/` regex validation — tickers must contain at least one letter.

**Validation points**:

| Layer | File |
|-------|------|
| Row override | `pages/api/imports/[id]/rows/[rowId].js` |
| Import commit | `pages/api/imports/[id].js` |
| Plaid promote | `pages/api/plaid/transactions/[id].js` |
| Transaction API | `pages/api/transactions/index.js` |

### Currency Mismatch Validation

Three-layer validation prevents asset currency from differing from account currency:
1. **Form-level blocking** (`transaction-form.tsx`): Error message prevents submission
2. **Drawer warning** (`deep-dive-drawer.tsx`): Non-blocking banner
3. **API defensive conversion** (`portfolio/items.js`): Server-side handling

---

## 6.9. Portfolio Currency

### Settings API

`GET /api/tenants/settings` returns `portfolioCurrency` (default `'USD'`).
`PUT /api/tenants/settings` accepts `portfolioCurrency` — validated against tenant's `TenantCurrency` list.

### On-the-fly Conversion (`utils/currencyConversion.js`)

Portfolio values are stored in USD. Conversion happens at query time:

**`convertCurrency(amount, fromCurrency, toCurrency, date?)`** — Returns `Decimal` or `null`. Queries `CurrencyRate` table for direct rate, then inverse. Forward-fill: searches up to 7 days before the target date. Same-currency returns amount as-is.

**`batchFetchRates(fromCurrency, toCurrency, dateStrings)`** — Returns `Map<string, Decimal>` (date → rate). Efficient bulk lookup for the history endpoint. Same-currency returns `Decimal(1)` for all dates.

---

## 6.10. Schema: Multi-Market Fields

| Table | Field | Type | Purpose |
|-------|-------|------|---------|
| `Tenant` | `portfolioCurrency` | String (default `'USD'`) | Display currency for portfolio views |
| `Transaction` | `isin` | String? | System-resolved ISIN |
| `Transaction` | `exchange` | String? | ISO-10383 MIC code |
| `Transaction` | `assetCurrency` | String? | Asset's trading currency |
| `PortfolioItem` | `accountId` | Int? | FK to the brokerage account; set for all transaction-derived items |
| `PortfolioItem` | `hasLotMismatch` | Boolean | `true` when FIFO lot processing produces a negative quantity (sell with no matching buy in this account). Surfaced as a data-quality warning. |
| `PortfolioItem` | `isin` | String? | Propagated from first transaction |
| `PortfolioItem` | `exchange` | String? | Propagated from first transaction |
| `PortfolioItem` | `assetCurrency` | String? | Propagated from first transaction |

---

## 6.11. Default Categories

| Code | Name | Group | Type | ProcessingHint |
|------|------|-------|------|---------------|
| `FUNDS` | Funds | Funds | Investments | `API_FUND` (changed from `MANUAL`) |
| `ETFS` | ETFs | Equities | Investments | `API_FUND` |
| `COMMODITIES` | Commodities | Commodities | Investments | `API_STOCK` |

The `Funds` hint change from `MANUAL` to `API_FUND` enables automatic pricing via Twelve Data. The `API_FUND` strategy has a graceful manual fallback for funds without resolvable tickers.

---

## 6.12. Investment Enrichment Flow

### INVESTMENT_HINTS Constants

`API_FUND` is included in investment detection sets across:
- `plaidProcessorWorker.js` (backend) — flags transactions as `requiresEnrichment: true`
- `pages/api/plaid/transactions/[id].js` (promote endpoint) — validates investment metadata
- `deep-dive-drawer.tsx` (frontend) — shows enrichment form

### Crypto Asset Currency

For crypto categories (`processingHint === 'API_CRYPTO'`), `assetCurrency` is set from the **account/transaction currency** (not the search result). This ensures:
- Ticker search returns base symbols (e.g., `BTC`) without currency
- Price pair is constructed at fetch time using account currency (e.g., `BTC/EUR`)
- No currency mismatch between asset and account

---

## 6.13. Portfolio API Tests

| Suite | File | Tests | Coverage |
|-------|------|-------|----------|
| Unit | `tenant-settings.test.ts` | 8 | GET/PUT portfolioCurrency, validation, RBAC |
| Unit | `currencyConversion.test.ts` | 7 | Direct/inverse rates, forward-fill, batch |
| Integration | `ticker-search.test.ts` | 6 | Proxy auth, validation, response |

---

## 6.14. Manage Assets List (#81)

### `GET /api/portfolio/assets`

- **Handler**: `pages/api/portfolio/assets.js` → `listAssets()` in `services/manageAssets.service.js`.
- **Responsibility**: A lightweight, paginated list of **every** portfolio item (category type `Investments`, `Asset` or `Debt`) for the Manage Assets page, with the flags the page needs. **No live pricing and no manual-value history** — values are the stored `currentValue` / `currentValueInUSD`; the only manual-value read is one `manualAssetValue.groupBy({ by: ['assetId'], _max: { date } })` over the page's `MANUAL` items.
- **Query parameters** (all optional; invalid values → `400`):

| Param | Meaning |
|-------|---------|
| `type` | A `processingHint` when it is upper snake case (`API_STOCK`, `MANUAL`, …), otherwise a `Category.group` (`Stocks`, `Real Estate`, …). SQL filter. |
| `accountId` | Integer. SQL filter. |
| `assetClass` | One of the 13 `ASSET_CLASSES` (#79; `COPY_TRADE` added by #143). In-memory filter after classification. |
| `search` | Case-insensitive substring of the symbol or `SecurityMaster.name`. In memory. |
| `status` | Action statuses `stale` \| `debtTermsMissing` \| `incomeMissing` \| `lotMismatch`, or informational `dividendOverride` \| `assetClassOverridden`. In memory. |
| `sort` | `attention` (default): most urgent first, then `(category.group, symbol, id)`. `name`: `(category.group, symbol, id)` only. |
| `includeClosed` | `true` to include items with quantity 0. By default they are hidden, except debts. |
| `id` | One item (deep links). Skips the closed filter and facets. |
| `cursor` | Opaque; base64 of an offset into the sorted list. |
| `limit` | Default 50, capped at 100; `< 1` or non-numeric → 400. |

- **Algorithm (two-stage)**: (1) one narrow `portfolioItem.findMany` (list fields + `incomeTerms { id, incomeType, issuerType, dividendPerUnit, isDistributing, yieldPct }` + `debtTerms { id }` + category + account name) with the SQL filters, one `securityMaster.findMany` for those symbols, `incomeTerms.count` of detached terms, and (first page only) a facet query over the unfiltered list; (2) classify every row with `classifyAssetClass` / `classifyIncomeAsset` / `resolveIncomeSource` from `@bliss/shared/portfolio`, apply `assetClass` and `search`, look up the last manual value date of every `MANUAL` row in that set (one `manualAssetValue.groupBy` `_max(date)` query), count statuses, apply `status`, sort (`attention` or `name`), slice the page, then convert only the page to the portfolio currency via `createFxResolver`. Deterministic sort + offset cursor → no duplicates or gaps across pages. If a tenant ever holds thousands of items, store the class in a column and move to keyset pagination.
- **Row fields**: `id, symbol, displayName (SecurityMaster name or symbol), categoryName, categoryType, group, processingHint, accountId, accountName, currency, quantity, currentValue, currentValueInDisplay, lastManualValueDate, assetClass, assetClassSource (AUTO|OVERRIDE), incomeAssetClass (the income terms form — `STOCK|ETF|FUND|BOND|REAL_ESTATE|CASH|OTHER` from `classifyIncomeAsset`, a separate vocabulary from `assetClass`; null = can't hold income terms), hasLotMismatch, hasIncomeTerms, hasDividendOverride, hasDebtTerms, debtTermsMissing, isPriceStale, needsAttention, incomeDataStatus`.
  - `debtTermsMissing`: an `AMORTIZING_LOAN` debt with no `DebtTerms` (the amortizing-loan processor needs them; simple liabilities such as credit cards don't use terms).
  - `needsAttention`: any action status is true. **Urgency rank** for `sort=attention` (`urgencyRank()`): 0 price critical (no value, or 90+ days) · 1 price warning (60+) · 2 price stale (30+) · 3 debt terms missing · 4 income terms missing · 5 lot mismatch · 6 nothing to do.
  - `isPriceStale`: `MANUAL`, quantity > 0 and no manual value in more than `MANUAL_PRICE_STALE_DAYS` (30) days, or none at all. Thresholds live in `@bliss/shared/portfolio` (`MANUAL_PRICE_STALE_DAYS / _WARNING_DAYS / _CRITICAL_DAYS` = 30 / 60 / 90).
  - `incomeDataStatus`: `NOT_APPLICABLE` when the item can't hold income terms; otherwise the projection's own source (`resolveIncomeSource()`): `AUTO` (trusted SecurityMaster dividends), `OVERRIDE` (stock/ETF dividend override), `MANUAL` (any other terms), `MISSING` (stock/ETF/fund/bond/real estate with quantity > 0 and nothing to project from), or `NONE` (cash/other without terms, or a closed position).
- **Response**: `{ portfolioCurrency, items, nextCursor (null on the last page), totals: { count, attention }, statusCounts, detachedTermsCount, facets? }`. `statusCounts` has one count per status over the current filters **ignoring the `status` filter**, so the page's summary cards keep their numbers while one is selected; `totals.attention` counts rows with `needsAttention` on the same basis — `facets: { groups: [{ group, count }], accounts: [{ id, name }] }` on the first page only.
- **Tenant isolation**: every query is scoped by `req.user.tenantId`.
- **Tests**: `__tests__/unit/api/portfolio-assets.test.ts` (filters alone and combined, search, urgency sort and `sort=name`, `statusCounts`, `debtTermsMissing`, stable pagination, no history in the payload, `lastManualValueDate` / `isPriceStale`, asset class and its filter, `detachedTermsCount`, tenant scoping, limit bounds).
