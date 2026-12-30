/**
 * Integration: debt balances and debt value history against the real
 * bliss_test database (#191).
 *
 * Jobs run through the real `portfolioWorker` processor, so routing is covered
 * too: every route that recalculates a debt must store the same result.
 * Queues, Redis and the FX provider are mocked; Postgres is real. All data is
 * invented. Exchange rates are a global table, so the tests use made-up
 * currency codes to stay clear of other suites.
 *
 * Requires: bliss_test with migrations applied.
 */

jest.mock('../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('bullmq', () => ({
  ...jest.requireActual('bullmq'),
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn(), close: jest.fn() })),
}));
jest.mock('../../utils/redis', () => ({ getRedisConnection: jest.fn(() => ({})) }));
jest.mock('../../utils/activityTracker', () => ({
  trackWorker: jest.fn(),
  createProgressReporter: () => () => {},
  carryOrigin: () => ({}),
}));
const mockQueueAdd = jest.fn().mockResolvedValue({});
jest.mock('../../queues/portfolioQueue', () => ({
  PORTFOLIO_QUEUE_NAME: 'test-portfolio',
  getPortfolioQueue: () => ({ add: mockQueueAdd }),
  fullValuationDedupOpts: () => ({}),
}));
const mockEnqueueEvent = jest.fn().mockResolvedValue(undefined);
jest.mock('../../queues/eventsQueue', () => ({ enqueueEvent: (...args) => mockEnqueueEvent(...args) }));
jest.mock('../../services/twelveDataService', () => ({ getFxRate: jest.fn().mockResolvedValue(null) }));

const { Worker } = require('bullmq');
const prisma = require('../../../prisma/prisma');
const logger = require('../../utils/logger');
const { createIsolatedTenant, teardownTenant } = require('../helpers/tenant');
const { ensureReferenceData } = require('../helpers/referenceData');
const { startPortfolioWorker } = require('../../workers/portfolioWorker');

const DAY_MS = 86_400_000;
const FX = 'QDA'; // has rates
const FX_NONE = 'QDB'; // never has a rate

/** Midnight UTC, `n` days ago. */
const daysAgo = (n) => new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - n * DAY_MS);
const iso = (d) => d.toISOString().slice(0, 10);

let processJob;
let ref;
let t; // tenant under test
const tenants = [];

const runJob = (name, data = {}) => processJob({ id: `job-${name}`, name, data: { tenantId: t.tenantId, ...data } });

async function setupTenant(suffix) {
  const { tenantId } = await createIsolatedTenant({ suffix });
  const account = await prisma.account.create({
    data: { name: 'Test Bank', accountNumber: `DEBT-${suffix}`, bankId: ref.bankId, countryId: ref.countryId, currencyCode: 'USD', tenantId },
  });
  const simple = await prisma.category.create({
    data: { name: 'Family Loan', group: 'Personal Debt', type: 'Debt', tenantId, processingHint: 'SIMPLE_LIABILITY', portfolioItemKeyStrategy: 'CATEGORY_NAME' },
  });
  const loan = await prisma.category.create({
    data: { name: 'Mortgage', group: 'Real Estate Loan', type: 'Debt', tenantId, processingHint: 'AMORTIZING_LOAN', portfolioItemKeyStrategy: 'CATEGORY_NAME' },
  });
  const tenant = { tenantId, account, simple, loan };
  tenants.push(tenant);
  return tenant;
}

/** Records a debt transaction. `day` = days ago, or a Date with a time of day. */
async function addTx(category, day, { credit, debit, currency = 'USD' }) {
  const d = day instanceof Date ? day : daysAgo(day);
  return prisma.transaction.create({
    data: {
      transaction_date: d, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(),
      quarter: `Q${Math.floor(d.getUTCMonth() / 3) + 1}`, categoryId: category.id, accountId: t.account.id,
      description: 'Debt movement', currency, credit, debit, tenantId: t.tenantId,
    },
  });
}

/** What the event chain runs after a saved transaction. */
async function settleSave(tx, extra = {}) {
  mockEnqueueEvent.mockClear();
  await runJob('process-portfolio-changes', { transactionId: tx.id, ...extra });
  await runJob('value-portfolio-items', { portfolioItemIds: mockEnqueueEvent.mock.calls[0][1].portfolioItemIds });
}
const save = async (...args) => {
  const tx = await addTx(...args);
  await settleSave(tx);
  return tx;
};
const runNightly = async () => {
  await runJob('value-all-assets');
  await runJob('process-simple-liability');
  await runJob('process-amortizing-loan');
};
const runFullRebuild = async () => {
  await runJob('process-portfolio-changes');
  await runNightly();
};

