const { Decimal } = require('@prisma/client/runtime/library');

/**
 * Debt balance calculation (#191): pure functions, no I/O.
 *
 * One schedule gives the balance of every day, and the stored balance is its
 * last row, so balance and history cannot disagree. The only writer is
 * `workers/portfolio-handlers/debt-processor.js`.
 */

const DEBT_KINDS = Object.freeze({
    SIMPLE_LIABILITY: 'SIMPLE_LIABILITY',
    AMORTIZING_LOAN: 'AMORTIZING_LOAN',
});

/** True for a PortfolioItem (with its `category`) that is valued as a debt. */
const isDebtItem = (item) => Object.hasOwn(DEBT_KINDS, item?.category?.processingHint ?? '');

const toDay = (date) => new Date(date).toISOString().slice(0, 10);
const amount = (value) => new Decimal(value || 0);

/**
 * Turns a debt's movements into one row per UTC day, start day to `today`
 * inclusive. Credits are borrowings, debits are repayments.
 *
 * - SIMPLE_LIABILITY: starts at the first credit; every credit adds and every
 *   debit subtracts. `borrowed` is the total of credits to date.
 * - AMORTIZING_LOAN: starts from the debt terms, or from the first credit
 *   without usable terms. Later credits don't count. `borrowed` is constant.
 *
 * Movements before the start day are ignored. `balance` is never negative, but
 * the running figure is not clamped: an overpayment reduces later borrowing.
 *
 * @param {object} input
 * @param {'SIMPLE_LIABILITY'|'AMORTIZING_LOAN'} input.kind
 * @param {{originationDate: Date, initialBalance: Decimal}|null} [input.terms]
 * @param {Array<{id: number, transaction_date: Date, credit: ?Decimal, debit: ?Decimal}>} input.transactions
 * @param {Date} input.today
 * @returns {Array<{date: Date, balance: Decimal, borrowed: Decimal}>} `[]` when there is no debt.
 */
function buildDebtSchedule({ kind, terms, transactions, today }) {
    if (!Object.hasOwn(DEBT_KINDS, kind ?? '')) throw new Error(`Unknown debt kind: ${kind}`);
    if (transactions.length === 0) return [];

    const isLoan = kind === DEBT_KINDS.AMORTIZING_LOAN;
    const firstCredit = transactions
        .filter((tx) => amount(tx.credit).gt(0))
        .sort((a, b) => a.transaction_date - b.transaction_date || a.id - b.id)[0];

    let startDay;
    let borrowed = new Decimal(0);
    if (isLoan && terms && amount(terms.initialBalance).gt(0)) {
        startDay = toDay(terms.originationDate);
        borrowed = amount(terms.initialBalance);
    } else if (firstCredit) {
        startDay = toDay(firstCredit.transaction_date);
        if (isLoan) borrowed = amount(firstCredit.credit);
    } else {
        return [];
    }

    // Group by UTC day first, so the order within a day doesn't matter.
    const byDay = new Map();
    for (const tx of transactions) {
        const day = toDay(tx.transaction_date);
        const entry = byDay.get(day) || { credit: new Decimal(0), debit: new Decimal(0) };
        if (!isLoan) entry.credit = entry.credit.plus(amount(tx.credit));
        entry.debit = entry.debit.plus(amount(tx.debit));
        byDay.set(day, entry);
    }

    const rows = [];
    const lastDay = toDay(today);
    let running = borrowed;
    for (const date = new Date(startDay); toDay(date) <= lastDay; date.setUTCDate(date.getUTCDate() + 1)) {
        const movement = byDay.get(toDay(date));
        if (movement) {
            borrowed = borrowed.plus(movement.credit);
            running = running.plus(movement.credit).minus(movement.debit);
        }
        rows.push({ date: new Date(date), balance: Decimal.max(0, running), borrowed });
    }
    return rows;
}

/**
 * Rate lookup for a day: that day's rate, else the nearest earlier one, else
 * the first later one. Throws without any rate: a debt must never be stored
 * as 0 because its currency could not be converted.
 *
 * @param {Array<{date: string, value: Decimal}>} rates Sorted by `date` ('YYYY-MM-DD').
 * @returns {(date: Date) => Decimal}
 */
function createRateResolver(rates) {
    if (rates.length === 0) throw new Error('No exchange rate available');
    return (date) => {
        const day = toDay(date);
        let low = 0;
        let high = rates.length; // first index whose date is after `day`
        while (low < high) {
            const mid = (low + high) >> 1;
            if (rates[mid].date <= day) low = mid + 1;
            else high = mid;
        }
        return new Decimal(rates[Math.max(0, low - 1)].value);
    };
}

module.exports = { DEBT_KINDS, isDebtItem, buildDebtSchedule, createRateResolver };
