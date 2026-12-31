const { Worker } = require('bullmq');
const logger = require('../utils/logger');
const { getRedisConnection } = require('../utils/redis');
const { EVENTS_QUEUE_NAME, enqueueEvent } = require('../queues/eventsQueue');
const { getPortfolioQueue, fullValuationDedupOpts } = require('../queues/portfolioQueue');
const { getAnalyticsQueue } = require('../queues/analyticsQueue');
const { getPlaidSyncQueue, enableBankingSyncOpts, etoroSyncOpts } = require('../queues/plaidSyncQueue');
const { getPlaidProcessingQueue } = require('../queues/plaidProcessingQueue');
const { getSmartImportQueue } = require('../queues/smartImportQueue');
const { getSubscriptionDetectionQueue } = require('../queues/subscriptionDetectionQueue');
const { enqueueTenantSecuritiesRefresh } = require('../queues/securityMasterQueue');
const { scheduleDebouncedJob, mergers } = require('../services/debounceService');
const { reportWorkerFailure } = require('../utils/workerFailureReporter');
const { trackWorker, carryOrigin } = require('../utils/activityTracker');
const { describeError, safeSymbol } = require('@bliss/shared/log-safety');

const DEBOUNCE_DELAY_SECONDS = 5; // 5 seconds

// Field mergers per debounced job name. Every call site of a job name shares one
// Redis debounce key, so they must all merge the same way: each field is the
// union of the pending job's and the new event's value, never just the newest (#92).
const DEBOUNCE_MERGERS = {
    'process-cash-holdings': {
        scope: mergers.cashScope,             // absent = full cash rebuild
        originalScope: mergers.analyticsScope, // feeds scoped-update-analytics
        portfolioItemIds: mergers.union,
        _rebuildMeta: mergers.keepPresent,
        _trigger: mergers.keepPresent,         // processing-status label (#100)
        _run: mergers.keepPresent,
    },
    'process-portfolio-changes': {
        accountIds: mergers.unionOrAll,       // absent = full rebuild
        dateScopes: mergers.union,
        _trigger: mergers.keepPresent,
        _run: mergers.keepPresent,
    },
    'recalculate-portfolio-items': {          // portfolioItemIds is the aggregation key
        _trigger: mergers.keepPresent,
        _run: mergers.keepPresent,
    },
    'scoped-update-analytics': {
        portfolioItemIds: mergers.union,
        _rebuildMeta: mergers.keepPresent,
        _trigger: mergers.keepPresent,
        _run: mergers.keepPresent,
    },
    'full-rebuild-analytics': {
        analyticsOnly: mergers.bothTrue,      // no valuation cascade (category type/group edit)
        _rebuildMeta: mergers.keepPresent,
        _trigger: mergers.keepPresent,
        _run: mergers.keepPresent,
    },
    'value-all-assets': {
        _trigger: mergers.keepPresent,
        _run: mergers.keepPresent,
    },
};

