const { Worker } = require('bullmq');
const prisma = require('../../prisma/prisma');
const { getRedisConnection } = require('../utils/redis');
const logger = require('../utils/logger');
const categorizationService = require('../services/categorizationService');
const { warmDescriptionCache } = require('../utils/descriptionCache');
const { getCategoriesForTenant } = require('../utils/categoryCache');
const { getPlaidProcessingQueue } = require('../queues/plaidProcessingQueue');
const { isRateLimitError } = require('../services/llm');
const { computeTransactionHash, buildDuplicateHashSet } = require('../utils/transactionHash');
const { reportWorkerFailure } = require('../utils/workerFailureReporter');
const { loadPLimit } = require('../utils/loadPLimit');
const { trackWorker } = require('../utils/activityTracker');
const { bankTxLabel } = require('@bliss/shared/bank-tx-label');
const {
    DEFAULT_AUTO_PROMOTE_THRESHOLD,
    isAutoPromotable,
    DEFAULT_REVIEW_THRESHOLD,
    TOP_N_SEEDS,
    PHASE2_CONCURRENCY,
    MANDATORY_ENRICHMENT_HINTS,
} = require('../config/classificationConfig');
const { describeError } = require('@bliss/shared/log-safety');

// processingHints that indicate an investment transaction requiring enrichment.
// MANUAL is deliberately excluded — see the comment on MANDATORY_ENRICHMENT_HINTS
// in classificationConfig.js.
const INVESTMENT_HINTS = new Set(MANDATORY_ENRICHMENT_HINTS);

const QUEUE_NAME = 'plaid-processing';
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3001';
const BACKEND_API_KEY = process.env.INTERNAL_API_KEY;

let worker;

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Normalize description for frequency grouping */
function normalizeDescription(name) {
    return (name || '').toLowerCase().trim().replace(/\s+/g, ' ');
}

/**
 * Group rows by normalized description.
 * Returns Map<normalizedName, PlaidTransaction[]>
 */
function buildFrequencyMap(rows) {
    const map = new Map();
    for (const row of rows) {
        const key = normalizeDescription(row.name);
        if (!map.has(key)) map.set(key, []);
        map.get(key).push(row);
    }
    return map;
}

/**
 * Check if a PlaidTransaction is a hash-duplicate of an existing manual transaction.
 * If so, marks it as DUPLICATE and returns true. Caller should return early.
 *
 * This runs for ALL classification paths (auto-promote, CLASSIFIED, seedHeld)
 * so duplicates are caught regardless of confidence level or category type.
 */
async function checkHashDuplicate(plaidTx, result, ctx) {
    const { accountByPlaidAccountId, existingByExternalId, hashSetByAccountId, counters, provider } = ctx;

    const localAccount = accountByPlaidAccountId.get(plaidTx.plaidAccountId) ?? null;
    if (!localAccount) return false;

    // Already linked by externalId — not a manual-entry duplicate
    const existing = existingByExternalId.get(plaidTx.plaidTransactionId) ?? null;
    if (existing) return false;

    const hashSet = hashSetByAccountId.get(localAccount.id);
    if (!hashSet) return false;

    const txDate = new Date(plaidTx.date);
    const absAmount = Math.abs(Number(plaidTx.amount));
    // Provider-aware label (#132, D3): Enable Banking rows hash on the joined
    // remittance text, Plaid rows on merchantName || name (unchanged).
    const hash = computeTransactionHash(
        txDate,
        bankTxLabel(plaidTx, provider),
        absAmount,
        localAccount.id
    );

    if (!hashSet.has(hash)) return false;

    // Duplicate of a manually-entered transaction — mark as duplicate
    await prisma.plaidTransaction.update({
        where: { id: plaidTx.id },
        data: {
            suggestedCategoryId: result.categoryId,
            aiConfidence: result.confidence,
            classificationSource: result.source,
            promotionStatus: 'DUPLICATE',
            processed: true,
        },
    });
    counters.totalClassified++;
    counters.totalDuplicates++;
    logger.info(`Plaid tx ${plaidTx.id} hash-dedup: matches existing manual transaction`);
    return true;
}

