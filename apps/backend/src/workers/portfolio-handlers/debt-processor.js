const { Decimal } = require('@prisma/client/runtime/library');
const prisma = require('../../../prisma/prisma.js');
const logger = require('../../utils/logger');
const { getOrCreateCurrencyRate, getAllStoredRates } = require('../../services/currencyService');
const { buildDebtSchedule, createRateResolver } = require('../../utils/debtSchedule');
const { describeError } = require('@bliss/shared/log-safety');

const BATCH_SIZE = 500;
// A loan that started decades ago rewrites thousands of rows per run.
const TRANSACTION_OPTIONS = { maxWait: 20_000, timeout: 120_000 };

// Debts have no lots and no investment P&L. The valuation engine used to write
// these fields on debts, so every run resets them.
const NO_INVESTMENT_STATE = {
    realizedPnL: 0,
    realizedPnLInUSD: 0,
    totalInvested: 0,
    totalInvestedInUSD: 0,
    hasLotMismatch: false,
};
const NO_DEBT_STATE = {
    ...NO_INVESTMENT_STATE,
    quantity: 0,
    costBasis: 0,
    costBasisInUSD: 0,
    currentValue: 0,
    currentValueInUSD: 0,
};

/** Liabilities are stored as negative values; a zero balance as plain 0, not -0. */
const asLiability = (value) => (value.isZero() ? new Decimal(0) : value.negated());

/**
 * Loads the stored rates of every non-USD currency once per job, before any
 * database transaction opens. Returns `currency => resolver`; asking for a
 * currency without usable rates throws, which fails only the debts that need it.
 */
async function loadRateResolvers(debts) {
    const resolvers = new Map([['USD', () => new Decimal(1)]]);
    const today = new Date();
    for (const currency of new Set(debts.map((d) => d.currency))) {
        if (resolvers.has(currency)) continue;
        try {
            await getOrCreateCurrencyRate(today, currency, 'USD', {});
        } catch (error) {
            // e.g. a unique-key clash with a parallel job storing the same rate.
            logger.warn(`[Debt] Could not refresh today's ${currency}-USD rate; using stored rates.`, { error: describeError(error) });
        }
        try {
            resolvers.set(currency, createRateResolver(await getAllStoredRates(currency, 'USD')));
        } catch (error) {
            resolvers.set(currency, () => {
                throw new Error(`Cannot convert ${currency} to USD: ${error.message}`);
            });
        }
    }
    return resolvers;
}

async function insertInBatches(model, data) {
    for (let i = 0; i < data.length; i += BATCH_SIZE) {
        await model.createMany({ data: data.slice(i, i + BATCH_SIZE) });
    }
}

/** Replaces everything stored for one debt. All or nothing. */
async function rebuildDebt(tenantId, debt, getRate) {
    return prisma.$transaction(async (tx) => {
        // Serialise runs for the same debt, and read its transactions only once
        // the lock is held, so the last run to commit has the newest data.
        // NO KEY: a plain FOR UPDATE would block saving a transaction on this debt.
        const locked = await tx.$queryRaw`
            SELECT id FROM "PortfolioItem" WHERE id = ${debt.id} AND "tenantId" = ${tenantId} FOR NO KEY UPDATE`;
        if (locked.length === 0) {
            logger.info(`[Debt] Item ${debt.id} no longer exists. Skipping.`, { tenantId, assetId: debt.id });
            return;
        }

        const transactions = await tx.transaction.findMany({
            where: { portfolioItemId: debt.id, tenantId },
            select: { id: true, transaction_date: true, credit: true, debit: true },
        });
        const terms = await tx.debtTerms.findUnique({ where: { assetId: debt.id } });
        const schedule = buildDebtSchedule({
            kind: debt.category?.processingHint,
            terms,
            transactions,
            today: new Date(),
        });

        const holdings = [];
        const history = [];
        let borrowedSoFar = new Decimal(0);
        let costBasisInUSD = new Decimal(0);
        for (const { date, balance, borrowed } of schedule) {
            const rate = getRate(date);
            // Each borrowing is converted at its own day's rate.
            costBasisInUSD = costBasisInUSD.plus(borrowed.minus(borrowedSoFar).times(rate));
            borrowedSoFar = borrowed;
            holdings.push({
                portfolioItemId: debt.id,
                date,
                quantity: 1,
                costBasis: borrowed,
                totalValue: asLiability(balance),
            });
            history.push({
                assetId: debt.id,
                date,
                nativeValue: asLiability(balance),
                nativeCurrency: debt.currency,
                valueInUSD: asLiability(balance.times(rate)),
                source: 'SYSTEM',
            });
        }

        await tx.portfolioValueHistory.deleteMany({ where: { assetId: debt.id } });
        await tx.portfolioHolding.deleteMany({ where: { portfolioItemId: debt.id } });
        await insertInBatches(tx.portfolioHolding, holdings);
        await insertInBatches(tx.portfolioValueHistory, history);

        const last = history[history.length - 1];
        await tx.portfolioItem.update({
            where: { id: debt.id },
            data: last
                ? {
                    ...NO_INVESTMENT_STATE,
                    quantity: 1,
                    costBasis: borrowedSoFar,
                    costBasisInUSD,
                    currentValue: last.nativeValue,
                    currentValueInUSD: last.valueInUSD,
                }
                : NO_DEBT_STATE,
        });
    }, TRANSACTION_OPTIONS);
}

/**
 * The single writer of a debt's balance, daily holdings and value history, for
 * simple liabilities and amortizing loans (#191). Every route that recalculates
 * a debt ends here. A debt that fails keeps its previous values, is logged, and
 * does not stop the others.
 *
 * @param {object} job
 * @param {string} job.data.tenantId
 * @param {Array<object>} job.data.debts PortfolioItems with their `category`.
 * @param {() => Promise<void>} [job.heartbeat] BullMQ lock heartbeat.
 * @returns {Promise<{success: boolean, processed: number, failed: number}>}
 */
const processDebts = async (job) => {
    const { tenantId, debts } = job.data;
    const resolvers = await loadRateResolvers(debts);

    let failed = 0;
    for (const debt of debts) {
        await job.heartbeat?.();
        try {
            await rebuildDebt(tenantId, debt, resolvers.get(debt.currency));
        } catch (error) {
            failed++;
            logger.error(`[Debt] Failed to recalculate debt ${debt.id}; its previous values are kept.`, {
                tenantId,
                assetId: debt.id,
                error: describeError(error),
            });
        }
    }

    logger.info(`[Debt] Recalculated ${debts.length - failed} of ${debts.length} debt(s) for tenant ${tenantId}.`);
    return { success: failed === 0, processed: debts.length - failed, failed };
};

module.exports = { processDebts };
