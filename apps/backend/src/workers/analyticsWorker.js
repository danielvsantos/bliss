const { Worker } = require('bullmq');
const { Decimal } = require('@prisma/client/runtime/library');
const logger = require('../utils/logger');
const { getRedisConnection } = require('../utils/redis');
const { ANALYTICS_QUEUE_NAME } = require('../queues/analyticsQueue');
const { getOrCreateCurrencyRate, getRatesForDateRange } = require('../services/currencyService');
const { withTwelveDataPriority } = require('../utils/twelveDataContext');
const { PRIORITIES } = require('../config/twelveDataCredits');
const { enqueueEvent } = require('../queues/eventsQueue');
const { reportWorkerFailure } = require('../utils/workerFailureReporter');
const { trackWorker, createProgressReporter, carryOrigin } = require('../utils/activityTracker');
const { createHeartbeat } = require('../utils/jobHeartbeat');
const { maybeReleaseRebuildLock } = require('../utils/rebuildLock');

const prisma = require('../../prisma/prisma.js');
const { describeError } = require('@bliss/shared/log-safety');

// --- Enhanced Analytics Calculation Logic ---

// An analytics-cache slice independent of display currency.
const sliceKey = (e) => `${e.year}-${e.month}-${e.country}-${e.type}-${e.group}`;
const tagSliceKey = (e) => `${e.tagId}-${sliceKey(e)}-${e.categoryId}`;

