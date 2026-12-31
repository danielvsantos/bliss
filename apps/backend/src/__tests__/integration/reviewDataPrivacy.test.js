/**
 * Integration: transaction text never reaches the database readable, nor the
 * logs, on any path (#184: AC1, AC2, AC9, AC11-AC14, AC17-AC19).
 *
 * Every description used here contains MARKER. The real workers, routes, Prisma
 * client, logger (at its most detailed level) and Postgres run; Redis, the
 * queues, the bank providers, storage, the LLM and the market data are fakes
 * that echo the marker back in their errors.
 *
 * Requires: bliss_test with the current schema.
 */

const MARKER = 'ZQMARKER';

jest.mock('@sentry/node', () => ({
  init: jest.fn(), captureException: jest.fn(), captureMessage: jest.fn(), setupExpressErrorHandler: jest.fn(), prismaIntegration: jest.fn(),
  withScope: (fn) => fn({ setTag() {}, setExtra() {} }),
}));

const mockQueueAdd = jest.fn().mockResolvedValue({});
const mockProcessors = {};
jest.mock('bullmq', () => ({
  ...jest.requireActual('bullmq'),
  Worker: jest.fn().mockImplementation((queue, processor) => {
    mockProcessors[queue] = processor;
    return { on: jest.fn(), close: jest.fn() };
  }),
}));
jest.mock('../../utils/redis', () => ({
  getRedisConnection: () => ({ get: async () => null, set: async () => 'OK', del: async () => 1 }),
}));
const mockQueue = () => ({
  add: mockQueueAdd, upsertJobScheduler: jest.fn().mockResolvedValue({}), getJobSchedulers: jest.fn().mockResolvedValue([]), removeJobScheduler: jest.fn(),
});
jest.mock('../../queues/plaidProcessingQueue', () => ({ getPlaidProcessingQueue: () => mockQueue() }));
jest.mock('../../queues/plaidSyncQueue', () => ({ getPlaidSyncQueue: () => mockQueue(), PLAID_SYNC_QUEUE_NAME: 'plaid-sync' }));
jest.mock('../../queues/smartImportQueue', () => ({ getSmartImportQueue: () => mockQueue(), SMART_IMPORT_QUEUE_NAME: 'smart-import' }));
jest.mock('../../queues/portfolioQueue', () => ({
  PORTFOLIO_QUEUE_NAME: 'portfolio', getPortfolioQueue: () => mockQueue(), fullValuationDedupOpts: () => ({}),
}));
jest.mock('../../queues/eventsQueue', () => ({ enqueueEvent: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../../services/enableBanking/budget', () => ({
  ...jest.requireActual('../../services/enableBanking/budget'),
  consumeAccess: jest.fn().mockResolvedValue({ allowed: true, used: 1, limit: 4 }),
}));
jest.mock('../../utils/loadPLimit', () => ({ loadPLimit: async () => require('../setup/p-limit-shim') }));
jest.mock('../../services/plaid', () => ({ plaidClient: { transactionsSync: jest.fn() } }));

let mockCsv = '';
jest.mock('@bliss/shared/storage', () => ({
  createStorageAdapter: () => ({
    downloadFile: async (_key, target) => require('fs').writeFileSync(target, mockCsv),
    deleteFile: async () => {},
  }),
}));

// The LLM quotes the merchant in its reason and in every error.
const mockLlm = { classify: jest.fn(), embed: jest.fn() };
jest.mock('../../services/llm', () => ({
  classifyTransaction: (...a) => mockLlm.classify(...a),
  generateEmbedding: (...a) => mockLlm.embed(...a),
  isRateLimitError: (e) => /429|quota|rate limit/i.test(e?.message || ''),
}));
jest.mock('axios', () => {
  const actual = jest.requireActual('axios');
  const get = jest.fn(async (_url, { params } = {}) => ({
    data: { status: 'error', code: 404, message: `**symbol** ${params?.symbol} not found` }, headers: {},
  }));
  return Object.assign(actual, { get, default: Object.assign(actual, { get }) });
});

process.env.TWELVE_DATA_API_KEY = 'test-key';