const processEventJob = async (job) => {
    const { name, data } = job;
    // Structured event log — exposes tenantId + source + jobId up front so
    // downstream triggers (e.g. portfolio rebuilds) can be traced back to
    // their originating API route, worker, or cron. If `source` is missing
    // here, the producer should be updated to pass it through.
    logger.info('Event received', {
        type: name,
        jobId: job.id,
        tenantId: data?.tenantId || null,
        source: data?.source || null,
        keys: data ? Object.keys(data) : [],
    });

    // The chain's run id and who started it (nightly cron, AI agent, bank sync,
    // import), forwarded into every downstream job so the processing status
    // groups one edit's jobs into one run and keeps its label end to end (#100).
    const carry = carryOrigin(EVENTS_QUEUE_NAME, job);

    // This is a new helper function to transform the debounced scopes array.
    const consolidateScopes = (scopes) => {
        if (!scopes || scopes.length === 0) {
            return null;
        }

        let earliestDate = new Date();
        const filters = { type: [], group: [], currency: [], country: [] };

        scopes.forEach(scope => {
            const scopeDate = new Date(scope.year, (scope.month || 1) - 1, 1);
            if (scopeDate < earliestDate) {
                earliestDate = scopeDate;
            }
            if (scope.type && !filters.type.includes(scope.type)) filters.type.push(scope.type);
            if (scope.group && !filters.group.includes(scope.group)) filters.group.push(scope.group);
            if (scope.currency && !filters.currency.includes(scope.currency)) filters.currency.push(scope.currency);
            if (scope.country && !filters.country.includes(scope.country)) filters.country.push(scope.country);
        });

        // Clean up empty filter arrays
        Object.keys(filters).forEach(key => {
            if (filters[key].length === 0) {
                delete filters[key];
            }
        });

        return {
            earliestDate: earliestDate.toISOString().slice(0, 10),
            filters: filters,
        };
    };

    try {
        switch (name) {
            case 'SMART_IMPORT_REQUESTED': {
                const { tenantId: siTenantId, userId: siUserId, accountId: siAccountId, adapterId, fileStorageKey: siFileKey, stagedImportId } = data;
                if (!siTenantId || !siUserId || !siFileKey || !stagedImportId) {
                    logger.warn('SMART_IMPORT_REQUESTED event is missing required data.');
                    return;
                }
                const smartImportJobId = `smart-import-${siTenantId}-${Date.now()}`;
                await getSmartImportQueue().add('process-smart-import', {
                    tenantId: siTenantId,
                    userId: siUserId,
                    accountId: siAccountId,
                    adapterId,
                    fileStorageKey: siFileKey,
                    stagedImportId,
                    ...carry,
                }, { jobId: smartImportJobId });
                logger.info(`[Event] Enqueued smart import job ${smartImportJobId} for staged import ${stagedImportId}`);
                break;
            }

            case 'SMART_IMPORT_COMMIT': {
                const { tenantId: scTenantId, userId: scUserId, stagedImportId: scStagedImportId, rowIds: scRowIds } = data;
                if (!scTenantId || !scUserId || !scStagedImportId) {
                    logger.warn('SMART_IMPORT_COMMIT event is missing required data.');
                    return;
                }
                const commitJobId = `smart-import-commit-${scStagedImportId}-${Date.now()}`;
                await getSmartImportQueue().add('commit-smart-import', {
                    tenantId: scTenantId,
                    userId: scUserId,
                    stagedImportId: scStagedImportId,
                    rowIds: scRowIds || null,
                    ...carry,
                }, { jobId: commitJobId });
                logger.info(`[Event] Enqueued smart import commit job ${commitJobId} for staged import ${scStagedImportId}`);
                break;
            }

            case 'PLAID_INITIAL_SYNC':
            case 'PLAID_SYNC_UPDATES': {
                const { plaidItemId, tenantId, source } = data;
                if (!plaidItemId) {
                    logger.warn(`${name} event is missing plaidItemId.`);
                    return;
                }
                logger.info(`[Event] Scheduling Plaid Sync for Item ${plaidItemId} (Type: ${name}, Source: ${source || 'N/A'})`);
                await getPlaidSyncQueue().add('plaid-sync-job', { plaidItemId, tenantId, source, ...carry });
                break;
            }

            case 'PLAID_HISTORICAL_BACKFILL': {
                const { plaidItemId, tenantId, fromDate } = data;
                if (!plaidItemId || !fromDate) {
                    logger.warn('PLAID_HISTORICAL_BACKFILL event is missing required data.');
                    return;
                }
                logger.info(`[Event] Scheduling Plaid historical backfill for Item ${plaidItemId}, fromDate=${fromDate}`);
                await getPlaidSyncQueue().add('plaid-sync-job', { plaidItemId, tenantId, source: 'HISTORICAL_BACKFILL', fromDate, ...carry });
                break;
            }

            case 'ENABLE_BANKING_SYNC': {
                // Enable Banking (#132): initial sync after mapping, reconnect, or "Sync now".
                // Deduplicated per connection; retried on 5xx / network errors.
                const { plaidItemId, tenantId, source } = data;
                if (!plaidItemId) {
                    logger.warn('ENABLE_BANKING_SYNC event is missing plaidItemId.');
                    return;
                }
                logger.info(`[Event] Scheduling Enable Banking sync for Item ${plaidItemId} (Source: ${source || 'N/A'})`);
                await getPlaidSyncQueue().add(
                    'ENABLE_BANKING_SYNC',
                    { plaidItemId, tenantId, source, ...carry },
                    enableBankingSyncOpts(plaidItemId),
                );
                break;
            }

            case 'ETORO_SYNC': {
                // eToro copy trading (#143): after connect, a key replace, or "Sync now".
                // Deduplicated per connection; retried on 5xx / network errors.
                const { connectionId, tenantId, source } = data;
                if (!connectionId) {
                    logger.warn('ETORO_SYNC event is missing connectionId.');
                    return;
                }
                logger.info(`[Event] Scheduling eToro sync for connection ${connectionId} (Source: ${source || 'N/A'})`);
                await getPlaidSyncQueue().add(
                    'ETORO_SYNC',
                    { connectionId, tenantId, source, ...carry },
                    etoroSyncOpts(connectionId),
                );
                break;
            }

            case 'PLAID_TRANSACTION_RETRY': {
                const { plaidItemId, tenantId } = data;
                if (!plaidItemId) {
                    logger.warn('PLAID_TRANSACTION_RETRY event is missing plaidItemId.');
                    return;
                }
                // No delay — user-initiated, unlike the worker's own 60s silent-retry re-queue.
                // Reuses the same processing queue/worker entry point; the worker re-fetches
                // all processed:false/PENDING rows for the item, which now includes the
                // manually-reset row.
                logger.info(`[Event] Scheduling manual Plaid transaction retry for Item ${plaidItemId}`);
                await getPlaidProcessingQueue().add('PLAID_TRANSACTION_RETRY', { plaidItemId, tenantId, source: 'MANUAL_RETRY', ...carry });
                break;
            }

            case 'MANUAL_PORTFOLIO_PRICE_UPDATED': {
                const { tenantId, portfolioItemId } = data;
                if (!portfolioItemId) {
                    logger.warn('MANUAL_PORTFOLIO_PRICE_UPDATED event is missing portfolioItemId.');
                    return;
                }

                // Use the new, smart debouncing service
                await scheduleDebouncedJob(
                    getPortfolioQueue(),
                    'recalculate-portfolio-items', // The new, correct, batched job name
                    { tenantId, portfolioItemIds: [portfolioItemId], ...carry },
                    'portfolioItemIds', // The key for aggregation
                    DEBOUNCE_DELAY_SECONDS,
                    DEBOUNCE_MERGERS['recalculate-portfolio-items']
                );
                break;
            }

            case 'MANUAL_TRANSACTION_MODIFIED': // Fall-through
            case 'MANUAL_TRANSACTION_CREATED': {
                const { tenantId, transactionId, categoryType, transaction_date, currency, country, categoryGroup, isDeletion, portfolioItemId, previousPortfolioItemId, accountId } = data;
                if (!tenantId || !transactionId) {
                    logger.warn(`${name} event is missing tenantId or transactionId.`);
                    return;
                }

                // Path A: For transactions that affect complex portfolio items (Investments/Debt).
                // These MUST run through the portfolio processor first to link the transaction to an item.
                if (['Investments', 'Debt'].includes(categoryType)) {
                    if (isDeletion) {
                        // The row is already gone, so the scoped update (which reads the
                        // transaction) can't run. The deletion path reconciles the item from
                        // its remaining history and emits PORTFOLIO_CHANGES_PROCESSED with the
                        // deleted row's date scope, so cash and analytics cascade (#94).
                        logger.info(`[Event] Routing deleted Investment/Debt transaction to portfolio processor (deletion path).`);
                        await getPortfolioQueue().add('process-portfolio-changes', {
                            tenantId,
                            deletedTransaction: {
                                id: transactionId,
                                portfolioItemId: portfolioItemId || null,
                                accountId: accountId || null,
                                transaction_date,
                                currency,
                                country,
                                categoryType,
                                categoryGroup,
                            },
                            ...carry,
                        });
                    } else {
                        logger.info(`[Event] Routing Investment/Debt transaction to portfolio processor.`);
                        // `previousPortfolioItemId` lets the scoped update reconcile the item an
                        // edit moved the transaction away from (the API relinks before emitting).
                        await getPortfolioQueue().add('process-portfolio-changes', {
                            tenantId,
                            transactionId,
                            ...(previousPortfolioItemId && { previousPortfolioItemId }),
                            ...carry,
                        });
                    }
                    // Cash processing will be triggered by PORTFOLIO_CHANGES_PROCESSED

                } else {
                    // Path B: For simple transactions that affect cash + analytics.
                    // All simple transactions affect cash, so process cash first.
                    logger.info(`[Event] Routing simple transaction to cash processor first.`);
                    const date = new Date(transaction_date);
                    const cashScope = {
                        currency,
                        year: date.getFullYear()
                    };

                    const analyticsScope = {
                        year: date.getFullYear(),
                        month: date.getMonth() + 1,
                        currency,
                        country,
                        type: categoryType,
                        group: categoryGroup
                    };

                    const finalScope = consolidateScopes([analyticsScope]);

                    await scheduleDebouncedJob(
                        getPortfolioQueue(),
                        'process-cash-holdings',
                        { tenantId, scope: cashScope, originalScope: finalScope, needsCashRebuild: [true], ...carry },
                        'needsCashRebuild',
                        DEBOUNCE_DELAY_SECONDS,
                        DEBOUNCE_MERGERS['process-cash-holdings']
                    );
                    // Analytics will be triggered by CASH_HOLDINGS_PROCESSED
                }
                break;
            }

            case 'TRANSACTIONS_IMPORTED': {
                const { tenantId, accountIds, dateScopes, dateScope, source } = data;
                if (!tenantId) {
                    logger.warn('TRANSACTIONS_IMPORTED event is missing tenantId.');
                    return;
                }
                // Normalize dateScope (single from individual promote) into dateScopes array
                const resolvedDateScopes = dateScopes || (dateScope ? [dateScope] : undefined);
                logger.info(`[Event] Received TRANSACTIONS_IMPORTED for tenant ${tenantId}, source=${source || 'unknown'}, accounts=${accountIds?.length || 'all'}. Scheduling portfolio processor.`);
                await scheduleDebouncedJob(
                    getPortfolioQueue(),
                    'process-portfolio-changes',
                    {
                        tenantId,
                        needsSync: [true],
                        ...(accountIds && accountIds.length > 0 && { accountIds }),
                        ...(resolvedDateScopes && resolvedDateScopes.length > 0 && { dateScopes: resolvedDateScopes }),
                        ...carry,
                    },
                    'needsSync',
                    DEBOUNCE_DELAY_SECONDS * 2,
                    DEBOUNCE_MERGERS['process-portfolio-changes']
                );
                break;
            }

            case 'PORTFOLIO_CHANGES_PROCESSED': {
                const { tenantId, isFullRebuild, portfolioItemIds, dateScopes, _rebuildMeta, newSecuritySymbols } = data;
                if (!tenantId) {
                    logger.warn('PORTFOLIO_CHANGES_PROCESSED event is missing tenantId.');
                    return;
                }

                // Same-day SecurityMaster data for new stock/ETF holdings (#77), and
                // the "Refresh securities data" step of an admin full rebuild. Only
                // missing/stale symbols are fetched (force: false); deduplicated per
                // tenant. A failure here must not block the cash/analytics cascade.
                const isFullPortfolioRebuild = _rebuildMeta?.rebuildType === 'full-portfolio';
                if ((Array.isArray(newSecuritySymbols) && newSecuritySymbols.length > 0) || isFullPortfolioRebuild) {
                    try {
                        await enqueueTenantSecuritiesRefresh(tenantId, {
                            force: false,
                            ...carry,
                            ...(isFullPortfolioRebuild ? { _rebuildMeta } : {}),
                        }, isFullPortfolioRebuild ? {
                            removeOnComplete: { age: 30 * 24 * 3600 },
                            removeOnFail: { age: 30 * 24 * 3600 },
                        } : {});
                        logger.info(`[Event] Enqueued refresh-tenant-securities for tenant ${tenantId}`, {
                            newSecuritySymbols: (newSecuritySymbols || []).map(safeSymbol),
                            fromRebuild: isFullPortfolioRebuild,
                        });
                    } catch (err) {
                        logger.error(`[Event] Failed to enqueue refresh-tenant-securities for tenant ${tenantId}`, { error: describeError(err) });
                    }
                }

                if (isFullRebuild) {
                    // Trigger cash processing first, then analytics will be triggered by CASH_HOLDINGS_PROCESSED
                    logger.info(`[Event] Portfolio changes processed (full rebuild) for tenant ${tenantId}. Scheduling full cash processing.`);
                    await scheduleDebouncedJob(
                        getPortfolioQueue(),
                        'process-cash-holdings',
                        { tenantId, needsCashRebuild: [true], ...carry, ...(_rebuildMeta ? { _rebuildMeta } : {}) },
                        'needsCashRebuild',
                        DEBOUNCE_DELAY_SECONDS,
                        DEBOUNCE_MERGERS['process-cash-holdings']
                    );
                } else if (dateScopes && dateScopes.length > 0) {
                    // For scoped updates, determine if we need cash processing
                    const finalScope = consolidateScopes(dateScopes);

                    // Scope by year + currency when possible. When exactly one currency
                    // is in scope, pass it through so the cash processor only rebuilds
                    // that currency. Multiple currencies fall back to processing all.
                    const cashScope = {
                        year: new Date(finalScope.earliestDate).getFullYear(),
                        ...(finalScope.filters?.currency?.length === 1 && { currency: finalScope.filters.currency[0] }),
                    };

                    logger.info(`[Event] Portfolio changes processed (scoped) for tenant ${tenantId}. Scheduling scoped cash processing.`);
                    await scheduleDebouncedJob(
                        getPortfolioQueue(),
                        'process-cash-holdings',
                        { tenantId, scope: cashScope, originalScope: finalScope, portfolioItemIds, needsCashRebuild: [true], ...carry, ...(_rebuildMeta ? { _rebuildMeta } : {}) },
                        'needsCashRebuild',
                        DEBOUNCE_DELAY_SECONDS,
                        DEBOUNCE_MERGERS['process-cash-holdings']
                    );
                }
                break;
            }

            case 'CASH_HOLDINGS_PROCESSED': {
                const { tenantId, isFullRebuild, originalScope, portfolioItemIds, _rebuildMeta } = data;
                if (!tenantId) {
                    logger.warn('CASH_HOLDINGS_PROCESSED event is missing tenantId.');
                    return;
                }

                if (isFullRebuild) {
                    // Trigger full analytics rebuild (without cash logic)
                    logger.info(`[Event] Cash holdings processed (full rebuild) for tenant ${tenantId}. Scheduling full analytics.`);
                    await scheduleDebouncedJob(
                        getAnalyticsQueue(),
                        'full-rebuild-analytics',
                        { tenantId, needsRecalc: [true], ...carry, ...(_rebuildMeta ? { _rebuildMeta } : {}) },
                        'needsRecalc',
                        DEBOUNCE_DELAY_SECONDS,
                        DEBOUNCE_MERGERS['full-rebuild-analytics']
                    );
                } else if (originalScope || portfolioItemIds) {
                    // Trigger scoped analytics with original scope
                    logger.info(`[Event] Cash holdings processed (scoped) for tenant ${tenantId}. Scheduling scoped analytics.`);
                    await scheduleDebouncedJob(
                        getAnalyticsQueue(),
                        'scoped-update-analytics',
                        { tenantId, scopes: [originalScope], portfolioItemIds, ...carry, ...(_rebuildMeta ? { _rebuildMeta } : {}) },
                        'scopes',
                        DEBOUNCE_DELAY_SECONDS,
                        DEBOUNCE_MERGERS['scoped-update-analytics']
                    );
                }
                break;
            }

            case 'ANALYTICS_RECALCULATION_COMPLETE': {
                const { tenantId, portfolioItemIds, isFullRebuild, _rebuildMeta } = data;
                if (!tenantId) {
                    logger.warn('ANALYTICS_RECALCULATION_COMPLETE event is missing tenantId.');
                    return;
                }

                // Manual `full-analytics` rebuild: user asked for analytics
                // only, so suppress the downstream valuation cascade.
                // (Manual `scoped-analytics` doesn't have `isFullRebuild=true`,
                // so it naturally falls into the scoped branch which only
                // re-values explicitly-affected items — no special-case
                // suppression needed there.)
                if (_rebuildMeta?.rebuildType === 'full-analytics') {
                    logger.info(`[Event] Analytics recalculation complete (manual full-analytics) for tenant ${tenantId}. Suppressing valuation cascade per admin request.`);
                    break;
                }

                // A category type/group edit only re-buckets analytics; holdings
                // and their values are unchanged.
                if (data.analyticsOnly) {
                    logger.info(`[Event] Analytics recalculation complete (analytics-only) for tenant ${tenantId}. No valuation needed.`);
                    break;
                }

                if (isFullRebuild) {
                    // This is a full rebuild, so trigger a full valuation for ALL assets.
                    // The valuation worker will now handle cash vs. non-cash assets correctly.
                    // `value-all-assets` carries `_rebuildMeta` through so its
                    // completion handler can release the full-portfolio
                    // single-flight lock (see `utils/rebuildLock.js`). The
                    // loan processors run independently and don't gate lock
                    // release.
                    //
                    // Organic cascades are deduplicated per tenant: back-to-back
                    // imports otherwise stack several full valuations that run
                    // concurrently (portfolio concurrency is 5), each wiping and
                    // rebuilding the same history. Admin rebuilds (`_rebuildMeta`)
                    // are already single-flight via their lock and must never be
                    // dropped, or no job would complete to release that lock.
                    logger.info(`Analytics recalculation complete (full) for tenant ${tenantId}. Enqueuing full valuation for ALL assets.`);
                    const valuationJob = await getPortfolioQueue().add(
                        'value-all-assets',
                        { tenantId, ...carry, ...(_rebuildMeta ? { _rebuildMeta } : {}) },
                        _rebuildMeta ? {} : fullValuationDedupOpts(tenantId),
                    );
                    logger.info(`[Event] value-all-assets for tenant ${tenantId} → job ${valuationJob?.id} (an existing job id means the request was deduplicated).`);
                    await getPortfolioQueue().add('process-amortizing-loan', { tenantId, ...carry });
                    await getPortfolioQueue().add('process-simple-liability', { tenantId, ...carry });
                } else if (portfolioItemIds && portfolioItemIds.length > 0) {
                    // This is a true scoped update (e.g., from a manual transaction).
                    logger.info(`Analytics recalculation complete (scoped) for tenant ${tenantId}. Enqueuing scoped valuation.`);
                    await getPortfolioQueue().add('value-portfolio-items', { tenantId, portfolioItemIds, ...carry });
                }
                break;
            }

            case 'TAG_ASSIGNMENT_MODIFIED': {
                const { tenantId: tagTenantId, transactionScopes } = data;
                if (!tagTenantId) {
                    logger.warn('TAG_ASSIGNMENT_MODIFIED event is missing tenantId.');
                    return;
                }
                // Route through the existing analytics queue as a scoped update.
                // The analytics worker now populates both regular and tag analytics in one pass.
                logger.info(`[Event] Tag assignment modified for tenant ${tagTenantId}. Scheduling scoped analytics.`);
                await scheduleDebouncedJob(
                    getAnalyticsQueue(),
                    'scoped-update-analytics',
                    { tenantId: tagTenantId, scopes: transactionScopes || [], ...carry },
                    'scopes',
                    DEBOUNCE_DELAY_SECONDS,
                    DEBOUNCE_MERGERS['scoped-update-analytics']
                );
                break;
            }

            case 'PORTFOLIO_STALE_REVALUATION': {
                const { tenantId: staleTenantId } = data;
                if (!staleTenantId) {
                    logger.warn('PORTFOLIO_STALE_REVALUATION event is missing tenantId.');
                    return;
                }
                // Debounce with a 30-minute window per tenant to prevent rapid re-triggers
                // (e.g., user refreshing the portfolio page multiple times)
                // NOTE: We intentionally skip `process-cash-holdings` here. Cash holdings
                // haven't changed (no new transactions), and that job emits
                // CASH_HOLDINGS_PROCESSED which cascades into a full analytics rebuild +
                // a second valuation run. The `value-all-assets` job already handles cash
                // assets via its forward-fill logic in the valuation engine.
                // Use a date-scoped jobId so BullMQ deduplicates within the same day.
                // This prevents the infinite-rebuild loop where `value-all-assets` deletes
                // all history (triggering another staleness check) before it finishes rebuilding.
                const today = new Date().toISOString().split('T')[0];
                const dedupePrefix = `stale-revalue-${staleTenantId}-${today}`;

                logger.info(`[Event] Portfolio history stale for tenant ${staleTenantId}. Scheduling on-demand revaluation (dedupe: ${dedupePrefix}).`);
                await scheduleDebouncedJob(
                    getPortfolioQueue(),
                    'value-all-assets',
                    { tenantId: staleTenantId, needsRevaluation: [true], ...carry },
                    'needsRevaluation',
                    1800, // 30 minutes
                    DEBOUNCE_MERGERS['value-all-assets']
                );
                await getPortfolioQueue().add('process-simple-liability', { tenantId: staleTenantId, ...carry }, { jobId: `${dedupePrefix}-liability` });
                await getPortfolioQueue().add('process-amortizing-loan', { tenantId: staleTenantId, ...carry }, { jobId: `${dedupePrefix}-amortizing` });
                break;
            }

            case 'TENANT_CURRENCY_SETTINGS_UPDATED': {
                const { tenantId } = data;
                if (!tenantId) {
                    logger.warn('TENANT_CURRENCY_SETTINGS_UPDATED event is missing tenantId.');
                    return;
                }
                logger.info(`[Event] Received TENANT_CURRENCY_SETTINGS_UPDATED for tenant ${tenantId}. Scheduling full portfolio rebuild.`);

                // Schedule a full portfolio rebuild. The chain will handle analytics and valuation.
                await scheduleDebouncedJob(
                    getPortfolioQueue(),
                    'process-portfolio-changes',
                    { tenantId, needsSync: [true], ...carry },
                    'needsSync',
                    DEBOUNCE_DELAY_SECONDS * 2,
                    DEBOUNCE_MERGERS['process-portfolio-changes']
                );

                break;
            }

            case 'CATEGORY_CLASSIFICATION_CHANGED': {
                // A used category's type or group was edited (PUT /api/categories).
                // Analytics caches are keyed by type and group, so they are rebuilt.
                // Moving into or out of Investments/Debt also creates or drops
                // holdings: then the full portfolio chain runs, which ends in the
                // same full analytics rebuild plus a valuation.
                const { tenantId, categoryId, portfolioImpact } = data;
                if (!tenantId) {
                    logger.warn('CATEGORY_CLASSIFICATION_CHANGED event is missing tenantId.');
                    return;
                }
                if (portfolioImpact) {
                    logger.info(`[Event] Category ${categoryId} moved into/out of a portfolio type for tenant ${tenantId}. Scheduling full portfolio rebuild.`);
                    await scheduleDebouncedJob(
                        getPortfolioQueue(),
                        'process-portfolio-changes',
                        { tenantId, needsSync: [true], ...carry },
                        'needsSync',
                        DEBOUNCE_DELAY_SECONDS * 2,
                        DEBOUNCE_MERGERS['process-portfolio-changes']
                    );
                } else {
                    logger.info(`[Event] Category ${categoryId} type/group changed for tenant ${tenantId}. Scheduling full analytics rebuild.`);
                    await scheduleDebouncedJob(
                        getAnalyticsQueue(),
                        'full-rebuild-analytics',
                        { tenantId, needsRecalc: [true], analyticsOnly: true, ...carry },
                        'needsRecalc',
                        DEBOUNCE_DELAY_SECONDS,
                        DEBOUNCE_MERGERS['full-rebuild-analytics']
                    );
                }
                break;
            }

            case 'SUBSCRIPTION_DETECTION_REQUESTED': {
                // User-initiated recurring-charge detection: "Scan now" on the
                // Subscriptions page (mode: 'incremental') or "Full history scan"
                // in Settings → Maintenance (mode: 'full'). Cooldown is enforced
                // in the API route, not here.
                const { tenantId: subTenantId, mode: subMode = 'incremental' } = data;
                if (!subTenantId) {
                    logger.warn('SUBSCRIPTION_DETECTION_REQUESTED event is missing tenantId.');
                    return;
                }
                logger.info(`[Event] Scheduling subscription detection for tenant ${subTenantId} (mode: ${subMode}).`);
                await getSubscriptionDetectionQueue().add(
                    'detect-tenant',
                    { tenantId: subTenantId, mode: subMode, source: 'api', ...carry },
                    { jobId: `subs-ondemand-${subTenantId}-${Date.now()}` },
                );
                break;
            }

            case 'MANUAL_REBUILD_REQUESTED': {
                // Admin-triggered rebuild from the settings Maintenance UI.
                // Unlike the other event types (which carry implicit cause
                // semantics — e.g. "currency settings changed"), this event
                // is an explicit operator request that can target one of
                // four scopes. The `_rebuildMeta` marker attached to the
                // downstream job data lets us filter BullMQ's completed
                // queue for rebuild history, and per-job `removeOnComplete`
                // overrides keep that history available for 30 days
                // without bloating Redis with every routine cron run.
                const { tenantId, scope, requestedBy, requestedAt, payload } = data;
                if (!tenantId || !scope) {
                    logger.warn('MANUAL_REBUILD_REQUESTED event is missing tenantId or scope.');
                    return;
                }

                const rebuildMeta = {
                    requestedBy: requestedBy || null,
                    requestedAt: requestedAt || new Date().toISOString(),
                    rebuildType: scope,
                };
                // 30-day retention specifically for manual rebuilds so the
                // maintenance-tab history can show last month's operations.
                const RETENTION_SECONDS = 30 * 24 * 3600;
                const retentionOpts = {
                    removeOnComplete: { age: RETENTION_SECONDS },
                    removeOnFail: { age: RETENTION_SECONDS },
                };
                // Dedupe ID: timestamp-per-scope lets the same admin re-run
                // a rebuild after a completed one finishes, while preventing
                // double-clicks from double-enqueueing.
                const jobId = `manual-rebuild-${scope}-${tenantId}-${Date.now()}`;

                logger.info(`[Event] MANUAL_REBUILD_REQUESTED received`, { tenantId, scope, requestedBy });

                switch (scope) {
                    case 'full-portfolio': {
                        // Kicks off the same cascade as TENANT_CURRENCY_SETTINGS_UPDATED:
                        // process-portfolio-changes → cash-holdings → full-rebuild-analytics → value-all-assets.
                        await getPortfolioQueue().add(
                            'process-portfolio-changes',
                            { tenantId, ...carry, _rebuildMeta: rebuildMeta },
                            { jobId, ...retentionOpts },
                        );
                        break;
                    }
                    case 'full-analytics': {
                        // Jumps straight to a full analytics rebuild, skipping
                        // the portfolio-changes leg. Use when analytics cache
                        // is stale but valuations are already current (e.g.
                        // the March-rows-missing scenario from 2026-04-22).
                        await getAnalyticsQueue().add(
                            'full-rebuild-analytics',
                            { tenantId, ...carry, _rebuildMeta: rebuildMeta },
                            { jobId, ...retentionOpts },
                        );
                        break;
                    }
                    case 'scoped-analytics': {
                        // Scoped analytics rebuild from a given start date.
                        // Matches the existing `scope.earliestDate` shape
                        // consumed by analyticsWorker's Pass 1/2 filters.
                        const { earliestDate } = payload || {};
                        if (!earliestDate) {
                            logger.warn('MANUAL_REBUILD_REQUESTED (scoped-analytics) missing payload.earliestDate.');
                            return;
                        }
                        await getAnalyticsQueue().add(
                            'scoped-update-analytics',
                            {
                                tenantId,
                                scopes: [{ earliestDate }],
                                ...carry,
                                _rebuildMeta: rebuildMeta,
                            },
                            { jobId, ...retentionOpts },
                        );
                        break;
                    }
                    case 'single-asset': {
                        // Re-value one or more portfolio items (asset). Uses the
                        // existing `value-portfolio-items` job which accepts a
                        // `portfolioItemIds` array. Accepts either the legacy
                        // scalar `portfolioItemId` or the newer `portfolioItemIds`
                        // array (sent when the same symbol spans multiple accounts).
                        const { portfolioItemId, portfolioItemIds } = payload || {};
                        const ids = portfolioItemIds?.length
                            ? portfolioItemIds
                            : portfolioItemId ? [portfolioItemId] : [];
                        if (ids.length === 0) {
                            logger.warn('MANUAL_REBUILD_REQUESTED (single-asset) missing payload.portfolioItemId(s).');
                            return;
                        }
                        await getPortfolioQueue().add(
                            'value-portfolio-items',
                            {
                                tenantId,
                                portfolioItemIds: ids,
                                ...carry,
                                _rebuildMeta: rebuildMeta,
                            },
                            { jobId, ...retentionOpts },
                        );
                        break;
                    }
                    case 'security-data': {
                        // Maintenance "Refresh my securities data" (#77): refresh every
                        // stock/ETF symbol this tenant holds, not just missing/stale.
                        await enqueueTenantSecuritiesRefresh(
                            tenantId,
                            { force: true, ...carry, _rebuildMeta: rebuildMeta },
                            { jobId, ...retentionOpts },
                        );
                        break;
                    }
                    default:
                        logger.warn(`Unknown MANUAL_REBUILD_REQUESTED scope: ${scope}`);
                }
                break;
            }

            default:
                logger.warn(`Unknown event job name: ${name}`);
        }
    } catch (error) {
        logger.error(`Error processing event ${name} for job ${job.id}:`, { error: describeError(error), tenantId: job.data?.tenantId });
        throw error;
    }
};

const startEventSchedulerWorker = () => {
    logger.info('Starting Event Scheduler Worker...');
    const worker = new Worker(EVENTS_QUEUE_NAME, processEventJob, {
        connection: getRedisConnection(),
        concurrency: 1, // Process events one by one to maintain order and debounce logic
    });

    worker.on('completed', (job) => { logger.info(`Event job completed: ${job.name}`); });
    worker.on('failed', (job, err) => {
        reportWorkerFailure({
            workerName: 'eventSchedulerWorker',
            job,
            error: err,
            extra: { jobData: job?.data },
        });
    });

    // Processing status (#100): running / progress / completed / final failure.
    trackWorker(worker, EVENTS_QUEUE_NAME);

    // Return worker reference so index.js can close it before disconnecting Redis
    return worker;
};

module.exports = { startEventSchedulerWorker, enqueueEvent, processEventJob }; 