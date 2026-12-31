const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../../../prisma/prisma.js');
const logger = require('../../utils/logger');
const { carryOrigin } = require('../../utils/activityTracker');
const { generateAssetKey } = require('./asset-aggregator');
const { enqueueEvent } = require('../../queues/eventsQueue');
const { decrypt } = require('../../utils/encryption');
const { calculatePortfolioItemState } = require('../../utils/portfolioItemStateCalculator.js');
const { getRatesForDateRange } = require('../../services/currencyService.js');
const { pruneItemsPreservingTerms } = require('./income-terms-preserver');
const { processDebts } = require('./debt-processor');
const { isDebtItem } = require('../../utils/debtSchedule');
const { safeSymbol } = require('@bliss/shared/log-safety');

// Categories whose new holdings need SecurityMaster data (stocks & ETFs).
// `refresh-tenant-securities` is enqueued for them via PORTFOLIO_CHANGES_PROCESSED.
const SECURITY_PROCESSING_HINTS = new Set(['API_STOCK', 'API_FUND']);

/**
 * Creates ManualAssetValue records for each buy transaction of a MANUAL-source item,
 * using a running weighted average price (cumulative_cost / cumulative_qty).
 * This gives the valuation pipeline a concrete price to forward-fill from.
 *
 * @param {number} portfolioItemId - The PortfolioItem ID
 * @param {string} tenantId - The tenant ID
 * @param {Array<object>} transactions - Buy transactions sorted by date (ascending)
 */
const seedManualAssetValues = async (portfolioItemId, tenantId, transactions) => {
    let runningQty = new Decimal(0);
    let runningCost = new Decimal(0);
    const records = [];

    for (const tx of transactions) {
        if (!tx.debit || !new Decimal(tx.debit).gt(0)) continue; // Only buy txns

        const txQty = tx.assetQuantity ? new Decimal(tx.assetQuantity) : new Decimal(1);
        const txCost = new Decimal(tx.debit);

        runningQty = runningQty.plus(txQty);
        runningCost = runningCost.plus(txCost);

        records.push({
            assetId: portfolioItemId,
            tenantId,
            date: tx.transaction_date,
            value: runningCost.div(runningQty), // Weighted average per-unit price
            currency: tx.currency,
            notes: 'Auto-seeded from purchase transaction',
        });
    }

    if (records.length > 0) {
        await prisma.manualAssetValue.createMany({
            data: records,
            skipDuplicates: true,
        });
        logger.info(`[Sync] Auto-seeded ${records.length} ManualAssetValue records for portfolio item ${portfolioItemId}`);
    }

    return records.length;
};

// Stored state of an item that no longer has any transactions. Valuation then
// rebuilds its (now empty) history, so it stops contributing to totals.
const EMPTY_ITEM_STATE = {
    quantity: 0,
    costBasis: 0,
    realizedPnL: 0,
    currentValue: 0,
    totalInvested: 0,
    costBasisInUSD: 0,
    currentValueInUSD: 0,
    realizedPnLInUSD: 0,
    totalInvestedInUSD: 0,
    hasLotMismatch: false,
};

/**
 * Listing fields an existing holding must take from its transactions (#134).
 * A ticker can exist on several exchanges (NVD is Nvidia on Xetra and a 2x
 * short ETF on Nasdaq), and valuation prices the holding by its own exchange,
 * so a holding created before its MIC was known must pick it up later. The
 * newest ticker-keyed transaction carrying an exchange wins. Returns null when
 * nothing changes.
 */
const listingUpdateFor = (item, transactions) => {
    const source = [...transactions]
        .reverse()
        .find(tx => tx.exchange && tx.ticker === item.symbol);
    if (!source || source.exchange === item.exchange) return null;
    return {
        exchange: source.exchange,
        ...(source.isin && { isin: source.isin }),
        ...(source.assetCurrency && { assetCurrency: source.assetCurrency }),
    };
};

/**
 * A replacement is "clear" when the edit only re-keyed the same holding: same
 * category and either the same account (new description / ticker) or the same
 * symbol (moved to another account). Anything else (e.g. the transaction was
 * recategorised as an expense) may be a mistake the user will undo.
 */
const isClearReplacement = (oldItem, replacement) =>
    !!replacement &&
    replacement.id !== oldItem.id &&
    replacement.categoryId === oldItem.categoryId &&
    ((oldItem.accountId != null && replacement.accountId === oldItem.accountId) ||
        replacement.symbol === oldItem.symbol);