const { Writable } = require('stream');
const winston = require('winston');
const request = require('supertest');
const prisma = require('../../../prisma/prisma');
const logger = require('../../utils/logger');
const { plaidClient } = require('../../services/plaid');
const { createIsolatedTenant, teardownTenant } = require('../helpers/tenant');
const { ensureReferenceData } = require('../helpers/referenceData');
const { encryptedFields } = require('../../utils/encryption');
const { startSmartImportWorker, dispatchJob } = require('../../workers/smartImportWorker');
const { startPlaidSyncWorker } = require('../../workers/plaidSyncWorker');
const { startPlaidProcessorWorker } = require('../../workers/plaidProcessorWorker');
const { startPortfolioWorker } = require('../../workers/portfolioWorker');
const { processSecurityMasterJob } = require('../../workers/securityMasterWorker');
const { sweepFinishedImports } = require('../../services/stagedImportCleanup');
const { __setEnableBankingClientForTests } = require('../../services/enableBanking/client');
const { reportWorkerFailure } = require('../../utils/workerFailureReporter');
const app = require('../../app');

const DAY_MS = 86_400_000;
const EMBEDDING = new Array(768).fill(0.01);

// ─── Log capture: the logger at "silly", plus everything written to the console ──
let logs = '';
const capture = new winston.transports.Stream({
  level: 'silly',
  stream: new Writable({ write(chunk, _enc, cb) { logs += chunk; cb(); } }),
});
const consoleSpies = [];

let tenantId;
let ref;
let account;
let bankAccount;
let categories;
let genericAdapter;
let nativeAdapter;
let userId;
let seq = 0;

const job = (name, data, extra = {}) => ({ id: `job-${++seq}`, name, data: { tenantId, ...data }, opts: {}, attemptsMade: 0, updateProgress: jest.fn(async () => {}), ...extra });
/** Fire-and-forget work (feedback, embeddings) settles before the next check. */
const settle = () => new Promise((r) => setTimeout(r, 100));

const newImport = (status = 'PROCESSING') => prisma.stagedImport.create({
  data: { tenantId, userId, accountId: account.id, status, fileName: 'export.csv', adapterName: 'test' },
});

async function runImport(csv, adapter = genericAdapter) {
  mockCsv = csv;
  const staged = await newImport();
  await dispatchJob(job('process-smart-import', { accountId: account.id, adapterId: adapter.id, fileStorageKey: `f-${staged.id}.csv`, stagedImportId: staged.id }));
  return prisma.stagedImport.findUnique({ where: { id: staged.id } });
}

async function runCommit(stagedImportId, extra) {
  await prisma.stagedImport.update({ where: { id: stagedImportId }, data: { status: 'COMMITTING' } });
  await dispatchJob(job('commit-smart-import', { userId, stagedImportId, rowIds: null }, extra));
  await settle();
  return prisma.stagedImport.findUnique({ where: { id: stagedImportId } });
}

const rowsOf = (stagedImportId) => prisma.stagedImportRow.findMany({ where: { stagedImportId }, orderBy: { rowNumber: 'asc' } });

/** Values of the 8 fields, read with plain SQL (no decryption). */
async function storedReviewText() {
  const text = [];
  for (const model of ['PlaidTransaction', 'StagedImportRow']) {
    for (const name of Object.keys(encryptedFields[model])) {
      const join = model === 'PlaidTransaction'
        ? 'JOIN "PlaidItem" p ON p."id" = t."plaidItemId"' : 'JOIN "StagedImport" p ON p."id" = t."stagedImportId"';
      const rows = await prisma.$queryRawUnsafe(
        `SELECT t."${name}"::text AS v FROM "${model}" t ${join} WHERE p."tenantId" = $1 AND t."${name}" IS NOT NULL`, tenantId,
      );
      text.push(...rows.map(({ v }) => ({ field: `${model}.${name}`, v })));
    }
  }
  return text;
}

const plaidTxn = (id, name, extra = {}) => ({
  transaction_id: `${tenantId}-${id}`, account_id: bankAccount.plaidAccountId, amount: 12.5, date: new Date(Date.now() - 2 * DAY_MS).toISOString().slice(0, 10),
  name, merchant_name: `${name} Ltd`, payment_channel: 'online', iso_currency_code: 'USD', pending: false, personal_finance_category: { primary: 'FOOD' }, ...extra,
});

