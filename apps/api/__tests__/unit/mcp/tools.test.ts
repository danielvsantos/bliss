/**
 * Unit tests — MCP tool → REST mapping (#89).
 *
 * Every tool runs against a fake loopback client keyed by `METHOD path`, so
 * each test pins the exact REST call(s) a tool makes and the shape it returns.
 * The integration suites (__tests__/integration/api/mcp) run the same tools
 * against the real handlers.
 */

import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';
import { getTool, ALL_TOOLS } from '../../../lib/mcp/registry.js';
import { LoopbackError } from '../../../lib/mcp/loopback.js';
import { errorMessage } from '../../../lib/mcp/errors.js';
import { encodeCursor } from '../../../lib/mcp/shape.js';
import { periodQuery } from '../../../lib/mcp/tools/analytics.js';

type Responder = unknown | ((opts: any) => unknown);

function fakeApi(routes: Record<string, Responder>) {
  const calls: Array<{ method: string; path: string; query?: any; body?: any }> = [];
  const call = vi.fn(async (method: string, path: string, { query, body, withStatus }: any = {}) => {
    calls.push({ method, path, query, body });
    const key = `${method} ${path}`;
    if (!(key in routes)) throw new LoopbackError({ status: 404, error: `No fake for ${key}`, method, route: path });
    const r = routes[key];
    const value = typeof r === 'function' ? (r as any)({ query, body }) : r;
    if (value instanceof Error) throw value;
    // `{ __status, data }` fakes a specific 2xx status for withStatus calls.
    const status = (value as any)?.__status ?? 200;
    const data = (value as any)?.__status ? (value as any).data : value;
    return withStatus ? { status, data } : data;
  });
  return {
    calls,
    api: {
      calls: [],
      call,
      get: (p: string, query?: any) => call('GET', p, { query }),
      post: (p: string, body?: any, query?: any) => call('POST', p, { body, query }),
      postWithStatus: (p: string, body?: any, query?: any) => call('POST', p, { body, query, withStatus: true }),
      put: (p: string, body?: any, query?: any) => call('PUT', p, { body, query }),
      patch: (p: string, body?: any, query?: any) => call('PATCH', p, { body, query }),
      del: (p: string, query?: any) => call('DELETE', p, { query }),
    },
  };
}

async function run(name: string, args: Record<string, unknown>, routes: Record<string, Responder>) {
  const tool = getTool(name)!;
  const parsed = z.object(tool.input).parse(args);
  const { api, calls } = fakeApi(routes);
  const result = await tool.handler(parsed, { api });
  return { result, calls };
}

const notFound = (route = '/x') => new LoopbackError({ status: 404, error: 'Not found', method: 'GET', route });

describe('input schemas', () => {
  it('every tool input is a valid zod shape and accepts its minimal call', () => {
    for (const t of ALL_TOOLS) expect(() => z.object(t.input)).not.toThrow();
  });

  it('update_subscription rejects fullScan (AC9)', () => {
    const schema = z.object(getTool('update_subscription')!.input);
    expect(schema.safeParse({ action: 'fullScan' }).success).toBe(false);
    expect(schema.safeParse({ action: 'refresh' }).success).toBe(true);
  });

  it('IDs placed in URL paths only accept ID characters', () => {
    const imports = z.object(getTool('list_imports')!.input);
    expect(imports.safeParse({ importId: 'ckabc123_-X' }).success).toBe(true);
    for (const bad of ['..', '../users', 'a/b', 'a%2Fb', 'a.b', '']) {
      expect(imports.safeParse({ importId: bad }).success, bad).toBe(false);
    }
    const review = z.object(getTool('review_plaid_transactions')!.input);
    expect(review.safeParse({ items: [{ id: '../x', action: 'skip' }] }).success).toBe(false);
    const values = z.object(getTool('manage_manual_values')!.input);
    expect(values.safeParse({ assetId: 1, action: 'delete', valueId: '..' }).success).toBe(false);
  });

  it('limits are capped at 100 and dates must be YYYY-MM-DD', () => {
    const schema = z.object(getTool('search_transactions')!.input);
    expect(schema.safeParse({ limit: 101 }).success).toBe(false);
    expect(schema.safeParse({ from: '01/02/2026' }).success).toBe(false);
    expect(schema.safeParse({ from: '2026-02-01', limit: 100 }).success).toBe(true);
  });
});

describe('reference tools', () => {
  it('list_accounts maps pages and masks account numbers', async () => {
    const { result, calls } = await run('list_accounts', { cursor: encodeCursor({ page: 2 }), limit: 1 }, {
      'GET /api/accounts': { accounts: [{ id: 1, name: 'Main', accountNumber: 'DE001234', currencyCode: 'EUR', bank: { name: 'B' }, country: { name: 'Germany' }, plaidAccountId: 'p' }], total: 3 },
    });
    expect(calls[0].query).toMatchObject({ page: 2, limit: 1 });
    expect(result).toEqual({
      items: [{ id: 1, name: 'Main', bankId: null, bank: 'B', currency: 'EUR', country: 'Germany', accountNumberLast4: '1234', linkedToPlaid: true }],
      total: 3, hasMore: true, nextCursor: encodeCursor({ page: 3 }),
    });
  });

  it('list_categories passes filters', async () => {
    const { result, calls } = await run('list_categories', { group: 'Food' }, {
      'GET /api/categories': { categories: [{ id: 5, name: 'Groceries', group: 'Food', type: 'Essentials', _count: { transactions: 9 } }], total: 1 },
    });
    expect(calls[0].query).toMatchObject({ group: 'Food', page: 1, limit: 100 });
    expect(result.items[0]).toMatchObject({ id: 5, transactionCount: 9, isRecurring: false });
  });

  it('get_reference_data defaults to tenant and fans out in parallel', async () => {
    const { result, calls } = await run('get_reference_data', {}, {
      'GET /api/tenants': [{ name: 'Home', currencies: [{ id: 'EUR', name: 'Euro', isDefault: true }], countries: [], transactionYears: [2026, 2025] }],
      'GET /api/tenants/settings': { portfolioCurrency: 'EUR', autoPromoteThreshold: '0.9', reviewThreshold: 0.7 },
    });
    expect(calls.map((c) => c.path).sort()).toEqual(['/api/tenants', '/api/tenants/settings']);
    expect(result).toEqual({
      tenant: {
        name: 'Home', displayCurrency: 'EUR', currencies: [{ id: 'EUR', name: 'Euro', isDefault: true }], countries: [],
        transactionYears: [2026, 2025], autoPromoteThreshold: 0.9, reviewThreshold: 0.7,
      },
    });
  });

  it('get_reference_data lists, search and FX rates', async () => {
    const { result, calls } = await run('get_reference_data', { kinds: ['banks', 'countries', 'currencies', 'fxRates'], search: 'eu', fxDate: '2026-03-04', fxFrom: 'USD' }, {
      'GET /api/banks': [{ id: 1, name: 'Deutsche' }, { id: 2, name: 'Chase' }],
      'GET /api/countries': [{ id: 'DEU', name: 'Germany' }, { id: 'EUR', name: 'x' }],
      'GET /api/currencies': [{ id: 'EUR', name: 'Euro' }, { id: 'USD', name: 'Dollar' }],
      'GET /api/currency-rates': [{ currencyFrom: 'USD', currencyTo: 'EUR', value: '0.91' }],
    });
    expect(result.banks.items).toEqual([{ id: 1, name: 'Deutsche' }]);
    expect(result.currencies.items).toEqual([{ id: 'EUR', name: 'Euro', symbol: null }]);
    expect(result.fxRates.items).toEqual([{ date: '2026-03-04', from: 'USD', to: 'EUR', rate: 0.91 }]);
    expect(calls.find((c) => c.path === '/api/currency-rates')!.query).toMatchObject({ year: 2026, month: 3, day: 4, currencyFrom: 'USD' });
  });

  it('get_reference_data requires fxDate for fxRates', async () => {
    await expect(run('get_reference_data', { kinds: ['fxRates'] }, {})).rejects.toThrow(/fxDate/);
  });

  it('search_ticker and list_tags', async () => {
    const t = await run('search_ticker', { query: ' vwce ', limit: 1 }, { 'GET /api/ticker/search': { results: [{ symbol: 'VWCE' }, { symbol: 'X' }] } });
    expect(t.calls[0].query).toEqual({ q: ' vwce ', type: undefined });
    expect(t.result).toEqual({ items: [{ symbol: 'VWCE' }], total: 2 });
    const tags = await run('list_tags', { limit: 1 }, { 'GET /api/tags': { tags: [{ id: 1, name: 'Japan', budget: '100', startDate: '2026-01-01T00:00:00Z' }], total: 2 } });
    expect(tags.calls[0].query).toEqual({ limit: 1, offset: 0 });
    expect(tags.result).toMatchObject({ items: [{ id: 1, budget: 100, startDate: '2026-01-01' }], hasMore: true });
  });

  it('manage_tags create / update / delete', async () => {
    const routes = {
      'POST /api/tags': ({ body }: any) => ({ id: 7, ...body }),
      'PUT /api/tags': ({ body }: any) => ({ id: 7, name: 'x', ...body }),
      'DELETE /api/tags': null,
    };
    expect((await run('manage_tags', { action: 'create', name: 'Trip' }, routes)).result.created).toMatchObject({ id: 7, name: 'Trip' });
    const upd = await run('manage_tags', { action: 'update', tagId: 7, name: 'Trip 2', budget: null }, routes);
    expect(upd.calls[0]).toMatchObject({ method: 'PUT', query: { id: 7 }, body: { name: 'Trip 2', budget: null } });
    expect((await run('manage_tags', { action: 'delete', tagId: 7 }, routes)).result).toEqual({ deleted: 7 });
    await expect(run('manage_tags', { action: 'create' }, routes)).rejects.toThrow(/name/);
    await expect(run('manage_tags', { action: 'delete' }, routes)).rejects.toThrow(/tagId/);
    await expect(run('manage_tags', { action: 'update', tagId: 7 }, routes)).rejects.toThrow(/at least one/);
  });
});