/**
 * Apply a pre-computed classification result to a single PlaidTransaction row.
 * Handles auto-promote (creating a Transaction record) or CLASSIFIED staging.
 * Mutates ctx.counters and ctx.feedbackCalls in-place.
 */
async function processRowWithResult(plaidTx, result, ctx) {
    const {
        tenantId, autoPromoteThreshold, categoryById,
        accountByPlaidAccountId, existingByExternalId,
        counters, feedbackCalls, provider,
    } = ctx;

    const suggestedCategory = categoryById.get(result.categoryId);
    const isInvestmentCategory = suggestedCategory &&
        suggestedCategory.type === 'Investments' &&
        INVESTMENT_HINTS.has(suggestedCategory.processingHint);

    // ─── Hash-based dedup: catch manual-entry duplicates (ALL paths) ────
    // Must run BEFORE auto-promote so sub-threshold and investment txs are also checked.
    if (await checkHashDuplicate(plaidTx, result, ctx)) return;

    // EXACT_MATCH, VECTOR_MATCH and LLM are eligible for auto-promote;
    // VECTOR_MATCH_GLOBAL never is (#78 M2, isAutoPromotable).
    // Investment transactions are NEVER auto-promoted — require user enrichment.
    const shouldAutoPromote = !isInvestmentCategory && isAutoPromotable(result, autoPromoteThreshold);

    if (shouldAutoPromote) {
        const localAccount = accountByPlaidAccountId.get(plaidTx.plaidAccountId) ?? null;
        if (localAccount) {
            const txDate = new Date(plaidTx.date);
            const year = txDate.getFullYear();
            const month = txDate.getMonth() + 1;
            const day = txDate.getDate();
            const quarter = `Q${Math.ceil(month / 3)}`;
            const plaidAmount = Number(plaidTx.amount);
            const isDebit = plaidAmount > 0;
            const absAmount = Math.abs(plaidAmount);

            const existing = existingByExternalId.get(plaidTx.plaidTransactionId) ?? null;

            if (!existing) {
                let newTxId;
                await prisma.$transaction(async (tx) => {
                    const newTx = await tx.transaction.create({
                        data: {
                            transaction_date: txDate,
                            year, quarter, month, day,
                            categoryId: result.categoryId,
                            description: bankTxLabel(plaidTx, provider),
                            details: plaidTx.name,
                            debit: isDebit ? absAmount : null,
                            credit: isDebit ? null : absAmount,
                            currency: plaidTx.isoCurrencyCode || 'USD',
                            accountId: localAccount.id,
                            tenantId,
                            source: 'PLAID',
                            externalId: plaidTx.plaidTransactionId,
                        },
                    });

                    await tx.plaidTransaction.update({
                        where: { id: plaidTx.id },
                        data: {
                            suggestedCategoryId: result.categoryId,
                            aiConfidence: result.confidence,
                            classificationSource: result.source,
                            classificationReasoning: result.reasoning || null,
                            promotionStatus: 'PROMOTED',
                            matchedTransactionId: newTx.id,
                            processed: true,
                        },
                    });

                    newTxId = newTx.id;
                });

                // Queue feedback — fired after full classification to avoid racing
                feedbackCalls.push([
                    bankTxLabel(plaidTx, provider),
                    result.categoryId,
                    tenantId,
                    newTxId,
                ]);

                counters.autoPromotedAccountIds.add(localAccount.id);
                if (!counters.autoPromotedMinYear || year < counters.autoPromotedMinYear) {
                    counters.autoPromotedMinYear = year;
                    counters.autoPromotedMinMonth = month;
                }
                counters.totalAutoPromoted++;
            } else {
                // Already promoted — just mark processed
                await prisma.plaidTransaction.update({
                    where: { id: plaidTx.id },
                    data: {
                        suggestedCategoryId: result.categoryId,
                        aiConfidence: result.confidence,
                        classificationSource: result.source,
                        classificationReasoning: result.reasoning || null,
                        promotionStatus: 'PROMOTED',
                        matchedTransactionId: existing.id,
                        processed: true,
                    },
                });
            }

            counters.totalClassified++;
            return;
        }
        // No linked account — fall through to CLASSIFIED
    }

    // ─── Standard CLASSIFIED path ─────────────────────────────────────────
    await prisma.plaidTransaction.update({
        where: { id: plaidTx.id },
        data: {
            suggestedCategoryId: result.categoryId,
            aiConfidence: result.confidence,
            classificationSource: result.source,
            classificationReasoning: result.reasoning || null,
            promotionStatus: 'CLASSIFIED',
            processed: true,
            // Investment enrichment flags
            ...(isInvestmentCategory && {
                requiresEnrichment: true,
                enrichmentType: 'INVESTMENT',
            }),
        },
    });

    counters.totalClassified++;
}