beforeAll(async () => {
  logger.transports.forEach((t) => { t.silent = true; }); // same entries as `capture`, on stdout
  logger.add(capture);
  for (const method of ['log', 'info', 'warn', 'error', 'debug']) {
    consoleSpies.push(jest.spyOn(console, method).mockImplementation((...args) => { logs += `${require('util').inspect(args, { depth: 8 })}\n`; }));
  }

  ref = await ensureReferenceData();
  ({ tenantId } = await createIsolatedTenant({ suffix: 'privacy' }));
  ({ id: userId } = await prisma.user.create({ data: { email: `privacy-${Date.now()}@test.local`, tenantId } }));
  const base = { bankId: ref.bankId, countryId: ref.countryId, currencyCode: ref.currencyCode, tenantId };
  account = await prisma.account.create({ data: { ...base, name: 'Main', accountNumber: `P-${Date.now()}` } });
  const category = (name, extra = {}) => prisma.category.create({ data: { name, group: 'G', type: 'Essentials', tenantId, ...extra } });
  categories = {
    food: await category('Food'),
    fund: await category('Funds', { type: 'Investments', processingHint: 'API_FUND', portfolioItemKeyStrategy: 'TICKER', defaultCategoryCode: 'FUNDS' }),
    stock: await category('Stocks', { type: 'Investments', processingHint: 'API_STOCK', portfolioItemKeyStrategy: 'TICKER' }),
    custom: await category('Art', { type: 'Investments', processingHint: 'MANUAL', portfolioItemKeyStrategy: 'CATEGORY_NAME_PLUS_DESCRIPTION' }),
  };
  const adapter = (name, matchSignature, columnMapping, amountStrategy) => prisma.importAdapter.create({
    data: { name, matchSignature, columnMapping, amountStrategy, currencyDefault: 'USD', tenantId },
  });
  genericAdapter = await adapter('Generic', { headers: ['date', 'description', 'amount'] }, { date: 'date', description: 'description', amount: 'amount' }, 'SINGLE_SIGNED');
  nativeAdapter = await adapter('Native', { headers: ['transactiondate', 'description', 'debit', 'credit'], isNative: true }, {
    date: 'transactiondate', description: 'description', debit: 'debit', credit: 'credit', account: 'account', category: 'category', currency: 'currency', details: 'details', ticker: 'ticker', assetQuantity: 'assetquantity', assetPrice: 'assetprice',
  }, 'DEBIT_CREDIT_COLUMNS');

  startSmartImportWorker();
  startPlaidSyncWorker();
  startPlaidProcessorWorker();
  startPortfolioWorker();
}, 30_000);

beforeEach(() => {
  logs = '';
  mockLlm.embed.mockReset().mockResolvedValue(EMBEDDING.map((v, i) => (i === seq % 768 ? 1 : v)));
  mockLlm.classify.mockReset().mockImplementation(async (description) => ({ categoryId: categories.food.id, confidence: 0.8, reasoning: `${description} is a shop` }));
});

afterEach(async () => {
  await settle();
  expect(logs).not.toContain(MARKER);
  // Case-folded text is still the text.
  expect(logs.toLowerCase()).not.toContain(MARKER.toLowerCase());
  const readable = (await storedReviewText()).filter(({ v }) => v.includes(MARKER));
  expect(readable).toEqual([]);
});

afterAll(async () => {
  consoleSpies.forEach((s) => s.mockRestore());
  logger.remove(capture);
  __setEnableBankingClientForTests?.(null);
  await prisma.plaidItem.deleteMany({ where: { tenantId } });
  await teardownTenant(tenantId);
  await prisma.securityMaster.deleteMany({ where: { symbol: { contains: MARKER } } });
  await prisma.$disconnect();
});

const today = () => new Date(Date.now() - 3 * DAY_MS).toISOString().slice(0, 10);

