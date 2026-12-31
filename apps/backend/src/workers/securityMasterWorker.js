const Sentry = require('@sentry/node');
const { Worker } = require('bullmq');
const logger = require('../utils/logger');
const { getRedisConnection } = require('../utils/redis');
const { SECURITY_MASTER_QUEUE_NAME, getSecurityMasterQueue } = require('../queues/securityMasterQueue');
const prisma = require('../../prisma/prisma.js');
const securityMasterService = require('../services/securityMasterService');
const { reportWorkerFailure } = require('../utils/workerFailureReporter');
const { trackWorker } = require('../utils/activityTracker');
const { maybeReleaseRebuildLock } = require('../utils/rebuildLock');
const { withTwelveDataPriority } = require('../utils/twelveDataContext');
const { PRIORITIES } = require('../config/twelveDataCredits');
const {
    getSymbolProfile,
    getEarnings,
    getDividends,
    getLatestPrice,
    getEtfComposition,
} = require('../services/twelveDataService');
const { describeError, safeSymbol } = require('@bliss/shared/log-safety');

const PROFILE_STALE_DAYS = 7;
/** ETF composition (#79) is refreshed on the same weekly cadence as the profile. */
const COMPOSITION_STALE_DAYS = 7;

/**
 * Pacing: every Twelve Data call draws from the shared credit budget (#150,
 * `utils/twelveDataBudget.js`) at FUNDAMENTALS priority (BACKGROUND for the
 * admin bulk refresh), so this worker never sleeps on its own. Per symbol:
 * profile 10 (weekly) + quote 1 + earnings 20 (stocks only) + dividends 20,
 * plus the weekly ETF composition. Calls stay SEQUENTIAL (no Promise.all) so one
 * job can't fill the window between higher-priority waiters' heartbeats.
 */
/**
 * Twelve Data expects ISO-10383 MIC codes (e.g. XNYS, BVMF, XNAS).
 * Display names like "NYSE", "NASDAQ", "BOVESPA" are NOT valid mic_code values
 * and will cause API calls to fail with "symbol is missing or invalid".
 *
 * Known display names that should NOT be passed as mic_code:
 */
const DISPLAY_NAME_EXCHANGES = new Set([
    'NYSE', 'NASDAQ', 'BOVESPA', 'AMEX', 'OTC', 'LSE', 'TSE', 'SSE', 'HKSE',
    'NSE', 'BSE', 'KRX', 'JPX', 'ASX', 'TSX', 'SIX', 'MOEX', 'SGX',
]);

/**
 * Check if a value looks like a valid MIC code vs a display name.
 * MIC codes are 4-char alphanumeric (e.g. XNYS, BVMF).
 * We reject known display names and anything longer than 4 chars.
 */
function isLikelyMicCode(exchange) {
    if (!exchange) return false;
    if (DISPLAY_NAME_EXCHANGES.has(exchange.toUpperCase())) return false;
    // MIC codes are exactly 4 alphanumeric characters
    return /^[A-Z0-9]{4}$/.test(exchange);
}

/**
 * Fetch and store an ETF's composition when it is missing or older than
 * COMPOSITION_STALE_DAYS. Returns true when a new composition was stored.
 * @param {string} symbol
 * @param {Object|null|undefined} existing Stored SecurityMaster row (undefined = not read yet)
 * @param {Object} micOpts
 */
async function refreshEtfComposition(symbol, existing, micOpts) {
    try {
        if (existing === undefined) existing = await securityMasterService.getBySymbol(symbol);
        const last = existing?.lastCompositionUpdate ? new Date(existing.lastCompositionUpdate).getTime() : 0;
        if (last && (Date.now() - last) <= COMPOSITION_STALE_DAYS * 86400000) return false;

        const composition = await getEtfComposition(symbol, micOpts);
        if (composition?.unavailable) {
            // Refused outright (e.g. endpoint not on the Twelve Data plan): wait
            // the usual 7 days instead of asking again every night.
            await securityMasterService.markEtfCompositionAttempt(symbol);
            logger.warn(`[SecurityMaster] ETF composition unavailable for ${safeSymbol(symbol)} (HTTP ${composition.status}) — retrying in ${COMPOSITION_STALE_DAYS} days`);
            return false;
        }
        if (!composition) {
            logger.warn(`[SecurityMaster] No ETF composition for ${safeSymbol(symbol)} — keeping the previous value`);
            return false;
        }
        await securityMasterService.upsertEtfComposition(symbol, composition);
        logger.info(`[SecurityMaster] Stored ETF composition for ${safeSymbol(symbol)}`, { creditsUsed: composition.creditsUsed ?? null });
        return true;
    } catch (error) {
        logger.error(`[SecurityMaster] Error refreshing ETF composition for ${safeSymbol(symbol)}`, { error: describeError(error) });
        return false;
    }
}

