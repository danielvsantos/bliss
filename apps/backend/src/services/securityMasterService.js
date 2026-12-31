const prisma = require('../../prisma/prisma.js');
const logger = require('../utils/logger');
const { Decimal } = require('@prisma/client/runtime/library');
const { normalizeEtfComposition } = require('@bliss/shared/portfolio');
const { US_MICS } = require('@bliss/shared/etoro');
const { describeError, safeSymbol } = require('@bliss/shared/log-safety');

/**
 * SecurityMaster service — CRUD operations and fundamental data computation.
 *
 * The SecurityMaster table stores global (non-tenant) stock fundamental data
 * sourced from Twelve Data Profile, Earnings, Dividends, and Quote APIs.
 *
 * P/E ratio and dividend yield are COMPUTED from raw earnings/dividend history
 * plus the current price, since the /statistics endpoint is not available on
 * our Twelve Data plan.
 */

/**
 * Fetch a single SecurityMaster record by symbol.
 * @param {string} symbol
 * @returns {Promise<Object|null>}
 */
async function getBySymbol(symbol) {
    return prisma.securityMaster.findUnique({ where: { symbol } });
}

/**
 * Fetch multiple SecurityMaster records by symbol array.
 * @param {string[]} symbols
 * @returns {Promise<Object[]>}
 */
async function getBySymbols(symbols) {
    if (!symbols.length) return [];
    return prisma.securityMaster.findMany({
        where: { symbol: { in: symbols } },
    });
}

/**
 * Upsert SecurityMaster from Twelve Data /profile response.
 * Only updates profile-related fields and lastProfileUpdate.
 * @param {string} symbol
 * @param {Object} profileData — Fields from twelveDataService.getSymbolProfile()
 */
async function upsertFromProfile(symbol, profileData) {
    // Resolve exchange: prefer knownMicCode (from searchSymbol disambiguation —
    // this is the authoritative source for which exchange was picked), then
    // mic_code from profile, then display name as last resort.
    let exchange = profileData.knownMicCode || profileData.micCode || null;
    if (!exchange) {
        // Profile returned only a display name — check if we already have a
        // MIC code stored from a previous searchSymbol/import resolution.
        const existing = await prisma.securityMaster.findUnique({
            where: { symbol },
            select: { exchange: true },
        });
        exchange = existing?.exchange || profileData.exchange || null;
    }

    // ETFs: Twelve Data's profile sector/industry/country are empty for US ETFs
    // and misleading for UCITS ones (VWCE came back as "Basic Materials /
    // Netherlands"). Never store them — consumers show "Diversified" instead.
    const isEtf = isEtfAssetType(profileData.type);
    const data = {
        name: profileData.name || null,
        sector: isEtf ? null : (profileData.sector || null),
        industry: isEtf ? null : (profileData.industry || null),
        country: isEtf ? null : (profileData.country || null),
        exchange,
        currency: profileData.currency || null,
        isin: profileData.isin || null,
        description: profileData.description || null,
        logoUrl: profileData.logoUrl || null,
        assetType: profileData.type || null,
        ceo: profileData.ceo || null,
        employees: profileData.employees || null,
        website: profileData.website || null,
        lastProfileUpdate: new Date(),
    };

    // NOTE: Intentionally NOT catching errors here. A previous version swallowed
    // them with `logger.error(...)` which caused silent failures: the worker's
    // `result.profile` flag was still set to true, the `errors` counter stayed
    // at zero, and stale SecurityMaster rows accumulated with no visibility.
    // The caller (securityMasterWorker) is responsible for isolating profile
    // failures so they don't block the fundamentals refresh.
    await prisma.securityMaster.upsert({
        where: { symbol },
        create: { symbol, ...data },
        update: data,
    });
    logger.info(`[SecurityMaster] Upserted profile for ${safeSymbol(symbol)} (exchange=${exchange})`);
}

/**
 * Store an ETF's composition (Equity Analysis #79). Weights are stored as
 * fractions (normalized by the shared module), `creditsUsed` is dropped.
 * @param {string} symbol
 * @param {{ sectors: Array, countries: Array, assetAllocation: Object }} composition
 */