async function calculateAnalytics(tenantId, scope, targetCurrencies, heartbeat = async () => {}, onProgress = () => {}) {
  logger.info('Starting analytics calculation:', { tenantId, scope, targetCurrencies });

  const BATCH_SIZE = 1000;
  const rateCache = {};
  const requiredRates = new Map();
  const analyticsMap = new Map();
  const tagAnalyticsMap = new Map();
  // Slices (cache key minus display currency) that have at least one
  // transaction, recorded before currency conversion so a missing FX rate
  // never makes a populated slice look empty (#141, clearEmptiedSlices).
  const seenSlices = new Set();
  const seenTagSlices = new Set();

  // Normalise scope: consolidated scopes use { earliestDate, filters },
  // while legacy/full-rebuild scopes may use flat { year, month, type, group, currency, country }.
  const filters = scope.filters || {};
  const scopeType     = filters.type     || (scope.type     ? [scope.type]     : null);
  const scopeGroup    = filters.group    || (scope.group    ? [scope.group]    : null);
  const scopeCurrency = filters.currency || (scope.currency ? [scope.currency] : null);
  const scopeCountry  = filters.country  || (scope.country  ? [scope.country]  : null);

  // Build where clause for transactions
  const whereClause = { tenantId };
  if (scope.earliestDate) {
    // Consolidated scope: filter from earliestDate onwards
    const earliest = new Date(scope.earliestDate);
    whereClause.transaction_date = { gte: earliest };
  } else {
    // Legacy flat scope
    if (scope.year) whereClause.year = scope.year;
    if (scope.month) whereClause.month = scope.month;
  }

  // Push filters down to the DB when possible to avoid scanning all transactions
  if (scopeCurrency && scopeCurrency.length > 0) {
    whereClause.currency = scopeCurrency.length === 1 ? scopeCurrency[0] : { in: scopeCurrency };
  }
  if (scopeType && scopeType.length > 0) {
    whereClause.category = {
      ...(whereClause.category || {}),
      type: scopeType.length === 1 ? scopeType[0] : { in: scopeType },
    };
  }
  if (scopeGroup && scopeGroup.length > 0) {
    whereClause.category = {
      ...(whereClause.category || {}),
      group: scopeGroup.length === 1 ? scopeGroup[0] : { in: scopeGroup },
    };
  }
  if (scopeCountry && scopeCountry.length > 0) {
    whereClause.account = {
      ...(whereClause.account || {}),
      countryId: scopeCountry.length === 1 ? scopeCountry[0] : { in: scopeCountry },
    };
  }

  // --- PASS 1: Date Range Discovery (Batched) ---
  logger.info('[AnalyticsWorker] Starting Pass 1: Date Range Discovery');
  let cursor = null;
  let transactionCount = 0;
  while (true) {
    const transactionsForDates = await prisma.transaction.findMany({
      take: BATCH_SIZE,
      ...(cursor && { skip: 1, cursor: { id: cursor } }),
      where: whereClause,
      select: {
        id: true,
        transaction_date: true,
        currency: true,
        account: { select: { countryId: true } },
        category: { select: { type: true, group: true } },
      },
      orderBy: { id: 'asc' },
    });

    if (transactionsForDates.length === 0) {
      break;
    }
    transactionCount += transactionsForDates.length;
    // Renew the job lock between batch fetches — Pass 1 can walk tens of
    // thousands of rows for a full-rebuild tenant, and Prisma Accelerate
    // retries (1102 Worker resource limits) can stretch a single await
    // past BullMQ's 150s auto-renew window.
    await heartbeat();


    const filteredForDates = transactionsForDates.filter(txn => {
        if (scopeType     && !scopeType.includes(txn.category?.type))       return false;
        if (scopeGroup    && !scopeGroup.includes(txn.category?.group))     return false;
        if (scopeCurrency && !scopeCurrency.includes(txn.currency))         return false;
        if (scopeCountry  && !scopeCountry.includes(txn.account?.countryId)) return false;
        return true;
    });

    for (const targetCurrency of targetCurrencies) {
      for (const txn of filteredForDates) {
        if (txn.currency !== targetCurrency) {
          const key = `${txn.currency}->${targetCurrency}`;
          if (!requiredRates.has(key)) {
            requiredRates.set(key, { minDate: txn.transaction_date, maxDate: txn.transaction_date });
          } else {
            const dates = requiredRates.get(key);
            if (txn.transaction_date < dates.minDate) dates.minDate = txn.transaction_date;
            if (txn.transaction_date > dates.maxDate) dates.maxDate = txn.transaction_date;
          }
        }
      }
    }
    cursor = transactionsForDates[transactionsForDates.length - 1].id;
  }
  logger.info(`[AnalyticsWorker] Pass 1 complete. Scanned ${transactionCount} transactions.`);


  // --- Pre-fetch all required currency rates ---
  for (const [key, dates] of requiredRates.entries()) {
    const [currencyFrom, currencyTo] = key.split('->');
    logger.info(`[AnalyticsWorker] Pre-fetching rates for ${currencyFrom}->${currencyTo} from ${dates.minDate.toISOString().slice(0,10)} to ${dates.maxDate.toISOString().slice(0,10)}`);
    const ratesMap = await getRatesForDateRange(dates.minDate, dates.maxDate, currencyFrom, currencyTo);
    for (const [dateStr, rate] of ratesMap.entries()) {
      const cacheKey = `${dateStr}_${currencyFrom}_${currencyTo}`;
      rateCache[cacheKey] = rate;
    }
  }

  // --- PASS 2: Analytics Calculation (Batched) ---
  logger.info('[AnalyticsWorker] Starting Pass 2: Analytics Calculation');
  cursor = null;
  let processedCount = 0;
  while (true) {
    const transactions = await prisma.transaction.findMany({
      take: BATCH_SIZE,
      ...(cursor && { skip: 1, cursor: { id: cursor } }),
      where: whereClause,
      include: { account: true, category: true, tags: { select: { tagId: true } } },
      orderBy: { id: 'asc' },
    });

    if (transactions.length === 0) {
      break;
    }
    processedCount += transactions.length;
    // Processing status (#100): fraction of Pass 2 done (sync, never throws).
    onProgress(transactionCount > 0 ? Math.min(1, processedCount / transactionCount) : 1);
    logger.info(`[AnalyticsWorker] Processing batch of ${transactions.length}. Total processed: ${processedCount}/${transactionCount}`);
    // Renew the job lock between batches (same reasoning as Pass 1).
    await heartbeat();
    
    const filteredTransactions = transactions.filter(txn => {
        if (scopeType     && !scopeType.includes(txn.category?.type))       return false;
        if (scopeGroup    && !scopeGroup.includes(txn.category?.group))     return false;
        if (scopeCurrency && !scopeCurrency.includes(txn.currency))         return false;
        if (scopeCountry  && !scopeCountry.includes(txn.account?.countryId)) return false;
        return true;
    });

    for (const txn of filteredTransactions) {
        const slice = sliceKey({
          year: txn.year, month: txn.month, country: txn.account?.countryId || "Unknown",
          type: txn.category?.type || "Uncategorized", group: txn.category?.group || "Uncategorized",
        });
        seenSlices.add(slice);
        for (const { tagId } of txn.tags || []) {
          seenTagSlices.add(`${tagId}-${slice}-${txn.category?.id || 0}`);
        }
    }
    
    for (const targetCurrency of targetCurrencies) {
      for (const txn of filteredTransactions) {
          const currency = txn.currency;
          const account = txn.account;
          const category = txn.category;
          const credit = new Decimal(txn.credit || 0);
          const debit = new Decimal(txn.debit || 0);

          let convertedCredit = credit;
          let convertedDebit = debit;

          if (currency !== targetCurrency) {
              const dateStr = txn.transaction_date.toISOString().slice(0, 10);
              const cacheKey = `${dateStr}_${currency}_${targetCurrency}`;
              let rate = rateCache[cacheKey];
              
              if (!rate) {
                  logger.warn(`[AnalyticsWorker] Rate not found in pre-fetched cache for ${currency}->${targetCurrency} on ${dateStr}. Fetching on-demand.`);
                  rate = await getOrCreateCurrencyRate(txn.transaction_date, currency, targetCurrency, rateCache);
                  if (rate) {
                      rateCache[cacheKey] = rate;
                  }
              }

              if (!rate) {
                  logger.error(`[AnalyticsWorker] Could not find or fetch rate for ${currency}->${targetCurrency} on ${dateStr}. Value will not be converted.`);
                  continue;
              }
              convertedCredit = credit.times(rate);
              convertedDebit = debit.times(rate);
          }

          const country = account?.countryId || "Unknown";
          const type = category?.type || "Uncategorized";
          const group = category?.group || "Uncategorized";
          const year = txn.year;
          const month = txn.month;
          const key = `${year}-${month}-${targetCurrency}-${country}-${type}-${group}`;

          if (!analyticsMap.has(key)) {
            analyticsMap.set(key, {
              year, month, currency: targetCurrency, country, type, group,
              credit: new Decimal(0), debit: new Decimal(0), balance: new Decimal(0)
            });
          }
          const entry = analyticsMap.get(key);
          entry.credit = entry.credit.plus(convertedCredit);
          entry.debit = entry.debit.plus(convertedDebit);
          entry.balance = entry.balance.plus(convertedCredit.minus(convertedDebit));

          // --- Tag Analytics: aggregate per-tag per-category ---
          if (txn.tags && txn.tags.length > 0) {
            const categoryId = category?.id || 0;
            const categoryName = category?.name || "Uncategorized";
            for (const { tagId } of txn.tags) {
              const tagKey = `${tagId}-${year}-${month}-${targetCurrency}-${country}-${type}-${group}-${categoryId}`;
              if (!tagAnalyticsMap.has(tagKey)) {
                tagAnalyticsMap.set(tagKey, {
                  tagId, year, month, currency: targetCurrency, country, type, group,
                  categoryId, categoryName,
                  credit: new Decimal(0), debit: new Decimal(0), balance: new Decimal(0)
                });
              }
              const tagEntry = tagAnalyticsMap.get(tagKey);
              tagEntry.credit = tagEntry.credit.plus(convertedCredit);
              tagEntry.debit = tagEntry.debit.plus(convertedDebit);
              tagEntry.balance = tagEntry.balance.plus(convertedCredit.minus(convertedDebit));
            }
          }
      }
    }
    cursor = transactions[transactions.length - 1].id;
  }
  logger.info('[AnalyticsWorker] Finished Pass 2.');

  const results = Array.from(analyticsMap.values());
  const tagResults = Array.from(tagAnalyticsMap.values());

  logger.info('Analytics calculation completed:', {
    groupCount: results.length,
    tagGroupCount: tagResults.length,
    tenantId,
    scope
  });
  return { analytics: results, tagAnalytics: tagResults, seenSlices, seenTagSlices };
}