/**
 * Refresh fundamentals (and optionally profile) for a single symbol.
 * All API calls run SEQUENTIALLY (see the pacing note above).
 * @param {string} symbol Ticker symbol
 * @param {Object} [options]
 * @param {boolean} [options.forceProfile] Force profile refresh even if fresh
 * @param {string|null} [options.exchange] MIC code for exchange disambiguation
 * Returns an object describing what was refreshed.
 */
async function refreshSymbol(symbol, { forceProfile = false, exchange = null } = {}) {
    const result = { symbol, fundamentals: false, profile: false, error: null };
    // Only pass exchange as mic_code if it looks like a valid MIC code
    const validMic = isLikelyMicCode(exchange) ? exchange : null;
    if (exchange && !validMic) {
        logger.warn(`[SecurityMaster] Skipping invalid mic_code "${exchange}" for ${safeSymbol(symbol)} — looks like a display name`);
    }
    const micOpts = validMic ? { micCode: validMic } : {};

    // Check if profile needs refreshing
    let needsProfile = forceProfile;
    // Asset type decides whether /earnings is called (ETFs skip it). Taken from
    // the stored row, then overridden by a fresh profile below.
    let assetType = null;
    // Stored row (undefined = not read yet). Also used for composition staleness.
    let existing;
    if (!forceProfile) {
        try {
            existing = await securityMasterService.getBySymbol(symbol);
            assetType = existing?.assetType || null;
            if (!existing || !existing.lastProfileUpdate ||
                (Date.now() - existing.lastProfileUpdate.getTime()) > PROFILE_STALE_DAYS * 86400000) {
                needsProfile = true;
            }
        } catch (error) {
            // If we can't even read the existing row, skip the profile refresh
            // but still try fundamentals. Record the error so the caller sees it.
            result.profileError = String(describeError(error));
            logger.error(`[SecurityMaster] Error checking profile staleness for ${safeSymbol(symbol)}`, { error: describeError(error) });
        }
    }

    // Profile refresh (if stale or forced) — 10 credits
    // Wrapped in its own try/catch so a profile failure (e.g. transient P6004
    // timeout on the upsert) does not prevent the fundamentals refresh, which
    // is the more valuable data for downstream pricing.
    if (needsProfile) {
        try {
            const profile = await getSymbolProfile(symbol, micOpts);
            if (profile) {
                if (profile.type) assetType = profile.type;
                // Pass the known MIC code so upsertFromProfile won't downgrade
                // a good MIC code to a display name when /profile lacks mic_code.
                if (exchange && !profile.micCode) {
                    profile.knownMicCode = exchange;
                }
                await securityMasterService.upsertFromProfile(symbol, profile);
                result.profile = true;

                // Self-heal: propagate correct MIC code to portfolio items that
                // may have been created with the display name (e.g. "Bovespa"
                // instead of "BVMF").
                const correctExchange = profile.micCode || exchange || null;
                if (correctExchange && correctExchange !== exchange) {
                    const { count } = await prisma.portfolioItem.updateMany({
                        where: { symbol, exchange: { not: correctExchange } },
                        data: { exchange: correctExchange },
                    });
                    if (count > 0) {
                        logger.info(`[SecurityMaster] Self-healed exchange for ${count} portfolio item(s): ${safeSymbol(symbol)} → ${correctExchange}`);
                    }
                }
            }
        } catch (error) {
            result.profileError = String(describeError(error));
            logger.error(`[SecurityMaster] Error refreshing profile for ${safeSymbol(symbol)}`, { error: describeError(error) });
            Sentry.withScope((scope) => {
                scope.setTag('worker', 'securityMaster');
                scope.setTag('phase', 'profile');
                scope.setExtra('symbol', symbol);
                Sentry.captureException(error);
            });
        }
    }

    if (forceProfile && !result.profile) {
        // Forced profile failed — fall back to the stored type so an ETF still
        // skips /earnings.
        try {
            existing = await securityMasterService.getBySymbol(symbol);
            assetType = existing?.assetType || null;
        } catch {
            // Non-fatal: earnings will be fetched as for a stock.
        }
    }
    const isEtf = securityMasterService.isEtfAssetType(assetType);
    result.isEtf = isEtf;

    try {
        // All fundamentals calls run SEQUENTIALLY to avoid blowing
        // through independent throttle queues simultaneously.

        // Quote — 1 credit
        const quote = await getLatestPrice(symbol, { extended: true, ...micOpts });

        // Earnings — 20 credits. Skipped for ETFs: Twelve Data returns EPS-like
        // numbers for funds that would give an ETF a meaningless P/E. With
        // `earnings: null`, upsertFundamentals leaves earningsTrusted = false.
        const earnings = isEtf ? null : await getEarnings(symbol, micOpts);

        // Dividends — 20 credits
        const dividends = await getDividends(symbol, micOpts);

        await securityMasterService.upsertFundamentals(symbol, { earnings, dividends, quote, isEtf });
        result.fundamentals = true;
    } catch (error) {
        result.fundamentalsError = String(describeError(error));
        logger.error(`[SecurityMaster] Error refreshing fundamentals for ${safeSymbol(symbol)}`, { error: describeError(error) });
        Sentry.withScope((scope) => {
            scope.setTag('worker', 'securityMaster');
            scope.setTag('phase', 'fundamentals');
            scope.setExtra('symbol', symbol);
            Sentry.captureException(error);
        });
    }

    // ETF composition (#79) — weekly, ~1 credit. Isolated: a failure keeps the
    // previous composition and never fails the symbol.
    if (isEtf) {
        result.composition = await refreshEtfComposition(symbol, existing, micOpts);
    }

    // Preserve the legacy `error` field for callers that still use it.
    // Combines both phase errors into a single message.
    if (result.profileError || result.fundamentalsError) {
        result.error = [result.profileError, result.fundamentalsError].filter(Boolean).join(' | ');
    }

    return result;
}

