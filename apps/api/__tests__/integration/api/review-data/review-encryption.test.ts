/**
 * Integration: encrypted review text through the real handlers, scripts and
 * Postgres (#184: AC3-AC8, AC16, AC17).
 *
 * The behaviour tests run three times on the same data: stored readable (as
 * before this change), half converted, and fully encrypted.
 */
import crypto from 'crypto';
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { inspect } from 'util';
import { PrismaClient } from '@prisma/client';

vi.mock('../../../../utils/rateLimit.js', () => ({
  rateLimiters: new Proxy({} as Record<string, unknown>, {
    get: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  }),
  createRateLimiter: vi.fn().mockReturnValue((_req: unknown, _res: unknown, next: () => void) => next()),
}));
vi.mock('../../../../utils/produceEvent.js', () => ({ produceEvent: vi.fn().mockResolvedValue(undefined) }));

import prisma from '../../../../prisma/prisma.js';
import { encryptField, decryptField, isReviewCiphertext, encryptedFields } from '../../../../utils/encryption.js';
import { createIsolatedTenant, teardownTenant, type IsolatedTenant } from '../../../helpers/tenant.js';
import { ensureReferenceData } from '../../../helpers/referenceData.js';
import { createIntegrationKey } from '../../../helpers/integration.js';
import { startLoopbackServer, makeFetchStub, connectMcp, callTool, type LoopbackServer } from '../../../helpers/mcpServer.js';
import { run as convert } from '../../../../scripts/encrypt-review-data.mjs';
import { run as rotate } from '../../../../scripts/rotate-encryption-key.mjs';
import { run as verify } from '../../../../scripts/verify-encryption-key.mjs';

/** Bypasses the encryption extension: what the database really holds. */
const raw = new PrismaClient();
const quiet = { log: () => {}, error: vi.fn() };

let server: LoopbackServer;
const realFetch = globalThis.fetch;
const { stub, backendCalls } = makeFetchStub(realFetch, () => server.baseUrl);

let seq = 0;
const uid = (label: string) => `${label}-${Date.now()}-${++seq}`;

interface Workspace { tenant: IsolatedTenant; accountId: number; itemId: string; food: number; other: number }
let main: Workspace;
let stranger: Workspace;

async function makeWorkspace(label: string): Promise<Workspace> {
  const tenant = await createIsolatedTenant(`review-${label}`);
  const ref = await ensureReferenceData();
  const category = (name: string) => prisma.category.create({ data: { name, group: 'G', type: 'Essentials', tenantId: tenant.tenantId } });
  const item = await prisma.plaidItem.create({
    data: { tenantId: tenant.tenantId, userId: tenant.userId, itemId: uid('item'), accessToken: 'access', status: 'ACTIVE', environment: 'sandbox' },
  });
  const account = await prisma.account.create({
    data: {
      name: 'Checking', accountNumber: uid('acc'), bankId: ref.bankId, countryId: ref.countryId, currencyCode: 'USD', tenantId: tenant.tenantId,
      plaidItemId: item.id, plaidAccountId: `plaid-${tenant.tenantId}`,
    },
  });
  return { tenant, accountId: account.id, itemId: item.id, food: (await category('Food')).id, other: (await category('Other')).id };
}

const http = async (method: string, path: string, body?: unknown, ws = main) => {
  const res = await realFetch(`${server.baseUrl}${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${ws.tenant.token}` },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};

const plaidRow = (ws: Workspace, name: string, extra: Record<string, unknown> = {}) => ({
  plaidItemId: ws.itemId, plaidAccountId: `plaid-${ws.tenant.tenantId}`, plaidTransactionId: uid('ptx'), amount: 5, date: new Date('2026-03-01'),
  name, merchantName: null as string | null, isoCurrencyCode: 'USD', promotionStatus: 'CLASSIFIED', processed: true, suggestedCategoryId: ws.other, ...extra,
});

type State = 'readable' | 'half converted' | 'encrypted';
/** Stores rows readable, then converts none / every second / all of them. */
async function insert(model: 'plaidTransaction' | 'stagedImportRow', rows: any[], state: State) {
  const fields = encryptedFields[model === 'plaidTransaction' ? 'PlaidTransaction' : 'StagedImportRow'] as Record<string, any>;
  await (raw[model] as any).createMany({
    data: rows.map((row, i) => {
      if (state === 'readable' || (state === 'half converted' && i % 2)) return row;
      const out = { ...row };
      for (const [f, config] of Object.entries(fields)) if (out[f]) out[f] = encryptField(out[f], config);
      return out;
    }),
  });
}

