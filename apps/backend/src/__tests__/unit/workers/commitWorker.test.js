// Mock all dependencies before requiring the worker
jest.mock('../../../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('@sentry/node', () => ({
  captureException: jest.fn(),
  init: jest.fn(),
}));

jest.mock('../../../../prisma/prisma', () => ({
  stagedImport: {
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  stagedImportRow: {
    findMany: jest.fn(),
    count: jest.fn(),
    update: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  },
  $transaction: jest.fn(),
  transaction: {
    createMany: jest.fn(),
    findMany: jest.fn(),
    findFirst: jest.fn(),
    update: jest.fn(),
  },
  transactionTag: {
    createMany: jest.fn(),
    deleteMany: jest.fn(),
  },
}));

jest.mock('../../../utils/transactionHash', () => ({
  computeTransactionHash: jest.fn().mockImplementation(
    (date, desc, amount, accountId) => `hash-${desc}-${amount}-${accountId}`
  ),
}));

jest.mock('../../../utils/tagUtils', () => ({
  resolveTagsByName: jest.fn().mockResolvedValue([]),
}));

jest.mock('../../../services/categorizationService', () => ({
  recordFeedback: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../utils/descriptionCache', () => ({
  addDescriptionEntry: jest.fn(),
}));

jest.mock('../../../queues/eventsQueue', () => ({
  enqueueEvent: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../utils/categoryCache', () => ({
  getCategoriesForTenant: jest.fn().mockResolvedValue([]),
}));

const prisma = require('../../../../prisma/prisma');
const logger = require('../../../utils/logger');
const Sentry = require('@sentry/node');
const { computeTransactionHash } = require('../../../utils/transactionHash');
const { resolveTagsByName } = require('../../../utils/tagUtils');
const categorizationService = require('../../../services/categorizationService');
const { addDescriptionEntry } = require('../../../utils/descriptionCache');
const { getCategoriesForTenant } = require('../../../utils/categoryCache');
const { enqueueEvent } = require('../../../queues/eventsQueue');

const { processCommitJob } = require('../../../workers/commitWorker');

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeJob(data = {}) {
  return {
    id: 'test-commit-job-1',
    name: 'commit-smart-import',
    data: {
      tenantId: 'tenant-1',
      userId: 'user-1',
      stagedImportId: 'si-1',
      rowIds: null,
      ...data,
    },
    updateProgress: jest.fn().mockResolvedValue(undefined),
  };
}

function makeRow(overrides = {}) {
  return {
    id: 'row-1',
    stagedImportId: 'si-1',
    rowNumber: 1,
    transactionDate: '2026-01-15T00:00:00.000Z',
    description: 'Test purchase',
    details: '',
    debit: '50.00',
    credit: null,
    currency: 'USD',
    accountId: 1,
    suggestedCategoryId: 10,
    confidence: 0.95,
    classificationSource: 'EXACT_MATCH',
    status: 'CONFIRMED',
    requiresEnrichment: false,
    ticker: null,
    assetQuantity: null,
    assetPrice: null,
    tags: null,
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('commitWorker — processCommitJob', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    // Re-apply default mock implementations cleared by resetAllMocks
    prisma.stagedImport.update.mockResolvedValue({});
    prisma.stagedImportRow.updateMany.mockResolvedValue({ count: 0 });
    prisma.stagedImportRow.deleteMany.mockResolvedValue({ count: 0 });
    prisma.$transaction.mockImplementation((fn) => fn(prisma));
    // Baseline: findMany returns []. Tests that need specific results chain
    // .mockResolvedValueOnce() — they take precedence over this default.
    // Order of findMany calls per batch: (1) pre-existing externalIds check,
    // (2) committed-row → txId lookup (used for tag-linking + embedding FK).
    prisma.transaction.findMany.mockResolvedValue([]);
    computeTransactionHash.mockImplementation(
      (date, desc, amount, accountId) => `hash-${desc}-${amount}-${accountId}`
    );
    categorizationService.recordFeedback.mockResolvedValue(undefined);
    addDescriptionEntry.mockReset();
    resolveTagsByName.mockResolvedValue([]);
    enqueueEvent.mockResolvedValue(undefined);
    getCategoriesForTenant.mockResolvedValue([]);
  });

  // ─── Validation ─────────────────────────────────────────────────────────

  it('throws when StagedImport not found', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce(null);

    const job = makeJob();
    await expect(processCommitJob(job)).rejects.toThrow('StagedImport si-1 not found');

    // Should set status to ERROR
    expect(prisma.stagedImport.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'si-1' },
        data: expect.objectContaining({ status: 'ERROR' }),
      })
    );
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('throws when status is not COMMITTING', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'READY',
    });

    const job = makeJob();
    await expect(processCommitJob(job)).rejects.toThrow('expected "COMMITTING"');

    expect(prisma.stagedImport.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'ERROR' }),
      })
    );
  });

  // ─── Empty commit ───────────────────────────────────────────────────────

  it('handles empty commit (0 CONFIRMED rows) and sets COMMITTED when no remaining', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.findMany.mockResolvedValueOnce([]);
    prisma.stagedImportRow.count
      .mockResolvedValueOnce(0)   // totalConfirmed
      .mockResolvedValueOnce(0);  // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    expect(result).toEqual({ stagedImportId: 'si-1', transactionCount: 0, updateCount: 0, remaining: 0, heldBack: { total: 0, byReason: {} } });

    // Should set status to COMMITTED with commitResult
    expect(prisma.stagedImport.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'COMMITTED',
          progress: 100,
          errorDetails: { commitResult: { transactionCount: 0, updateCount: 0, remaining: 0, heldBack: { total: 0, byReason: {} } } },
        }),
      })
    );
  });

  it('handles empty commit and sets READY when remaining rows exist', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.findMany.mockResolvedValueOnce([]);
    prisma.stagedImportRow.count
      .mockResolvedValueOnce(0)   // totalConfirmed
      .mockResolvedValueOnce(5);  // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    expect(result).toEqual({ stagedImportId: 'si-1', transactionCount: 0, updateCount: 0, remaining: 5, heldBack: { total: 0, byReason: {} } });
    // Rows held back by an earlier commit (STAGED) still count as remaining.
    expect(prisma.stagedImportRow.count.mock.calls[1][0].where.status).toEqual({
      in: ['CONFIRMED', 'PENDING', 'POTENTIAL_DUPLICATE', 'STAGED'],
    });
    expect(prisma.stagedImport.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'READY' }),
      })
    );
  });

  // ─── Batch transaction creation ─────────────────────────────────────────

  it('creates transactions in batches and marks rows as SKIPPED', async () => {
    const rows = [
      makeRow({ id: 'row-1', rowNumber: 1 }),
      makeRow({ id: 'row-2', rowNumber: 2, description: 'Another purchase', debit: '25.00' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(2);  // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)   // first batch
      .mockResolvedValueOnce([]);    // second batch (exit loop)
    prisma.transaction.findMany.mockResolvedValueOnce([]);   // pre-existing externalIds check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 2 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    expect(result.transactionCount).toBe(2);
    expect(result.remaining).toBe(0);

    // Verify createMany was called with transaction data
    expect(prisma.transaction.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.arrayContaining([
          expect.objectContaining({
            description: 'Test purchase',
            tenantId: 'tenant-1',
            source: 'CSV',
          }),
        ]),
        skipDuplicates: true,
      })
    );

    // Verify rows marked as SKIPPED
    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-1', 'row-2'] } },
      data: { status: 'SKIPPED', errorMessage: null },
    });

    // Verify TRANSACTIONS_IMPORTED event enqueued
    expect(enqueueEvent).toHaveBeenCalledWith(
      'TRANSACTIONS_IMPORTED',
      expect.objectContaining({
        tenantId: 'tenant-1',
        source: 'SMART_IMPORT',
      })
    );
  });

  // ─── Enrichment skip ────────────────────────────────────────────────────

  it('skips rows requiring enrichment without ticker', async () => {
    const rows = [
      makeRow({ id: 'row-1', requiresEnrichment: true, ticker: null, assetQuantity: null, assetPrice: null }),
      makeRow({ id: 'row-2', requiresEnrichment: false, description: 'Normal purchase' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(2);  // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);   // pre-existing check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    // Only 1 transaction created (enrichment row skipped)
    expect(result.transactionCount).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Holding back row row-1')
    );
  });

  it('commits a ticker-less fund row with quantity + price but still skips a ticker-less stock row', async () => {
    getCategoriesForTenant.mockResolvedValue([
      { id: 20, name: 'Funds', type: 'Investments', processingHint: 'API_FUND', defaultCategoryCode: 'INVESTMENT_FUNDS' },
      { id: 21, name: 'Stocks', type: 'Investments', processingHint: 'API_STOCK' },
    ]);
    const rows = [
      makeRow({ id: 'fund', suggestedCategoryId: 20, requiresEnrichment: true, ticker: null, assetQuantity: '10', assetPrice: '1000', description: 'CDB PLUS FIRF' }),
      makeRow({ id: 'stock', suggestedCategoryId: 21, requiresEnrichment: true, ticker: null, assetQuantity: '10', assetPrice: '50', description: 'Some stock' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({ id: 'si-1', tenantId: 'tenant-1', status: 'COMMITTING' });
    prisma.stagedImportRow.count.mockResolvedValueOnce(2);
    prisma.stagedImportRow.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);

    const result = await processCommitJob(makeJob());

    expect(result.transactionCount).toBe(1);
    const created = prisma.transaction.createMany.mock.calls[0][0].data;
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ categoryId: 20, assetQuantity: 10, assetPrice: 1000 });
    expect(created[0]).not.toHaveProperty('ticker');
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Holding back row stock'));
    // The fund needs no ticker; the stock does.
    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['stock'] } },
      data: { status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_TICKER' },
    });
  });

  // ─── Missing accountId skip (regression: PrismaClientValidationError) ───

  it('skips rows with a null accountId instead of failing the whole batch', async () => {
    // Transaction.accountId is non-nullable. Native-adapter CSV rows resolve
    // accountId per-row and can end up CONFIRMED with no match. Passing a null
    // accountId through to createMany() used to throw PrismaClientValidationError
    // for the entire batch (Sentry: commitWorker.js:194).
    const rows = [
      makeRow({ id: 'row-1', accountId: null, description: 'Unresolved account row' }),
      makeRow({ id: 'row-2', accountId: 1, description: 'Normal purchase' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(2);  // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);   // pre-existing check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    // Only the row with a valid accountId is created; the other is skipped.
    expect(result.transactionCount).toBe(1);
    expect(prisma.transaction.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.not.arrayContaining([expect.objectContaining({ accountId: null })]),
      })
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Holding back row row-1')
    );

    // The skipped row returns to STAGED for the user to fix, rather than
    // crashing the job and blocking every other row in the batch.
    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-1'] } },
      data: { status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_ACCOUNT' },
    });
  });

  // ─── Feedback for LLM/USER_OVERRIDE ─────────────────────────────────────

  it('calls recordFeedback for LLM and USER_OVERRIDE rows only', async () => {
    const rows = [
      makeRow({ id: 'row-1', classificationSource: 'EXACT_MATCH', description: 'exact', debit: '10.00' }),
      makeRow({ id: 'row-2', classificationSource: 'LLM', description: 'llm-classified', debit: '20.00' }),
      makeRow({ id: 'row-3', classificationSource: 'USER_OVERRIDE', description: 'user-override', debit: '30.00' }),
      makeRow({ id: 'row-4', classificationSource: 'VECTOR_MATCH', description: 'vector', debit: '40.00' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(4);  // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);  // pre-existing externalIds check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 4 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    await processCommitJob(job);

    // recordFeedback should be called for LLM and USER_OVERRIDE rows only (2 of 4).
    // EXACT_MATCH and VECTOR_MATCH rows skip the embedding feedback step because
    // they're already indexed.
    expect(categorizationService.recordFeedback).toHaveBeenCalledTimes(2);
    expect(categorizationService.recordFeedback).toHaveBeenCalledWith('llm-classified', 10, 'tenant-1');
    expect(categorizationService.recordFeedback).toHaveBeenCalledWith('user-override', 10, 'tenant-1');
  });

  // ─── Final status ───────────────────────────────────────────────────────

  it('sets final status to COMMITTED when remaining = 0', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(1);   // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce([makeRow()])
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);    // pre-existing check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    expect(result.remaining).toBe(0);

    // Find the final update call (the one setting status to COMMITTED)
    const finalCall = prisma.stagedImport.update.mock.calls.find(
      (c) => c[0].data.status === 'COMMITTED'
    );
    expect(finalCall).toBeDefined();
    expect(finalCall[0].data.progress).toBe(100);
    expect(finalCall[0].data.errorDetails).toEqual({
      commitResult: { transactionCount: 1, updateCount: 0, remaining: 0, heldBack: { total: 0, byReason: {} } },
    });
  });

  it('sets final status to READY when remaining > 0', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(1);   // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce([makeRow()])
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);    // pre-existing check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(3);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    expect(result.remaining).toBe(3);

    const finalCall = prisma.stagedImport.update.mock.calls.find(
      (c) => c[0].data.status === 'READY'
    );
    expect(finalCall).toBeDefined();
  });

  // ─── Error handling ─────────────────────────────────────────────────────

  it('sets status to ERROR on exception', async () => {
    prisma.stagedImport.findFirst.mockRejectedValueOnce(new Error('DB connection lost'));

    const job = makeJob();
    await expect(processCommitJob(job)).rejects.toThrow('DB connection lost');

    expect(prisma.stagedImport.update).toHaveBeenCalledWith({
      where: { id: 'si-1' },
      data: {
        status: 'ERROR',
        progress: 0,
        errorDetails: { code: 'Error' },
      },
    });
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  it('does not overwrite status or page Sentry on a non-final retry attempt', async () => {
    prisma.stagedImport.findFirst.mockRejectedValueOnce(new Error('Prisma Accelerate cold start'));

    // attemptsMade: 0 with attempts: 2 → this is the first of two allowed
    // attempts, so BullMQ will retry. The StagedImport must stay COMMITTING
    // so the retry's own guard check passes instead of failing with a
    // misleading "status is ERROR, expected COMMITTING" error.
    const job = makeJob();
    job.opts = { attempts: 2 };
    job.attemptsMade = 0;

    await expect(processCommitJob(job)).rejects.toThrow('Prisma Accelerate cold start');

    expect(prisma.stagedImport.update).not.toHaveBeenCalled();
    expect(Sentry.captureException).not.toHaveBeenCalled();
  });

  it('sets status to ERROR and pages Sentry once retries are exhausted', async () => {
    prisma.stagedImport.findFirst.mockRejectedValueOnce(new Error('Prisma Accelerate cold start'));

    const job = makeJob();
    job.opts = { attempts: 2 };
    job.attemptsMade = 1; // second (final) attempt

    await expect(processCommitJob(job)).rejects.toThrow('Prisma Accelerate cold start');

    expect(prisma.stagedImport.update).toHaveBeenCalledWith({
      where: { id: 'si-1' },
      data: {
        status: 'ERROR',
        progress: 0,
        errorDetails: { code: 'Error' },
      },
    });
    expect(Sentry.captureException).toHaveBeenCalled();
  });

  // ─── Tag linking ────────────────────────────────────────────────────────

  it('links tags to created transactions', async () => {
    const rows = [
      makeRow({ id: 'row-1', tags: ['Business', 'Travel'] }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(1);   // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany
      .mockResolvedValueOnce([])   // pre-existing externalIds check
      .mockResolvedValueOnce([     // tag-linking: find created transactions by externalId
        { id: 999, externalId: 'hash-Test purchase-50.00-1' },
      ]);
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    resolveTagsByName.mockResolvedValueOnce([
      { id: 101, name: 'Business' },
      { id: 102, name: 'Travel' },
    ]);
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    await processCommitJob(job);

    // Verify resolveTagsByName was called
    expect(resolveTagsByName).toHaveBeenCalledWith(
      ['Business', 'Travel'],
      'tenant-1',
      'user-1'
    );

    // Verify tag links created
    expect(prisma.transactionTag.createMany).toHaveBeenCalledWith({
      data: expect.arrayContaining([
        { transactionId: 999, tagId: 101 },
        { transactionId: 999, tagId: 102 },
      ]),
      skipDuplicates: true,
    });
  });

  // ─── Occurrence counter for identical transactions ──────────────────

  it('commits all confirmed rows with same hash by appending occurrence counters to externalId', async () => {
    // Simulate 3 identical "$1 Commission" rows on the same day — all CONFIRMED.
    // computeTransactionHash returns the same base hash for all 3.
    computeTransactionHash.mockReturnValue('commission-hash');

    const rows = [
      makeRow({ id: 'row-1', rowNumber: 1, description: 'Commission', debit: '1.00' }),
      makeRow({ id: 'row-2', rowNumber: 2, description: 'Commission', debit: '1.00' }),
      makeRow({ id: 'row-3', rowNumber: 3, description: 'Commission', debit: '1.00' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(3);   // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);    // pre-existing check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 3 }); // all 3 created!
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    // All 3 transactions created
    expect(result.transactionCount).toBe(3);

    // Verify createMany was called with 3 unique externalIds
    const createCall = prisma.transaction.createMany.mock.calls[0][0];
    const externalIds = createCall.data.map((d) => d.externalId);
    expect(externalIds).toEqual([
      'commission-hash',     // 1st occurrence: base hash
      'commission-hash:2',   // 2nd occurrence
      'commission-hash:3',   // 3rd occurrence
    ]);

    // All rows committed → SKIPPED
    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-1', 'row-2', 'row-3'] } },
      data: { status: 'SKIPPED', errorMessage: null },
    });
  });

  it('detects pre-existing occurrence-suffixed externalIds on re-import', async () => {
    // Re-importing a CSV with 2 identical commissions that already exist in the DB.
    computeTransactionHash.mockReturnValue('commission-hash');

    const rows = [
      makeRow({ id: 'row-1', rowNumber: 1, description: 'Commission', debit: '1.00' }),
      makeRow({ id: 'row-2', rowNumber: 2, description: 'Commission', debit: '1.00' }),
    ];

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(2);   // totalConfirmed
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce(rows)
      .mockResolvedValueOnce([]);
    // Both externalIds already exist in DB from a previous import
    prisma.transaction.findMany.mockResolvedValueOnce([
      { externalId: 'commission-hash' },
      { externalId: 'commission-hash:2' },
    ]);
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 0 }); // none created
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    const result = await processCommitJob(job);

    expect(result.transactionCount).toBe(0);

    // Both rows flagged as POTENTIAL_DUPLICATE
    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['row-1', 'row-2'] } },
      data: { status: 'POTENTIAL_DUPLICATE', errorMessage: 'HELD_BACK:DUPLICATE' },
    });
  });

  it('excludes POTENTIAL_DUPLICATE rows from commit — only CONFIRMED rows are promoted', async () => {
    // Data-integrity guard: POTENTIAL_DUPLICATE rows must stay in the staged table
    // until the user explicitly overrides them to CONFIRMED via the Review UI.
    // The DB only sees the CONFIRMED row; the POTENTIAL_DUPLICATE one is ignored.
    const confirmedRow = makeRow({
      id: 'row-2', status: 'CONFIRMED', description: 'Groceries', debit: '50.00',
    });

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1',
      tenantId: 'tenant-1',
      status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(1);   // totalConfirmed: only the CONFIRMED row
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce([confirmedRow])
      .mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce([]);   // pre-existing check
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 1 });
    // POTENTIAL_DUPLICATE row still counted in remaining → status stays READY
    prisma.stagedImportRow.count.mockResolvedValueOnce(1);

    const job = makeJob();
    const result = await processCommitJob(job);

    // Exactly 1 transaction created (the CONFIRMED one).
    expect(result.transactionCount).toBe(1);
    expect(result.remaining).toBe(1);

    // Verify the commit-scope filter is `status === 'CONFIRMED'` exactly —
    // not `{ in: ['CONFIRMED', 'POTENTIAL_DUPLICATE'] }`. A regression here
    // would re-introduce the silent re-import duplicate bug.
    const countCall = prisma.stagedImportRow.count.mock.calls[0][0];
    expect(countCall.where.status).toBe('CONFIRMED');

    // Because a POTENTIAL_DUPLICATE row remains, the import stays READY
    // (partial commit), not COMMITTED.
    expect(prisma.stagedImport.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'READY' }),
      })
    );
  });

  // ─── DescriptionMapping write-through ──────────────────────────────────

  it('calls addDescriptionEntry for ALL committed rows regardless of classificationSource', async () => {
    const exactRow = makeRow({ id: 'row-exact', classificationSource: 'EXACT_MATCH', description: 'Coffee Shop', suggestedCategoryId: 10 });
    const vectorRow = makeRow({ id: 'row-vector', classificationSource: 'VECTOR_MATCH', description: 'AMZN Purchase', suggestedCategoryId: 20 });
    const llmRow = makeRow({ id: 'row-llm', classificationSource: 'LLM', description: 'New Merchant', suggestedCategoryId: 30 });

    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1', tenantId: 'tenant-1', status: 'COMMITTING',
    });
    prisma.stagedImportRow.findMany
      .mockResolvedValueOnce([exactRow, vectorRow, llmRow])
      .mockResolvedValueOnce([]);
    prisma.stagedImportRow.count
      .mockResolvedValueOnce(3)  // totalConfirmed
      .mockResolvedValueOnce(0); // remainingCount
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 3 });
    prisma.transaction.findMany.mockResolvedValueOnce([
      { id: 1, externalId: `hash-Coffee Shop-50-1` },
      { id: 2, externalId: `hash-AMZN Purchase-50-1` },
      { id: 3, externalId: `hash-New Merchant-50-1` },
    ]);

    const job = makeJob();
    await processCommitJob(job);

    // addDescriptionEntry should be called for ALL 3 rows (not just LLM/USER_OVERRIDE)
    expect(addDescriptionEntry).toHaveBeenCalledTimes(3);
    expect(addDescriptionEntry).toHaveBeenCalledWith('Coffee Shop', 10, 'tenant-1');
    expect(addDescriptionEntry).toHaveBeenCalledWith('AMZN Purchase', 20, 'tenant-1');
    expect(addDescriptionEntry).toHaveBeenCalledWith('New Merchant', 30, 'tenant-1');
  });

  // ─── Duplicate rows are NEVER committed implicitly ──────────────────────
  // Data-integrity guard: duplicate-flagged rows must stay out of the
  // Transaction table until the user explicitly overrides them to CONFIRMED
  // via the Review UI. The query must filter on status === 'CONFIRMED'
  // exclusively — regressions here re-introduce the silent re-import bug.

  it('only fetches CONFIRMED rows — POTENTIAL_DUPLICATE and DUPLICATE are filtered out', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1', tenantId: 'tenant-1', status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // totalConfirmed
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);   // remainingCount

    const job = makeJob();
    await processCommitJob(job);

    const countCalls = prisma.stagedImportRow.count.mock.calls;
    const commitCountCall = countCalls.find(
      ([args]) => args?.where?.stagedImportId === 'si-1' && args?.where?.status === 'CONFIRMED'
    );
    expect(commitCountCall).toBeDefined();

    // The commit-scope filter must be the bare string 'CONFIRMED' — never an
    // `{ in: [...] }` array. Any array-style status filter indicates the
    // regression that silently committed duplicate rows.
    const arrayStatusCalls = countCalls.filter(
      ([args]) => typeof args?.where?.status === 'object' && Array.isArray(args.where.status.in)
    );
    for (const [args] of arrayStatusCalls) {
      // The remaining-count queries use `{ in: [...] }` and DO include PENDING
      // (remaining rows keep the import in READY until the user resolves them).
      // If a call has an array filter WITHOUT PENDING, it's the commit-scope
      // query and it must not contain duplicate statuses.
      const statuses = args.where.status.in;
      const isRemainingScope = statuses.includes('PENDING');
      if (!isRemainingScope) {
        expect(statuses).not.toContain('POTENTIAL_DUPLICATE');
        expect(statuses).not.toContain('DUPLICATE');
      }
    }
  });

  it('passes through partial-commit rowIds while still filtering to CONFIRMED only', async () => {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({
      id: 'si-1', tenantId: 'tenant-1', status: 'COMMITTING',
    });
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);

    const job = makeJob({ rowIds: ['row-7', 'row-8'] });
    await processCommitJob(job);

    const commitCountCall = prisma.stagedImportRow.count.mock.calls.find(
      ([args]) =>
        args?.where?.stagedImportId === 'si-1' &&
        args?.where?.status === 'CONFIRMED' &&
        args?.where?.id?.in
    );
    expect(commitCountCall).toBeDefined();
    expect(commitCountCall[0].where.id.in).toEqual(['row-7', 'row-8']);
  });
  // ─── Hold-back reasons (#142) ───────────────────────────────────────────

  function setupBatch(rows, { preExisting = [], created, remaining = 0 } = {}) {
    prisma.stagedImport.findFirst.mockResolvedValueOnce({ id: 'si-1', tenantId: 'tenant-1', status: 'COMMITTING' });
    prisma.stagedImportRow.count.mockResolvedValueOnce(rows.length);
    prisma.stagedImportRow.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    prisma.transaction.findMany.mockResolvedValueOnce(preExisting.map((externalId) => ({ externalId })));
    prisma.transaction.createMany.mockResolvedValueOnce({ count: created ?? 0 });
    prisma.stagedImportRow.count.mockResolvedValueOnce(remaining);
  }

  function finalCommitResult() {
    const call = prisma.stagedImport.update.mock.calls.find((c) => c[0].data.errorDetails);
    return call[0].data.errorDetails.commitResult;
  }

  const STOCKS = { id: 21, name: 'Stocks', type: 'Investments', processingHint: 'API_STOCK' };

  it('names every missing investment field on a held-back row', async () => {
    getCategoriesForTenant.mockResolvedValue([STOCKS]);
    setupBatch([
      makeRow({ id: 'qp', suggestedCategoryId: 21, requiresEnrichment: true, ticker: 'AAPL', assetQuantity: null, assetPrice: null }),
    ], { remaining: 1 });

    const result = await processCommitJob(makeJob());

    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['qp'] } },
      data: { status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_QUANTITY,MISSING_PRICE' },
    });
    expect(result.heldBack).toEqual({ total: 1, byReason: { MISSING_QUANTITY: 1, MISSING_PRICE: 1 } });
  });

  it('combines missing enrichment and a missing account on one row', async () => {
    getCategoriesForTenant.mockResolvedValue([STOCKS]);
    setupBatch([
      makeRow({ id: 'both', suggestedCategoryId: 21, requiresEnrichment: true, ticker: null, assetQuantity: '1', assetPrice: '10', accountId: null }),
    ], { remaining: 1 });

    await processCommitJob(makeJob());

    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['both'] } },
      data: { status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_TICKER,MISSING_ACCOUNT' },
    });
  });

  it('keeps the strict ticker + quantity + price check for an unknown category', async () => {
    setupBatch([
      makeRow({ id: 'u', suggestedCategoryId: 999, requiresEnrichment: true, ticker: null, assetQuantity: null, assetPrice: '5' }),
    ], { remaining: 1 });

    await processCommitJob(makeJob());

    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['u'] } },
      data: { status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_TICKER,MISSING_QUANTITY' },
    });
  });

  it('mixed batch: counts held-back rows by reason in commitResult', async () => {
    getCategoriesForTenant.mockResolvedValue([STOCKS]);
    const rows = [];
    for (let i = 0; i < 18; i++) {
      rows.push(makeRow({ id: `price-${i}`, rowNumber: rows.length + 1, suggestedCategoryId: 21, requiresEnrichment: true, ticker: 'VWCE', assetQuantity: '1', assetPrice: null, description: `buy ${i}` }));
    }
    for (let i = 0; i < 4; i++) {
      rows.push(makeRow({ id: `acct-${i}`, rowNumber: rows.length + 1, accountId: null, description: `no account ${i}` }));
    }
    for (let i = 0; i < 3; i++) {
      rows.push(makeRow({ id: `dup-${i}`, rowNumber: rows.length + 1, description: `dup ${i}` }));
    }
    rows.push(makeRow({ id: 'good-1', rowNumber: rows.length + 1, description: 'good 1' }));
    rows.push(makeRow({ id: 'good-2', rowNumber: rows.length + 1, description: 'good 2' }));

    setupBatch(rows, {
      preExisting: ['hash-dup 0-50.00-1', 'hash-dup 1-50.00-1', 'hash-dup 2-50.00-1'],
      created: 2,
      remaining: 25,
    });

    const result = await processCommitJob(makeJob());

    const expected = { total: 25, byReason: { MISSING_PRICE: 18, MISSING_ACCOUNT: 4, DUPLICATE: 3 } };
    expect(result.heldBack).toEqual(expected);
    expect(finalCommitResult()).toEqual({ transactionCount: 2, updateCount: 0, remaining: 25, heldBack: expected });

    const writes = prisma.stagedImportRow.updateMany.mock.calls.map((c) => c[0]);
    expect(writes).toContainEqual({ where: { id: { in: ['good-1', 'good-2'] } }, data: { status: 'SKIPPED', errorMessage: null } });
    expect(writes).toContainEqual({
      where: { id: { in: ['dup-0', 'dup-1', 'dup-2'] } },
      data: { status: 'POTENTIAL_DUPLICATE', errorMessage: 'HELD_BACK:DUPLICATE' },
    });
    expect(writes).toContainEqual({
      where: { id: { in: ['acct-0', 'acct-1', 'acct-2', 'acct-3'] } },
      data: { status: 'STAGED', errorMessage: 'HELD_BACK:MISSING_ACCOUNT' },
    });
    const priceWrite = writes.find((w) => w.data.errorMessage === 'HELD_BACK:MISSING_PRICE');
    expect(priceWrite.where.id.in).toHaveLength(18);
    expect(priceWrite.data.status).toBe('STAGED');
  });

  it('clears an earlier hold-back reason when the row now commits', async () => {
    getCategoriesForTenant.mockResolvedValue([STOCKS]);
    setupBatch([
      makeRow({ id: 'fixed', suggestedCategoryId: 21, requiresEnrichment: true, ticker: 'AAPL', assetQuantity: '2', assetPrice: '180', errorMessage: 'HELD_BACK:MISSING_PRICE' }),
    ], { created: 1 });

    const result = await processCommitJob(makeJob());

    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['fixed'] } },
      data: { status: 'SKIPPED', errorMessage: null },
    });
    expect(result.heldBack).toEqual({ total: 0, byReason: {} });
  });

  it('records UPDATE_FAILED on a failed update row and counts a deleted target too', async () => {
    const rows = [
      makeRow({ id: 'upd-fail', updateTargetId: 501 }),
      makeRow({ id: 'upd-gone', updateTargetId: 502 }),
      makeRow({ id: 'upd-ok', updateTargetId: 503 }),
    ];
    prisma.stagedImport.findFirst.mockResolvedValueOnce({ id: 'si-1', tenantId: 'tenant-1', status: 'COMMITTING' });
    prisma.stagedImportRow.count.mockResolvedValueOnce(3);
    prisma.stagedImportRow.findMany.mockResolvedValueOnce(rows).mockResolvedValueOnce([]);
    prisma.transaction.createMany.mockResolvedValueOnce({ count: 0 });
    prisma.transaction.findFirst
      .mockResolvedValueOnce({ id: 501, currency: 'USD' })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 503, currency: 'USD' });
    prisma.transaction.update
      .mockRejectedValueOnce(new Error('deadlock detected'))
      .mockResolvedValueOnce({});
    prisma.stagedImportRow.update.mockResolvedValue({});
    prisma.stagedImportRow.count.mockResolvedValueOnce(0);

    const result = await processCommitJob(makeJob());

    expect(prisma.stagedImportRow.update).toHaveBeenCalledWith({
      where: { id: 'upd-fail' },
      data: { status: 'ERROR', errorMessage: 'HELD_BACK:UPDATE_FAILED' },
    });
    expect(prisma.stagedImportRow.update).toHaveBeenCalledWith({
      where: { id: 'upd-gone' },
      data: { status: 'ERROR', errorMessage: 'Transaction was deleted before commit' },
    });
    expect(prisma.stagedImportRow.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['upd-ok'] } },
      data: { status: 'SKIPPED', errorMessage: null },
    });
    expect(result.updateCount).toBe(1);
    expect(result.heldBack).toEqual({ total: 2, byReason: { UPDATE_FAILED: 2 } });
  });

  it('logs one structured smart_import_commit_result line per commit', async () => {
    setupBatch([makeRow({ id: 'a', accountId: null })], { remaining: 1 });

    await processCommitJob(makeJob());

    expect(logger.info).toHaveBeenCalledWith('smart_import_commit_result', expect.objectContaining({
      stagedImportId: 'si-1',
      transactionCount: 0,
      heldBackTotal: 1,
      byReason: { MISSING_ACCOUNT: 1 },
    }));
  });
});