describe('setup tools (#98)', () => {
  const FULL = 'DE89370400440532013000';
  const args = { name: 'Revolut EUR', bankId: 7, currencyCode: 'EUR', countryId: 'DEU', accountNumber: FULL };
  const loopErr = (status: number, extra: Record<string, unknown> = {}) =>
    new LoopbackError({ status, method: 'POST', route: '/api/accounts', ...extra });

  it('create_bank reports created from the status code', async () => {
    const created = await run('create_bank', { name: '  Revolut ' }, { 'POST /api/banks': { __status: 201, data: { id: 9, name: 'Revolut', createdAt: 'x' } } });
    expect(created.calls).toEqual([{ method: 'POST', path: '/api/banks', body: { name: 'Revolut' }, query: undefined }]);
    expect(created.result).toEqual({ id: 9, name: 'Revolut', created: true });

    const existing = await run('create_bank', { name: 'revolut' }, { 'POST /api/banks': { __status: 200, data: { id: 9, name: 'Revolut' } } });
    expect(existing.result).toEqual({ id: 9, name: 'Revolut', created: false });
  });

  it('create_bank validates the name length', () => {
    const schema = z.object(getTool('create_bank')!.input);
    expect(schema.safeParse({ name: ' A ' }).success).toBe(false);
    expect(schema.safeParse({ name: 'x'.repeat(101) }).success).toBe(false);
    expect(schema.safeParse({ name: 'BB' }).success).toBe(true);
  });

  it('create_account posts the manual-account body and returns the list_accounts shape', async () => {
    const { result, calls } = await run('create_account', args, {
      'POST /api/accounts': {
        id: 42, name: 'Revolut EUR', bankId: 7, currencyCode: 'EUR', countryId: 'DEU', accountNumberLast4: '3000',
        bank: { id: 7, name: 'Revolut' }, country: { id: 'DEU', name: 'Germany' },
        owners: [{ userId: 'u1', user: { id: 'u1', email: 'a@b.c' } }],
      },
    });
    expect(calls[0].body).toEqual({ name: 'Revolut EUR', bankId: 7, currencyCode: 'EUR', countryId: 'DEU', accountNumber: FULL });
    expect(result).toEqual({
      account: { id: 42, name: 'Revolut EUR', bankId: 7, bank: 'Revolut', currency: 'EUR', country: 'Germany', accountNumberLast4: '3000', linkedToPlaid: false },
    });
    expect(JSON.stringify(result)).not.toContain(FULL);
  });

  it('create_account forwards ownerIds only when given and validates inputs', async () => {
    const { calls } = await run('create_account', { ...args, ownerIds: ['u1'] }, { 'POST /api/accounts': { id: 1 } });
    expect(calls[0].body.ownerIds).toEqual(['u1']);
    const schema = z.object(getTool('create_account')!.input);
    expect(schema.safeParse({ ...args, countryId: 'DE' }).success).toBe(false);
    expect(schema.safeParse({ ...args, currencyCode: 'eur' }).success).toBe(false);
    expect(schema.safeParse({ ...args, accountNumber: '' }).success).toBe(false);
    expect(schema.safeParse({ ...args, accountNumber: undefined }).success).toBe(false);
    expect(schema.safeParse({ ...args, ownerIds: ['../x'] }).success).toBe(false);
  });

  async function failWith(err: Error, input: Record<string, unknown> = args) {
    const tool = getTool('create_account')!;
    const { api } = fakeApi({ 'POST /api/accounts': err });
    try {
      await tool.handler(z.object(tool.input).parse(input), { api });
    } catch (e) {
      return errorMessage(e, { tool: 'create_account' });
    }
    throw new Error('expected the tool to fail');
  }

  it.each([
    [loopErr(409, { code: 'ACCOUNT_EXISTS', error: 'ACCOUNT_EXISTS', details: { accountId: 42 } }), /already exists \(id 42\)\. Use that id/],
    [loopErr(400, { error: 'Invalid input', details: { bankId: 'x' } }), /^Bank 7 isn't linked to this workspace\. Call create_bank/],
    [loopErr(400, { error: 'Invalid input', details: { currency: 'x' } }), /^Currency EUR isn't enabled .* Settings → Currencies\.$/],
    [loopErr(400, { error: 'Invalid input', details: { country: 'x' } }), /^Country DEU isn't enabled .* Settings → Countries\.$/],
    [loopErr(400, { error: 'Invalid owner IDs', details: 'Some users do not exist in this tenant' }), /Omit ownerIds/],
    [loopErr(429, { retryAfter: null }), /^Rate limited by Bliss\. Wait a few minutes/],
    [loopErr(403, { code: 'READ_ONLY_INTEGRATION' }), /read-only/],
  ])('create_account maps %# to one line without the account number', async (err, pattern) => {
    const message = await failWith(err);
    expect(message).toMatch(pattern);
    expect(message).not.toContain('\n');
    expect(message).not.toContain(FULL);
  });

  it('create_bank turns a 429 into a one-line rate-limit error', async () => {
    const tool = getTool('create_bank')!;
    const { api } = fakeApi({ 'POST /api/banks': new LoopbackError({ status: 429, retryAfter: 120, method: 'POST', route: '/api/banks' }) });
    const err = await tool.handler({ name: 'Revolut' }, { api }).catch((e: unknown) => e);
    expect(errorMessage(err, { tool: 'create_bank' })).toBe('Rate limited by Bliss. Retry after 120 seconds.');
  });
});

describe('transaction tools', () => {
  const restTx = {
    id: 9, transaction_date: '2026-02-10T00:00:00.000Z', description: 'Shop', details: null, debit: '30', credit: null,
    currency: 'EUR', accountId: 1, account: { name: 'Main' }, categoryId: 5, category: { name: 'Groceries', group: 'Food', type: 'Essentials' },
    tags: [{ id: 1, name: 'Trip' }], source: 'MANUAL', ticker: null, assetQuantity: null, assetPrice: null,
  };

  it('search_transactions maps filters, signs amounts and pages', async () => {
    const { result, calls } = await run('search_transactions', {
      from: '2026-01-01', to: '2026-01-31', categoryGroup: 'Food', categoryType: 'Essentials', tag: 'Trip', currency: 'EUR', limit: 1,
    }, {
      'GET /api/transactions': { transactions: [restTx], total: 2, totals: { credit: '0', debit: '30', balance: '-30' } },
    });
    expect(calls[0].query).toMatchObject({ startDate: '2026-01-01', endDate: '2026-01-31', group: 'Food', type: 'Essentials', tags: 'Trip', currencyCode: 'EUR', page: 1, limit: 1 });
    expect(result.items[0]).toEqual({
      id: 9, date: '2026-02-10', description: 'Shop', details: null, amount: { value: -30, currency: 'EUR' },
      account: { id: 1, name: 'Main' }, category: { id: 5, name: 'Groceries', group: 'Food', type: 'Essentials' }, tags: ['Trip'], source: 'MANUAL',
    });
    expect(result).toMatchObject({ hasMore: true, totals: { in: 0, out: 30, net: -30, currency: 'EUR' } });
  });

  it('search_transactions passes the amount range through (#141)', async () => {
    const { calls } = await run('search_transactions', { amountMin: 2003.76, amountMax: 2003.76 }, {
      'GET /api/transactions': { transactions: [], total: 0 },
    });
    expect(calls[0].query).toMatchObject({ amountMin: '2003.76', amountMax: '2003.76' });
    const schema = z.object(getTool('search_transactions')!.input);
    expect(() => schema.parse({ amountMin: -1 })).toThrow();
    await expect(run('search_transactions', { amountMin: 5, amountMax: 1 }, {}))
      .rejects.toMatchObject({ name: 'ToolInputError' });
  });

  it('bulk_update_transactions checks the category then PATCHes the bulk route (#141)', async () => {
    const { result, calls } = await run('bulk_update_transactions', { ids: [3, 1, 2], categoryId: 6 }, {
      'GET /api/categories': { id: 6 },
      'PATCH /api/transactions/bulk': ({ body }: any) => ({ updated: body.ids.slice(0, 2), unchanged: [2] }),
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/categories', 'PATCH /api/transactions/bulk']);
    expect(calls[1].body).toEqual({ ids: [3, 1, 2], categoryId: 6 });
    expect(result).toEqual({ updated: [3, 1], unchanged: [2], categoryId: 6 });
  });

  it('bulk_update_transactions input: 1–50 distinct IDs', () => {
    const schema = z.object(getTool('bulk_update_transactions')!.input);
    expect(() => schema.parse({ ids: [], categoryId: 1 })).toThrow();
    expect(() => schema.parse({ ids: [1, 1], categoryId: 1 })).toThrow();
    expect(() => schema.parse({ ids: Array.from({ length: 51 }, (_, i) => i + 1), categoryId: 1 })).toThrow();
    expect(() => schema.parse({ ids: Array.from({ length: 50 }, (_, i) => i + 1), categoryId: 1 })).not.toThrow();
  });

  it('bulk_update_transactions reports a foreign category as not found without patching', async () => {
    const { api, calls } = fakeApi({ 'GET /api/categories': notFound() });
    await expect(getTool('bulk_update_transactions')!.handler({ ids: [1], categoryId: 99 }, { api }))
      .rejects.toMatchObject({ name: 'ToolNotFoundError' });
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('get_merchant_history', async () => {
    const { result } = await run('get_merchant_history', { description: 'netflix' }, {
      'GET /api/transactions/merchant-history': [{ id: 3, transaction_date: '2026-01-02', description: 'NETFLIX', debit: 9.99, credit: null, currency: 'USD', category: { id: 2, name: 'Streaming', group: 'Fun' } }],
    });
    expect(result.items[0]).toEqual({ id: 3, date: '2026-01-02', description: 'NETFLIX', amount: { value: -9.99, currency: 'USD' }, category: { id: 2, name: 'Streaming', group: 'Fun' } });
  });

  it('create_transaction checks ownership then posts the app body', async () => {
    const { result, calls } = await run('create_transaction', {
      date: '2026-02-01', accountId: 1, categoryId: 5, description: 'Salary', amount: 2500, currency: 'EUR', tags: ['Work'],
    }, {
      'GET /api/accounts': { id: 1 }, 'GET /api/categories': { id: 5 },
      'POST /api/transactions': ({ body }: any) => ({ id: 11, transaction_date: body.transaction_date, credit: body.credit, debit: body.debit, currency: 'EUR', categoryId: 5 }),
    });
    expect(calls.find((c) => c.method === 'POST')!.body).toEqual({
      transaction_date: '2026-02-01', accountId: 1, categoryId: 5, description: 'Salary', currency: 'EUR', credit: 2500, debit: null, tags: ['Work'],
    });
    expect(result.created).toEqual([{ id: 11, date: '2026-02-01', amount: { value: 2500, currency: 'EUR' }, categoryId: 5 }]);
  });

  it('create_transaction reports a foreign account as not found without posting', async () => {
    const { api, calls } = fakeApi({ 'GET /api/accounts': notFound(), 'GET /api/categories': { id: 5 } });
    const tool = getTool('create_transaction')!;
    await expect(tool.handler({ date: '2026-02-01', accountId: 99, categoryId: 5, description: 'x', amount: -1, currency: 'EUR' }, { api }))
      .rejects.toMatchObject({ name: 'ToolNotFoundError' });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('update_transaction merges onto the current record (PUT replaces everything)', async () => {
    const existing = { ...restTx, details: 'note', ticker: 'X', assetQuantity: '2', assetPrice: '3', isin: 'I', exchange: 'E', assetCurrency: 'EUR' };
    const { calls } = await run('update_transaction', { transactionId: 9, categoryId: 6 }, {
      'GET /api/transactions': existing, 'GET /api/categories': { id: 6 },
      'PUT /api/transactions': ({ body }: any) => ({ ...restTx, categoryId: body.categoryId }),
    });
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.query).toEqual({ id: 9 });
    expect(put.body).toEqual({
      transaction_date: '2026-02-10', accountId: 1, categoryId: 6, description: 'Shop', details: 'note', currency: 'EUR',
      credit: null, debit: 30, ticker: 'X', assetQuantity: 2, assetPrice: 3, isin: 'I', exchange: 'E', assetCurrency: 'EUR',
    });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['GET /api/transactions', 'GET /api/categories', 'PUT /api/transactions']);
  });

  // #134: the MIC is what makes a multi-exchange ticker (NVD) price the right listing.
  it('create_transaction forwards the listing exchange (MIC) and ISIN', async () => {
    const { calls } = await run('create_transaction', {
      date: '2026-09-01', accountId: 1, categoryId: 5, description: 'Buy Nvidia', amount: -5564.45, currency: 'EUR',
      ticker: 'NVD', assetQuantity: 44, assetPrice: 126.46, exchange: 'xetr', isin: 'us67066g1040',
    }, {
      'GET /api/accounts': { id: 1 }, 'GET /api/categories': { id: 5 },
      'POST /api/transactions': ({ body }: any) => ({ id: 12, transaction_date: body.transaction_date, credit: null, debit: body.debit, currency: 'EUR', categoryId: 5 }),
    });
    expect(calls.find((c) => c.method === 'POST')!.body).toMatchObject({ ticker: 'NVD', exchange: 'XETR', isin: 'US67066G1040' });
  });

  it('create_transaction rejects a malformed exchange or ISIN', () => {
    const input = z.object(getTool('create_transaction')!.input);
    const base = { date: '2026-09-01', accountId: 1, categoryId: 5, description: 'x', amount: -1, currency: 'EUR' };
    expect(() => input.parse({ ...base, exchange: 'Xetra Frankfurt' })).toThrow();
    expect(() => input.parse({ ...base, isin: 'NVDA' })).toThrow();
  });

  it('update_transaction replaces the exchange and ISIN when passed', async () => {
    const existing = { ...restTx, ticker: 'NVD', assetQuantity: '44', assetPrice: '126.46', isin: null, exchange: null, assetCurrency: 'EUR' };
    const { calls } = await run('update_transaction', { transactionId: 9, exchange: 'XETR', isin: 'US67066G1040' }, {
      'GET /api/transactions': existing, 'PUT /api/transactions': existing,
    });
    expect(calls[1].body).toMatchObject({ ticker: 'NVD', exchange: 'XETR', isin: 'US67066G1040', assetCurrency: 'EUR' });
  });

  it('update_transaction amount and tags', async () => {
    const { calls } = await run('update_transaction', { transactionId: 9, amount: 12, tags: ['A'] }, {
      'GET /api/transactions': restTx, 'PUT /api/transactions': restTx,
    });
    expect(calls[1].body).toMatchObject({ credit: 12, debit: null, tags: ['A'] });
  });

  it('delete_transaction', async () => {
    const { result, calls } = await run('delete_transaction', { transactionId: 9 }, { 'DELETE /api/transactions': null });
    expect(calls[0].query).toEqual({ id: 9 });
    expect(result).toEqual({ deleted: 9 });
  });
});

describe('analytics tools', () => {
  it('periodQuery validates formats per view', () => {
    expect(periodQuery('month', '2026-01', '2026-03')).toEqual({ startMonth: '2026-01', endMonth: '2026-03' });
    expect(periodQuery('quarter', '2025-Q4', '2026-Q1')).toEqual({ startQuarter: '2025-Q4', endQuarter: '2026-Q1' });
    expect(periodQuery('year', '2024', '2026')).toEqual({ years: [2024, 2025, 2026] });
    expect(() => periodQuery('month', '2026-1', '2026-03')).toThrow(/2026-03/);
    expect(() => periodQuery('year', '2026', '2024')).toThrow(/after/);
  });

  it('get_spending_summary uses the display currency and flattens rows', async () => {
    const { result, calls } = await run('get_spending_summary', { view: 'month', from: '2026-01', to: '2026-02', groups: ['Food'] }, {
      'GET /api/tenants/settings': { portfolioCurrency: 'EUR' },
      'GET /api/analytics': {
        data: {
          '2026-02': { Essentials: { Food: { credit: 0, debit: 250.456, balance: -250.456 } } },
          '2026-01': { Essentials: { Food: { credit: 10, debit: 200, balance: -190 }, Home: { credit: 0, debit: 50, balance: -50 } } },
        },
      },
    });
    expect(calls[1].query).toMatchObject({ view: 'month', currency: 'EUR', startMonth: '2026-01', endMonth: '2026-02', groups: ['Food'] });
    expect(result.rows[0]).toEqual({ period: '2026-01', type: 'Essentials', group: 'Food', in: 10, out: 200, net: -190 });
    expect(result.totalsByType).toEqual([
      { period: '2026-01', type: 'Essentials', in: 10, out: 250, net: -240 },
      { period: '2026-02', type: 'Essentials', in: 0, out: 250.46, net: -250.46 },
    ]);
  });

  it('get_tag_summary', async () => {
    const { result, calls } = await run('get_tag_summary', { tagIds: [4], view: 'year', from: '2026', to: '2026', currency: 'USD' }, {
      'GET /api/analytics/tags': { tags: { 4: { 2026: { Lifestyle: { Travel: { Hotels: { credit: 0, debit: 800, balance: -800 } } } } } } },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].query).toMatchObject({ tagIds: [4], years: [2026], currency: 'USD' });
    expect(result.tags[0]).toMatchObject({ tagId: 4, totalOut: 800, rows: [{ category: 'Hotels', out: 800 }] });
  });

  it('list_insights / generate_insights / dismiss_insight / get_notifications_summary', async () => {
    const list = await run('list_insights', { tier: 'MONTHLY', limit: 1 }, {
      'GET /api/insights': { insights: [{ id: 'i1', tier: 'MONTHLY', title: 'T', body: 'B', metadata: { suggestedAction: 'Do x' }, date: '2026-03-02' }], total: 3, tierSummary: {} },
    });
    expect(list.calls[0].query).toMatchObject({ tier: 'MONTHLY', limit: 1, offset: 0, includeDismissed: undefined });
    expect(list.result).toMatchObject({ items: [{ id: 'i1', suggestedAction: 'Do x', date: '2026-03-02' }], hasMore: true });

    const gen = await run('generate_insights', { tier: 'QUARTERLY', year: 2026, quarter: 1 }, { 'POST /api/insights': { tier: 'QUARTERLY' } });
    expect(gen.calls[0].body).toEqual({ tier: 'QUARTERLY', year: 2026, month: undefined, quarter: 1, force: false });

    const dis = await run('dismiss_insight', { insightId: 'i1' }, { 'PUT /api/insights': { id: 'i1', dismissed: true } });
    expect(dis.calls[0].body).toEqual({ insightId: 'i1', dismissed: true });

    const notif = await run('get_notifications_summary', {}, { 'GET /api/notifications/summary': { totalUnseen: 2, signals: [{ type: 'PENDING_REVIEW', count: 2, isNew: true, href: '/x' }] } });
    expect(notif.result).toEqual({ totalUnseen: 2, signals: [{ type: 'PENDING_REVIEW', count: 2, isNew: true }] });
  });

  it('get_processing_status wraps GET /api/activity, trims recent and says when it has settled (#100)', async () => {
    const recent = Array.from({ length: 30 }, (_, i) => ({ id: `p:${i}`, type: 'PORTFOLIO_UPDATE', state: 'completed' }));
    const busy = await run('get_processing_status', {}, {
      'GET /api/activity': {
        available: true, workerOnline: true, serverTime: 't',
        summary: { ANALYTICS_UPDATE: { state: 'running', count: 1 } },
        inFlight: [{ id: 'analytics:1', type: 'ANALYTICS_UPDATE', affects: ['ANALYTICS_UPDATE'] }],
        recent, lastCompletedAt: { PORTFOLIO_UPDATE: 'x' },
      },
    });
    expect(busy.calls).toEqual([{ method: 'GET', path: '/api/activity', query: undefined, body: undefined }]);
    expect(busy.result).toMatchObject({ available: true, workerOnline: true, settled: false, lastCompletedAt: { PORTFOLIO_UPDATE: 'x' } });
    expect(busy.result.recent).toHaveLength(20);

    const idle = await run('get_processing_status', {}, { 'GET /api/activity': { available: true, inFlight: [], recent: [] } });
    expect(idle.result.settled).toBe(true);

    // Unknown is not idle.
    const down = await run('get_processing_status', {}, { 'GET /api/activity': { available: false, inFlight: [], recent: [] } });
    expect(down.result.settled).toBe(false);
  });
});

describe('plaid review tools', () => {
  it('get_plaid_review_queue flips Plaid amounts and never returns raw payloads', async () => {
    const { result, calls } = await run('get_plaid_review_queue', { minConfidence: 0.9 }, {
      'GET /api/plaid/transactions': {
        transactions: [{ id: 'p1', amount: 12.5, date: '2026-03-01', name: 'SHOP', merchantName: 'Shop', isoCurrencyCode: 'USD', suggestedCategoryId: 5, suggestedCategory: { name: 'G', group: 'F', type: 'E' }, aiConfidence: 0.95, promotionStatus: 'CLASSIFIED', plaidItemId: 'it1', rawJson: 'secret' }],
        pagination: { total: 1 }, summary: { classified: 1 },
      },
    });
    expect(calls[0].query).toMatchObject({ minConfidence: 0.9, page: 1, limit: 50 });
    expect(result.items[0]).toMatchObject({ id: 'p1', description: 'Shop', amount: { value: -12.5, currency: 'USD' }, confidence: 0.95, plaidItemId: 'it1' });
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('review_plaid_transactions maps each action and reports per-item failures', async () => {
    const { result, calls } = await run('review_plaid_transactions', {
      items: [
        { id: 'a', action: 'approve' }, { id: 'b', action: 'approve', categoryId: 3 }, { id: 'c', action: 'recategorize', categoryId: 4 },
        { id: 'd', action: 'skip' }, { id: 'e', action: 'unskip' }, { id: 'f', action: 'skip' },
      ],
    }, {
      'PUT /api/plaid/transactions/a': { promotionStatus: 'PROMOTED' },
      'PUT /api/plaid/transactions/b': { promotionStatus: 'PROMOTED' },
      'PUT /api/plaid/transactions/c': { promotionStatus: 'CLASSIFIED' },
      'PUT /api/plaid/transactions/d': { promotionStatus: 'SKIPPED' },
      'PUT /api/plaid/transactions/e': { promotionStatus: 'CLASSIFIED' },
    });
    expect(calls.map((c) => c.body)).toEqual([
      { promotionStatus: 'PROMOTED' }, { promotionStatus: 'PROMOTED', suggestedCategoryId: 3 }, { suggestedCategoryId: 4 },
      { promotionStatus: 'SKIPPED' }, { promotionStatus: 'CLASSIFIED' }, { promotionStatus: 'SKIPPED' },
    ]);
    expect(result).toMatchObject({ succeeded: 5, failed: 1 });
    expect(result.results[5]).toMatchObject({ id: 'f', ok: false, error: expect.stringMatching(/Not found/) });
  });

  it('review_plaid_transactions bulkPromote and argument checks', async () => {
    const r = await run('review_plaid_transactions', { bulkPromote: { minConfidence: 0.9 } }, { 'POST /api/plaid/transactions/bulk-promote': { promoted: 4, skipped: 0, errors: 0 } });
    expect(r.calls[0].body).toEqual({ minConfidence: 0.9 });
    const ids = await run('review_plaid_transactions', { bulkPromote: { ids: ['a'], overrideCategoryId: 2 } }, { 'POST /api/plaid/transactions/bulk-promote': { promoted: 1 } });
    expect(ids.calls[0].body).toEqual({ transactionIds: ['a'], overrideCategoryId: 2 });
    await expect(run('review_plaid_transactions', {}, {})).rejects.toThrow(/either/);
    await expect(run('review_plaid_transactions', { bulkPromote: {} }, {})).rejects.toThrow(/minConfidence or ids/);
    await expect(run('review_plaid_transactions', { items: [{ id: 'a', action: 'recategorize' }] }, {})).rejects.toThrow(/categoryId/);
  });

  it('requeue, seeds and confirm seeds', async () => {
    const rq = await run('requeue_plaid_transactions', { failedIds: ['x'], allSkipped: true, plaidItemId: 'it' }, {
      'POST /api/plaid/transactions/x/retry': {}, 'POST /api/plaid/transactions/bulk-requeue': { updated: 3 },
    });
    expect(rq.result).toEqual({ retried: [{ id: 'x', ok: true }], requeued: 3 });
    await expect(run('requeue_plaid_transactions', {}, {})).rejects.toThrow(/failedIds/);

    const seeds = await run('list_plaid_seeds', { plaidItemId: 'it' }, { 'GET /api/plaid/transactions/seeds': [{ description: 'Shop', rawName: 'SHOP', count: 3, suggestedCategoryId: 5, suggestedCategory: { name: 'G', group: 'F' }, aiConfidence: 0.8 }] });
    expect(seeds.result.items[0]).toMatchObject({ description: 'Shop', count: 3, suggestedCategory: { id: 5 } });

    const conf = await run('confirm_plaid_seeds', { plaidItemId: 'it', seeds: [{ description: 'Shop', categoryId: 5 }] }, { 'POST /api/plaid/transactions/confirm-seeds': { confirmed: 1, promoted: 3 } });
    expect(conf.calls[0].body).toEqual({ plaidItemId: 'it', seeds: [{ description: 'Shop', rawName: undefined, confirmedCategoryId: 5 }] });
  });
});

describe('import tools', () => {
  it('list_imports without and with importId', async () => {
    const pending = await run('list_imports', {}, { 'GET /api/imports/pending': { imports: [{ id: 'imp', fileName: 'a.csv', pendingRowCount: 2 }] } });
    expect(pending.result).toMatchObject({ items: [{ importId: 'imp', rowsToReview: 2 }], total: 1, hasMore: false, nextCursor: null });

    const detail = await run('list_imports', { importId: 'imp', status: ['PENDING', 'ERROR'] }, {
      'GET /api/imports/imp': {
        import: { id: 'imp', status: 'READY', statusSummary: { PENDING: 1 } },
        rows: [{ id: 'r1', rowNumber: 1, transactionDate: '2026-04-01', description: 'X', debit: '5', credit: null, currency: 'EUR', status: 'PENDING', rawData: { secret: 1 } }],
        categorySummary: [{ categoryId: null, category: null, count: 1, eligibleCount: 0 }],
        pagination: { total: 1 },
      },
    });
    expect(detail.calls[0].query).toMatchObject({ status: 'PENDING,ERROR', page: 1, limit: 50 });
    expect(detail.result.rows[0]).toMatchObject({ rowId: 'r1', amount: { value: -5, currency: 'EUR' } });
    expect(JSON.stringify(detail.result)).not.toContain('secret');
  });

  it('list_imports surfaces hold-back reasons and the last commit counts (#142)', async () => {
    const heldBack = { total: 2, byReason: { MISSING_PRICE: 1, DUPLICATE: 1 } };
    const detail = await run('list_imports', { importId: 'imp', heldBack: true }, {
      'GET /api/imports/imp': {
        import: {
          id: 'imp', status: 'READY', statusSummary: { STAGED: 1, POTENTIAL_DUPLICATE: 1 },
          errorDetails: { commitResult: { transactionCount: 3, updateCount: 0, remaining: 2, heldBack } },
        },
        rows: [
          { id: 'r1', rowNumber: 1, transactionDate: '2026-04-01', description: 'X', debit: '5', credit: null, currency: 'EUR', status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_PRICE' },
          { id: 'r2', rowNumber: 2, transactionDate: '2026-04-02', description: 'Y', debit: '6', credit: null, currency: 'EUR', status: 'POTENTIAL_DUPLICATE', errorMessage: 'HELD_BACK:DUPLICATE' },
        ],
        categorySummary: [],
        pagination: { total: 2 },
      },
    });
    expect(detail.calls[0].query).toMatchObject({ heldBack: 'true' });
    expect(detail.result.rows.map((r: { error?: string }) => r.error)).toEqual(['HELD_BACK:MISSING_PRICE', 'HELD_BACK:DUPLICATE']);
    expect(detail.result.import.lastCommit).toEqual({ transactionCount: 3, updateCount: 0, remaining: 2, heldBack });

    const legacy = await run('list_imports', { importId: 'imp' }, {
      'GET /api/imports/imp': { import: { id: 'imp', status: 'READY' }, rows: [], categorySummary: [], pagination: { total: 0 } },
    });
    expect(legacy.calls[0].query.heldBack).toBeUndefined();
    expect(legacy.result.import.lastCommit).toBeNull();
  });

  it('review_import_rows per row and bulk', async () => {
    const r = await run('review_import_rows', { importId: 'imp', rows: [{ rowId: 'r1', categoryId: 5, status: 'CONFIRMED' }, { rowId: 'r2' }] }, {
      'PUT /api/imports/imp/rows/r1': { row: { status: 'CONFIRMED' } },
    });
    expect(r.calls[0].body).toEqual({ status: 'CONFIRMED', suggestedCategoryId: 5 });
    expect(r.result).toMatchObject({ succeeded: 1, failed: 1, results: [{ ok: true }, { ok: false, error: 'Nothing to change.' }] });

    const bulk = await run('review_import_rows', { importId: 'imp', bulkConfirm: { uncategorized: true } }, { 'POST /api/imports/imp/bulk-confirm': { confirmed: 7 } });
    expect(bulk.calls[0].body).toEqual({ uncategorized: true });
    await expect(run('review_import_rows', { importId: 'imp' }, {})).rejects.toThrow(/either/);
  });

  it('seeds and finalize', async () => {
    const seeds = await run('list_import_seeds', { importId: 'imp' }, { 'GET /api/imports/imp/seeds': [{ description: 'X', count: 4, suggestedCategoryId: null }] });
    expect(seeds.result.items[0]).toEqual({ description: 'X', count: 4, suggestedCategory: null });
    const conf = await run('confirm_import_seeds', { importId: 'imp', seeds: [{ description: 'X', categoryId: 5 }] }, { 'POST /api/imports/imp/confirm-seeds': { confirmed: 4 } });
    expect(conf.calls[0].body).toEqual({ seeds: [{ description: 'X', confirmedCategoryId: 5 }] });
    expect(conf.result).toEqual({ rowsConfirmed: 4 });
    const commit = await run('finalize_import', { importId: 'imp', action: 'commit', rowIds: ['r1'] }, { 'POST /api/imports/imp': { status: 'COMMITTING' } });
    expect(commit.calls[0].body).toEqual({ action: 'commit', rowIds: ['r1'] });
    const cancel = await run('finalize_import', { importId: 'imp', action: 'cancel', rowIds: ['r1'] }, { 'POST /api/imports/imp': { cancelled: true } });
    expect(cancel.calls[0].body).toEqual({ action: 'cancel' });
    expect(cancel.result.status).toBe('CANCELLED');
  });
});

describe('portfolio tools', () => {
  it('get_portfolio_holdings positions (default) with display currency', async () => {
    const { result } = await run('get_portfolio_holdings', { limit: 1 }, {
      'GET /api/portfolio/items': {
        portfolioCurrency: 'EUR',
        items: [
          { id: 1, symbol: 'VWCE', currency: 'EUR', quantity: '10', category: { name: 'ETF', group: 'Stocks', type: 'Investments' }, native: { marketValue: '1000', costBasis: '800', unrealizedPnL: '200', unrealizedPnLPercent: '25', realizedPnL: '0' }, usd: { marketValue: '1090' }, portfolio: { marketValue: '1000' }, incomeTerms: null, debtTerms: null },
          { id: 2, symbol: 'X' },
        ],
      },
    });
    expect(result).toMatchObject({ view: 'positions', displayCurrency: 'EUR', total: 2, hasMore: true });
    expect(result.items[0]).toMatchObject({ assetId: 1, marketValue: { value: 1000, currency: 'EUR' }, marketValueDisplay: { value: 1000, currency: 'EUR' }, unrealizedPnLPercent: 25 });
  });

  it('get_portfolio_holdings reports a debt without P&L, as the API returns it (#191)', async () => {
    const { result } = await run('get_portfolio_holdings', {}, {
      'GET /api/portfolio/items': {
        portfolioCurrency: 'USD',
        items: [{ id: 5, symbol: 'Family Loan', currency: 'USD', quantity: '1', category: { name: 'Family Loan', group: 'Personal Debt', type: 'Debt' }, native: { marketValue: '-800', costBasis: '1000', unrealizedPnL: '0', unrealizedPnLPercent: '0', realizedPnL: '0' }, usd: { marketValue: '-800' }, incomeTerms: null, debtTerms: null }],
      },
    });
    expect(result.items[0]).toMatchObject({ marketValue: { value: -800, currency: 'USD' }, unrealizedPnL: { value: 0, currency: 'USD' }, unrealizedPnLPercent: 0 });
  });

  it('get_portfolio_holdings attention and snapshots views', async () => {
    const att = await run('get_portfolio_holdings', { view: 'attention', status: 'stale' }, {
      'GET /api/portfolio/assets': { portfolioCurrency: 'USD', items: [{ id: 3, symbol: 'Flat', currentValueInDisplay: 5, needsAttention: true }], totals: { count: 1, attention: 1 }, nextCursor: null },
    });
    expect(att.calls[0].query).toMatchObject({ status: 'stale', limit: 50 });
    expect(att.result).toMatchObject({ total: 1, needingAttention: 1, hasMore: false, items: [{ assetId: 3, valueDisplay: { value: 5, currency: 'USD' } }] });
    const snap = await run('get_portfolio_holdings', { view: 'snapshots', ticker: 'VWCE' }, {
      'GET /api/portfolio/holdings': { pagination: { totalCount: 1 }, data: [{ portfolioItemId: 1, date: '2026-01-01', quantity: '1', totalValue: '100', costBasis: '90', asset: { symbol: 'VWCE', currency: 'EUR' } }] },
    });
    expect(snap.calls[0].query).toMatchObject({ ticker: 'VWCE', page: 1, pageSize: 50 });
    expect(snap.result.items[0]).toEqual({ assetId: 1, symbol: 'VWCE', date: '2026-01-01', quantity: 1, value: { value: 100, currency: 'EUR' }, costBasis: { value: 90, currency: 'EUR' } });
  });

  it('get_portfolio_history and get_equity_analysis', async () => {
    const hist = await run('get_portfolio_history', { resolution: 'monthly', types: ['Investments'] }, {
      'GET /api/portfolio/history': { portfolioCurrency: 'EUR', resolution: 'monthly', history: [{ date: '2026-01-31', totalUSD: 110, totalPortfolioCurrency: 100.004, Investments: { total: 100, groups: {} } }] },
    });
    expect(hist.calls[0].query).toMatchObject({ resolution: 'monthly', type: 'Investments' });
    expect(hist.result).toMatchObject({ currency: 'EUR', items: [{ date: '2026-01-31', total: 100, byType: { Investments: 100 } }] });

    const eq = await run('get_equity_analysis', { groupBy: 'country', lookThrough: false, topHoldings: 1 }, {
      'GET /api/portfolio/equity-analysis': {
        portfolioCurrency: 'USD', lookThrough: false, summary: { holdingsCount: 2 },
        groups: [{ name: 'US', totalValue: 70, weight: 0.7, holdingsCount: 1 }],
        holdings: [{ symbol: 'AAPL', currentValue: 70, weight: 0.7, dividendYield: 0.005 }, { symbol: 'X', currentValue: 30 }],
      },
    });
    expect(eq.calls[0].query).toEqual({ groupBy: 'country', accountId: undefined, lookThrough: 'false' });
    expect(eq.result.groups[0]).toEqual({ name: 'US', value: { value: 70, currency: 'USD' }, weightPct: 70, holdings: 1 });
    expect(eq.result.topHoldings).toHaveLength(1);
    expect(eq.result.topHoldings[0]).toMatchObject({ weight: 70, dividendYieldPct: 0.5 });
  });

  it('get_equity_analysis returns the same split for an eToro copy, with its coverage (#143)', async () => {
    const groups = [
      { name: 'Technology', totalValue: 600, weight: 0.6, holdingsCount: 1 },
      { name: 'Other', totalValue: 400, weight: 0.4, holdingsCount: 1 },
    ];
    const eq = await run('get_equity_analysis', { groupBy: 'sector' }, {
      'GET /api/portfolio/equity-analysis': {
        portfolioCurrency: 'USD', lookThrough: true, summary: { holdingsCount: 1, copyTradeCount: 1 }, groups,
        holdings: [{
          symbol: 'topinvestor', name: '@topinvestor', assetType: 'COPY_TRADE', assetClass: 'COPY_TRADE',
          currentValue: 1000, weight: 1, peRatio: 25, dividendYield: 0.01, peCoverage: 40, yieldCoverage: 55,
          sectorCoveragePct: 60, unmappedPct: 2, copyTrade: { linked: true, status: 'ACTIVE' },
        }],
      },
    });
    expect(eq.result.groups.map((g: { name: string; value: { value: number } }) => [g.name, g.value.value]))
      .toEqual(groups.map((g) => [g.name, g.totalValue]));
    expect(eq.result.topHoldings[0]).toMatchObject({
      symbol: 'topinvestor', assetClass: 'COPY_TRADE', peRatio: 25, dividendYieldPct: 1,
      copyTrade: { linked: true, status: 'ACTIVE', lookThroughCoveragePct: 60, peCoveragePct: 40, yieldCoveragePct: 55, unmappedPct: 2 },
    });
    expect(eq.result.summary.copyTradeCount).toBe(1);
  });

  it('get_equity_analysis lists the copies and tags positions held through one (#143)', async () => {
    const copy = {
      symbol: 'topinvestor', assetType: 'COPY_TRADE', currentValue: 1000, weight: 0.5, peRatio: 25, dividendYield: 0.01,
      peCoverage: 40, yieldCoverage: 55, sectorCoveragePct: 60, unmappedPct: 2, copyTrade: { linked: true, status: 'ACTIVE' },
    };
    const eq = await run('get_equity_analysis', {}, {
      'GET /api/portfolio/equity-analysis': {
        portfolioCurrency: 'USD', lookThrough: true, summary: { holdingsCount: 2, copyTradeCount: 1 }, groups: [],
        holdings: [
          { symbol: 'NVDA', assetType: 'STOCK', assetClass: 'STOCK', currentValue: 1000, weight: 0.5 },
          {
            symbol: 'MSFT', assetType: 'STOCK', assetClass: 'STOCK', currentValue: 400, weight: 0.2,
            viaCopies: [{ username: 'topinvestor', kind: 'SECURITY', itemIds: [7], currentValue: 150 }],
          },
        ],
        copies: [copy],
      },
    });
    expect(eq.result.topHoldings[0]).not.toHaveProperty('viaCopies');
    expect(eq.result.topHoldings[1]).toMatchObject({
      symbol: 'MSFT', viaCopies: [{ username: 'topinvestor', value: { value: 150, currency: 'USD' } }],
    });
    expect(eq.result.copies).toEqual([{
      username: 'topinvestor', value: { value: 1000, currency: 'USD' }, weight: 50, peRatio: 25, dividendYieldPct: 1,
      copyTrade: { linked: true, status: 'ACTIVE', lookThroughCoveragePct: 60, peCoveragePct: 40, yieldCoveragePct: 55, unmappedPct: 2 },
    }]);
  });

  it('get_portfolio_history forwards the holding scope (#131)', async () => {
    const routes = { 'GET /api/portfolio/history': { portfolioCurrency: 'USD', resolution: 'daily', history: [] } };
    const bySymbol = await run('get_portfolio_history', { symbol: 'AAPL', accountId: 3 }, routes);
    expect(bySymbol.calls[0].query).toMatchObject({ symbol: 'AAPL', accountId: 3, itemId: undefined });
    const byItem = await run('get_portfolio_history', { itemId: 42 }, routes);
    expect(byItem.calls[0].query).toMatchObject({ itemId: 42, symbol: undefined });
    await expect(run('get_portfolio_history', { symbol: 'AAPL', itemId: 42 }, routes)).rejects.toThrow(/either symbol or itemId/);
  });

  it('get_passive_income bundles projection, streams and detached terms', async () => {
    const { result, calls } = await run('get_passive_income', { horizon: 24 }, {
      'GET /api/portfolio/passive-income': { displayCurrency: 'EUR', horizon: 24, kpis: { next12mIncome: 1 }, groups: [], items: [{ big: true }] },
      'GET /api/portfolio/income-terms/detached': { detached: [{ id: 4, orphanedLabel: 'Old', incomeType: 'RENT' }] },
      'GET /api/passive-income/streams': { streams: [{ id: 2, name: 'Pension', amountPerPayment: 500, currency: 'EUR', frequency: 'MONTHLY', startDate: '2026-01-01' }], eligibleCategories: [{ id: 9 }] },
    });
    expect(calls[0].query).toEqual({ horizon: 24 });
    expect(result).toMatchObject({ currency: 'EUR', kpis: { next12mIncome: { value: 1, currency: 'EUR' } }, detachedTerms: [{ termsId: 4 }], streams: [{ streamId: 2, amountPerPayment: { value: 500, currency: 'EUR' } }] });
    expect(result.items).toBeUndefined();
  });

  it('get_passive_income labels holding values with the display currency, not the holding currency (B6)', async () => {
    const { result } = await run('get_passive_income', {}, {
      'GET /api/portfolio/passive-income': {
        displayCurrency: 'USD',
        kpis: { next12mIncome: 24, yieldOnValue: 0.0123 },
        groups: [{ label: 'VWCE', symbol: 'VWCE', assetClass: 'INDEX_ETF', portfolioItemIds: [1], accountCount: 1, currency: 'EUR', currentValue: 192.51, next12mTotal: 3.2, horizonTotal: 3.2, amountPerPayment: 0.8, rateOrYield: 0.0166, status: 'OK', children: [{ big: true }] }],
        upcomingPaymentsGrouped: [{ date: '2026-10-15', label: 'VWCE', amount: 0.8 }],
      },
      'GET /api/portfolio/income-terms/detached': { detached: [] },
      'GET /api/passive-income/streams': { streams: [] },
    });
    expect(result.kpis).toMatchObject({ next12mIncome: { value: 24, currency: 'USD' }, yieldOnValuePct: 1.23 });
    expect(result.byHolding[0]).toMatchObject({
      holdingCurrency: 'EUR',
      currentValue: { value: 192.51, currency: 'USD' },
      next12mIncome: { value: 3.2, currency: 'USD' },
      rateOrYieldPct: 1.66,
      assetIds: [1],
    });
    expect(result.byHolding[0].children).toBeUndefined();
    expect(result.upcomingPayments[0].amount).toEqual({ value: 0.8, currency: 'USD' });
  });

  it('get_holding_details: asset class is primary, other parts fail soft', async () => {
    const { result } = await run('get_holding_details', { assetId: 7 }, {
      'GET /api/portfolio/items/7/asset-class': { assetClass: 'REAL_ESTATE', assetClassSource: 'AUTO', autoAssetClass: 'REAL_ESTATE' },
      'GET /api/portfolio/items/7/income-terms': notFound(),
      'GET /api/portfolio/items/7/debt-terms': notFound(),
      'GET /api/portfolio/items/7/manual-values': [{ id: 'v1', date: '2026-05-01', value: '250000', currency: 'EUR' }],
    });
    expect(result).toMatchObject({ assetClass: 'REAL_ESTATE', incomeTerms: null, debtTerms: null, manualValues: [{ valueId: 'v1', value: { value: 250000, currency: 'EUR' } }] });
    await expect(run('get_holding_details', { assetId: 8 }, {})).rejects.toMatchObject({ status: 404 });
  });

  it('set_asset_class and manage_manual_values', async () => {
    const ac = await run('set_asset_class', { assetId: 7, assetClass: null }, { 'PUT /api/portfolio/items/7/asset-class': { assetClass: 'STOCK', updatedCount: 1 } });
    expect(ac.calls[0].body).toEqual({ assetClass: null, applyToSymbol: false });
    const routes = {
      'POST /api/portfolio/items/7/manual-values': ({ body }: any) => ({ id: 'v1', ...body, asset: { quantity: '553.5' } }),
      'PUT /api/portfolio/items/7/manual-values/v1': ({ body }: any) => ({ id: 'v1', date: '2026-01-01', value: body.value, currency: body.currency ?? 'EUR', asset: { quantity: '2' } }),
      'DELETE /api/portfolio/items/7/manual-values/v1': null,
    };
    expect((await run('manage_manual_values', { assetId: 7, action: 'add', date: '2026-01-01', value: 10, currency: 'EUR' }, routes)).result).toEqual({
      added: { valueId: 'v1', date: '2026-01-01', value: { value: 10, currency: 'EUR' }, currentQuantity: 553.5, impliedMarketValue: { value: 5535, currency: 'EUR' } },
    });
    const updated = (await run('manage_manual_values', { assetId: 7, action: 'update', valueId: 'v1', value: 11 }, routes)).result.updated;
    expect(updated.value).toEqual({ value: 11, currency: 'EUR' });
    expect(updated.impliedMarketValue).toEqual({ value: 22, currency: 'EUR' });
    expect((await run('manage_manual_values', { assetId: 7, action: 'delete', valueId: 'v1' }, routes)).result).toEqual({ deleted: 'v1' });
    await expect(run('manage_manual_values', { assetId: 7, action: 'add', date: '2026-01-01' }, routes)).rejects.toThrow(/add requires/);
    await expect(run('manage_manual_values', { assetId: 7, action: 'delete' }, routes)).rejects.toThrow(/valueId/);
  });

  it('manage_manual_values documents value as a per-unit price, never a position total', () => {
    const tool = getTool('manage_manual_values')!;
    const valueDoc = (tool.input as any).value.description as string;
    expect(valueDoc).toMatch(/per unit/i);
    expect(valueDoc).not.toMatch(/^total value/i);
    expect(tool.description).toMatch(/PRICE PER UNIT/);
  });

  it('manage_manual_values leaves impliedMarketValue null when the quantity is unknown', async () => {
    const { result } = await run('manage_manual_values', { assetId: 7, action: 'add', date: '2026-01-01', value: 10, currency: 'EUR' }, {
      'POST /api/portfolio/items/7/manual-values': ({ body }: any) => ({ id: 'v1', ...body }),
    });
    expect(result.added).toMatchObject({ currentQuantity: null, impliedMarketValue: null });
  });

  it('manage_income_and_debt_terms routes each action', async () => {
    const routes = {
      'PUT /api/portfolio/items/7/income-terms': { terms: { id: 1 }, appliedTo: [7, 8] },
      'DELETE /api/portfolio/items/7/income-terms': { deleted: 2 },
      'POST /api/portfolio/income-terms/4/attach': { terms: { id: 4 } },
      'DELETE /api/portfolio/income-terms/4': null,
      'PUT /api/portfolio/items/7/debt-terms': notFound(),
      'POST /api/portfolio/items/7/debt-terms': { id: 3 },
    };
    const set = await run('manage_income_and_debt_terms', { target: 'income', action: 'set', assetId: 7, applyToSymbol: true, terms: { incomeType: 'DIVIDEND', yieldPct: 3 } }, routes);
    expect(set.calls[0].body).toEqual({ incomeType: 'DIVIDEND', yieldPct: 3, applyToSymbol: true });
    expect(set.result.appliedTo).toEqual([7, 8]);
    const del = await run('manage_income_and_debt_terms', { target: 'income', action: 'delete', assetId: 7, applyToSymbol: true }, routes);
    expect(del.calls[0].query).toEqual({ applyToSymbol: 'true' });
    expect((await run('manage_income_and_debt_terms', { target: 'income', action: 'attach', termsId: 4, assetId: 7 }, routes)).calls[0].body).toEqual({ assetId: 7 });
    expect((await run('manage_income_and_debt_terms', { target: 'income', action: 'deleteDetached', termsId: 4 }, routes)).result).toEqual({ deleted: 4 });
    const debt = await run('manage_income_and_debt_terms', { target: 'debt', action: 'set', assetId: 7, initialBalance: 1000, interestRate: 4, termInMonths: 120, originationDate: '2020-01-01' }, routes);
    expect(debt.calls.map((c) => c.method)).toEqual(['PUT', 'POST']);
    expect(debt.result).toEqual({ debtTerms: { id: 3, created: true } });
    await expect(run('manage_income_and_debt_terms', { target: 'debt', action: 'set', assetId: 7 }, routes)).rejects.toThrow(/requires initialBalance/);
    await expect(run('manage_income_and_debt_terms', { target: 'debt', action: 'delete', assetId: 7 }, routes)).rejects.toThrow(/only supports/);
    await expect(run('manage_income_and_debt_terms', { target: 'income', action: 'set', assetId: 7 }, routes)).rejects.toThrow(/terms/);
    await expect(run('manage_income_and_debt_terms', { target: 'income', action: 'set' }, routes)).rejects.toThrow(/assetId/);
    await expect(run('manage_income_and_debt_terms', { target: 'income', action: 'attach', termsId: 4 }, routes)).rejects.toThrow(/assetId/);
  });

  it('manage_passive_income_streams merges updates onto the current stream', async () => {
    const current = { id: 2, categoryId: 9, name: 'Pension', amountPerPayment: 500, frequency: 'MONTHLY', currency: 'EUR', startDate: '2026-01-01T00:00:00.000Z', endDate: null };
    const routes = {
      'GET /api/passive-income/streams': { streams: [current] },
      'PUT /api/passive-income/streams/2': ({ body }: any) => ({ id: 2, ...body }),
      'POST /api/passive-income/streams': ({ body }: any) => ({ id: 3, ...body }),
      'DELETE /api/passive-income/streams/2': null,
    };
    const upd = await run('manage_passive_income_streams', { action: 'update', streamId: 2, amountPerPayment: 550 }, routes);
    expect(upd.calls[1].body).toMatchObject({ categoryId: 9, name: 'Pension', amountPerPayment: 550, frequency: 'MONTHLY', currency: 'EUR', incomeType: 'FIXED_AMOUNT' });
    const created = await run('manage_passive_income_streams', { action: 'create', categoryId: 9, name: 'Allowance', amountPerPayment: 100, frequency: 'MONTHLY', currency: 'EUR', startDate: '2026-01-01' }, routes);
    expect(created.calls[0].body).toMatchObject({ incomeType: 'FIXED_AMOUNT', name: 'Allowance' });
    expect((await run('manage_passive_income_streams', { action: 'delete', streamId: 2 }, routes)).result).toEqual({ deleted: 2 });
    await expect(run('manage_passive_income_streams', { action: 'update', streamId: 5, name: 'x' }, routes)).rejects.toMatchObject({ name: 'ToolNotFoundError' });
    await expect(run('manage_passive_income_streams', { action: 'delete' }, routes)).rejects.toThrow(/streamId/);
  });
});

describe('subscription tools', () => {
  it('list_subscriptions renames the merchant hash to subscriptionId', async () => {
    const { result, calls } = await run('list_subscriptions', { view: 'all' }, {
      'GET /api/subscriptions': {
        displayCurrency: 'EUR', summary: { monthlyTotal: 20 }, total: 1,
        items: [{ descriptionHash: 'h1', merchantLabel: 'Netflix', amount: 9.99, currency: 'EUR', amountInDisplayCurrency: 9.99, monthlyAmount: 9.99, mergedIntoHash: 'h2', mergedIntoLabel: 'NF', contributingTransactionIds: [1, 2] }],
      },
    });
    expect(calls[0].query).toMatchObject({ view: 'all', page: 1, limit: 25 });
    expect(result.items[0]).toMatchObject({ subscriptionId: 'h1', merchant: 'Netflix', mergedInto: { subscriptionId: 'h2', merchant: 'NF' }, transactionIds: [1, 2] });
  });

  it('update_subscription maps every action to the REST body', async () => {
    const cases: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ action: 'confirm', subscriptionId: 'h' }, { action: 'confirm', descriptionHash: 'h' }],
      [{ action: 'confirm', transactionId: 5 }, { action: 'confirm', transactionId: 5 }],
      [{ action: 'dismiss', subscriptionId: 'h' }, { action: 'dismiss', descriptionHash: 'h' }],
      [{ action: 'restore', subscriptionId: 'h' }, { action: 'restore', descriptionHash: 'h' }],
      [{ action: 'unmerge', subscriptionId: 'h' }, { action: 'unmerge', descriptionHash: 'h' }],
      [{ action: 'split', subscriptionId: 'h' }, { action: 'split', descriptionHash: 'h' }],
      [{ action: 'unsplit', subscriptionId: 'h' }, { action: 'unsplit', descriptionHash: 'h' }],
      [{ action: 'setCadence', subscriptionId: 'h', cadence: 'ANNUAL' }, { action: 'setCadence', descriptionHash: 'h', cadence: 'ANNUAL' }],
      [{ action: 'rename', subscriptionId: 'h', merchantLabel: 'NF' }, { action: 'rename', descriptionHash: 'h', merchantLabel: 'NF' }],
      [{ action: 'merge', subscriptionId: 'a', targetSubscriptionId: 'b' }, { action: 'merge', sourceDescriptionHash: 'a', targetDescriptionHash: 'b' }],
      [{ action: 'refresh' }, { action: 'refresh' }],
    ];
    for (const [args, body] of cases) {
      const { calls } = await run('update_subscription', args, { 'POST /api/subscriptions': { ok: true } });
      expect(calls[0].body).toEqual(body);
    }
    const renamed = await run('update_subscription', { action: 'rename', subscriptionId: 'h', merchantLabel: 'NF' }, {
      'POST /api/subscriptions': { descriptionHash: 'h', merchantLabel: 'NF', state: 'CONFIRMED', cadence: 'MONTHLY' },
    });
    expect(renamed.result).toEqual({ action: 'rename', subscriptionId: 'h', merchant: 'NF', state: 'CONFIRMED', cadence: 'MONTHLY' });
    await expect(run('update_subscription', { action: 'confirm' }, {})).rejects.toThrow(/subscriptionId or transactionId/);
    await expect(run('update_subscription', { action: 'setCadence', subscriptionId: 'h' }, {})).rejects.toThrow(/cadence/);
    await expect(run('update_subscription', { action: 'split' }, {})).rejects.toThrow(/split requires subscriptionId/);
  });
});