const makeImport = async (ws: Workspace, status: string, rows: any[], state: State, data = {}) => {
  const staged = await prisma.stagedImport.create({
    data: { tenantId: ws.tenant.tenantId, userId: ws.tenant.userId, accountId: ws.accountId, status, fileName: 'x.csv', totalRows: rows.length, ...data },
  });
  await insert('stagedImportRow', rows.map((r, i) => ({ stagedImportId: staged.id, rowNumber: i + 1, rawData: { Memo: r.description }, status: 'PENDING', ...r })), state);
  return staged.id;
};

let output = '';
const spies: Array<{ mockRestore: () => void }> = [];

beforeAll(async () => {
  vi.stubGlobal('fetch', stub);
  server = await startLoopbackServer();
  main = await makeWorkspace('main');
  stranger = await makeWorkspace('other');
});

afterAll(async () => {
  for (const ws of [main, stranger]) {
    await prisma.plaidItem.deleteMany({ where: { tenantId: ws.tenant.tenantId } });
    await teardownTenant(ws.tenant.tenantId);
  }
  await server.close();
  await raw.$disconnect();
  vi.unstubAllGlobals();
});

beforeEach(async () => {
  output = '';
  backendCalls.length = 0;
  quiet.error.mockClear();
  for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    spies.push(vi.spyOn(console, m).mockImplementation((...args) => { output += `${args.map((a) => (typeof a === 'string' ? a : inspect(a, { depth: 8 }))).join(' ')}\n`; }));
  }
  await raw.plaidTransaction.deleteMany({ where: { plaidItemId: { in: [main.itemId, stranger.itemId] } } });
});
afterEach(() => { spies.splice(0).forEach((s) => s.mockRestore()); });