describe('file import', () => {
  it('stores rows encrypted, commits them, and keeps only what is unresolved (AC1, AC11, AC13)', async () => {
    mockLlm.classify.mockImplementation(async (description) => {
      if (description.includes('Broken')) throw new Error(`Provider rejected "${description}"`);
      if (description.includes('Vague')) return { categoryId: null, confidence: 0, reasoning: `${description} is unclear` };
      return { categoryId: categories.food.id, confidence: 0.9, reasoning: `${description} is a shop` };
    });
    const staged = await runImport([
      'date,description,amount',
      `${today()},${MARKER} Bakery,-4.20`,
      `${today()},${MARKER} Broken,-5`,
      `${today()},${MARKER} Vague,-6`,
      `not-a-date,${MARKER} Undated,-7`,
    ].join('\n'));
    expect(staged).toMatchObject({ status: 'READY', totalRows: 4, errorCount: 1 });

    const rows = await rowsOf(staged.id);
    expect(rows.map((r) => r.description)).toEqual([`${MARKER} Bakery`, `${MARKER} Broken`, `${MARKER} Vague`, `${MARKER} Undated`]);
    expect(rows[0].rawData).toMatchObject({ description: `${MARKER} Bakery` });
    expect(rows.map((r) => r.status)).toEqual(['CONFIRMED', 'PENDING', 'PENDING', 'ERROR']);
    // AC19: failure lines still name the import and the row.
    expect(logs).toMatch(new RegExp(`classify failed for import ${staged.id}, row 2`));

    const before = Date.now();
    const done = await runCommit(staged.id);
    expect(done).toMatchObject({ status: 'COMMITTED', fileName: 'export.csv', totalRows: 4, errorDetails: { commitResult: { transactionCount: 1, remaining: 0 } } });
    expect((await rowsOf(staged.id)).map((r) => r.status)).toEqual(['PENDING', 'PENDING', 'ERROR']);
    const days = (done.rowsExpireAt.getTime() - before) / DAY_MS;
    expect(days).toBeGreaterThan(29.99);
    expect(days).toBeLessThan(30.01);

    const day = (n) => new Date(before + n * DAY_MS);
    await sweepFinishedImports({ now: day(29) });
    expect(await rowsOf(staged.id)).toHaveLength(3);
    await sweepFinishedImports({ now: day(30.1) });
    expect(await rowsOf(staged.id)).toHaveLength(0);
    expect((await prisma.stagedImport.findUnique({ where: { id: staged.id } })).errorDetails.commitResult.transactionCount).toBe(1);
  });

  it('flags the same duplicates after the first import has lost its rows (AC9)', async () => {
    const csv = `date,description,amount\n${today()},${MARKER} Twice,-9\n${today()}T10:11:12Z,${MARKER} Twice timed,-10`;
    mockLlm.classify.mockResolvedValue({ categoryId: categories.food.id, confidence: 0.9, reasoning: MARKER });
    const first = await runImport(csv);
    await runCommit(first.id);
    expect(await rowsOf(first.id)).toHaveLength(0);

    const second = await runImport(csv);
    const statuses = (await rowsOf(second.id)).map((r) => r.status);
    expect(statuses[0]).toBe('POTENTIAL_DUPLICATE');
    expect(statuses[1]).toMatch(/DUPLICATE$/);
    expect(await prisma.transaction.count({ where: { tenantId, accountId: account.id, debit: { in: [9, 10] } } })).toBe(2);
  });

  it('a partly committed import keeps every row and can be finished later (AC12)', async () => {
    mockLlm.classify.mockResolvedValue({ categoryId: categories.food.id, confidence: 0.8, reasoning: MARKER });
    const staged = await runImport(`date,description,amount\n${today()},${MARKER} P1,-21\n${today()},${MARKER} P2,-22`);
    const [one] = await rowsOf(staged.id);
    await prisma.stagedImportRow.update({ where: { id: one.id }, data: { status: 'CONFIRMED' } });

    const partial = await runCommit(staged.id);
    expect(partial).toMatchObject({ status: 'READY', rowsExpireAt: null });
    expect((await rowsOf(staged.id)).map((r) => r.status)).toEqual(['SKIPPED', 'PENDING']);
    await sweepFinishedImports({ now: new Date(Date.now() + 400 * DAY_MS) });
    expect(await rowsOf(staged.id)).toHaveLength(2);

    await prisma.stagedImportRow.updateMany({ where: { stagedImportId: staged.id, status: 'PENDING' }, data: { status: 'CONFIRMED' } });
    expect(await runCommit(staged.id)).toMatchObject({ status: 'COMMITTED', rowsExpireAt: null });
    expect(await rowsOf(staged.id)).toHaveLength(0);
  });

  it('a CSV that updates existing transactions stores its diff encrypted (AC2)', async () => {
    const d = new Date(`${today()}T00:00:00Z`);
    const tx = await prisma.transaction.create({
      data: {
        transaction_date: d, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), quarter: 'Q1', categoryId: categories.food.id,
        accountId: account.id, tenantId, currency: 'USD', debit: 33, description: `${MARKER} old text`, details: `${MARKER} old details`,
      },
    });
    const staged = await runImport(
      `id,transactiondate,description,debit,credit,account,category,currency,details\n${tx.id},${today()},${MARKER} new text,33,,Main,Food,USD,${MARKER} new details`,
      nativeAdapter,
    );
    const [row] = await rowsOf(staged.id);
    expect(row.updateDiff).toEqual({
      description: { old: `${MARKER} old text`, new: `${MARKER} new text` },
      details: { old: `${MARKER} old details`, new: `${MARKER} new details` },
    });
    expect(row.details).toBe(`${MARKER} new details`);
    expect(await runCommit(staged.id)).toMatchObject({ status: 'COMMITTED', errorDetails: { commitResult: { updateCount: 1 } } });
    expect(await prisma.transaction.findUnique({ where: { id: tx.id } })).toMatchObject({ description: `${MARKER} new text`, details: `${MARKER} new details` });
  });

  it('a database error that quotes the row reaches neither the logs nor the import record (AC18)', async () => {
    const staged = await newImport();
    mockCsv = `date,description,amount\n${today()},${MARKER} Kiosk,-1`;
    // A real Prisma validation error: it repeats the whole readable query.
    const quoting = await prisma.transaction.create({ data: { description: `${MARKER} Kiosk`, credit: 1, bogus: 1 } }).catch((e) => e);
    expect(quoting.message).toContain('bogus');
    quoting.message += ` ${MARKER}`;
    quoting.stack = `${quoting.name}: ${quoting.message}`;
    const findUnique = jest.spyOn(prisma.importAdapter, 'findUnique').mockRejectedValueOnce(quoting);
    const failing = job('process-smart-import', { accountId: account.id, adapterId: 1, fileStorageKey: 'f.csv', stagedImportId: staged.id });
    await expect(dispatchJob(failing)).rejects.toBe(quoting);
    reportWorkerFailure({ workerName: 'smartImportWorker', job: { ...failing, attemptsMade: 1 }, error: quoting });
    findUnique.mockRestore();

    const failed = await prisma.stagedImport.findUnique({ where: { id: staged.id } });
    expect(failed.status).toBe('ERROR');
    expect(JSON.stringify(failed.errorDetails)).not.toContain(MARKER);
    expect(logs).toContain(staged.id);
    expect(logs).toContain('PrismaClientValidationError');
  });

  it('our own import errors stay readable for the user', async () => {
    const staged = await newImport();
    await expect(dispatchJob(job('process-smart-import', { accountId: account.id, adapterId: 999999999, fileStorageKey: 'f.csv', stagedImportId: staged.id }))).rejects.toThrow();
    expect((await prisma.stagedImport.findUnique({ where: { id: staged.id } })).errorDetails.message).toBe('Adapter 999999999 not found');
  });
});