const getItem = (category) => prisma.portfolioItem.findFirst({ where: { tenantId: t.tenantId, categoryId: category.id } });

/** Everything stored for an item, as plain comparable values. */
async function stored(itemId) {
  const { updatedAt: _u, ...item } = await prisma.portfolioItem.findUnique({ where: { id: itemId } });
  const holdings = await prisma.portfolioHolding.findMany({ where: { portfolioItemId: itemId }, orderBy: { date: 'asc' } });
  const history = await prisma.portfolioValueHistory.findMany({ where: { assetId: itemId }, orderBy: { date: 'asc' } });
  return {
    item: JSON.parse(JSON.stringify(item)),
    holdings: holdings.map((h) => [h.date.toISOString(), Number(h.quantity), Number(h.costBasis), Number(h.totalValue)]),
    history: history.map((h) => [h.date.toISOString(), Number(h.nativeValue), Number(h.valueInUSD), h.source, h.nativeCurrency]),
  };
}
const historyValues = (s) => s.history.map((h) => h[1]);

/** Leaves the item the way the old code did: a 0 balance, 0 holdings, 0 history. */
async function corrupt(itemId, start) {
  await prisma.portfolioItem.update({
    where: { id: itemId },
    data: { quantity: 0, costBasis: 0, currentValue: 0, currentValueInUSD: 0, costBasisInUSD: 0, totalInvested: 777, totalInvestedInUSD: 777, realizedPnL: 5, realizedPnLInUSD: 5, hasLotMismatch: true },
  });
  await prisma.portfolioHolding.deleteMany({ where: { portfolioItemId: itemId } });
  await prisma.portfolioValueHistory.deleteMany({ where: { assetId: itemId } });
  for (let n = start; n >= 0; n--) {
    await prisma.portfolioHolding.create({ data: { portfolioItemId: itemId, date: daysAgo(n), quantity: 0, costBasis: 0, totalValue: 0 } });
    await prisma.portfolioValueHistory.create({ data: { assetId: itemId, date: daysAgo(n), nativeValue: 0, nativeCurrency: 'USD', valueInUSD: 0, source: 'Unknown' } });
  }
}

const setRate = (day, value, currency = FX) => {
  const d = daysAgo(day);
  const key = { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), currencyFrom: currency, currencyTo: 'USD' };
  return prisma.currencyRate.upsert({
    where: { year_month_day_currencyFrom_currencyTo: key }, update: { value }, create: { ...key, value, provider: 'test' },
  });
};
const clearRates = () => prisma.currencyRate.deleteMany({ where: { currencyFrom: { in: [FX, FX_NONE] } } });

beforeAll(async () => {
  ref = await ensureReferenceData({ countryId: 'USA', currencyCode: 'USD' });
  await ensureReferenceData({ currencyCode: FX });
  await ensureReferenceData({ currencyCode: FX_NONE });
  startPortfolioWorker();
  processJob = Worker.mock.calls[0][1];
});

beforeEach(async () => {
  jest.clearAllMocks();
  await clearRates();
  t = await setupTenant(`debt-${tenants.length}`);
});

afterAll(async () => {
  await clearRates();
  for (const { tenantId } of tenants) await teardownTenant(tenantId);
  await prisma.$disconnect();
});