describe.each<State>(['readable', 'half converted', 'encrypted'])('review data stored %s', (state) => {
  it('merchant history returns what the SQL query returned (AC7)', async () => {
    const promoted = (name: string, merchantName: string | null, day: string, extra = {}) =>
      plaidRow(main, name, { merchantName, promotionStatus: 'PROMOTED', date: new Date(day), ...extra });
    const rows = [
      promoted('TESCO STORES 3372', 'Tesco', '2026-03-05'),
      promoted('card 1 tesco express', null, '2026-03-07'),
      promoted('Tesco same day', null, '2026-03-05'),
      promoted('Tesco same day too', null, '2026-03-05'),
      promoted('CAFÉ Ñandú', 'Café Ñandú', '2026-03-01'),
      promoted('100% Juice', null, '2026-02-01'),
      promoted('1000 Juice', null, '2026-02-02'),
      promoted('A_B shop', null, '2026-02-03'),
      promoted('AxB shop', null, '2026-02-04'),
      promoted('back\\slash', null, '2026-02-05'),
      promoted('ends with 50%', null, '2026-02-06'),
      plaidRow(main, 'Tesco not promoted', { date: new Date('2026-03-09') }),
    ];
    // The oracle: the old query, on a readable copy that is removed again.
    await insert('plaidTransaction', rows, 'readable');
    const terms = ['tesco', 'TESCO', 'esco s', 'café', 'ñ', '100%', '100\\%', 'a_b', 'a\\_b', 'k\\\\s', '50\\', '%', 't%day', 'nothing here', '  tesco '];
    const oracle: Record<string, string[]> = {};
    for (const term of terms) {
      const contains = { contains: term.trim().toLowerCase(), mode: 'insensitive' as const };
      oracle[term] = (await raw.plaidTransaction.findMany({
        where: { plaidItemId: main.itemId, promotionStatus: 'PROMOTED', OR: [{ merchantName: contains }, { name: contains }] },
        orderBy: [{ date: 'desc' }, { id: 'desc' }], select: { id: true, plaidTransactionId: true },
      })).map((r) => r.id);
    }
    const stored = await raw.plaidTransaction.findMany({ where: { plaidItemId: main.itemId } });
    await raw.plaidTransaction.deleteMany({ where: { plaidItemId: main.itemId } });
    await insert('plaidTransaction', stored.map(({ category, ...r }) => r), state);
    await insert('plaidTransaction', [plaidRow(stranger, 'Tesco of someone else', { promotionStatus: 'PROMOTED' })], state);

    expect(oracle.tesco).toHaveLength(4);
    expect(oracle['100%']).toHaveLength(2);
    expect(oracle['100\\%']).toHaveLength(1);
    for (const term of terms) {
      const { status, body } = await http('GET', `/api/transactions/merchant-history?limit=50&description=${encodeURIComponent(term)}`);
      expect(status).toBe(200);
      expect({ term, ids: body.map((r: any) => r.id) }).toEqual({ term, ids: oracle[term] });
    }
    const two = await http('GET', '/api/transactions/merchant-history?limit=2&description=tesco');
    expect(two.body.map((r: any) => r.id)).toEqual(oracle.tesco.slice(0, 2));
    expect(two.body[0].description).toBe('card 1 tesco express');
  });

  it('Quick Classify for bank sync touches the same rows and returns the same counts (AC8)', async () => {
    const waiting = [plaidRow(main, 'MARKER Cafe'), plaidRow(main, 'MARKER Cafe'), plaidRow(main, 'marker cafe'), plaidRow(main, 'MARKER Cafe 2')];
    const held = [
      plaidRow(main, 'MARKER Cafe', { promotionStatus: 'PENDING', processed: false, seedHeld: true }),
      plaidRow(main, 'MARKER Excluded', { promotionStatus: 'PENDING', processed: false, seedHeld: true }),
    ];
    const tx = await prisma.transaction.create({
      data: {
        transaction_date: new Date('2026-03-01'), year: 2026, month: 3, day: 1, quarter: 'Q1', categoryId: main.other, accountId: main.accountId,
        description: 'x', debit: 5, currency: 'USD', tenantId: main.tenant.tenantId,
      },
    });
    const promoted = [plaidRow(main, 'MARKER Cafe', { promotionStatus: 'PROMOTED', matchedTransactionId: tx.id })];
    await insert('plaidTransaction', [...waiting, ...held, ...promoted], state);
    await insert('plaidTransaction', [plaidRow(stranger, 'MARKER Cafe')], state);

    const { status, body } = await http('POST', '/api/plaid/transactions/confirm-seeds', {
      plaidItemId: main.itemId,
      seeds: [
        { description: 'MARKER Cafe Ltd', rawName: 'MARKER Cafe', confirmedCategoryId: main.food },
        { description: 'MARKER Cafe', confirmedCategoryId: main.food }, // same text again: nothing left to confirm
        { description: 'MARKER Unknown', confirmedCategoryId: main.food },
      ],
    });
    expect({ status, body }).toEqual({ status: 200, body: { confirmed: 3, promoted: 3 } });

    const after = await prisma.plaidTransaction.findMany({ where: { plaidItemId: main.itemId } });
    const by = (name: string) => after.filter((r) => r.name === name).map((r) => `${r.promotionStatus}/${r.suggestedCategoryId === main.food ? 'food' : 'other'}`).sort();
    expect(by('MARKER Cafe')).toEqual(Array(4).fill('PROMOTED/food'));
    expect(by('marker cafe')).toEqual(['CLASSIFIED/other']);
    expect(by('MARKER Cafe 2')).toEqual(['CLASSIFIED/other']);
    expect(by('MARKER Excluded')).toEqual(['CLASSIFIED/other']); // released
    expect((await prisma.transaction.findUnique({ where: { id: tx.id } }))!.categoryId).toBe(main.food);
    expect((await prisma.plaidTransaction.findFirst({ where: { plaidItemId: stranger.itemId } }))!.promotionStatus).toBe('CLASSIFIED');
    const created = await prisma.transaction.findMany({ where: { tenantId: main.tenant.tenantId, source: 'PLAID' } });
    expect(created.every((t) => t.description === 'MARKER Cafe')).toBe(true);
    expect(output).not.toContain('MARKER');
    expect(output).toContain('seed 1/3');
    await prisma.transaction.deleteMany({ where: { tenantId: main.tenant.tenantId } });
  });

  it('Quick Classify for imports confirms the same rows (AC8)', async () => {
    const id = await makeImport(main, 'READY', [
      { description: 'MARKER Gym' }, { description: 'MARKER Gym', status: 'CONFIRMED' }, { description: 'MARKER Gym', status: 'SKIPPED' },
      { description: 'marker gym' }, { description: null }, { description: 'MARKER Rent' },
    ], state);
    const { body } = await http('POST', `/api/imports/${id}/confirm-seeds`, {
      seeds: [{ description: 'MARKER Gym', confirmedCategoryId: main.food }, { description: 'MARKER Rent', confirmedCategoryId: 999999999 }],
    });
    expect(body).toEqual({ confirmed: 2 });
    const rows = await prisma.stagedImportRow.findMany({ where: { stagedImportId: id }, orderBy: { rowNumber: 'asc' } });
    expect(rows.map((r) => r.status)).toEqual(['CONFIRMED', 'CONFIRMED', 'SKIPPED', 'PENDING', 'PENDING', 'PENDING']);
    expect(output).not.toContain('MARKER');
  });

  it('both review lists, an edit and the seed interview show readable text (AC5)', async () => {
    await insert('plaidTransaction', [
      plaidRow(main, 'Corner shop', { merchantName: 'Corner' }),
      plaidRow(main, 'Failed shop', { promotionStatus: 'FAILED', processingError: 'Classification failed: the AI provider timed out' }),
    ], state);
    const bank = await http('GET', '/api/plaid/transactions?promotionStatus=ALL');
    expect(bank.body.transactions.map((t: any) => [t.name, t.merchantName, t.processingError]).sort()).toEqual([
      ['Corner shop', 'Corner', null], ['Failed shop', null, 'Classification failed: the AI provider timed out'],
    ]);

    const diff = { description: { old: 'Old text', new: 'New text' } };
    const id = await makeImport(main, 'READY', [
      { description: 'Row one', details: 'Note', updateDiff: diff }, { description: 'Row two', classificationSource: 'LLM', suggestedCategoryId: main.food },
    ], state);
    const list = await http('GET', `/api/imports/${id}`);
    expect(list.body.rows[0]).toMatchObject({ description: 'Row one', details: 'Note', updateDiff: diff, rawData: { Memo: 'Row one' } });
    expect((await http('GET', `/api/imports/${id}/seeds`)).body.map((s: any) => s.description)).toEqual(['Row two']);

    const edited = await http('PUT', `/api/imports/${id}/rows/${list.body.rows[0].id}`, { details: 'Edited' });
    expect(edited.body.row).toMatchObject({ description: 'Row one', details: 'Edited', rawData: { Memo: 'Row one' } });
    const inDb = await raw.stagedImportRow.findUnique({ where: { id: list.body.rows[0].id } });
    expect(isReviewCiphertext(inDb!.details)).toBe(true); // R4: new writes are encrypted in every state
  });
});