/**
 * After a scoped update moves a transaction off `itemId`, bring that item back in
 * line with its remaining history. Without this, re-keying the last transaction
 * of an item left an empty "ghost" holding still carrying its last market value.
 *
 * - Transactions remain → recalculate its Investment state or its debt balance.
 * - Empty, with a clear replacement → prune it like a full rebuild does; income
 *   & debt terms, the asset class override and user-entered manual values move
 *   to the replacement (see `income-terms-preserver.js`).
 * - Empty, no clear replacement → keep the item but zero its state, so user
 *   data (manual values, terms) survives an edit the user may revert.
 * - Empty after a DELETE (`pruneEmpty`) → prune it, as a full rebuild would.
 *   A delete is deliberate and there is no UI to remove a zeroed item, so it
 *   would only linger as a 0-value ghost. Income terms are detached (not lost);
 *   debt terms and manual values cascade with the item, as on a rebuild (#94).
 *
 * @returns {Promise<object|null>} the surviving item (to include in the blast
 *   radius, so valuation rebuilds its history), or null when pruned/not found.
 */
const reconcilePreviousItem = async (tenantId, itemId, replacement, { pruneEmpty = false } = {}) => {
    const previousItem = await prisma.portfolioItem.findFirst({
        where: { id: itemId, tenantId },
        include: { transactions: { orderBy: { transaction_date: 'asc' }, include: { category: true } }, category: true },
    });
    if (!previousItem) return null;

    if (previousItem.transactions.length > 0) {
        if (previousItem.category?.type === 'Investments') {
            const newState = await calculatePortfolioItemState(previousItem.transactions);
            await prisma.portfolioItem.update({ where: { id: itemId }, data: newState });
        } else if (isDebtItem(previousItem)) {
            await processDebts({ data: { tenantId, debts: [previousItem] } });
        }
        // The auto-seeded weighted-average prices still include the buy that just
        // left, and MANUAL valuation prices every unit with them. Re-seed from the
        // remaining buys; user-entered values are untouched.
        if (previousItem.source === 'MANUAL') {
            await prisma.manualAssetValue.deleteMany({
                where: { assetId: itemId, notes: 'Auto-seeded from purchase transaction' },
            });
            const remainingBuys = previousItem.transactions.filter((tx) => tx.debit && new Decimal(tx.debit).gt(0));
            await seedManualAssetValues(itemId, tenantId, remainingBuys);
        }
        return previousItem;
    }

    const toRef = (i) => ({ id: i.id, symbol: i.symbol, accountId: i.accountId, categoryId: i.categoryId });
    if (isClearReplacement(previousItem, replacement)) {
        logger.info(`[Scoped] Portfolio item ${itemId} (${safeSymbol(previousItem.symbol)}) was re-keyed to ${replacement.id} (${safeSymbol(replacement.symbol)}). Pruning orphan.`);
        await pruneItemsPreservingTerms(prisma, [toRef(previousItem)], [toRef(replacement)]);
        return null;
    }

    if (pruneEmpty) {
        logger.info(`[Delete] Portfolio item ${itemId} (${safeSymbol(previousItem.symbol)}) has no transactions left after a delete. Pruning it.`);
        await pruneItemsPreservingTerms(prisma, [toRef(previousItem)], []);
        return null;
    }

    logger.info(`[Scoped] Portfolio item ${itemId} (${safeSymbol(previousItem.symbol)}) has no transactions left and no clear replacement. Zeroing it instead of deleting.`);
    await prisma.portfolioItem.update({ where: { id: itemId }, data: EMPTY_ITEM_STATE });
    return previousItem;
};

const processPortfolioChanges = async (job) => {
    const { tenantId, transactionId, institutionId, accountIds, dateScopes, _rebuildMeta, previousPortfolioItemId, deletedTransaction } = job.data;

    // Thread the BullMQ lock heartbeat attached by `portfolioWorker`
    // through to `handleFullRebuild`'s inner loops. Without this,
    // `job.heartbeat` is out of scope inside the helper (which doesn't
    // receive `job` directly) and the loops crash with
    // `ReferenceError: job is not defined`.
    const heartbeat = job.heartbeat;
    // Processing status (#100): who started the chain, forwarded into the
    // PORTFOLIO_CHANGES_PROCESSED event, and the per-item progress reporter
    // attached by `portfolioWorker` (an own property, like `heartbeat`).
    // (`_run` falls back to this job's own id when the chain started here,
    // e.g. an admin full rebuild.)
    const origin = carryOrigin('portfolio', job);
    const reportProgress = job.reportProgress;

    if (deletedTransaction) {
        // --- Deletion of a single Investments/Debt transaction (#94) ---
        return await handleDeletion(tenantId, deletedTransaction, _rebuildMeta, origin);
    } else if (transactionId) {
        // --- Scoped Update Logic (single transaction) ---
        return await handleScopedUpdate(tenantId, transactionId, _rebuildMeta, previousPortfolioItemId, origin);
    } else if (accountIds && accountIds.length > 0) {
        // --- Account-scoped rebuild (e.g., after Plaid promote or import) ---
        return await handleFullRebuild(tenantId, institutionId, accountIds, dateScopes, _rebuildMeta, heartbeat, origin, reportProgress);
    } else {
        // --- Full Rebuild Logic ---
        return await handleFullRebuild(tenantId, institutionId, undefined, undefined, _rebuildMeta, heartbeat, origin, reportProgress);
    }
};