describe('balance after a saved transaction', () => {
  it('AC1: simple liability — borrow 1,000, repay 200 → −800', async () => {
    await save(t.simple, 5, { credit: 1000 });
    await save(t.simple, 2, { debit: 200 });

    const s = await stored((await getItem(t.simple)).id);
    expect(Number(s.item.currentValue)).toBe(-800);
    expect(Number(s.item.currentValueInUSD)).toBe(-800);
    expect(historyValues(s)).toEqual([-1000, -1000, -1000, -800, -800, -800]);
  });

  it('is already right when the first job of the chain ends', async () => {
    await save(t.simple, 5, { credit: 1000 });
    const tx = await addTx(t.simple, 2, { credit: 500 });
    await runJob('process-portfolio-changes', { transactionId: tx.id });
    expect(Number((await getItem(t.simple)).currentValue)).toBe(-1500);
  });

  it('AC2: amortizing loan — 10,000 less a 500 repayment → −9,500, with and without terms', async () => {
    // No terms: the first credit is the amount owed; later credits don't count (D1).
    await save(t.loan, 10, { credit: 10000 });
    await save(t.loan, 4, { debit: 500 });
    await save(t.loan, 3, { credit: 700 });
    const item = await getItem(t.loan);
    expect(Number(item.currentValue)).toBe(-9500);

    // Terms win over the first credit, and set the start date.
    await prisma.debtTerms.create({ data: { assetId: item.id, interestRate: 3, termInMonths: 120, originationDate: daysAgo(12), initialBalance: 20000 } });
    await runNightly();
    const s = await stored(item.id);
    expect(Number(s.item.currentValue)).toBe(-19500);
    expect(s.history).toHaveLength(13);
    expect(s.history[0].slice(0, 2)).toEqual([daysAgo(12).toISOString(), -20000]);
  });

  it('AC3: editing, backdating and deleting transactions corrects the balance and every affected day', async () => {
    await save(t.simple, 5, { credit: 1000 });
    const repayment = await save(t.simple, 1, { debit: 200 });
    const { id } = await getItem(t.simple);

    // Edit the amount and backdate it.
    await prisma.transaction.update({ where: { id: repayment.id }, data: { debit: 300, transaction_date: daysAgo(4) } });
    await settleSave(repayment);
    let s = await stored(id);
    expect(Number(s.item.currentValue)).toBe(-700);
    expect(historyValues(s)).toEqual([-1000, -700, -700, -700, -700, -700]);

    // Delete it.
    await prisma.transaction.delete({ where: { id: repayment.id } });
    mockEnqueueEvent.mockClear();
    await runJob('process-portfolio-changes', {
      deletedTransaction: { id: repayment.id, portfolioItemId: id, accountId: t.account.id, currency: 'USD', transaction_date: daysAgo(4) },
    });
    expect(Number((await getItem(t.simple)).currentValue)).toBe(-1000); // before valuation runs
    await runJob('value-portfolio-items', { portfolioItemIds: [id] });
    s = await stored(id);
    expect(historyValues(s)).toEqual([-1000, -1000, -1000, -1000, -1000, -1000]);
  });

  it('AC6 / AC9: borrow 1,000, repay 200, borrow 500 → −1,300, cost basis 1,500, one midnight value per day', async () => {
    const at = (n, h) => new Date(daysAgo(n).getTime() + h * 3_600_000);
    await save(t.simple, at(5, 18), { credit: 1000 });
    await save(t.simple, at(3, 7), { debit: 200 });
    await save(t.simple, new Date(), { credit: 500 }); // today, with a time of day

    const s = await stored((await getItem(t.simple)).id);
    expect(Number(s.item.currentValue)).toBe(-1300);
    expect(Number(s.item.costBasis)).toBe(1500);
    expect(historyValues(s)).toEqual([-1000, -1000, -800, -800, -800, -1300]);
    const days = [5, 4, 3, 2, 1, 0].map((n) => daysAgo(n).toISOString());
    expect(s.history.map((h) => h[0])).toEqual(days);
    expect(s.holdings.map((h) => h[0])).toEqual(days);
    expect(s.holdings[5]).toEqual([days[5], 1, 1500, -1300]);
  });

  it('AC7: an overpayment shows 0 and is carried into the next borrowing', async () => {
    await save(t.simple, 5, { credit: 1000 });
    await save(t.simple, 3, { debit: 1200 });
    await save(t.simple, 1, { credit: 500 });
    const s = await stored((await getItem(t.simple)).id);
    expect(historyValues(s)).toEqual([-1000, -1000, 0, 0, -300, -300]);
    expect(Number(s.item.currentValue)).toBe(-300);
  });

  it('AC8: with every borrowing gone and only repayments left, no debt remains', async () => {
    const borrowed = await save(t.simple, 5, { credit: 1000 });
    await save(t.simple, 2, { debit: 200 });
    const { id } = await getItem(t.simple);
    await prisma.transaction.delete({ where: { id: borrowed.id } });
    await runJob('process-portfolio-changes', {
      deletedTransaction: { id: borrowed.id, portfolioItemId: id, accountId: t.account.id, currency: 'USD', transaction_date: daysAgo(5) },
    });
    const s = await stored(id);
    expect(Number(s.item.currentValue)).toBe(0);
    expect(Number(s.item.costBasis)).toBe(0);
    expect(s.holdings).toEqual([]);
    expect(s.history).toEqual([]);
  });

  it('AC8: deleting the last transaction removes the debt with its history', async () => {
    const tx = await save(t.simple, 5, { credit: 1000 });
    const { id } = await getItem(t.simple);
    await prisma.transaction.delete({ where: { id: tx.id } });
    await runJob('process-portfolio-changes', {
      deletedTransaction: { id: tx.id, portfolioItemId: id, accountId: t.account.id, currency: 'USD', transaction_date: daysAgo(5) },
    });
    expect(await getItem(t.simple)).toBeNull();
    expect(await prisma.portfolioValueHistory.count({ where: { assetId: id } })).toBe(0);
  });

  it('a loan emptied by recategorising shows no debt and keeps its terms', async () => {
    const tx = await save(t.loan, 5, { credit: 10000 });
    const { id } = await getItem(t.loan);
    await prisma.debtTerms.create({ data: { assetId: id, interestRate: 3, termInMonths: 120, originationDate: daysAgo(5), initialBalance: 10000 } });
    await prisma.transaction.update({ where: { id: tx.id }, data: { categoryId: t.simple.id } });
    await settleSave(tx, { previousPortfolioItemId: id });
    await runNightly();

    const s = await stored(id);
    expect(Number(s.item.currentValue)).toBe(0);
    expect(s.history).toEqual([]);
    expect(await prisma.debtTerms.count({ where: { assetId: id } })).toBe(1);
    expect(Number((await getItem(t.simple)).currentValue)).toBe(-10000);
  });
});