describe('a finished import (AC16)', () => {
  it.each([[0], [2]])('shows its summary and the %i unresolved rows that are kept, in the API and through MCP', async (kept) => {
    const commitResult = { transactionCount: 7, updateCount: 0, remaining: 0, heldBack: { total: 0, byReason: {} } };
    const id = await makeImport(main, 'COMMITTED', [{ description: 'No category' }, { description: 'Bad row', status: 'ERROR' }].slice(0, kept), 'encrypted', {
      totalRows: 9, errorDetails: { commitResult },
    });
    const { status, body } = await http('GET', `/api/imports/${id}`);
    expect(status).toBe(200);
    expect(body.import).toMatchObject({ status: 'COMMITTED', fileName: 'x.csv', totalRows: 9, errorDetails: { commitResult } });
    expect(body.rows.map((r: any) => r.description)).toEqual(['No category', 'Bad row'].slice(0, kept));
    expect(body.pagination.total).toBe(kept);
    if (kept) {
      const edit = await http('PUT', `/api/imports/${id}/rows/${body.rows[0].id}`, { status: 'CONFIRMED' });
      expect(edit.status).toBe(400); // read-only (D5)
    }

    const { token } = await createIntegrationKey(main.tenant, { accessLevel: 'READ_ONLY' });
    const client = await connectMcp(server.baseUrl, token);
    const result: any = await callTool(client, 'list_imports', { importId: id });
    expect(result.isError).toBe(false);
    expect(result.data.import).toMatchObject({ status: 'COMMITTED', totalRows: 9, lastCommit: commitResult });
    expect(result.data.rows.map((r: any) => r.description)).toEqual(['No category', 'Bad row'].slice(0, kept));
    await client.close();
  });
});