// Cash holdings processing has been moved to the dedicated cash-processor.js worker

/**
 * Map a scoped-update scope to a Prisma `where` over the analytics-cache
 * tables (AnalyticsCacheMonthly / TagAnalyticsCacheMonthly, both keyed by
 * year/month/currency/country/type/group), for the "scope recomputed to
 * nothing → clear its now-stale rows" path. Caller adds `tenantId`.
 *
 * `currency` from the scope is the transaction's *native* currency, whereas
 * cache rows are keyed by the tenant's *display* currency — the two don't
 * correspond, so currency is deliberately not constrained. (Rare edge: one
 * {month,country,type,group} slice fed by more than one native currency —
 * no worse than the pre-existing per-batch overwrite behaviour.)
 *
 * Returns `null` when the scope has neither a date bound nor filters, so the
 * caller never issues a tenant-wide delete.
 */
function scopeToCacheWhere(scope = {}) {
  const filters = scope.filters || {};
  const type    = filters.type    || (scope.type    ? [scope.type]    : null);
  const group   = filters.group   || (scope.group   ? [scope.group]   : null);
  const country = filters.country || (scope.country ? [scope.country] : null);

  const where = {};
  let bounded = false;

  if (scope.earliestDate) {
    const d = new Date(scope.earliestDate);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    where.OR = [{ year: { gt: y } }, { year: y, month: { gte: m } }];
    bounded = true;
  } else {
    if (scope.year)  { where.year = scope.year;  bounded = true; }
    if (scope.month) { where.month = scope.month; }
  }

  if (type    && type.length)    { where.type    = { in: type };    bounded = true; }
  if (group   && group.length)   { where.group   = { in: group };   bounded = true; }
  if (country && country.length) { where.country = { in: country }; bounded = true; }

  return bounded ? where : null;
}