/**
 * Record a classification failure for a row: one silent auto-retry, then terminal FAILED.
 * First failure leaves processed=false/promotionStatus=PENDING so the row is picked up again
 * by the next job run (see the end-of-job requeue below) — invisible to the user. Second
 * failure marks the row processed=true/promotionStatus='FAILED', surfacing it in Review.
 * Mutates ctx.counters in-place.
 */
async function handleClassificationFailure(row, errorMessage, ctx) {
    const { counters } = ctx;
    const truncatedError = errorMessage.substring(0, 500);

    if ((row.classificationRetryCount || 0) < 1) {
        await prisma.plaidTransaction.update({
            where: { id: row.id },
            data: {
                classificationRetryCount: { increment: 1 },
                processingError: truncatedError,
            },
        });
        counters.totalRetryScheduled++;
    } else {
        await prisma.plaidTransaction.update({
            where: { id: row.id },
            data: {
                processed: true,
                promotionStatus: 'FAILED',
                processingError: truncatedError,
            },
        });
        counters.totalFailed++;
    }
}

/**
 * Classify a row via the 4-tier waterfall, then stage it.
 * Used in Phase 2 where each row gets its own classify() call.
 */
async function classifyAndStageRow(plaidTx, ctx) {
    const { tenantId, reviewThreshold, counters } = ctx;
    try {
        const result = await categorizationService.classify(
            plaidTx.name,
            plaidTx.merchantName,
            tenantId,
            reviewThreshold,
            plaidTx.category,
            // Amount + currency improve LLM disambiguation for ambiguous merchants.
            // Plaid stores `amount` as positive-debit; classification doesn't care
            // about sign so the magnitude is enough.
            { amount: plaidTx.amount, currency: plaidTx.isoCurrencyCode },
        );
        await processRowWithResult(plaidTx, result, ctx);
    } catch (classifyError) {
        if (isRateLimitError(classifyError)) {
            // Transient error — leave processed=false so the row is retried on the next job run.
            // The job re-queues itself (see below) after Phase 2 when rate-limited rows exist.
            logger.warn(
                `Rate limit hit for PlaidTransaction ${plaidTx.id} — deferring to next run`
            );
            counters.totalRateLimited++;
            return;
        }
        logger.warn(
            `classifyAndStageRow failed for PlaidTransaction ${plaidTx.id}: ${describeError(classifyError)}`
        );
        await handleClassificationFailure(plaidTx, classifyError.message, ctx);
    }
}

/**
 * Merge this run's outcome into the sync log that triggered it (Enable Banking
 * passes `syncLogId`), so the log reports how many rows were hash-duplicates
 * (#132). Best effort: the classification itself already succeeded.
 */
async function recordOutcomeOnSyncLog(syncLogId, plaidItemId, counters) {
    if (!syncLogId) return;
    try {
        const log = await prisma.plaidSyncLog.findFirst({
            where: { id: syncLogId, plaidItemId },
            select: { id: true, details: true },
        });
        if (!log) return;
        const details = (log.details && typeof log.details === 'object') ? log.details : {};
        await prisma.plaidSyncLog.update({
            where: { id: log.id },
            data: {
                details: {
                    ...details,
                    duplicates: (details.duplicates || 0) + counters.totalDuplicates,
                    autoPromoted: (details.autoPromoted || 0) + counters.totalAutoPromoted,
                    classified: (details.classified || 0) + counters.totalClassified,
                },
            },
        });
    } catch (err) {
        logger.warn(`Failed to record classification outcome on sync log ${syncLogId}: ${describeError(err)}`);
    }
}