describe('scripts/encrypt-review-data.mjs', () => {
  const TEXT = 'Readable shop';
  const seed = async (count: number) => {
    await insert('plaidTransaction', Array.from({ length: count }, (_, i) => plaidRow(main, `${TEXT} ${i}`, {
      merchantName: i % 2 ? `${TEXT} Ltd` : null, classificationReasoning: '', processingError: i === 0 ? `failed for ${TEXT}` : null,
    })), 'readable');
    return makeImport(main, 'READY', [
      { description: TEXT, details: 'd', updateDiff: { details: { old: 'é "q"', new: null } }, rawData: { Memo: TEXT, Amount: '1.50', Rate: 0.1 } },
      { description: null, rawData: { a: 1 } },
    ], 'readable');
  };
  const stored = async (importId: string) => JSON.stringify([
    await raw.plaidTransaction.findMany({ where: { plaidItemId: main.itemId }, orderBy: { id: 'asc' } }),
    await raw.stagedImportRow.findMany({ where: { stagedImportId: importId }, orderBy: { id: 'asc' } }),
  ]);
  const readable = async (importId: string) => JSON.stringify([
    await prisma.plaidTransaction.findMany({ where: { plaidItemId: main.itemId }, orderBy: { id: 'asc' } }),
    await prisma.stagedImportRow.findMany({ where: { stagedImportId: importId }, orderBy: { id: 'asc' } }),
  ]);
  afterEach(() => { delete process.env.REVIEW_ENCRYPTION_WRITES; });

  it('dry run counts and writes nothing; the real run converts everything once (AC3, AC4)', async () => {
    const id = await seed(7);
    const before = await stored(id);
    const plan = await convert({ prisma: raw, dryRun: true, log: quiet as any });
    expect(plan.left).toBeGreaterThanOrEqual(7 + 3 + 1 + 5);
    expect(await stored(id)).toBe(before);

    const first = await convert({ prisma: raw, batchSize: 3, log: quiet as any });
    expect(first).toMatchObject({ failed: 0, left: 0 });
    const converted = await stored(id);
    expect(converted).not.toContain(TEXT);
    expect(await readable(id)).toBe(before); // nothing lost, no updatedAt change, '' and null untouched

    expect(await convert({ prisma: raw, log: quiet as any })).toMatchObject({ converted: 0, failed: 0, left: 0 });
    expect(await stored(id)).toBe(converted);
  });

  it('can be stopped after one batch and run again (AC3)', async () => {
    const id = await seed(6);
    const before = await stored(id);
    let batches = 0;
    await expect(convert({ prisma: raw, batchSize: 2, log: quiet as any, onBatch: () => { if (++batches === 1) throw new Error('stopped'); } })).rejects.toThrow('stopped');
    expect(await readable(id)).toBe(before);
    expect(await convert({ prisma: raw, log: quiet as any })).toMatchObject({ failed: 0, left: 0 });
    expect(await readable(id)).toBe(before);
  });

  it('never overwrites a value the app changed since it was read', async () => {
    await seed(1);
    const row = (await raw.plaidTransaction.findFirst({ where: { plaidItemId: main.itemId } }))!;
    const racing = new Proxy(raw, {
      get(target, key) {
        if (key !== '$executeRawUnsafe') return Reflect.get(target, key);
        return async (sql: string, ...args: unknown[]) => {
          if (sql.includes('"name"')) await prisma.plaidTransaction.update({ where: { id: row.id }, data: { name: 'Changed by a sync' } });
          return target.$executeRawUnsafe(sql, ...args);
        };
      },
    });
    const result = await convert({ prisma: racing, log: quiet as any });
    expect(result).toMatchObject({ failed: 0, left: 0 });
    expect(result.changedMeanwhile).toBeGreaterThanOrEqual(1);
    expect((await prisma.plaidTransaction.findUnique({ where: { id: row.id } }))!.name).toBe('Changed by a sync');
  });

  it('reports a row that fails by id and field, leaves it unchanged and converts the rest (R3)', async () => {
    await seed(4);
    const [bad] = await raw.plaidTransaction.findMany({ where: { plaidItemId: main.itemId }, orderBy: { id: 'asc' } });
    const picky = new Proxy(raw, {
      get(target, key) {
        if (key !== '$executeRawUnsafe') return Reflect.get(target, key);
        return async (sql: string, ids: string[], ...rest: unknown[]) => {
          if (sql.includes('"name"') && ids.includes(bad.id)) throw new Error(`cannot write ${TEXT}`);
          return target.$executeRawUnsafe(sql, ids, ...rest);
        };
      },
    });
    const result = await convert({ prisma: picky, log: quiet as any });
    expect(result).toMatchObject({ failed: 1, left: 1 });
    expect(quiet.error.mock.calls.flat().join('\n')).toBe(`  FAILED PlaidTransaction#${bad.id}.name: Error`);
    expect((await raw.plaidTransaction.findUnique({ where: { id: bad.id } }))!.name).toBe(bad.name);
    expect(await convert({ prisma: raw, log: quiet as any })).toMatchObject({ failed: 0, left: 0 });
  });

  it('refuses the direction the running app does not follow', async () => {
    await expect(convert({ prisma: raw, decrypting: true, log: quiet as any })).rejects.toThrow(/REVIEW_ENCRYPTION_WRITES=off/);
    process.env.REVIEW_ENCRYPTION_WRITES = 'off';
    await expect(convert({ prisma: raw, log: quiet as any })).rejects.toThrow(/REVIEW_ENCRYPTION_WRITES is off/);
  });
});