describe('every route stores the same result', () => {
  it('AC4 / AC20: scoped, account-scoped, rebuild, manual value, nightly and full rebuild all repair wrong zeros', async () => {
    const last = {};
    for (const category of [t.simple, t.loan]) {
      await save(category, 6, { credit: 1000 });
      last[category.id] = await save(category, 3, { debit: 250 });
    }
    const ids = [(await getItem(t.simple)).id, (await getItem(t.loan)).id];
    const expected = [await stored(ids[0]), await stored(ids[1])];
    expect(historyValues(expected[0])).toEqual([-1000, -1000, -1000, -750, -750, -750, -750]);
    expect(Number(expected[1].item.currentValue)).toBe(-750);

    const routes = {
      'scoped update': async () => {
        await settleSave(last[t.simple.id]);
        await settleSave(last[t.loan.id]);
      },
      'account-scoped import': async () => {
        mockEnqueueEvent.mockClear();
        await runJob('process-portfolio-changes', { accountIds: [t.account.id], dateScopes: [] });
        await runJob('value-portfolio-items', { portfolioItemIds: mockEnqueueEvent.mock.calls[0][1].portfolioItemIds });
      },
      'single-asset rebuild': () => runJob('value-portfolio-items', { portfolioItemIds: ids, _rebuildMeta: { rebuildType: 'single-asset' } }),
      'manual value': () => runJob('recalculate-portfolio-items', { portfolioItemIds: ids }),
      'nightly run': runNightly,
      'full rebuild': runFullRebuild,
    };
    for (const [name, run] of Object.entries(routes)) {
      for (const id of ids) await corrupt(id, 6);
      await run();
      expect({ name, simple: await stored(ids[0]), loan: await stored(ids[1]) })
        .toEqual({ name, simple: expected[0], loan: expected[1] });
    }
  });

  it('a full rebuild that creates a debt stores its balance before the debt jobs run', async () => {
    await addTx(t.simple, 5, { credit: 1000 });
    await addTx(t.simple, 2, { debit: 200 });
    await runJob('process-portfolio-changes');
    expect(Number((await getItem(t.simple)).currentValue)).toBe(-800);
  });

  it('AC13: repeated, concurrent and overlapping runs leave one complete, correct result', async () => {
    await save(t.simple, 5, { credit: 1000 });
    const { id } = await getItem(t.simple);
    const expected = await stored(id);

    await runJob('process-simple-liability');
    expect(await stored(id)).toEqual(expected);
    await Promise.all([runJob('process-simple-liability'), runJob('value-portfolio-items', { portfolioItemIds: [id] })]);
    expect(await stored(id)).toEqual(expected);

    // A repayment saved while a run is in flight: its own run must win.
    const first = runJob('process-simple-liability');
    const tx = await addTx(t.simple, 1, { debit: 400 });
    await prisma.transaction.update({ where: { id: tx.id }, data: { portfolioItemId: id } });
    await Promise.all([first, runJob('value-portfolio-items', { portfolioItemIds: [id] })]);
    expect(historyValues(await stored(id))).toEqual([-1000, -1000, -1000, -1000, -600, -600]);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('AC22: another tenant\'s debts are never touched', async () => {
    await save(t.simple, 3, { credit: 1000 });
    const other = await getItem(t.simple);
    const before = await stored(other.id);
    const otherCategory = t.simple;

    t = await setupTenant(`debt-other-${tenants.length}`);
    await save(t.simple, 3, { credit: 50 });
    await runNightly();
    await runJob('value-portfolio-items', { portfolioItemIds: [other.id] });
    // Even handed the item directly, the processor's own tenant check holds.
    const { processDebts } = require('../../workers/portfolio-handlers/debt-processor');
    await prisma.portfolioItem.update({ where: { id: other.id }, data: { currentValue: -1 } });
    await processDebts({ data: { tenantId: t.tenantId, debts: [{ ...other, category: otherCategory }] } });
    expect(Number((await prisma.portfolioItem.findUnique({ where: { id: other.id } })).currentValue)).toBe(-1);
    await prisma.portfolioItem.update({ where: { id: other.id }, data: { currentValue: -1000 } });
    expect(await stored(other.id)).toEqual(before);
  });
});

describe('currency', () => {
  it('AC14–AC16: each day uses its own rate, the balance the latest one, and a repaid debt is 0', async () => {
    const rates = [1.1, 1.2, 1.3, 1.25]; // 3 days ago … today
    for (let i = 0; i < 4; i++) await setRate(3 - i, rates[i]);
    await save(t.simple, 3, { credit: 1000, currency: FX });
    await save(t.simple, 1, { credit: 100, currency: FX });

    const { id } = await getItem(t.simple);
    let s = await stored(id);
    expect(s.history.map((h) => h.slice(1, 3))).toEqual([[-1000, -1100], [-1000, -1200], [-1100, -1430], [-1100, -1375]]);
    expect(Number(s.item.currentValueInUSD)).toBe(-1375);
    expect(Number(s.item.costBasisInUSD)).toBe(1000 * 1.1 + 100 * 1.3);

    await save(t.simple, 0, { debit: 1100, currency: FX });
    s = await stored(id);
    expect(Number(s.item.currentValue)).toBe(0);
    expect(Number(s.item.currentValueInUSD)).toBe(0);
    expect(s.history[3].slice(1, 3)).toEqual([0, 0]);
  });

  it('AC17: missing days use the nearest earlier rate, else the first later one', async () => {
    await setRate(3, 2);
    await setRate(1, 4);
    await save(t.simple, 5, { credit: 10, currency: FX });
    const s = await stored((await getItem(t.simple)).id);
    expect(s.history.map((h) => h[2])).toEqual([-20, -20, -20, -20, -40, -40]);
  });

  it('AC17: with no rate at all, the stored values stay and the failure is logged', async () => {
    await save(t.simple, 3, { credit: 100, currency: FX_NONE });
    const { id } = await getItem(t.simple);
    await prisma.portfolioItem.update({ where: { id }, data: { currentValue: -90, currentValueInUSD: -99 } });
    await prisma.portfolioValueHistory.create({ data: { assetId: id, date: daysAgo(1), nativeValue: -90, nativeCurrency: FX_NONE, valueInUSD: -99, source: 'SYSTEM' } });
    const before = await stored(id);
    logger.error.mockClear();

    await save(t.simple, 2, { debit: 10, currency: FX_NONE });
    await runNightly();
    expect(await stored(id)).toEqual(before);
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('failure safety', () => {
  it('AC21: a run that fails partway keeps the previous balance and history, and other debts still run', async () => {
    await setRate(600, 1);
    // 601 days = two insert batches; the last day's USD value will overflow.
    await save(t.simple, 600, { credit: 9_000_000_000, currency: FX });
    await save(t.loan, 2, { credit: 10 });
    const { id } = await getItem(t.simple);
    const before = await stored(id);
    expect(before.history).toHaveLength(601);

    await setRate(0, 5);
    logger.error.mockClear();
    const loan = await getItem(t.loan);
    await corrupt(loan.id, 2);
    const result = await runJob('value-portfolio-items', { portfolioItemIds: [id, loan.id] });

    expect(result.success).toBe(false);
    expect(await stored(id)).toEqual(before);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('[Debt]'), expect.objectContaining({ assetId: id }));
    expect(Number((await getItem(t.loan)).currentValue)).toBe(-10);
    expect(iso(daysAgo(0))).toBe(before.history[600][0].slice(0, 10));
  });
});