/**
 * Whether Phase 1 may hold rows back for the Quick Seed interview.
 * Only for a Plaid INITIAL_SYNC: the user is present in the Plaid connect
 * modal, which is where the interview runs. Historical backfills and manual
 * resyncs may run while the user is offline, and Enable Banking (#132) has no
 * interview step at all — held rows would silently pile up as PENDING,
 * invisible in Transaction Review.
 */
function seedHoldAllowed(source, provider) {
    if (provider === 'ENABLE_BANKING') return false;
    return !source || source === 'INITIAL_SYNC';
}

/**
 * Enable Banking rows held back for a seed interview by an earlier run stay
 * PENDING and never appear in Transaction Review (the interview only exists in
 * the Plaid connect modal). Release them so the current run classifies them.
 * @returns {Promise<number>} rows released
 */
async function releaseSeedHolds(plaidItemId, provider) {
    if (provider !== 'ENABLE_BANKING') return 0;
    const released = await prisma.plaidTransaction.updateMany({
        where: { plaidItemId, seedHeld: true, processed: false },
        data: { seedHeld: false },
    });
    if (released.count > 0) {
        logger.info(`Released ${released.count} seed-held Enable Banking row(s) for PlaidItem ${plaidItemId}`);
    }
    return released.count;
}

// ─── Worker ───────────────────────────────────────────────────────────────────