const handleScopedUpdate = async (tenantId, transactionId, _rebuildMeta, previousPortfolioItemId, origin = {}) => {
    logger.info(`--- Starting Scoped Portfolio Update for tenant: ${tenantId}, transaction: ${transactionId} ---`);
    
    const transaction = await prisma.transaction.findUnique({
        where: { id: transactionId },
        include: { category: true, account: { select: { countryId: true } } },
    });

    if (!transaction) {
        logger.warn(`[Scoped] Transaction ${transactionId} not found. Skipping.`);
        return { success: false, message: 'Transaction not found' };
    }

    const affectedPortfolioItems = new Map();
    const dateScopes = new Set([`${transaction.year}-${transaction.month}`]);

    // 1. Handle the primary portfolio item (if any)
    const assetKey = generateAssetKey(transaction, decrypt);
    // The item the transaction was linked to before the edit. If the edit re-keys
    // it (e.g. a new description on a `category:description` asset), the old item
    // must be reconciled below or it lingers as a ghost holding. The API relinks
    // the transaction before emitting, so it passes the old id explicitly.
    const previousItemId = previousPortfolioItemId || transaction.portfolioItemId;
    let portfolioItem = null;
    let createdSecuritySymbol = null;

    if (assetKey) {
        // All assets — including manually-priced ones — are scoped per account.
        // This gives consistent per-account FIFO lot tracking regardless of pricing strategy.
        const itemAccountId = transaction.accountId;

        portfolioItem = await prisma.portfolioItem.findUnique({
            where: {
                tenantId_symbol_accountId: {
                    tenantId,
                    symbol: assetKey,
                    accountId: itemAccountId,
                },
            },
        });

        // If item does not exist, apply origination rule before creating.
        if (!portfolioItem) {
            const itemType = transaction.category?.type;
            let isOrigination = false;
            if (itemType === 'Investments') {
                isOrigination = transaction.debit && new Decimal(transaction.debit).gt(0);
            } else if (itemType === 'Debt') {
                isOrigination = transaction.credit && new Decimal(transaction.credit).gt(0);
            }

            if (!isOrigination) {
                logger.warn(`[Scoped] Skipping creation for non-originating transaction for new symbol '${safeSymbol(assetKey)}' (transaction ${transactionId}).`);
            } else {
                portfolioItem = await prisma.portfolioItem.create({
                    data: {
                        tenantId,
                        categoryId: transaction.categoryId,
                        accountId: itemAccountId,
                        symbol: assetKey,
                        currency: transaction.currency,
                        source: transaction.ticker ? 'SYNCED' : 'MANUAL',
                        ...(transaction.isin && { isin: transaction.isin }),
                        ...(transaction.exchange && { exchange: transaction.exchange }),
                        ...(transaction.assetCurrency && { assetCurrency: transaction.assetCurrency }),
                    },
                });
                // A ticker-less fund is keyed "<category>:<description>" — not a
                // symbol Twelve Data can resolve. filterSecuritySymbols() drops it
                // from every refresh; this just avoids enqueuing one for nothing.
                if (SECURITY_PROCESSING_HINTS.has(transaction.category?.processingHint) && assetKey === transaction.ticker) {
                    createdSecuritySymbol = assetKey;
                }
            }
        }
    }

    // If we have an item (either found or created), proceed with state update.
    if (portfolioItem) {
        // An edit can add or change the listing of an existing holding (#134).
        const listingUpdate = listingUpdateFor(portfolioItem, [transaction]);
        if (listingUpdate) {
            portfolioItem = await prisma.portfolioItem.update({
                where: { id: portfolioItem.id },
                data: listingUpdate,
            });
        }

        // Link the transaction first to ensure it's included in the state calculation.
        await prisma.transaction.update({
            where: { id: transactionId },
            data: { portfolioItemId: portfolioItem.id },
        });

        // Re-fetch the item with its full transaction history to ensure correct state calculation.
        const itemWithFullHistory = await prisma.portfolioItem.findUnique({
            where: { id: portfolioItem.id },
            include: { transactions: { orderBy: { transaction_date: 'asc' }, include: { category: true } }, category: true },
        });

        // Recalculate and update the state based on the full history.
        if (isDebtItem(itemWithFullHistory)) {
            await processDebts({ data: { tenantId, debts: [itemWithFullHistory] } });
        } else {
            const newState = await calculatePortfolioItemState(itemWithFullHistory.transactions);
            await prisma.portfolioItem.update({
                where: { id: portfolioItem.id },
                data: newState,
            });
        }

        // Seed ManualAssetValue for MANUAL-source items (new or existing) on buy transactions.
        // Uses the full transaction history to calculate correct running weighted averages.
        if (portfolioItem.source === 'MANUAL' && transaction.debit && new Decimal(transaction.debit).gt(0)) {
            const buyTransactions = itemWithFullHistory.transactions
                .filter(tx => tx.debit && new Decimal(tx.debit).gt(0))
                .sort((a, b) => a.transaction_date - b.transaction_date);

            // Delete existing auto-seeded values and re-create with updated weighted averages.
            // User-created manual values (with different notes) are preserved.
            await prisma.manualAssetValue.deleteMany({
                where: {
                    assetId: portfolioItem.id,
                    notes: 'Auto-seeded from purchase transaction',
                },
            });
            await seedManualAssetValues(portfolioItem.id, tenantId, buyTransactions);
        }

        affectedPortfolioItems.set(portfolioItem.id, portfolioItem);
    } else if (!assetKey && transaction.portfolioItemId) {
        // The transaction no longer maps to any asset (a full rebuild would not
        // link it either), so detach it from its old item.
        await prisma.transaction.update({
            where: { id: transactionId },
            data: { portfolioItemId: null },
        });
    }

    // 1b. Reconcile the previously linked item when the transaction moved away.
    const movedAway = previousItemId && (portfolioItem ? portfolioItem.id !== previousItemId : !assetKey);
    if (movedAway) {
        const reconciled = await reconcilePreviousItem(tenantId, previousItemId, portfolioItem);
        if (reconciled) affectedPortfolioItems.set(reconciled.id, reconciled);
    }


    // 2. Handle the cash portfolio item
    const cashCategory = await prisma.category.findFirst({
        where: { tenantId, processingHint: 'CASH' },
    });
    if (cashCategory) {
        const cashSymbol = `Cash ${transaction.currency}`;
        // Cash items are account-scoped: each account gets its own cash balance.
        const cashItem = await prisma.portfolioItem.upsert({
            where: {
                tenantId_symbol_accountId: {
                    tenantId,
                    symbol: cashSymbol,
                    accountId: transaction.accountId,
                },
            },
            update: {},
            create: {
                tenantId,
                categoryId: cashCategory.id,
                accountId: transaction.accountId,
                symbol: cashSymbol,
                currency: transaction.currency,
                source: 'SYSTEM',
            },
        });
        affectedPortfolioItems.set(cashItem.id, cashItem);
    }

    // 3. Emit completion event with the precise "blast radius"
    const payload = {
        tenantId,
        portfolioItemIds: Array.from(affectedPortfolioItems.keys()),
        // Symbols of stock/ETF items created by this update — the event handler
        // fetches their SecurityMaster data the same day (refresh-tenant-securities).
        newSecuritySymbols: createdSecuritySymbol ? [createdSecuritySymbol] : [],
        dateScopes: Array.from(dateScopes).map(ds => {
            const [year, month] = ds.split('-');
            return {
                year: parseInt(year),
                month: parseInt(month),
                currency: transaction.currency,
                type: transaction.category?.type,
                group: transaction.category?.group,
                country: transaction.account?.countryId,
            };
        }),
    };
    
    // Forward `_rebuildMeta` so the admin-rebuild chain stays traceable
    // through cash → analytics → valuation and the terminal worker can
    // release the single-flight lock on completion.
    if (_rebuildMeta) payload._rebuildMeta = _rebuildMeta;
    Object.assign(payload, origin);
    await enqueueEvent('PORTFOLIO_CHANGES_PROCESSED', payload);
    logger.info(`[Scoped] Emitted PORTFOLIO_CHANGES_PROCESSED event.`, {
        tenantId,
        itemCount: payload.portfolioItemIds.length,
        scopeCount: payload.dateScopes.length,
    });

    return { success: true, affectedItemCount: affectedPortfolioItems.size };
};