describe('key rotation with a real key pair (AC6)', () => {
  it('rotates every review field, keeps the shared salt, and verifies under the new key alone', async () => {
    const oldSecret = process.env.ENCRYPTION_SECRET!;
    const newSecret = 'a-new-secret-for-this-rotation-test!';
    await insert('plaidTransaction', [plaidRow(main, 'Rotated shop', { merchantName: 'M', classificationReasoning: 'R', processingError: 'E' })], 'encrypted');
    const id = await makeImport(main, 'READY', [{ description: 'Rotated row', details: 'D', updateDiff: { a: 1 } }], 'encrypted');

    // Other test files share this database: only this workspace's review rows are visible to the scripts.
    const scope: Record<string, any> = { plaidTransaction: { plaidItemId: main.itemId }, stagedImportRow: { stagedImportId: id } };
    const scoped = new Proxy({}, {
      get: (_t, model: string) => {
        if (model === '$queryRawUnsafe') return async () => [new Proxy({}, { get: () => 0 })];
        if (!scope[model]) return { findMany: async () => [] };
        return {
          findMany: (args: any) => (raw as any)[model].findMany({ ...args, where: scope[model] }),
          update: (args: any) => (raw as any)[model].update(args),
        };
      },
    });

    expect(await verify({ prisma: scoped, secret: newSecret })).toMatchObject({ ok: 0, undecryptable: 8 });
    expect(await rotate({ prisma: scoped, newSecret, oldSecret })).toMatchObject({ failed: 0 });
    expect(await verify({ prisma: scoped, secret: newSecret })).toMatchObject({ scanned: 8, ok: 8, undecryptable: 0, insane: 0 });

    const row = (await raw.stagedImportRow.findFirst({ where: { stagedImportId: id } }))! as any;
    const bank = (await raw.plaidTransaction.findFirst({ where: { plaidItemId: main.itemId } }))! as any;
    for (const [record, model] of [[row, 'StagedImportRow'], [bank, 'PlaidTransaction']] as const) {
      for (const [field, config] of Object.entries(encryptedFields[model])) {
        expect(isReviewCiphertext(record[field])).toBe(true);
        expect(decryptField(record[field], config)).toBe(record[field]); // the old key no longer reads it
      }
    }
    const buf = Buffer.from(row.rawData, 'base64');
    const key = crypto.pbkdf2Sync(newSecret, buf.subarray(0, 16), 100000, 32, 'sha256');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(16, 28));
    decipher.setAuthTag(buf.subarray(28, 44));
    expect(JSON.parse(Buffer.concat([decipher.update(buf.subarray(44)), decipher.final()]).toString())).toEqual({ Memo: 'Rotated row' });
  });
});

describe('failures (AC18)', () => {
  it('a database error that quotes the description never reaches the console', async () => {
    const quoting = Object.assign(new Error('Invalid invocation: name: "MARKER Cafe"\n    at MARKER'), { name: 'PrismaClientValidationError' });
    const spy = vi.spyOn(prisma.plaidItem, 'findMany').mockRejectedValue(quoting);
    const history = await http('GET', '/api/transactions/merchant-history?description=MARKER%20Cafe');
    const seeds = await http('POST', '/api/plaid/transactions/confirm-seeds', { plaidItemId: main.itemId, seeds: [{ description: 'MARKER Cafe', confirmedCategoryId: main.food }] });
    spy.mockRestore();
    expect([history.status, seeds.status]).toEqual([500, 500]);
    expect(output).toContain('PrismaClientValidationError');
    expect(output).not.toContain('MARKER');
  });
});