/**
 * Processes SecurityMaster refresh jobs.
 *
 * Two job types:
 * - refresh-all-fundamentals: All active stock symbols (daily cron at 3 AM UTC)
 * - refresh-single-symbol: One symbol on demand
 */
const processSecurityMasterJob = async (job) => {
    const { name, data } = job;
    const startTime = Date.now();

    logger.info(`Starting SecurityMaster job: ${name}`, { jobId: job.id, tenantId: data?.tenantId, fields: Object.keys(data || {}) });

    try {
        switch (name) {
            case 'refresh-single-symbol': {
                const { symbol, exchange } = data;
                if (!symbol) throw new Error('symbol is required');

                const result = await refreshSymbol(symbol, { forceProfile: true, exchange: exchange || null });
                const duration = Date.now() - startTime;

                logger.info(`[SecurityMaster] Single-symbol refresh complete: ${safeSymbol(symbol)}`, {
                    jobId: job.id, profile: result.profile, fundamentals: result.fundamentals, failed: Boolean(result.error), duration: `${duration}ms`,
                });
                return { success: !result.error, ...result, duration };
            }

            case 'refresh-tenant-securities': {
                // Tenant-scoped refresh (#77): new holdings (PORTFOLIO_CHANGES_PROCESSED),
                // the full-rebuild step, and Maintenance "Refresh my securities data".
                const { tenantId, force = false } = data;
                if (!tenantId) throw new Error('tenantId is required');

                const holdings = await securityMasterService.getTenantSecuritySymbols(tenantId, { force: force === true });
                logger.info(`[SecurityMaster] Tenant refresh: ${holdings.length} symbol(s) to refresh`, { tenantId, force });

                let refreshed = 0;
                let errors = 0;
                for (let i = 0; i < holdings.length; i++) {
                    const { symbol, exchange } = holdings[i];
                    const result = await refreshSymbol(symbol, { exchange });
                    if (result.fundamentals) refreshed++;
                    if (result.error) errors++;
                    await job.updateProgress(Math.round(((i + 1) / holdings.length) * 100));
                }

                const duration = Date.now() - startTime;
                logger.info('[SecurityMaster] Tenant refresh complete', {
                    jobId: job.id, tenantId, totalSymbols: holdings.length, refreshed, errors, duration: `${duration}ms`,
                });
                return { success: true, tenantId, totalSymbols: holdings.length, refreshed, errors, duration };
            }

            case 'refresh-all-fundamentals': {
                const holdings = await securityMasterService.getAllActiveSecuritySymbols();
                logger.info(`[SecurityMaster] Found ${holdings.length} active stock/ETF symbols to refresh`);

                let refreshed = 0;
                let profilesRefreshed = 0;
                let errors = 0;
                let profileErrors = 0;
                let fundamentalsErrors = 0;

                for (let i = 0; i < holdings.length; i++) {
                    const { symbol, exchange } = holdings[i];
                    const result = await refreshSymbol(symbol, { exchange });

                    if (result.fundamentals) refreshed++;
                    if (result.profile) profilesRefreshed++;
                    if (result.error) errors++;
                    if (result.profileError) profileErrors++;
                    if (result.fundamentalsError) fundamentalsErrors++;

                    logger.info(`[SecurityMaster] Refreshed ${i + 1}/${holdings.length}: ${safeSymbol(symbol)}`, {
                        exchange: exchange || undefined,
                        fundamentals: result.fundamentals,
                        profile: result.profile,
                        profileFailed: Boolean(result.profileError),
                        fundamentalsFailed: Boolean(result.fundamentalsError),
                    });

                    // Progress update for monitoring
                    await job.updateProgress(Math.round(((i + 1) / holdings.length) * 100));
                }

                const duration = Date.now() - startTime;
                logger.info('[SecurityMaster] Nightly refresh complete:', {
                    jobId: job.id,
                    totalSymbols: holdings.length,
                    refreshed,
                    profilesRefreshed,
                    errors,
                    profileErrors,
                    fundamentalsErrors,
                    duration: `${duration}ms`,
                });
                return { success: true, totalSymbols: holdings.length, refreshed, profilesRefreshed, errors, profileErrors, fundamentalsErrors, duration };
            }

            case 'refresh-lookthrough-watchlist': {
                // eToro copy look-through (#143, R20): symbols held only inside
                // copies, missing or stale. Weekly (Sun 02:00 UTC) and after an
                // eToro sync that found symbols with no data. BACKGROUND priority
                // in the shared Twelve Data budget (#150): no pacing of its own.
                const holdings = await securityMasterService.getLookThroughWatchlistSymbols();
                logger.info(`[SecurityMaster] Look-through watchlist: ${holdings.length} symbol(s) to refresh`, {
                    reason: data?.reason || 'scheduled',
                });

                let refreshed = 0;
                let errors = 0;
                for (let i = 0; i < holdings.length; i++) {
                    const { symbol, exchange } = holdings[i];
                    const result = await refreshSymbol(symbol, { exchange });
                    if (result.fundamentals) refreshed++;
                    if (result.error) errors++;
                    await job.updateProgress(Math.round(((i + 1) / holdings.length) * 100));
                }

                const duration = Date.now() - startTime;
                logger.info('[SecurityMaster] Look-through watchlist refresh complete', {
                    jobId: job.id, totalSymbols: holdings.length, refreshed, errors, duration: `${duration}ms`,
                });
                return { success: true, totalSymbols: holdings.length, refreshed, errors, duration };
            }

            case 'refresh-all-from-table': {
                // Refresh all symbols in the SecurityMaster table (not just active portfolio items).
                // Useful for fixing stale data, correcting exchange MIC codes, etc.
                const allSymbols = await securityMasterService.getAllSecurityMasterSymbols();
                logger.info(`[SecurityMaster] Found ${allSymbols.length} symbols in SecurityMaster table to refresh`);

                let refreshed = 0;
                let profilesRefreshed = 0;
                let errors = 0;

                for (let i = 0; i < allSymbols.length; i++) {
                    const { symbol, exchange } = allSymbols[i];
                    const result = await refreshSymbol(symbol, { forceProfile: true, exchange });

                    if (result.fundamentals) refreshed++;
                    if (result.profile) profilesRefreshed++;
                    if (result.error) errors++;

                    logger.info(`[SecurityMaster] Table refresh ${i + 1}/${allSymbols.length}: ${safeSymbol(symbol)}`, {
                        exchange: exchange || undefined,
                        fundamentals: result.fundamentals,
                        profile: result.profile,
                        failed: Boolean(result.error),
                    });

                    await job.updateProgress(Math.round(((i + 1) / allSymbols.length) * 100));
                }

                const duration = Date.now() - startTime;
                logger.info('[SecurityMaster] Table refresh complete:', {
                    jobId: job.id,
                    totalSymbols: allSymbols.length,
                    refreshed,
                    profilesRefreshed,
                    errors,
                    duration: `${duration}ms`,
                });
                return { success: true, totalSymbols: allSymbols.length, refreshed, profilesRefreshed, errors, duration };
            }

            default:
                throw new Error(`Unknown SecurityMaster job name: ${name}`);
        }
    } catch (error) {
        logger.error('Error processing SecurityMaster job:', {
            jobId: job.id,
            name,
            error: describeError(error),
            duration: `${Date.now() - startTime}ms`,
        });
        throw error;
    }
};