/**
 * Delete the analytics-cache rows inside `scopes` whose slice no longer has
 * any transaction (#141). The keyed delete+create write only visits
 * recomputed keys, so without this an emptied slice keeps its old totals until
 * the next full rebuild. `seenSlices` / `seenTagSlices` come from
 * calculateAnalytics and ignore display currency, so a slice whose
 * conversion failed is still "seen" and never deleted here.
 *
 * Only scopes that do not constrain the transaction's native currency are
 * cleaned: a slice can be fed by several native currencies, so a
 * currency-filtered recompute sees only part of it and an unseen slice would
 * not prove it empty.
 */
async function clearEmptiedSlices(tenantId, scopes, seenSlices, seenTagSlices) {
  const keySelect = { id: true, year: true, month: true, country: true, type: true, group: true };

  for (const singleScope of scopes) {
    const constrainsCurrency = singleScope.currency || (singleScope.filters && singleScope.filters.currency);
    if (constrainsCurrency) continue;
    const cacheWhere = scopeToCacheWhere(singleScope);
    if (!cacheWhere) continue;

    const [rows, tagRows] = await Promise.all([
      prisma.analyticsCacheMonthly.findMany({ where: { tenantId, ...cacheWhere }, select: keySelect }),
      prisma.tagAnalyticsCacheMonthly.findMany({
        where: { tenantId, ...cacheWhere },
        select: { ...keySelect, tagId: true, categoryId: true },
      }),
    ]);
    const staleIds = rows.filter((r) => !seenSlices.has(sliceKey(r))).map((r) => r.id);
    const staleTagIds = tagRows.filter((r) => !seenTagSlices.has(tagSliceKey(r))).map((r) => r.id);
    if (staleIds.length === 0 && staleTagIds.length === 0) continue;

    logger.info('[AnalyticsWorker] Clearing emptied analytics slices', {
      tenantId, scope: singleScope, rows: staleIds.length, tagRows: staleTagIds.length,
    });
    await prisma.$transaction([
      prisma.analyticsCacheMonthly.deleteMany({ where: { tenantId, id: { in: staleIds } } }),
      prisma.tagAnalyticsCacheMonthly.deleteMany({ where: { tenantId, id: { in: staleTagIds } } }),
    ]);
  }
}