/**
 * A single Investments/Debt transaction was deleted (#94). The row is gone, so
 * the scoped update can't run; the API passes the deleted row's fields instead.
 *
 * 1. Reconcile its portfolio item from the remaining history (quantity, lots,
 *    MANUAL auto-seeded prices), pruning it when nothing is left.
 * 2. Emit PORTFOLIO_CHANGES_PROCESSED with the deleted row's date scope, so the
 *    cash processor and scoped analytics drop its contribution, and valuation
 *    rebuilds the surviving items' history.
 */
const handleDeletion = async (tenantId, deleted, _rebuildMeta, origin = {}) => {
    logger.info(`--- Starting Portfolio Delete Reconciliation for tenant: ${tenantId}, transaction: ${deleted.id} ---`);
    const affectedPortfolioItems = new Map();

    if (deleted.portfolioItemId) {
        const reconciled = await reconcilePreviousItem(tenantId, deleted.portfolioItemId, null, { pruneEmpty: true });
        if (reconciled) affectedPortfolioItems.set(reconciled.id, reconciled);
    }

    // The deleted row's cash item. Not created here: if its (currency, account)
    // has no transactions left, the cash processor prunes it.
    if (deleted.accountId && deleted.currency) {
        const cashItem = await prisma.portfolioItem.findFirst({
            where: { tenantId, accountId: deleted.accountId, currency: deleted.currency, category: { processingHint: 'CASH' } },
            select: { id: true },
        });
        if (cashItem) affectedPortfolioItems.set(cashItem.id, cashItem);
    }

    const date = new Date(deleted.transaction_date);
    const payload = {
        tenantId,
        portfolioItemIds: Array.from(affectedPortfolioItems.keys()),
        newSecuritySymbols: [],
        dateScopes: [{
            year: date.getUTCFullYear(),
            month: date.getUTCMonth() + 1,
            currency: deleted.currency,
            type: deleted.categoryType,
            group: deleted.categoryGroup,
            country: deleted.country,
        }],
    };
    if (_rebuildMeta) payload._rebuildMeta = _rebuildMeta;
    Object.assign(payload, origin);
    await enqueueEvent('PORTFOLIO_CHANGES_PROCESSED', payload);
    logger.info(`[Delete] Emitted PORTFOLIO_CHANGES_PROCESSED event.`, {
        tenantId,
        itemCount: payload.portfolioItemIds.length,
        scopeCount: payload.dateScopes.length,
    });

    return { success: true, affectedItemCount: affectedPortfolioItems.size };
};