describe('import cleanup', () => {
  const finished = async (statuses, data = {}) => {
    const staged = await newImport('COMMITTED');
    await prisma.stagedImport.update({ where: { id: staged.id }, data });
    await prisma.stagedImportRow.createMany({
      data: statuses.map((status, i) => ({ stagedImportId: staged.id, rowNumber: i + 1, rawData: { m: MARKER }, description: `${MARKER} ${i}`, status })),
    });
    return staged.id;
  };

  it('imports finished before the upgrade: resolved rows go at once, the 30 days start at the first run (AC15)', async () => {
    const id = await finished(['SKIPPED', 'DUPLICATE', 'PENDING', 'ERROR', 'STAGED', 'A_FUTURE_STATUS']);
    const upgrade = new Date();
    await dispatchJob(job('cleanup-staged-rows', { tenantId: undefined }));
    expect((await rowsOf(id)).map((r) => r.status)).toEqual(['PENDING', 'ERROR', 'STAGED', 'A_FUTURE_STATUS']);

    const day = (n) => new Date(upgrade.getTime() + n * DAY_MS);
    await sweepFinishedImports({ now: day(29) });
    expect(await rowsOf(id)).toHaveLength(4);
    await sweepFinishedImports({ now: day(30.1) });
    expect(await rowsOf(id)).toHaveLength(0);
  });

  it('never touches an import that is still in review or in error', async () => {
    const ready = await finished(['SKIPPED', 'PENDING']);
    await prisma.stagedImport.update({ where: { id: ready }, data: { status: 'READY' } });
    await sweepFinishedImports({ now: new Date(Date.now() + 999 * DAY_MS) });
    expect(await rowsOf(ready)).toHaveLength(2);
  });

  it('a failure inside the final step rolls back the status and the rows; the retry creates nothing twice (AC14)', async () => {
    mockLlm.classify.mockResolvedValue({ categoryId: categories.food.id, confidence: 0.9, reasoning: MARKER });
    const staged = await runImport(`date,description,amount\n${today()},${MARKER} Retry,-77`);
    const real = prisma.$transaction.bind(prisma);
    const failing = jest.spyOn(prisma, '$transaction').mockImplementationOnce((fn, opts) => real(async (tx) => {
      await fn(tx);
      throw new Error(`connection lost near ${MARKER}`);
    }, opts));
    await expect(runCommit(staged.id, { opts: { attempts: 2 } })).rejects.toThrow('connection lost');
    failing.mockRestore();
    expect((await prisma.stagedImport.findUnique({ where: { id: staged.id } })).status).toBe('COMMITTING');
    expect((await rowsOf(staged.id)).map((r) => r.status)).toEqual(['SKIPPED']);

    expect((await runCommit(staged.id)).status).toBe('COMMITTED');
    expect(await rowsOf(staged.id)).toHaveLength(0);
    expect(await prisma.transaction.count({ where: { tenantId, debit: 77 } })).toBe(1);
  });

  it('a progress failure right after the final step leaves the import finished (AC14)', async () => {
    mockLlm.classify.mockResolvedValue({ categoryId: categories.food.id, confidence: 0.9, reasoning: MARKER });
    const staged = await runImport(`date,description,amount\n${today()},${MARKER} Progress,-78`);
    const updateProgress = jest.fn(async (p) => { if (p === 100) throw new Error('Redis gone'); });
    expect((await runCommit(staged.id, { updateProgress })).status).toBe('COMMITTED');
  });
});