// --- BullMQ Worker Setup ---
const processAnalyticsJob = async (job, token) => {
    const { name, data } = job;
    const { tenantId, scope, scopes } = data; // Added 'scopes'
    const startTime = Date.now();

    // Explicit lock heartbeat. See `utils/jobHeartbeat.js` for why we don't
    // rely solely on BullMQ's auto-renew. `lockDurationMs` here matches
    // the Worker's `lockDuration` below; `intervalMs` is how often we're
    // willing to spend a Redis round-trip on a renewal.
    const heartbeat = createHeartbeat(job, token, {
        intervalMs: 60_000,
        lockDurationMs: 300_000,
        name: 'analyticsWorker',
    });

    // Processing status (#100): Pass 2 of the calculation maps to 0–80 %, the
    // cache writes to 80–100 %. Throttled Redis writes; never throws.
    const reportProgress = createProgressReporter(job, ANALYTICS_QUEUE_NAME);

    logger.info(`Starting analytics job: ${name}`, {
        jobId: job.id,
        tenantId,
        scope,
        scopes
    });

    try {
        // Fetch tenant's configured currencies once
        const tenantCurrencies = await prisma.tenantCurrency.findMany({
          where: { tenantId },
          select: { currencyId: true },
        });

        if (tenantCurrencies.length === 0) {
          logger.warn(`Tenant ${tenantId} has no currencies configured. Skipping analytics job.`);
          return { success: true, message: 'No currencies for tenant.' };
        }
        const targetCurrencies = tenantCurrencies.map(c => c.currencyId);

        let newAnalytics = [];
        let newTagAnalytics = [];

        // On a full rebuild, wipe all existing analytics for this tenant first.
        // Upsert-only would leave stale rows (e.g. tag analytics for tags that
        // were removed from transactions) since those rows are never visited.
        const isFullRebuildJob = (name === 'full-rebuild-analytics') ||
            (name === 'recalculate-analytics' && (!scope || Object.keys(scope).length === 0) && !scopes);

        if (isFullRebuildJob) {
            logger.info(`[AnalyticsWorker] Full rebuild: clearing existing analytics for tenant ${tenantId}`);
            await prisma.$transaction([
                prisma.analyticsCacheMonthly.deleteMany({ where: { tenantId } }),
                prisma.tagAnalyticsCacheMonthly.deleteMany({ where: { tenantId } }),
            ]);
            logger.info(`[AnalyticsWorker] Cleared analytics cache for tenant ${tenantId}`);
        }

        switch (name) {
            case 'scoped-update-analytics':
                if (scopes && scopes.length > 0) {
                    const seenSlices = new Set();
                    const seenTagSlices = new Set();
                    for (const [scopeIndex, singleScope] of scopes.entries()) {
                        const onProgress = (fraction) => reportProgress((scopeIndex + fraction) * 80, scopes.length * 100);
                        const result = await calculateAnalytics(tenantId, singleScope, targetCurrencies, heartbeat, onProgress);
                        newAnalytics.push(...result.analytics);
                        newTagAnalytics.push(...result.tagAnalytics);
                        for (const k of result.seenSlices || []) seenSlices.add(k);
                        for (const k of result.seenTagSlices || []) seenTagSlices.add(k);
                    }
                    // De-duplicate results in case scopes overlapped
                    const uniqueKeys = new Set();
                    newAnalytics = newAnalytics.filter(entry => {
                        const key = `${entry.year}-${entry.month}-${entry.currency}-${entry.country}-${entry.type}-${entry.group}`;
                        if (uniqueKeys.has(key)) {
                            return false;
                        }
                        uniqueKeys.add(key);
                        return true;
                    });
                    const uniqueTagKeys = new Set();
                    newTagAnalytics = newTagAnalytics.filter(entry => {
                        const key = `${entry.tagId}-${entry.year}-${entry.month}-${entry.currency}-${entry.country}-${entry.type}-${entry.group}-${entry.categoryId}`;
                        if (uniqueTagKeys.has(key)) {
                            return false;
                        }
                        uniqueTagKeys.add(key);
                        return true;
                    });

                    // When the recompute yields nothing, every transaction that fed
                    // these slices is gone (e.g. the last one in a category/month was
                    // deleted). The per-batch delete+create below only visits keys it
                    // recomputed, so it can't clear a now-empty slice — do it here.
                    // Guarded on "recomputed to nothing" so the normal edit / partial
                    // delete path (already handled by the per-batch replace) is
                    // untouched.
                    if (newAnalytics.length === 0 && newTagAnalytics.length === 0) {
                        for (const singleScope of scopes) {
                            const cacheWhere = scopeToCacheWhere(singleScope);
                            if (!cacheWhere) continue;
                            await prisma.$transaction([
                                prisma.analyticsCacheMonthly.deleteMany({ where: { tenantId, ...cacheWhere } }),
                                prisma.tagAnalyticsCacheMonthly.deleteMany({ where: { tenantId, ...cacheWhere } }),
                            ]);
                        }
                    } else {
                        // Some slices recomputed, others may have emptied (#141):
                        // a recategorise moves every "Restaurants / March" row
                        // into "Groceries", so Groceries recomputes but nothing
                        // revisits the Restaurants key and its stale row would
                        // stay. Clear the in-scope slices that no longer have
                        // any transaction.
                        await clearEmptiedSlices(tenantId, scopes, seenSlices, seenTagSlices);
                    }
                }
                break;

            case 'recalculate-analytics': // This is the broad job from imports
            default: {
                const onProgress = (fraction) => reportProgress(fraction * 80, 100);
                const { analytics, tagAnalytics } = await calculateAnalytics(tenantId, scope || {}, targetCurrencies, heartbeat, onProgress);
                newAnalytics = analytics;
                newTagAnalytics = tagAnalytics;
                break;
            }
        }

        // Report progress: the calculation is done, the cache writes remain.
        await job.updateProgress(80);
        const totalWrites = newAnalytics.length + newTagAnalytics.length;
        let writesDone = 0;
        const reportWrites = (count) => {
            writesDone += count;
            reportProgress(80 + (totalWrites > 0 ? (writesDone / totalWrites) * 20 : 20), 100);
        };
        logger.info('Analytics calculated, starting database updates:', {
          jobId: job.id,
          updateCount: newAnalytics.length
        });

        // Write analytics cache in batches. Two modes:
        //
        //  - Full rebuild: the outer $transaction above has already wiped
        //    the tenant's existing rows, so each batch is a pure
        //    createMany(). We deliberately do NOT pass `skipDuplicates` —
        //    after the wipe there should be no conflicts, and a unique
        //    violation here indicates a concurrent rebuild that we want
        //    to surface (the single-flight lock introduced in Issue 3
        //    prevents this, but letting it throw is the correct default).
        //
        //  - Scoped: we can't wipe the whole tenant (we'd lose untouched
        //    periods/types/groups), and Prisma has no native bulk upsert.
        //    Instead, atomically replace exactly the composite keys we're
        //    rewriting via a keyed deleteMany + createMany inside a
        //    single $transaction.
        //
        // This replaces the prior upsert-per-row pattern, which
        // round-tripped once per analytics entry (500 RTs per batch) and
        // pushed Prisma Accelerate past its Worker resource limits (the
        // "Error 1102: Worker exceeded resource limits" Cloudflare
        // responses observed in production).
        const WRITE_BATCH_SIZE = 500;

        for (let i = 0; i < newAnalytics.length; i += WRITE_BATCH_SIZE) {
            await heartbeat();
            const batch = newAnalytics.slice(i, i + WRITE_BATCH_SIZE);
            reportWrites(batch.length);
            // Strip any extraneous in-memory fields (e.g. `totalDebt`)
            // and attach tenantId for createMany.
            // eslint-disable-next-line no-unused-vars
            const rows = batch.map(({ totalDebt, ...rest }) => ({ ...rest, tenantId }));

            if (isFullRebuildJob) {
                await prisma.analyticsCacheMonthly.createMany({ data: rows });
            } else {
                const keys = rows.map(r => ({
                    year: r.year,
                    month: r.month,
                    currency: r.currency,
                    country: r.country,
                    type: r.type,
                    group: r.group,
                }));
                await prisma.$transaction([
                    prisma.analyticsCacheMonthly.deleteMany({ where: { tenantId, OR: keys } }),
                    prisma.analyticsCacheMonthly.createMany({ data: rows }),
                ]);
            }
        }

        // --- Tag Analytics Cache Write ---
        // Same delete-then-createMany pattern, but keyed on the 9-column
        // composite unique constraint (adds tagId + categoryId).
        if (newTagAnalytics.length > 0) {
          for (let i = 0; i < newTagAnalytics.length; i += WRITE_BATCH_SIZE) {
              await heartbeat();
              const batch = newTagAnalytics.slice(i, i + WRITE_BATCH_SIZE);
              reportWrites(batch.length);
              const rows = batch.map(entry => ({
                  tagId: entry.tagId,
                  year: entry.year,
                  month: entry.month,
                  currency: entry.currency,
                  country: entry.country,
                  type: entry.type,
                  group: entry.group,
                  categoryId: entry.categoryId,
                  categoryName: entry.categoryName,
                  credit: entry.credit,
                  debit: entry.debit,
                  balance: entry.balance,
                  tenantId,
              }));

              if (isFullRebuildJob) {
                  await prisma.tagAnalyticsCacheMonthly.createMany({ data: rows });
              } else {
                  const keys = rows.map(r => ({
                      tagId: r.tagId,
                      year: r.year,
                      month: r.month,
                      currency: r.currency,
                      country: r.country,
                      type: r.type,
                      group: r.group,
                      categoryId: r.categoryId,
                  }));
                  await prisma.$transaction([
                      prisma.tagAnalyticsCacheMonthly.deleteMany({ where: { tenantId, OR: keys } }),
                      prisma.tagAnalyticsCacheMonthly.createMany({ data: rows }),
                  ]);
              }
          }
          logger.info('Tag analytics cache updated:', {
            jobId: job.id,
            totalTagEntries: newTagAnalytics.length
          });
        }

        const duration = Date.now() - startTime;
        logger.info('Analytics update completed:', {
          jobId: job.id,
          tenantId,
          scope,
          duration: `${duration}ms`,
          stats: {
            totalProcessed: newAnalytics.length,
            totalTagEntries: newTagAnalytics.length,
          }
        });

        // --- Final Step: Emit completion event ---
        // Cash holdings are now handled by dedicated cash-processor.js worker
        // Pass along portfolioItemIds if they exist, to enable scoped valuation.
        const allAffectedItemIds = data.portfolioItemIds || [];
        const isFullRebuild = isFullRebuildJob;

        await enqueueEvent('ANALYTICS_RECALCULATION_COMPLETE', {
            tenantId,
            isFullRebuild,
            // For a full rebuild, we send no IDs. For scoped runs, we send the affected IDs.
            ...(isFullRebuild ? {} : { portfolioItemIds: allAffectedItemIds }),
            // Forward the admin-rebuild marker (if any) so the event
            // scheduler can distinguish a manual `full-analytics` rebuild
            // (no downstream valuation cascade) from a routine full rebuild
            // that does want the cascade.
            ...(data._rebuildMeta ? { _rebuildMeta: data._rebuildMeta } : {}),
            // Category type/group edit: re-bucket only, no valuation cascade.
            ...(data.analyticsOnly ? { analyticsOnly: true } : {}),
            // Processing-status run id + label of the chain (#100).
            ...carryOrigin(ANALYTICS_QUEUE_NAME, job),
        });


        return {
          success: true,
          duration,
          stats: {
            totalProcessed: newAnalytics.length,
            totalTagEntries: newTagAnalytics.length,
          }
        };

    } catch (error) {
        logger.error('Error processing analytics update:', {
            jobId: job.id,
            error: describeError(error),
            duration: `${Date.now() - startTime}ms`
        });
        throw error;
    }
};