/**
 * Twelve Data priority (#150): the admin bulk refresh and the eToro
 * look-through watchlist (#143) only use credits nothing else needs.
 */
const BACKGROUND_JOBS = new Set(['refresh-all-from-table', 'refresh-lookthrough-watchlist']);
const securityMasterPriority = (job) => (BACKGROUND_JOBS.has(job?.name)
    ? PRIORITIES.BACKGROUND
    : PRIORITIES.FUNDAMENTALS);

const startSecurityMasterWorker = () => {
    logger.info('Starting SecurityMaster Worker...');

    const worker = new Worker(SECURITY_MASTER_QUEUE_NAME, withTwelveDataPriority(securityMasterPriority, processSecurityMasterJob), {
        connection: getRedisConnection(),
        concurrency: 1,
        lockDuration: 1800000, // 30 minutes — large portfolios with rate limiting
    });

    // Register the daily repeatable job (3 AM UTC — before insights at 6 AM)
    getSecurityMasterQueue().add(
        'refresh-all-fundamentals',
        {},
        {
            repeat: { pattern: '0 3 * * *' },
            jobId: 'daily-security-master-refresh',
        }
    );

    // eToro copy look-through watchlist (#143): weekly, Sunday 2 AM UTC, so it
    // runs ahead of the 3 AM nightly refresh.
    getSecurityMasterQueue().add(
        'refresh-lookthrough-watchlist',
        {},
        {
            repeat: { pattern: '0 2 * * 0' },
            jobId: 'weekly-lookthrough-watchlist',
        }
    );

    worker.on('completed', async (job) => {
        logger.info('SecurityMaster job completed:', {
            jobId: job.id,
            name: job.name,
            success: job.returnvalue?.success ?? null,
        });
        // `refresh-tenant-securities` is the terminal job of the Maintenance
        // `security-data` rebuild scope. See `utils/rebuildLock.js`.
        await maybeReleaseRebuildLock(job);
    });

    worker.on('failed', (job, error) => {
        reportWorkerFailure({
            workerName: 'securityMaster',
            job,
            error,
            extra: { stack: error?.stack },
        });
    });

    // Processing status (#100): running / progress / completed / final failure.
    trackWorker(worker, SECURITY_MASTER_QUEUE_NAME);

    return worker;
};

module.exports = { startSecurityMasterWorker, processSecurityMasterJob, refreshSymbol, securityMasterPriority, COMPOSITION_STALE_DAYS };