describe('bank sync', () => {
  const makeItem = async (data = {}) => {
    await prisma.tenant.update({ where: { id: tenantId }, data: { plaidHistoryDays: 30 } });
    const item = await prisma.plaidItem.create({
      data: { tenantId, userId, itemId: `item-${tenantId}-${++seq}`, accessToken: 'access-test', status: 'ACTIVE', environment: 'sandbox', ...data },
    });
    bankAccount = await prisma.account.create({
      data: {
        bankId: ref.bankId, countryId: ref.countryId, currencyCode: 'USD', tenantId, name: `Bank ${seq}`, accountNumber: `B-${Date.now()}-${seq}`,
        plaidItemId: item.id, plaidAccountId: `acc-${tenantId}-${seq}`,
      },
    });
    return item;
  };
  const syncRows = (plaidItemId) => prisma.plaidTransaction.findMany({ where: { plaidItemId }, orderBy: { plaidTransactionId: 'asc' } });

  it('Plaid: sync, every tier, a failure and a retry (AC1, AC17, AC18)', async () => {
    const item = await makeItem();
    plaidClient.transactionsSync.mockResolvedValueOnce({
      data: {
        added: [plaidTxn('1', `${MARKER} Cafe`), plaidTxn('2', `${MARKER} Broken`), plaidTxn('3', `${MARKER} Vague`), plaidTxn('4', `${MARKER} Limited`)],
        modified: [plaidTxn('5', `${MARKER} Modified`)], removed: [], next_cursor: 'c1', has_more: false,
      },
    });
    mockLlm.classify.mockImplementation(async (description) => {
      if (description.includes('Broken')) throw new Error(`400: cannot classify "${description}"`);
      if (description.includes('Limited')) throw new Error(`429 quota for "${description}"`);
      if (description.includes('Vague')) return { categoryId: null, confidence: 0, reasoning: `${description}?` };
      return { categoryId: categories.food.id, confidence: 0.8, reasoning: `${description} sells coffee` };
    });
    await mockProcessors['plaid-sync'](job('PLAID_SYNC_UPDATES', { plaidItemId: item.id, source: 'MANUAL_RESYNC' }));
    const classify = () => mockProcessors['plaid-processing'](job('PLAID_SYNC_COMPLETE', { plaidItemId: item.id, source: 'MANUAL_RESYNC' }));
    await classify();
    await classify(); // the one silent retry, then FAILED

    const rows = await syncRows(item.id);
    expect(rows.map((r) => r.name)).toEqual(['Cafe', 'Broken', 'Vague', 'Limited', 'Modified'].map((n) => `${MARKER} ${n}`));
    expect(rows[0]).toMatchObject({ merchantName: `${MARKER} Cafe Ltd`, classificationReasoning: `${MARKER} Cafe sells coffee`, promotionStatus: 'CLASSIFIED' });
    expect(rows[1]).toMatchObject({ promotionStatus: 'FAILED', processingError: 'Classification failed: the AI provider returned an error' });
    expect(logs).toContain(rows[1].id); // AC19
  });

  it('Plaid: a sync failure keeps the provider text out of the sync log', async () => {
    const item = await makeItem();
    plaidClient.transactionsSync.mockRejectedValueOnce(Object.assign(new Error(`bad request ${MARKER}`), { response: { status: 400, data: { error_code: 'INVALID_FIELD', error_message: MARKER } } }));
    await expect(mockProcessors['plaid-sync'](job('PLAID_SYNC_UPDATES', { plaidItemId: item.id }))).rejects.toThrow();
    const [log] = await prisma.plaidSyncLog.findMany({ where: { plaidItemId: item.id } });
    expect(log.status).toBe('FAILED');
    expect(JSON.stringify(log.details)).not.toContain(MARKER);
    expect(log.details.error).toContain('INVALID_FIELD');
  });

  it('Enable Banking: stored encrypted, and the promoted transaction carries the readable text (AC1)', async () => {
    const hash = `idhash-${tenantId}`;
    const item = await makeItem({ provider: 'ENABLE_BANKING', consentExpiration: new Date(Date.now() + 90 * DAY_MS) });
    await prisma.account.update({ where: { id: bankAccount.id }, data: { plaidAccountId: `eb:${hash}` } });
    await prisma.enableBankingAccount.create({
      data: {
        tenantId, plaidItemId: item.id, authorizedByUserId: userId, uid: 'uid-1', identificationHash: hash, currency: 'EUR', accountId: bankAccount.id,
      },
    });
    const pem = require('fs').readFileSync(require('path').join(__dirname, '../../../../../packages/shared/test-fixtures/enablebanking-keys/rsa2048-pkcs8.pem'), 'utf8');
    await prisma.enableBankingCredential.create({
      data: { tenantId, appId: 'app', appIdHash: 'h', privateKey: pem, keyFingerprint: 'f', keyBits: 2048, status: 'VERIFIED' },
    });
    __setEnableBankingClientForTests({
      getTransactions: async () => ({
        transactions: [{
          entry_reference: 'r1', status: 'BOOK', credit_debit_indicator: 'DBIT', transaction_amount: { amount: '10.70', currency: 'EUR' },
          booking_date: today(), remittance_information: [`${MARKER} Taxi`, 'Lic 1137'], creditor: { name: `${MARKER} CAB` },
        }],
      }),
      getBalances: async () => [],
    });

    await mockProcessors['plaid-sync'](job('ENABLE_BANKING_SYNC', { plaidItemId: item.id }));
    mockLlm.classify.mockImplementation(async (d) => ({ categoryId: categories.food.id, confidence: 0.9, reasoning: `${d} is transport` }));
    await mockProcessors['plaid-processing'](job('PLAID_SYNC_COMPLETE', { plaidItemId: item.id }));
    const [row] = await syncRows(item.id);
    expect(row).toMatchObject({ promotionStatus: 'PROMOTED', merchantName: `${MARKER} CAB` });
    const tx = await prisma.transaction.findUnique({ where: { id: row.matchedTransactionId } });
    expect(tx.description).toContain(`${MARKER} Taxi`);
  });

  it('the vector tiers log no text either (AC17)', async () => {
    const { classify } = require('../../services/categorizationService');
    const query = jest.spyOn(prisma, '$queryRaw');
    query.mockResolvedValueOnce([{ categoryId: categories.food.id, similarity: 0.95 }]);
    expect((await classify(`${MARKER} tenant vector`, null, tenantId)).source).toBe('VECTOR_MATCH');
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([{ defaultCategoryCode: 'FUNDS', similarity: 0.99 }]);
    expect((await classify(`${MARKER} global vector`, null, tenantId)).source).toBe('VECTOR_MATCH_GLOBAL');
    query.mockRestore();
  });
});