const handleFullRebuild = async (tenantId, institutionId, accountIds, dateScopes, _rebuildMeta, heartbeat, origin = {}, reportProgress) => {
    const isAccountScoped = accountIds && accountIds.length > 0;
    const scope = isAccountScoped
        ? `accounts: [${accountIds.join(', ')}]`
        : institutionId ? `institution: ${institutionId}` : 'tenant';
    logger.info(`--- Starting Portfolio Rebuild for tenant: ${tenantId}, scope: ${scope} ---`);

    // Build scope filters based on what's provided
    const accountScopeFilter = isAccountScoped
        ? { accountId: { in: accountIds } }
        : institutionId ? { account: { bankId: institutionId } } : {};

    const portfolioItemWhereScope = {
        tenantId,
        ...(isAccountScoped && { transactions: { some: { accountId: { in: accountIds } } } }),
        ...(!isAccountScoped && institutionId && { transactions: { some: { account: { bankId: institutionId } } } }),
    };

    // --- Step 1: Pre-fetch all existing items in the current scope into a map ---
    logger.info(`[Sync] Fetching existing portfolio items in scope...`);
    const existingItems = await prisma.portfolioItem.findMany({
        where: portfolioItemWhereScope,
        select: { id: true, symbol: true, accountId: true, categoryId: true, exchange: true },
    });
    // Key is `symbol::accountId` to separate same-symbol positions in different accounts.
    const existingItemsMap = new Map(
        existingItems.map(item => [`${item.symbol}::${item.accountId}`, item])
    );
    logger.info(`[Sync] Found ${existingItemsMap.size} existing portfolio items in scope.`);

    // Tracks all (symbol::accountId) keys that are active during this run.
    const activeKeys = new Set();


    // --- Step 2: Fetch all relevant transactions ---
    const transactionWhereScope = {
        tenantId,
        category: { type: { in: ['Investments', 'Debt'] } },
        ...accountScopeFilter,
    };

    logger.info(`[Sync] Fetching all investment/debt transactions for scope...`);
    const allTransactions = await prisma.transaction.findMany({
        where: transactionWhereScope,
        include: { 
            category: true
        }
    });
    logger.info(`[Sync] ...fetched ${allTransactions.length} total transactions from DB.`);

    if (allTransactions.length === 0) {
        // If there are no transactions, all existing items in this scope are orphans.
        if (existingItems.length > 0) {
            logger.info(`[Sync] No transactions found. Pruning ${existingItems.length} orphan items.`);
            // No new items in this run, so any income terms are detached (never silently deleted).
            await pruneItemsPreservingTerms(prisma, existingItems, []);
        }
        logger.info(`[Sync] No investment or debt transactions found for scope: ${scope}. Nothing further to do.`);

        // Defense-in-depth: ensure cash portfolio items exist for ALL transaction currencies
        // in scope (e.g. Plaid pure-cash checking accounts that have no Investment/Debt
        // transactions — the code below would never be reached for those accounts).
        if (isAccountScoped) {
            const cashCategory = await prisma.category.findFirst({
                where: { tenantId, processingHint: 'CASH' }
            });
            if (cashCategory) {
                const currenciesInScope = await prisma.transaction.findMany({
                    where: { tenantId, ...accountScopeFilter },
                    select: { currency: true },
                    distinct: ['currency']
                });
                if (currenciesInScope.length > 0) {
                    // For each (currency, accountId) pair in scope, ensure a cash item exists.
                    const currencyAccountPairs = await prisma.transaction.findMany({
                        where: { tenantId, ...accountScopeFilter },
                        select: { currency: true, accountId: true },
                        distinct: ['currency', 'accountId'],
                    });
                    logger.info(`[Sync] Upserting cash portfolio items for ${currencyAccountPairs.length} (currency, account) pairs in account-scoped early return.`);
                    await prisma.$transaction(
                        currencyAccountPairs.map(({ currency, accountId }) => prisma.portfolioItem.upsert({
                            where: {
                                tenantId_symbol_accountId: {
                                    tenantId,
                                    symbol: `Cash ${currency}`,
                                    accountId,
                                },
                            },
                            update: {},
                            create: {
                                tenantId,
                                categoryId: cashCategory.id,
                                accountId,
                                symbol: `Cash ${currency}`,
                                currency,
                                source: 'SYSTEM',
                            },
                        }))
                    );
                }
            }
        }

        await enqueueEvent('PORTFOLIO_CHANGES_PROCESSED', {
            tenantId,
            isFullRebuild: !isAccountScoped,
            newSecuritySymbols: [],
            // For account-scoped updates, pass empty portfolioItemIds + dateScopes
            // so downstream cash/analytics processing still triggers
            ...(isAccountScoped && { portfolioItemIds: [], dateScopes: dateScopes || [] }),
            ...(_rebuildMeta ? { _rebuildMeta } : {}),
            ...origin,
        });
        return { success: true, portfolioItemsCreated: 0 };
    }

    // --- Step 2a: Pre-fetch all currency rates for the entire transaction date range ---
    const currencyRateCache = new Map();
    const uniqueCurrenciesToFetch = [...new Set(allTransactions.filter(tx => tx.currency !== 'USD').map(tx => tx.currency))];
    if (uniqueCurrenciesToFetch.length > 0) {
        // Pass 1: Find min/max dates
        let earliestDate = new Date(allTransactions[0].transaction_date);
        let latestDate = new Date(allTransactions[0].transaction_date);
        for (const tx of allTransactions) {
            const txDate = new Date(tx.transaction_date);
            if (txDate < earliestDate) earliestDate = txDate;
            if (txDate > latestDate) latestDate = txDate;
        }

        // Pass 2: Fetch all rates in bulk
        for (const currency of uniqueCurrenciesToFetch) {
            logger.info(`[Sync] Pre-fetching all currency rates for ${currency} from ${earliestDate.toISOString().slice(0, 10)} to ${latestDate.toISOString().slice(0, 10)}...`);
            const ratesMap = await getRatesForDateRange(earliestDate, latestDate, currency, 'USD');
            for (const [dateStr, rate] of ratesMap.entries()) {
                const cacheKey = `${dateStr}_${currency}_USD`;
                currencyRateCache.set(cacheKey, rate);
            }
            logger.info(`[Sync] ...fetched and cached ${ratesMap.size} rates for ${currency}.`);
        }
    }


    // --- Step 2b: Ensure "Cash" Portfolio Items Exist ---
    // Cash items are now per (currency, accountId): each account has its own cash balance.
    const uniqueCurrencyAccountPairs = allTransactions.reduce((pairs, tx) => {
        const key = `${tx.currency}::${tx.accountId}`;
        if (!pairs.has(key)) pairs.set(key, { currency: tx.currency, accountId: tx.accountId });
        return pairs;
    }, new Map());

    const cashCategory = await prisma.category.findFirst({
        where: { tenantId, processingHint: 'CASH' },
    });

    if (cashCategory && uniqueCurrencyAccountPairs.size > 0) {
        logger.info(`[Sync] Ensuring cash portfolio items exist for ${uniqueCurrencyAccountPairs.size} (currency, account) pairs.`);
        const cashItemUpserts = [...uniqueCurrencyAccountPairs.values()].map(({ currency, accountId }) => {
            const symbol = `Cash ${currency}`;
            activeKeys.add(`${symbol}::${accountId}`); // Ensure cash items are not pruned later.

            return prisma.portfolioItem.upsert({
                where: { tenantId_symbol_accountId: { tenantId, symbol, accountId } },
                update: {},
                create: {
                    tenantId,
                    categoryId: cashCategory.id,
                    accountId,
                    symbol,
                    currency,
                    source: 'SYSTEM',
                },
            });
        });

        await prisma.$transaction(cashItemUpserts);
        logger.info(`[Sync] Finished upserting ${cashItemUpserts.length} cash portfolio items.`);
    }

    // --- Step 3: Group transactions by (symbol, accountId) ---
    // Using a composite key ensures that the same ticker held in two different
    // accounts produces two separate PortfolioItem rows with independent FIFO lots.
    const transactionsByGroup = allTransactions.reduce((acc, tx) => {
        const symbol = generateAssetKey(tx, decrypt);
        if (!symbol) return acc;

        // All assets are scoped per account — consistent FIFO tracking regardless
        // of pricing strategy (market-priced or manually-valued).
        const itemAccountId = tx.accountId;
        const groupKey = `${symbol}::${itemAccountId}`;
        if (!acc.has(groupKey)) {
            acc.set(groupKey, { symbol, accountId: itemAccountId, transactions: [] });
        }
        acc.get(groupKey).transactions.push(tx);
        return acc;
    }, new Map());

    let portfolioItemsToCreate = [];

    let groupsDone = 0;
    for (const [groupKey, { symbol, accountId, transactions }] of transactionsByGroup.entries()) {
        // BullMQ lock heartbeat — see `utils/jobHeartbeat.js`. Safe
        // to call unconditionally (no-ops when not attached,
        // self rate-limits to ~60s intervals).
        await heartbeat?.();
        // Processing status (#100): items processed / total (throttled, never throws).
        reportProgress?.(groupsDone++, transactionsByGroup.size);
        // Sort transactions chronologically for correct FIFO lot calculation.
        transactions.sort((a, b) => a.transaction_date - b.transaction_date);

        activeKeys.add(groupKey); // Mark this (symbol, accountId) pair as active for this run.

        // If the item already exists in our scope, we don't need to do anything with it here.
        // The transaction linking will handle it — except a listing the item
        // never picked up (#134), which valuation needs to price the right exchange.
        if (existingItemsMap.has(groupKey)) {
            const existingItem = existingItemsMap.get(groupKey);
            const listingUpdate = listingUpdateFor(existingItem, transactions);
            if (listingUpdate) {
                await prisma.portfolioItem.update({ where: { id: existingItem.id }, data: listingUpdate });
            }
            continue;
        }
        
        // **Origination Transaction Rule**
        // Only create a new portfolio item if there is at least one "buy" (for investments)
        // or "origination" (for debt) transaction in the group.
        const firstTx = transactions[0];
        const itemType = firstTx.category?.type;
        let hasOriginationTransaction = false;
        if (itemType === 'Investments') {
            hasOriginationTransaction = transactions.some(tx => tx.debit && new Decimal(tx.debit).gt(0));
        } else if (itemType === 'Debt') {
            hasOriginationTransaction = transactions.some(tx => tx.credit && new Decimal(tx.credit).gt(0));
        }

        if (!hasOriginationTransaction) {
            logger.warn(`[Sync] Skipping creation of new portfolio item for symbol '${safeSymbol(symbol)}' (account ${accountId}) because it has no originating transaction.`);
            activeKeys.delete(groupKey); // Un-mark as active if we aren't creating it.
            continue;
        }
        
        // --- Start Change: Calculate initial state using the new centralized utility ---
        const initialState = await calculatePortfolioItemState(transactions, currencyRateCache);
        // --- End Change ---
        
        const newItemData = {
            tenantId,
            categoryId: firstTx.categoryId,
            accountId,
            symbol,
            currency: firstTx.currency,
            source: firstTx.ticker ? 'SYNCED' : 'MANUAL',
            ...(firstTx.isin && { isin: firstTx.isin }),
            ...(firstTx.exchange && { exchange: firstTx.exchange }),
            ...(firstTx.assetCurrency && { assetCurrency: firstTx.assetCurrency }),
            processingHint: firstTx.category?.processingHint || null,
            createdAt: new Date(),
            updatedAt: new Date(),
            ...initialState, // Spread the calculated state (includes hasLotMismatch)
        };
        
        portfolioItemsToCreate.push(newItemData);
    }
    
    // --- Step 4: Bulk create any new items ---
    if (portfolioItemsToCreate.length > 0) {
        logger.info(`[Sync] Preparing to create ${portfolioItemsToCreate.length} items for tenant ${tenantId}.`);
        await prisma.portfolioItem.createMany({
            // `processingHint` is carried for newSecuritySymbols only — not a column.
            data: portfolioItemsToCreate.map(({ processingHint: _processingHint, ...data }) => data),
            skipDuplicates: true
        });
        logger.info(`[Sync] Bulk created ${portfolioItemsToCreate.length} new portfolio items.`);
    }

    // --- Step 5: Link all transactions to their portfolio items ---
    // Refetch all items for the tenant to get the IDs of newly created ones.
    // Key by `symbol::accountId` to match the grouping used above.
    const allPortfolioItemsForTenant = await prisma.portfolioItem.findMany({
        where: { tenantId },
        select: { id: true, symbol: true, accountId: true, categoryId: true }
    });
    const allItemsMap = new Map(
        allPortfolioItemsForTenant.map(item => [`${item.symbol}::${item.accountId}`, item])
    );

    // --- Step 5b: Seed ManualAssetValue for newly created MANUAL-source items ---
    for (const itemData of portfolioItemsToCreate) {
        await heartbeat?.();
        if (itemData.source !== 'MANUAL') continue;

        const groupKey = `${itemData.symbol}::${itemData.accountId}`;
        const portfolioItem = allItemsMap.get(groupKey);
        if (!portfolioItem) continue;

        const group = transactionsByGroup.get(groupKey);
        const transactions = group ? group.transactions : [];
        await seedManualAssetValues(portfolioItem.id, tenantId, transactions);
    }

    const transactionUpdates = [];
    for (const tx of allTransactions) {
        const symbol = generateAssetKey(tx, decrypt);
        if (!symbol) continue;
        const groupKey = `${symbol}::${tx.accountId}`;
        const portfolioItem = allItemsMap.get(groupKey);
        if (portfolioItem && tx.portfolioItemId !== portfolioItem.id) {
            transactionUpdates.push(
                prisma.transaction.update({
                    where: { id: tx.id },
                    data: { portfolioItemId: portfolioItem.id }
                })
            );
        }
    }

    if (transactionUpdates.length > 0) {
        await prisma.$transaction(transactionUpdates);
        logger.info(`[Sync] Bulk linked/updated ${transactionUpdates.length} transactions.`);
    }

    // --- Step 5c: Value newly created debts ---
    // Their balance comes from the linked transactions, so this runs after
    // linking. Without it they would show 0 until the debt jobs run.
    const newDebtIds = portfolioItemsToCreate
        .filter((d) => isDebtItem({ category: d }))
        .map((d) => allItemsMap.get(`${d.symbol}::${d.accountId}`)?.id)
        .filter(Boolean);
    if (newDebtIds.length > 0) {
        const debts = await prisma.portfolioItem.findMany({
            where: { tenantId, id: { in: newDebtIds } },
            include: { category: true },
        });
        await processDebts({ data: { tenantId, debts }, heartbeat });
    }

    // --- Step 6: Prune any orphan items that are no longer active ---
    const itemsToDelete = [];
    for (const [groupKey, item] of existingItemsMap.entries()) {
        if (!activeKeys.has(groupKey)) {
            itemsToDelete.push(item);
        }
    }

    if (itemsToDelete.length > 0) {
        logger.info(`[Sync] Pruning ${itemsToDelete.length} orphan portfolio items.`);
        // Income terms of a re-keyed item (a corrected import) move to its single
        // clear replacement created in this run, or are detached — never lost.
        const newItems = portfolioItemsToCreate
            .map((d) => allItemsMap.get(`${d.symbol}::${d.accountId}`))
            .filter(Boolean);
        const { moved, detached } = await pruneItemsPreservingTerms(prisma, itemsToDelete, newItems);
        if (moved || detached) {
            logger.info(`[Sync] Income terms preserved during prune: moved=${moved}, detached=${detached}.`);
        }
    }

    const newSecuritySymbols = [...new Set(
        portfolioItemsToCreate
            // Ticker-less (MANUAL-source) funds have no market symbol — don't trigger
            // a refresh for them (filterSecuritySymbols() drops them anyway).
            .filter((d) => SECURITY_PROCESSING_HINTS.has(d.processingHint) && d.source !== 'MANUAL')
            .map((d) => d.symbol)
    )];

    logger.info(`--- Finished Portfolio Rebuild for tenant: ${tenantId}. ---`);

    // --- Step 7: Announce completion via an event ---
    // When account-scoped, emit with the affected portfolio item IDs + date scopes
    // so downstream analytics can process only the affected data.
    // Use allItemsMap (fetched after bulk-create in Step 5) so newly created items are included.
    const allAffectedItemIds = [...activeKeys]
        .map((key) => allItemsMap.get(key)?.id)
        .filter(Boolean);

    await enqueueEvent('PORTFOLIO_CHANGES_PROCESSED', {
        tenantId,
        isFullRebuild: !isAccountScoped,
        institutionId,
        newSecuritySymbols,
        ...(isAccountScoped && allAffectedItemIds.length > 0 && { portfolioItemIds: allAffectedItemIds }),
        ...(isAccountScoped && dateScopes && { dateScopes }),
        ...(_rebuildMeta ? { _rebuildMeta } : {}),
        ...origin,
    });
    logger.info(`[Sync] Emitted PORTFOLIO_CHANGES_PROCESSED event for tenant: ${tenantId}, isFullRebuild: ${!isAccountScoped}.`);

    return { success: true, portfolioItemsCreated: portfolioItemsToCreate.length };
}

module.exports = processPortfolioChanges;