const startAnalyticsWorker = () => {
    logger.info(`Starting Analytics Worker...`);
    // The worker now processes jobs based on their name, not a single function.
    const worker = new Worker(ANALYTICS_QUEUE_NAME, withTwelveDataPriority(PRIORITIES.VALUATION, processAnalyticsJob), {
        connection: getRedisConnection(),
        concurrency: 1,
        lockDuration: 300000, // 5 minutes
        removeOnComplete: {
            age: 24 * 3600,
            count: 1000
        },
        removeOnFail: {
            age: 7 * 24 * 3600
        }
    });

    // Worker event handlers
    worker.on('completed', async (job) => {
      logger.info('Analytics job completed successfully:', {
        jobId: job.id,
        success: job.returnvalue?.success ?? null,
      });
      // Release the single-flight rebuild lock if this job was the
      // terminal step of a manual rebuild chain (full-analytics or
      // scoped-analytics). See `utils/rebuildLock.js`.
      await maybeReleaseRebuildLock(job);
    });

    worker.on('failed', (job, error) => {
      reportWorkerFailure({
        workerName: 'analyticsWorker',
        job,
        error,
        extra: { scope: job?.data?.scope, stack: error?.stack },
      });
    });

    // Processing status (#100): running / progress / completed / final failure.
    trackWorker(worker, ANALYTICS_QUEUE_NAME);

    // Return worker reference so index.js can close it before disconnecting Redis
    return worker;
};


// `processAnalyticsJob` is exported for direct unit-test access to the
// write path (full-rebuild createMany vs scoped delete+createMany). Not
// used in production — production invocation goes through the BullMQ
// Worker set up in `startAnalyticsWorker`.
module.exports = { startAnalyticsWorker, calculateAnalytics, processAnalyticsJob };