describe('internal routes', () => {
  const key = process.env.INTERNAL_API_KEY;
  // Where the test database has no `embedding` column (prisma db push), the
  // vector queries fail, which exercises the failure lines instead.
  it.each([
    ['feedback', () => request(app).post('/api/feedback').set('x-api-key', key).send({ description: `${MARKER} Shop`, categoryId: categories.food.id, tenantId }), 200],
    ['similar', () => request(app).get('/api/similar').set('x-api-key', key).query({ description: `${MARKER} Shop`, tenantId }), null],
    ['regenerate-embedding', () => request(app).post('/api/admin/regenerate-embedding').set('x-api-key', key).send({ description: `${MARKER} Shop`, defaultCategoryCode: 'FUNDS' }), null],
    ['pricing', () => request(app).get('/api/pricing').set('x-api-key', key).query({ symbol: `Stocks:${MARKER} Shares`, assetType: 'API_STOCK', currency: 'USD' }), null],
  ])('%s, working and failing', async (_name, call, status) => {
    const ok = await call();
    if (status) expect(ok.status).toBe(status);
    mockLlm.embed.mockRejectedValue(new Error(`cannot embed "${MARKER} Shop"`));
    await call();
    await settle();
  });
});

describe('portfolio update of holdings named after a description', () => {
  it('a manual fund, a custom investment and a stock without a ticker go through pricing and the security refresh (AC17)', async () => {
    const d = new Date(Date.now() - 5 * DAY_MS);
    const buy = (category, name) => prisma.transaction.create({
      data: {
        transaction_date: d, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), quarter: 'Q1', categoryId: category.id, accountId: account.id,
        tenantId, currency: 'USD', debit: 100, description: `${MARKER} ${name}`, assetQuantity: 2, assetPrice: 50,
      },
    });
    const fund = await buy(categories.fund, 'Growth');
    await buy(categories.custom, 'Painting');
    await buy(categories.stock, 'Shares');

    await mockProcessors.portfolio(job('process-portfolio-changes', { transactionId: fund.id }));
    await mockProcessors.portfolio(job('process-portfolio-changes', {}));
    const items = await prisma.portfolioItem.findMany({ where: { tenantId, symbol: { contains: MARKER } } });
    expect(items.map((i) => i.symbol).sort()).toEqual([`Art:${MARKER} Painting`, `Funds:${MARKER} Growth`, `Stocks:${MARKER} Shares`]);

    await mockProcessors.portfolio(job('value-all-assets', {}));
    await prisma.portfolioItem.updateMany({ where: { id: { in: items.map((i) => i.id) } }, data: { source: 'SYNCED' } });
    await processSecurityMasterJob(job('refresh-tenant-securities', { force: true }));
    await processSecurityMasterJob(job('refresh-single-symbol', { symbol: `Stocks:${MARKER} Shares` }));
    expect(logs).toContain('Stocks:[hidden]');
  }, 60_000);
});