const startPlaidProcessorWorker = () => {
    const connection = getRedisConnection();

    worker = new Worker(QUEUE_NAME, async (job) => {
        logger.info(`Starting classification job ${job.name} for Plaid Item: ${job.data.plaidItemId}`);
        const { plaidItemId, source, syncLogId } = job.data;

        const pLimit = await loadPLimit();

        try {
            // ─── Setup ────────────────────────────────────────────────────────
            const plaidItem = await prisma.plaidItem.findUnique({
                where: { id: plaidItemId },
                select: { tenantId: true, provider: true },
            });

            if (!plaidItem) {
                logger.error(`PlaidItem ${plaidItemId} not found — skipping job`);
                return;
            }

            const { tenantId } = plaidItem;
            const provider = plaidItem.provider || 'PLAID';
            const allowSeedHeld = seedHoldAllowed(source, provider);

            // Thresholds are business rules for the whole tenant
            const tenant = await prisma.tenant.findUnique({
                where: { id: tenantId },
                select: { autoPromoteThreshold: true, reviewThreshold: true },
            });
            const autoPromoteThreshold = tenant?.autoPromoteThreshold ?? DEFAULT_AUTO_PROMOTE_THRESHOLD;
            const reviewThreshold = tenant?.reviewThreshold ?? DEFAULT_REVIEW_THRESHOLD;

            // Pre-warm in-memory description cache (O(1) Tier 1 lookups)
            await warmDescriptionCache(tenantId);

            // Pre-fetch tenant categories for investment detection
            const tenantCategories = await getCategoriesForTenant(tenantId);
            const categoryById = new Map(tenantCategories.map(c => [c.id, c]));

            // Pre-fetch tenant accounts — avoids N DB queries inside the loops
            const tenantAccounts = await prisma.account.findMany({
                where: { tenantId, plaidAccountId: { not: null } },
                select: { id: true, plaidAccountId: true },
            });
            const accountByPlaidAccountId = new Map(
                tenantAccounts.map(a => [a.plaidAccountId, a])
            );

            // Shared counters (Node.js single-threaded: safe to mutate from concurrent async)
            const counters = {
                totalClassified: 0,
                totalAutoPromoted: 0,
                totalFailed: 0,
                totalRateLimited: 0, // rows skipped due to 429 — left as processed=false for retry
                totalRetryScheduled: 0, // rows given their one silent auto-retry — left as processed=false
                totalDuplicates: 0, // rows marked DUPLICATE by hash dedup
                autoPromotedAccountIds: new Set(),
                autoPromotedMinYear: null,
                autoPromotedMinMonth: null,
            };
            const feedbackCalls = [];

            // ─── Enable Banking: release rows held by an earlier run (#132) ───
            await releaseSeedHolds(plaidItemId, provider);

            // ─── Fetch all pending rows upfront ───────────────────────────────
            const allPending = await prisma.plaidTransaction.findMany({
                where: { plaidItemId, processed: false, promotionStatus: 'PENDING' },
                select: {
                    id: true, name: true, merchantName: true,
                    amount: true, date: true, isoCurrencyCode: true,
                    plaidAccountId: true, plaidTransactionId: true, category: true,
                    classificationRetryCount: true,
                },
            });

            if (allPending.length === 0) {
                logger.info(`No pending transactions for PlaidItem ${plaidItemId} — setting seedReady`);
                await prisma.plaidItem.update({ where: { id: plaidItemId }, data: { seedReady: true } });
                await recordOutcomeOnSyncLog(syncLogId, plaidItemId, counters);
                return;
            }

            // Batch dedup: O(1) map lookup replaces N transaction.findUnique() calls
            const allExternalIds = allPending.map(t => t.plaidTransactionId);
            const existingTxs = await prisma.transaction.findMany({
                where: { externalId: { in: allExternalIds } },
                select: { externalId: true, id: true },
            });
            const existingByExternalId = new Map(existingTxs.map(t => [t.externalId, t]));

            // ─── Hash-based dedup (catches manually-entered duplicates) ─────────
            // Build per-account hash sets so Plaid promotion detects transactions
            // that already exist from manual entry (which have externalId = null).
            const uniqueAccountIds = new Set();
            for (const row of allPending) {
                const localAccount = accountByPlaidAccountId.get(row.plaidAccountId);
                if (localAccount) uniqueAccountIds.add(localAccount.id);
            }
            // Compute date range from pending transactions to narrow dedup query
            const plaidDates = allPending.map(p => new Date(p.date)).filter(d => !isNaN(d.getTime()));
            const plaidMinDate = plaidDates.length > 0 ? new Date(Math.min(...plaidDates.map(d => d.getTime()))) : null;
            const plaidMaxDate = plaidDates.length > 0 ? new Date(Math.max(...plaidDates.map(d => d.getTime()))) : null;

            const hashSetByAccountId = new Map();
            for (const accountId of uniqueAccountIds) {
                hashSetByAccountId.set(accountId, await buildDuplicateHashSet(tenantId, accountId, plaidMinDate, plaidMaxDate));
            }

            const ctx = {
                tenantId, autoPromoteThreshold, reviewThreshold,
                categoryById, accountByPlaidAccountId, existingByExternalId,
                hashSetByAccountId, counters, feedbackCalls, provider,
            };

            // ─── PHASE 1: Frequency-First Seed Classification ─────────────────
            // Classify one representative per unique description (most-frequent first).
            // EXACT_MATCH or any result >= autoPromoteThreshold: stage immediately (auto-promotes).
            // LLM / VECTOR_MATCH below autoPromoteThreshold: hold with seedHeld=true for interview.
            // Phase 1 stops once TOP_N_SEEDS held seeds are found or all descriptions exhausted.
            const freqMap = buildFrequencyMap(allPending);
            const sortedDesc = [...freqMap.entries()].sort((a, b) => b[1].length - a[1].length);

            let seedCount = 0;
            const phase1Start = Date.now();

            for (const [, rows] of sortedDesc) {
                if (seedCount >= TOP_N_SEEDS) break;

                const rep = rows[0];
                try {
                    // ONE classify() call per unique description — all rows in the group
                    // share the result (the waterfall already caches via addDescriptionEntry).
                    // Amount + currency from the representative row improve LLM
                    // disambiguation; sharing across the group is fine because the
                    // grouping key already locks down the description, and amount
                    // variation within a single merchant rarely flips category.
                    const result = await categorizationService.classify(
                        rep.name, rep.merchantName, tenantId, reviewThreshold, rep.category,
                        { amount: rep.amount, currency: rep.isoCurrencyCode },
                    );

                    // Process immediately if:
                    //   - EXACT_MATCH: always trusted (user's own confirmed history)
                    //   - Any source with confidence >= autoPromoteThreshold: will auto-promote anyway
                    //   - allowSeedHeld is false (historical sync / manual resync — user not present)
                    // Otherwise hold for the Quick Seed interview (seedHeld=true) — INITIAL_SYNC only:
                    //   - LLM results (regardless of confidence — less reliable source)
                    //   - VECTOR_MATCH / VECTOR_MATCH_GLOBAL below autoPromoteThreshold
                    const shouldProcessImmediately =
                        !allowSeedHeld ||
                        result.source === 'EXACT_MATCH' ||
                        isAutoPromotable(result, autoPromoteThreshold);

                    if (shouldProcessImmediately) {
                        for (const row of rows) {
                            await processRowWithResult(row, result, ctx);
                        }
                    } else {
                        // Hold back — store the suggestion WITHOUT staging.
                        // Phase 2 skips these rows (seedHeld = true).
                        // confirm-seeds promotes them once the user confirms.
                        // But first: check each row for hash-duplicates before holding.
                        const holdIds = [];
                        for (const row of rows) {
                            if (await checkHashDuplicate(row, result, ctx)) continue;
                            holdIds.push(row.id);
                        }
                        if (holdIds.length > 0) {
                            await prisma.plaidTransaction.updateMany({
                                where: { id: { in: holdIds } },
                                data: {
                                    suggestedCategoryId: result.categoryId,
                                    aiConfidence: result.confidence,
                                    classificationSource: result.source, // LLM | VECTOR_MATCH | VECTOR_MATCH_GLOBAL
                                    classificationReasoning: result.reasoning || null,
                                    seedHeld: true,
                                    // processed: false and promotionStatus: 'PENDING' remain as-is
                                },
                            });
                            seedCount++;
                        }
                        const dedupCount = rows.length - holdIds.length;
                        logger.info(
                            `[Phase 1] Item ${plaidItemId}: holding ${holdIds.length} row(s) ` +
                            `(source=${result.source}, confidence=${result.confidence.toFixed(3)}, seedCount=${seedCount})` +
                            (dedupCount > 0 ? ` — ${dedupCount} duplicate(s) removed` : '')
                        );
                    }
                } catch (classifyError) {
                    logger.warn(`Phase 1 classify failed for PlaidTransaction ${rep.id} (${rows.length} row(s), item ${plaidItemId}): ${describeError(classifyError)}`);
                    for (const row of rows) {
                        await handleClassificationFailure(row, classifyError.message, ctx);
                    }
                }
            }

            logger.info(
                `[Phase 1] Item ${plaidItemId}: ${seedCount} seeds held (LLM+VECTOR below threshold), ` +
                `${counters.totalClassified} classified/auto-promoted in ${Date.now() - phase1Start}ms`
            );

            // ─── Signal frontend: Quick Seed interview can be shown ────────────
            // seedReady = true even if seedCount = 0 (all hit Tier 1/2 — interview skipped)
            await prisma.plaidItem.update({ where: { id: plaidItemId }, data: { seedReady: true } });

            // ─── PHASE 2: Parallel Classification of Remaining Rows ───────────
            // Rows not touched by Phase 1 — sorted ASCENDING by frequency.
            // Rarest merchants classified first (LLM inevitable, no cache benefit to delay).
            // Semi-frequent descriptions processed last, maximizing the window for user's
            // seed confirmations to propagate into Tier 1 cache + Tier 2 vector index.
            const remainingPending = await prisma.plaidTransaction.findMany({
                where: {
                    plaidItemId,
                    processed: false,
                    promotionStatus: 'PENDING',
                    seedHeld: false, // Exclude Phase 1 seeds — they wait for user confirmation in the interview
                },
                select: {
                    id: true, name: true, merchantName: true,
                    amount: true, date: true, isoCurrencyCode: true,
                    plaidAccountId: true, plaidTransactionId: true, category: true,
                    classificationRetryCount: true,
                },
            });

            if (remainingPending.length > 0) {
                const phase2FreqMap = buildFrequencyMap(remainingPending);
                // ASCENDING: least-frequent groups first → most-frequent last
                const sortedAsc = [...phase2FreqMap.entries()]
                    .sort((a, b) => a[1].length - b[1].length)
                    .flatMap(([, rows]) => rows);

                const limit = pLimit(PHASE2_CONCURRENCY);
                const phase2Start = Date.now();

                await Promise.all(
                    sortedAsc.map(row => limit(() => classifyAndStageRow(row, ctx)))
                );

                logger.info(
                    `[Phase 2] Item ${plaidItemId}: ${remainingPending.length} rows in ${Date.now() - phase2Start}ms`
                );
            }

            logger.info(
                `Classification complete for Item ${plaidItemId}. ` +
                `${counters.totalClassified} classified, ` +
                `${counters.totalAutoPromoted} auto-promoted, ` +
                `${counters.totalFailed} failed, ` +
                `${counters.totalRetryScheduled} scheduled for silent retry, ` +
                `${counters.totalRateLimited} deferred (rate limited).`
            );

            // ─── Re-queue if rows were skipped due to rate limits or given their one silent retry ─
            // Both leave processed=false still — a fresh job will pick them up.
            // Delay 60s to let a transient blip (quota window, slow LLM call) clear before retrying.
            if (counters.totalRateLimited > 0 || counters.totalRetryScheduled > 0) {
                logger.info(
                    `Re-queuing PlaidItem ${plaidItemId} in 60s to retry ${counters.totalRateLimited} rate-limited ` +
                    `and ${counters.totalRetryScheduled} failed row(s)`
                );
                const retryQueue = getPlaidProcessingQueue();
                await retryQueue.add('PLAID_SYNC_COMPLETE', { plaidItemId, source, tenantId }, { delay: 60_000 });
            }

            // ─── Report the outcome on the originating sync log (#132) ─────────
            await recordOutcomeOnSyncLog(syncLogId, plaidItemId, counters);

            // ─── Fire deferred feedback calls (cache + vector embedding updates) ─
            for (const args of feedbackCalls) {
                categorizationService.recordFeedback(...args);
            }

            // ─── Emit TRANSACTIONS_IMPORTED for analytics / portfolio cache ────
            if (counters.totalAutoPromoted > 0 && counters.autoPromotedAccountIds.size > 0) {
                try {
                    const response = await fetch(`${BACKEND_URL}/api/events`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json',
                            'x-api-key': BACKEND_API_KEY,
                        },
                        body: JSON.stringify({
                            type: 'TRANSACTIONS_IMPORTED',
                            tenantId,
                            accountIds: [...counters.autoPromotedAccountIds],
                            dateScope: {
                                year: counters.autoPromotedMinYear,
                                month: counters.autoPromotedMinMonth,
                            },
                            source: 'PLAID_AUTO_PROMOTE',
                        }),
                    });
                    if (!response.ok) {
                        logger.warn(`TRANSACTIONS_IMPORTED event returned ${response.status}`);
                    }
                } catch (eventErr) {
                    logger.error(`Failed to emit TRANSACTIONS_IMPORTED after auto-promote: ${describeError(eventErr)}`);
                }
            }

        } catch (error) {
            logger.error(`Error processing Plaid Item ${plaidItemId}: ${describeError(error)}`);
            throw error;
        }
    }, {
        connection,
        concurrency: 1, // One Plaid item at a time to respect AI rate limits
        lockDuration: 600_000,  // 10 min — large syncs with 200+ transactions and LLM calls need time
        lockRenewTime: 150_000, // renew every 2.5 min (well before 10 min expiry)
    });

    worker.on('failed', (job, err) => {
        reportWorkerFailure({
            workerName: 'plaidProcessorWorker',
            job,
            error: err,
            extra: { plaidItemId: job?.data?.plaidItemId },
        });
    });

    logger.info(`Plaid Processor Worker started on queue: ${QUEUE_NAME}`);

    // Processing status (#100): running / progress / completed / final failure.
    trackWorker(worker, QUEUE_NAME);

    // Return worker reference so index.js can close it before disconnecting Redis
    return worker;
};

module.exports = {
    startPlaidProcessorWorker,
    normalizeDescription,
    buildFrequencyMap,
    handleClassificationFailure,
    checkHashDuplicate,
    processRowWithResult,
    recordOutcomeOnSyncLog,
    seedHoldAllowed,
    releaseSeedHolds,
};
