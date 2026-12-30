const { Decimal } = require('@prisma/client/runtime/library');
const { DEBT_KINDS, isDebtItem, buildDebtSchedule, createRateResolver } = require('../../../utils/debtSchedule');

const { SIMPLE_LIABILITY, AMORTIZING_LOAN } = DEBT_KINDS;
const today = new Date('2026-03-06T15:30:00Z');

let nextId = 1;
const credit = (date, value) => ({ id: nextId++, transaction_date: new Date(date), credit: new Decimal(value), debit: null });
const debit = (date, value) => ({ id: nextId++, transaction_date: new Date(date), credit: null, debit: new Decimal(value) });
const terms = (date, value) => ({ originationDate: new Date(date), initialBalance: new Decimal(value) });

const build = (kind, transactions, t = null) => buildDebtSchedule({ kind, transactions, terms: t, today });
const balances = (rows) => rows.map((r) => r.balance.toNumber());
const borrowed = (rows) => rows.map((r) => r.borrowed.toNumber());

describe('buildDebtSchedule — simple liability', () => {
  it('counts every borrowing from its own date (AC6)', () => {
    const rows = build(SIMPLE_LIABILITY, [credit('2026-03-02', 1000), debit('2026-03-03', 200), credit('2026-03-05', 500)]);
    expect(balances(rows)).toEqual([1000, 800, 800, 1300, 1300]);
    expect(borrowed(rows)).toEqual([1000, 1000, 1000, 1500, 1500]);
  });

  it('carries an overpayment into later borrowing and shows 0 in between (AC7, D2)', () => {
    const rows = build(SIMPLE_LIABILITY, [credit('2026-03-02', 1000), debit('2026-03-03', 1200), credit('2026-03-05', 500)]);
    expect(balances(rows)).toEqual([1000, 0, 0, 300, 300]);
  });

  it('gives one value for a borrowing and a repayment on the same day', () => {
    const rows = build(SIMPLE_LIABILITY, [debit('2026-03-05T08:00:00Z', 300), credit('2026-03-05T20:00:00Z', 1000)]);
    expect(balances(rows)).toEqual([700, 700]);
  });

  it('never goes below 0 when repayments exceed the amount borrowed', () => {
    const rows = build(SIMPLE_LIABILITY, [credit('2026-03-04', 100), debit('2026-03-05', 150)]);
    expect(balances(rows)).toEqual([100, 0, 0]);
  });

  it('rises again with new borrowing after full repayment', () => {
    const rows = build(SIMPLE_LIABILITY, [credit('2026-03-03', 100), debit('2026-03-04', 100), credit('2026-03-06', 40)]);
    expect(balances(rows)).toEqual([100, 0, 0, 40]);
  });

  it('ignores a repayment dated before the first borrowing', () => {
    const rows = build(SIMPLE_LIABILITY, [debit('2026-03-01', 500), credit('2026-03-05', 1000)]);
    expect(balances(rows)).toEqual([1000, 1000]);
  });

  it('counts transactions on their UTC day, today included, and dates rows at midnight UTC (AC9)', () => {
    const timed = build(SIMPLE_LIABILITY, [credit('2026-03-04T23:59:59Z', 1000), debit('2026-03-06T15:00:00Z', 200)]);
    const midnight = build(SIMPLE_LIABILITY, [credit('2026-03-04', 1000), debit('2026-03-06', 200)]);
    expect(timed).toEqual(midnight);
    expect(balances(timed)).toEqual([1000, 1000, 800]);
    expect(timed.map((r) => r.date.toISOString())).toEqual([
      '2026-03-04T00:00:00.000Z', '2026-03-05T00:00:00.000Z', '2026-03-06T00:00:00.000Z',
    ]);
  });

  it('returns nothing when only repayments remain, or there are no transactions', () => {
    expect(build(SIMPLE_LIABILITY, [debit('2026-03-04', 200)])).toEqual([]);
    expect(build(SIMPLE_LIABILITY, [])).toEqual([]);
  });

  it('ignores debt terms', () => {
    const rows = build(SIMPLE_LIABILITY, [credit('2026-03-06', 100)], terms('2026-03-01', 9999));
    expect(balances(rows)).toEqual([100]);
  });
});

describe('buildDebtSchedule — amortizing loan', () => {
  it('starts from the terms and ignores credits (D1)', () => {
    const rows = build(AMORTIZING_LOAN, [credit('2026-03-05', 700), debit('2026-03-06', 500)], terms('2026-03-04T10:00:00Z', 10000));
    expect(balances(rows)).toEqual([10000, 10000, 9500]);
    expect(borrowed(rows)).toEqual([10000, 10000, 10000]);
  });

  it('falls back to the first credit by date, then id, without usable terms', () => {
    const first = credit('2026-03-05', 10000);
    const second = credit('2026-03-05', 300);
    expect(balances(build(AMORTIZING_LOAN, [second, first]))).toEqual([10000, 10000]);
    expect(balances(build(AMORTIZING_LOAN, [second, first], terms('2026-03-01', 0)))).toEqual([10000, 10000]);
  });

  it('ignores a repayment dated before the loan start in balance and history alike', () => {
    const rows = build(AMORTIZING_LOAN, [debit('2026-03-01', 500), debit('2026-03-06', 100)], terms('2026-03-05', 1000));
    expect(balances(rows)).toEqual([1000, 900]);
  });

  it('never becomes an asset when overpaid', () => {
    expect(balances(build(AMORTIZING_LOAN, [credit('2026-03-05', 100), debit('2026-03-06', 150)]))).toEqual([100, 0]);
  });

  it('shows no debt without transactions, or before a future start date', () => {
    expect(build(AMORTIZING_LOAN, [], terms('2026-03-01', 1000))).toEqual([]);
    expect(build(AMORTIZING_LOAN, [debit('2026-03-01', 10)], terms('2026-04-01', 1000))).toEqual([]);
  });
});

describe('buildDebtSchedule — input', () => {
  it('rejects an unknown kind', () => {
    expect(() => build('API_STOCK', [credit('2026-03-05', 1)])).toThrow('Unknown debt kind');
    expect(() => build(undefined, [credit('2026-03-05', 1)])).toThrow('Unknown debt kind');
  });
});

describe('isDebtItem', () => {
  it('is true only for the two debt processing hints', () => {
    expect(isDebtItem({ category: { processingHint: 'SIMPLE_LIABILITY' } })).toBe(true);
    expect(isDebtItem({ category: { processingHint: 'AMORTIZING_LOAN' } })).toBe(true);
    for (const item of [{ category: { processingHint: 'MANUAL' } }, { category: { processingHint: null } }, { category: null }, {}, null]) {
      expect(isDebtItem(item)).toBe(false);
    }
  });
});

describe('createRateResolver (AC17)', () => {
  const rate = createRateResolver([
    { date: '2026-03-02', value: new Decimal(1.1) },
    { date: '2026-03-04', value: new Decimal(1.3) },
  ]);
  it.each([
    ['the day\'s own rate', '2026-03-04', 1.3],
    ['the nearest earlier rate', '2026-03-03', 1.1],
    ['the last rate after the series ends', '2026-04-01', 1.3],
    ['the first later rate before the series starts', '2026-02-01', 1.1],
  ])('uses %s', (_label, day, expected) => {
    expect(rate(new Date(day)).toNumber()).toBe(expected);
  });

  it('throws when there is no rate at all', () => {
    expect(() => createRateResolver([])).toThrow('No exchange rate available');
  });
});