async function upsertEtfComposition(symbol, composition) {
    const normalized = normalizeEtfComposition(composition) || { sectors: [], countries: [], assetAllocation: {} };
    const data = { etfComposition: normalized, lastCompositionUpdate: new Date() };
    await prisma.securityMaster.upsert({
        where: { symbol },
        create: { symbol, ...data },
        update: data,
    });
}

/**
 * Record a composition attempt that Twelve Data refused (#79): stamps
 * `lastCompositionUpdate` so the refresh waits the usual 7 days before asking
 * again, and leaves any stored `etfComposition` untouched.
 * @param {string} symbol
 */
async function markEtfCompositionAttempt(symbol) {
    await prisma.securityMaster.updateMany({
        where: { symbol },
        data: { lastCompositionUpdate: new Date() },
    });
}

/** Twelve Data /profile `type` for exchange-traded funds (confirmed by the #77 spike). */
const ETF_ASSET_TYPE = 'ETF';

function isEtfAssetType(type) {
    return typeof type === 'string' && type.trim().toUpperCase() === ETF_ASSET_TYPE;
}

// Trust-gate windows. Tuned for quarterly reporting:
//   - 4 quarters with a 30-day buffer before the next is expected ⇒ 450 days
//   - Most recent quarter no more than 6 months stale ⇒ 180 days
//   - Dividends: most recent ex-date no more than 6 months old ⇒ 180 days
const EARNINGS_TRUST_MAX_SPAN_DAYS = 450;
const EARNINGS_TRUST_MAX_AGE_DAYS = 180;
const DIVIDEND_TRUST_MAX_AGE_DAYS = 180;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Unit-consistency gates (#158). Twelve Data reports EPS in the issuer's
// reporting currency for some foreign issuers (Novo Nordisk ADR → DKK) and
// mixes currencies across quarters for others (Nu Holdings: three quarters
// in BRL, the latest in USD), while the quote is in the listing currency.
// Dividing a USD price by DKK/BRL EPS yields a wildly wrong P/E, so:
//   - a quarter more than 4× above/below the median of the trailing four
//     signals a unit change between rows (BRL/USD ≈ 5.5);
//   - a P/E below 3 is not a credible trailing multiple and in practice
//     means EPS in a weaker currency than the price.
const EARNINGS_TRUST_MAX_QUARTER_DISPERSION = 4;
const EARNINGS_TRUST_MIN_PE = 3;

/**
 * Decide whether earnings-derived fields can be trusted for downstream use
 * (insights LLM context, equity analysis page).
 *
 * Twelve Data's /earnings response is inconsistent across symbols: some
 * stocks are missing quarters, some return future-only, some report dates
 * in the exchange's local timezone (which can off-by-one a same-day refresh).
 * We need 4 quarters spanning a reasonable window AND a recent enough latest
 * report that combining trailing EPS with the current price is meaningful.
 * EPS must also be in the same currency as the price (see the unit-consistency
 * gates above): an explicit currency mismatch, quarters on different scales or
 * an implausibly low P/E all mark the earnings untrusted.
 */
function isEarningsTrustworthy(last4, peRatio, { earningsCurrency = null, quoteCurrency = null } = {}) {
    if (last4.length < 4) return false;
    if (peRatio == null) return false;

    if (earningsCurrency && quoteCurrency &&
        earningsCurrency.toUpperCase() !== quoteCurrency.toUpperCase()) {
        return false;
    }

    if (Number(peRatio) < EARNINGS_TRUST_MIN_PE) return false;

    const magnitudes = last4.map(e => Math.abs(e.epsActual)).sort((a, b) => a - b);
    const median = (magnitudes[1] + magnitudes[2]) / 2;
    if (median > 0 && magnitudes.some(m =>
        m > median * EARNINGS_TRUST_MAX_QUARTER_DISPERSION ||
        m < median / EARNINGS_TRUST_MAX_QUARTER_DISPERSION
    )) {
        return false;
    }

    const dates = last4.map(e => new Date(e.date).getTime()).sort((a, b) => b - a);
    const newestMs = dates[0];
    const oldestMs = dates[dates.length - 1];

    const spanDays = (newestMs - oldestMs) / MS_PER_DAY;
    if (spanDays > EARNINGS_TRUST_MAX_SPAN_DAYS) return false;

    const ageDays = (Date.now() - newestMs) / MS_PER_DAY;
    if (ageDays > EARNINGS_TRUST_MAX_AGE_DAYS) return false;

    return true;
}

/**
 * Decide whether dividend-derived fields can be trusted.
 *
 * Three valid states:
 *   1. Stock has never paid dividends (response array empty) — zero is the
 *      correct answer, mark trusted.
 *   2. Stock pays dividends and we have a recent ex-date (≤180 days) plus
 *      a current price for yield computation — mark trusted.
 *   3. Stock paid dividends historically but nothing in the last 180 days
 *      OR no current price — mark untrusted.
 */
function isDividendTrustworthy({ rawDividends, recentDividends, currentPrice }) {
    if (rawDividends.length === 0) return true;
    if (recentDividends.length === 0) return false;
    if (!currentPrice || currentPrice <= 0) return false;

    const newestMs = recentDividends
        .map(d => new Date(d.exDate).getTime())
        .filter(t => !Number.isNaN(t))
        .sort((a, b) => b - a)[0];
    if (newestMs == null) return false;

    const ageDays = (Date.now() - newestMs) / MS_PER_DAY;
    return ageDays <= DIVIDEND_TRUST_MAX_AGE_DAYS;
}

/**
 * Compute and upsert fundamental fields from earnings, dividends, and quote data.
 *
 * Computation logic:
 * - trailingEps: sum of last 4 quarters eps_actual (skipping nulls)
 * - peRatio: currentPrice / trailingEps (omitted from update if non-computable)
 * - annualizedDividend: sum of dividends with ex_date in last 12 months
 * - dividendYield: annualizedDividend / currentPrice (omitted if non-computable)
 * - latestEpsActual: most recent non-null eps_actual
 * - latestEpsSurprise: corresponding surprise_prc
 * - week52High/Low/averageVolume: from extended quote data
 * - earningsTrusted / dividendTrusted: see isEarningsTrustworthy / isDividendTrustworthy
 *
 * **Preservation rule:** when a field cannot be recomputed this run (e.g. the
 * earnings filter yields nothing), the field is OMITTED from the update payload
 * rather than being explicitly nulled. The previous value is preserved on the
 * row, but the trust flag is set to false so consumers hide it. A previous
 * version of this code unconditionally wrote `null` on the failure path, which
 * silently wiped good data when a refresh hit a transient API quirk.
 *
 * @param {string} symbol
 * @param {Object} params
 * @param {Object|null} params.earnings — From twelveDataService.getEarnings()
 * @param {Object|null} params.dividends — From twelveDataService.getDividends()
 * @param {Object|null} params.quote — From twelveDataService.getLatestPrice({ extended: true })
 */
async function upsertFundamentals(symbol, { earnings, dividends, quote, isEtf = false }) {
    const data = {
        lastFundamentalsUpdate: new Date(),
        earningsTrusted: false,
        dividendTrusted: false,
    };

    // --- Earnings-derived fields ---
    if (earnings && earnings.earnings && earnings.earnings.length > 0) {
        // Twelve Data returns dates in the stock's exchange timezone. Comparing
        // against UTC `today` can off-by-one a same-day report (a 4:30 PM ET
        // earnings call dated `today` fails a strict `<= todayStr` check when
        // this job runs at midnight UTC, eight hours earlier). The 24-hour
        // grace absorbs that skew without resolving per-stock timezones.
        const tomorrow = new Date();
        tomorrow.setDate(tomorrow.getDate() + 1);
        const tomorrowStr = tomorrow.toISOString().split('T')[0];

        const withActual = earnings.earnings
            .filter(e =>
                e.epsActual != null && Number.isFinite(e.epsActual) &&
                e.date && e.date <= tomorrowStr
            )
            // Defensive resort: caller is expected to sort newest-first, but
            // this slice underpins trailing-EPS so guarantee it locally.
            .sort((a, b) => new Date(b.date) - new Date(a.date));

        logger.info(`[SecurityMaster] ${safeSymbol(symbol)}: ${earnings.earnings.length} earnings records, ${withActual.length} with actual EPS (within 24h grace window)`);

        const last4 = withActual.slice(0, 4);
        if (last4.length > 0) {
            const trailingEps = last4.reduce((sum, e) => sum + e.epsActual, 0);
            data.trailingEps = new Decimal(trailingEps.toFixed(4));

            const currentPrice = quote ? quote.close : null;
            let peRatio = null;
            if (currentPrice && trailingEps > 0) {
                peRatio = new Decimal((currentPrice / trailingEps).toFixed(4));
                data.peRatio = peRatio;
            }
            // else: omit peRatio from update — preserve any previous value.
            // The trust flag below will be false so consumers ignore it.

            data.latestEpsActual = new Decimal(withActual[0].epsActual.toFixed(4));
            data.latestEpsSurprise = withActual[0].surprisePrc != null
                ? new Decimal(withActual[0].surprisePrc.toFixed(4))
                : null;

            data.earningsTrusted = isEarningsTrustworthy(last4, peRatio, {
                earningsCurrency: earnings.meta?.currency || null,
                quoteCurrency: quote?.currency || null,
            });
            if (!data.earningsTrusted && last4.length === 4 && peRatio != null) {
                logger.warn(`[SecurityMaster] ${safeSymbol(symbol)}: earnings marked untrusted`, {
                    epsActual: last4.map(e => e.epsActual),
                    peRatio: Number(peRatio),
                    earningsCurrency: earnings.meta?.currency || null,
                    quoteCurrency: quote?.currency || null,
                });
            }
        } else {
            logger.warn(`[SecurityMaster] ${safeSymbol(symbol)}: no past earnings with actual EPS — preserving previous values, marking earnings untrusted`);
        }
    } else {
        // ETFs never fetch /earnings (meaningless EPS for funds) — expected, not a warning.
        if (!isEtf) {
            logger.warn(`[SecurityMaster] ${safeSymbol(symbol)}: no earnings data available — preserving previous values, marking earnings untrusted`);
        }
    }

    // --- Dividend-derived fields ---
    if (dividends && dividends.dividends) {
        const rawDividends = dividends.dividends.filter(d => d.exDate && d.amount != null);
        const nowMs = Date.now();
        const oneYearAgoMs = nowMs - 365 * MS_PER_DAY;
        // Full history may include announced future ex-dates; exclude them
        // (24h grace for timezone skew) so they don't add an extra payment.
        const graceMs = nowMs + MS_PER_DAY;
        const recentDividends = rawDividends.filter(d => {
            const t = new Date(d.exDate).getTime();
            return t >= oneYearAgoMs && t <= graceMs;
        });

        const annualizedDividend = recentDividends.reduce((sum, d) => sum + d.amount, 0);

        // Store the filtered last-12-month list itself so the passive income
        // projection can replay it (#77). Newest first, plain JSON.
        data.recentDividends = recentDividends
            .map(d => ({ exDate: String(d.exDate).slice(0, 10), amount: d.amount }))
            .sort((a, b) => (a.exDate < b.exDate ? 1 : a.exDate > b.exDate ? -1 : 0));
        data.annualizedDividend = new Decimal(annualizedDividend.toFixed(4));

        const currentPrice = quote ? quote.close : null;
        if (annualizedDividend === 0) {
            data.dividendYield = new Decimal('0');
        } else if (currentPrice && currentPrice > 0) {
            data.dividendYield = new Decimal((annualizedDividend / currentPrice).toFixed(6));
        }
        // else: omit dividendYield — preserve previous value, mark untrusted.

        data.dividendTrusted = isDividendTrustworthy({ rawDividends, recentDividends, currentPrice });
    } else {
        logger.warn(`[SecurityMaster] ${safeSymbol(symbol)}: no dividend data available — preserving previous values, marking dividends untrusted`);
    }

    // --- Quote-derived fields ---
    if (quote) {
        if (quote.currency) data.currency = quote.currency;
        if (quote.week52High != null) data.week52High = new Decimal(quote.week52High.toFixed(4));
        if (quote.week52Low != null) data.week52Low = new Decimal(quote.week52Low.toFixed(4));
        if (quote.averageVolume != null) data.averageVolume = new Decimal(Math.round(quote.averageVolume).toString());
    }

    try {
        await prisma.securityMaster.upsert({
            where: { symbol },
            create: { symbol, ...data },
            update: data,
        });
        logger.info(`[SecurityMaster] Upserted fundamentals for ${safeSymbol(symbol)} (earningsTrusted=${data.earningsTrusted}, dividendTrusted=${data.dividendTrusted})`);
    } catch (error) {
        logger.error(`[SecurityMaster] Error upserting fundamentals for ${safeSymbol(symbol)}`, { error: describeError(error) });
    }
}

/**
 * Keep API_STOCK symbols, plus API_FUND symbols that SecurityMaster knows to be
 * ETFs or has no row for yet (the first profile fetch resolves the type).
 * Mutual funds (API_FUND with a non-ETF row) are skipped: Twelve Data has no
 * useful fundamentals for them.
 *
 * MANUAL-source items are always skipped: they were created without a ticker
 * (e.g. a private / unlisted fund), so their symbol is the TICKER-strategy
 * fallback "<category>:<description>" — not something Twelve Data can resolve.
 * Every refresh path (nightly, per-tenant, post-rebuild) goes through here.
 */
async function filterSecuritySymbols(allItems) {
    const items = allItems.filter(i => i.source !== 'MANUAL');
    const fundSymbols = [...new Set(items.filter(i => i.category?.processingHint === 'API_FUND').map(i => i.symbol))];
    const smRows = fundSymbols.length
        ? await prisma.securityMaster.findMany({
            where: { symbol: { in: fundSymbols } },
            select: { symbol: true, assetType: true },
        })
        : [];
    const fundType = new Map(smRows.map(r => [r.symbol, r.assetType]));

    const seen = new Set();
    const out = [];
    for (const i of items) {
        if (seen.has(i.symbol)) continue;
        const hint = i.category?.processingHint;
        if (hint === 'API_FUND') {
            const known = fundType.has(i.symbol);
            if (known && !isEtfAssetType(fundType.get(i.symbol))) continue;
        } else if (hint !== 'API_STOCK') {
            continue;
        }
        seen.add(i.symbol);
        out.push({ symbol: i.symbol, exchange: i.exchange || null });
    }
    return out;
}

const SECURITY_ITEM_SELECT = {
    symbol: true,
    exchange: true,
    source: true,
    category: { select: { processingHint: true } },
};

/**
 * Get all distinct stock and ETF symbols currently held across all tenants
 * (positive quantity). Stocks: processingHint API_STOCK. ETFs: API_FUND items
 * whose SecurityMaster assetType is ETF, or with no row yet.
 * Returns symbol + exchange (MIC code) so callers can disambiguate on Twelve Data.
 * @returns {Promise<Array<{symbol: string, exchange: string|null}>>}
 */
async function getAllActiveSecuritySymbols() {
    const items = await prisma.portfolioItem.findMany({
        where: {
            quantity: { gt: 0 },
            category: { processingHint: { in: ['API_STOCK', 'API_FUND'] } },
        },
        select: SECURITY_ITEM_SELECT,
        orderBy: { symbol: 'asc' },
    });
    return filterSecuritySymbols(items);
}

/**
 * Stock and ETF symbols held by ONE tenant (positive quantity), for the
 * tenant-scoped `refresh-tenant-securities` job.
 *
 * @param {string} tenantId
 * @param {Object} [options]
 * @param {boolean} [options.force=false]  false → only symbols with no SecurityMaster
 *        row or with lastFundamentalsUpdate older than `staleDays`; true → all.
 * @param {number} [options.staleDays=7]
 * @returns {Promise<Array<{symbol: string, exchange: string|null}>>}
 */
async function getTenantSecuritySymbols(tenantId, { force = false, staleDays = 7 } = {}) {
    if (!tenantId) throw new Error('tenantId is required');
    const items = await prisma.portfolioItem.findMany({
        where: {
            tenantId,
            quantity: { gt: 0 },
            category: { processingHint: { in: ['API_STOCK', 'API_FUND'] } },
        },
        select: SECURITY_ITEM_SELECT,
        orderBy: { symbol: 'asc' },
    });
    const symbols = await filterSecuritySymbols(items);
    if (force || symbols.length === 0) return symbols;

    const rows = await prisma.securityMaster.findMany({
        where: { symbol: { in: symbols.map(s => s.symbol) } },
        select: { symbol: true, lastFundamentalsUpdate: true },
    });
    const updated = new Map(rows.map(r => [r.symbol, r.lastFundamentalsUpdate]));
    const cutoff = Date.now() - staleDays * MS_PER_DAY;
    return symbols.filter(s => {
        const last = updated.get(s.symbol);
        return !last || new Date(last).getTime() < cutoff;
    });
}

/**
 * Get all symbols currently in the SecurityMaster table.
 * Used for full-table refresh (as opposed to portfolio-only refresh).
 * @returns {Promise<Array<{symbol: string, exchange: string|null}>>}
 */
async function getAllSecurityMasterSymbols() {
    const records = await prisma.securityMaster.findMany({
        select: { symbol: true, exchange: true },
        orderBy: { symbol: 'asc' },
    });
    return records.map(r => ({ symbol: r.symbol, exchange: r.exchange || null }));
}

/**
 * Mapped listings inside eToro copies (#143), across every tenant: the
 * stocks and ETFs of ACTIVE copies on connections that weren't removed.
 * Symbols only — no tenant id or value ever leaves this function, and the
 * result is public market data. Non-equity (crypto, commodities, …) and
 * unresolved instruments are skipped.
 *
 * @returns {Promise<Array<{symbol: string, exchange: string|null}>>} one entry per symbol
 */
async function getCopyHoldingSymbols() {
    const copies = await prisma.etoroCopy.findMany({
        where: { status: 'ACTIVE', connection: { status: { not: 'REMOVED' } } },
        select: { holdings: true },
    });
    const bySymbol = new Map();
    for (const copy of copies) {
        for (const h of Array.isArray(copy.holdings) ? copy.holdings : []) {
            if (!h || h.unresolved || h.nonEquity || typeof h.symbol !== 'string' || !h.symbol.trim()) continue;
            const symbol = h.symbol.trim().toUpperCase();
            // Prefer an entry with a venue (a US variant has none).
            if (!bySymbol.has(symbol) || (!bySymbol.get(symbol).exchange && h.exchange)) {
                bySymbol.set(symbol, { symbol, exchange: h.exchange || null });
            }
        }
    }
    return [...bySymbol.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

/**
 * The look-through watchlist (#143, R20): symbols held only inside eToro
 * copies, so the nightly refresh (which covers directly held symbols) never
 * fetches them. Limited to symbols with no SecurityMaster row or with
 * fundamentals older than `staleDays`.
 *
 * US listings go to Twelve Data without a MIC. eToro only knows the venue
 * (XNAS / XNYS / BATS), while Twelve Data files US stocks and ETFs under
 * segment MICs (XNGS, XNMS, XNCM, ARCX, …): `mic_code=XNAS` for AMZN returns
 * nothing at all. A bare US ticker resolves to the US listing. Other venues
 * keep their MIC, which tells e.g. Xetra's BMW from a US ticker BMW.
 *
 * @param {Object} [options]
 * @param {number} [options.staleDays=7]
 * @returns {Promise<Array<{symbol: string, exchange: string|null}>>}
 */
async function getLookThroughWatchlistSymbols({ staleDays = 7 } = {}) {
    const copySymbols = await getCopyHoldingSymbols();
    if (copySymbols.length === 0) return [];
    const held = new Set((await getAllActiveSecuritySymbols()).map(s => s.symbol.toUpperCase()));
    const candidates = copySymbols.filter(s => !held.has(s.symbol));
    if (candidates.length === 0) return [];

    const rows = await prisma.securityMaster.findMany({
        where: { symbol: { in: candidates.map(s => s.symbol) } },
        select: { symbol: true, lastFundamentalsUpdate: true },
    });
    const updated = new Map(rows.map(r => [r.symbol, r.lastFundamentalsUpdate]));
    const cutoff = Date.now() - staleDays * MS_PER_DAY;
    return candidates
        .filter(s => {
            const last = updated.get(s.symbol);
            return !last || new Date(last).getTime() < cutoff;
        })
        .map(s => ({ symbol: s.symbol, exchange: US_MICS.includes(s.exchange) ? null : s.exchange }));
}

module.exports = {
    getBySymbol,
    getBySymbols,
    upsertFromProfile,
    upsertFundamentals,
    upsertEtfComposition,
    markEtfCompositionAttempt,
    getAllActiveSecuritySymbols,
    getTenantSecuritySymbols,
    getAllSecurityMasterSymbols,
    getCopyHoldingSymbols,
    getLookThroughWatchlistSymbols,
    isEtfAssetType,
};
