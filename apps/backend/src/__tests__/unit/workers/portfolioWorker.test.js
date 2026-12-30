// Mock all dependencies before requiring the worker
jest.mock('../../../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('@sentry/node', () => ({
  captureException: jest.fn(),
  withScope: jest.fn((cb) => cb({ setTag: jest.fn(), setExtra: jest.fn() })),
  init: jest.fn(),
}));

jest.mock('../../../utils/redis', () => ({
  getRedisConnection: jest.fn().mockReturnValue({}),
}));

jest.mock('bullmq', () => ({
  Worker: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    close: jest.fn(),
  })),
}));

jest.mock('../../../queues/portfolioQueue', () => ({
  PORTFOLIO_QUEUE_NAME: 'test-portfolio',
  getPortfolioQueue: jest.fn().mockReturnValue({
    add: jest.fn().mockResolvedValue({ id: 'q-1' }),
  }),
  fullValuationDedupOpts: jest.requireActual('../../../queues/portfolioQueue').fullValuationDedupOpts,
}));

jest.mock('../../../../prisma/prisma', () => ({
  portfolioItem: {
    findMany: jest.fn(),
    findUnique: jest.fn(),
  },
  tenant: {
    findMany: jest.fn(),
  },
}));

jest.mock('../../../workers/portfolio-handlers/process-portfolio-changes', () =>
  jest.fn().mockResolvedValue({ success: true })
);

jest.mock('../../../workers/portfolio-handlers/debt-processor', () => ({
  processDebts: jest.fn().mockResolvedValue({ success: true, processed: 1, failed: 0 }),
}));

jest.mock('../../../utils/singleFlightLock', () => ({
  release: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../../workers/portfolio-handlers/valuation/index.js', () =>
  jest.fn().mockResolvedValue({ success: true, snapshotsCreated: 5 })
);

jest.mock('../../../workers/portfolio-handlers/cash-processor', () => ({
  processCashHoldings: jest.fn().mockResolvedValue({ success: true }),
}));

jest.mock('../../../workers/portfolio-handlers/recalculate-portfolio-item', () =>
  jest.fn().mockResolvedValue({ success: true })
);

const prisma = require('../../../../prisma/prisma');
const logger = require('../../../utils/logger');
const processPortfolioChanges = require('../../../workers/portfolio-handlers/process-portfolio-changes');
const { processCashHoldings } = require('../../../workers/portfolio-handlers/cash-processor');
const generatePortfolioValuation = require('../../../workers/portfolio-handlers/valuation/index.js');
const { processDebts } = require('../../../workers/portfolio-handlers/debt-processor');
const { release } = require('../../../utils/singleFlightLock');
const { getPortfolioQueue } = require('../../../queues/portfolioQueue');

// The processPortfolioJob is not exported, but startPortfolioWorker creates a Worker
// with it as the processor. We need to get at the processor function.
// Since the Worker constructor is mocked, we can grab the processor from the mock call.
const { startPortfolioWorker } = require('../../../workers/portfolioWorker');

// Extract the processPortfolioJob function from the Worker constructor mock
let processPortfolioJob;
let onCompleted;

describe('portfolioWorker — processPortfolioJob', () => {
  beforeAll(() => {
    // Start the worker to trigger the Worker constructor mock, then extract the processor
    startPortfolioWorker();
    const { Worker } = require('bullmq');
    const constructorCall = Worker.mock.calls[0];
    processPortfolioJob = constructorCall[1]; // second arg is the processor function
    onCompleted = Worker.mock.results[0].value.on.mock.calls.find(([event]) => event === 'completed')[1];
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function makeJob(name, data = {}) {
    return { id: `test-job-${name}`, name, data: { tenantId: 'tenant-1', ...data } };
  }

  it('routes process-portfolio-changes jobs to handler', async () => {
    const job = makeJob('process-portfolio-changes', { tenantId: 'tenant-1' });
    await processPortfolioJob(job);

    expect(processPortfolioChanges).toHaveBeenCalledWith(job);
  });

  it('routes process-cash-holdings jobs to cash processor with enriched scope', async () => {
    const job = makeJob('process-cash-holdings', {
      tenantId: 'tenant-1',
      scope: { currency: 'USD' },
      originalScope: { year: 2026, month: 3 },
      portfolioItemIds: [1, 2],
    });
    await processPortfolioJob(job);

    expect(processCashHoldings).toHaveBeenCalledWith(
      'tenant-1',
      expect.objectContaining({
        currency: 'USD',
        originalScope: { year: 2026, month: 3 },
        portfolioItemIds: [1, 2],
      })
    );
  });

  it('routes value-all-assets to valuation handler after fetching assets', async () => {
    const mockAssets = [
      { id: 1, symbol: 'AAPL', category: { type: 'Investments' } },
    ];
    prisma.portfolioItem.findMany.mockResolvedValue(mockAssets);

    const job = makeJob('value-all-assets', { tenantId: 'tenant-1' });
    await processPortfolioJob(job);

    expect(prisma.portfolioItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          tenantId: 'tenant-1',
          category: { type: { in: ['Investments', 'Asset'] } },
        }),
      })
    );
    expect(generatePortfolioValuation).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tenantId: 'tenant-1', assets: mockAssets }),
      })
    );
  });

  it('routes revalue-all-tenants to enqueue per-tenant jobs', async () => {
    prisma.tenant.findMany.mockResolvedValue([
      { id: 'tenant-1' },
      { id: 'tenant-2' },
    ]);

    const mockQueue = { add: jest.fn().mockResolvedValue({ id: 'q-1' }) };
    getPortfolioQueue.mockReturnValue(mockQueue);

    const job = makeJob('revalue-all-tenants', {});
    const result = await processPortfolioJob(job);

    expect(prisma.tenant.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { portfolioItems: { some: {} } },
      })
    );

    // Each tenant gets 3 jobs: value-all-assets, process-simple-liability, process-amortizing-loan
    expect(mockQueue.add).toHaveBeenCalledTimes(6); // 2 tenants * 3 jobs
    expect(result.enqueued).toBe(2);
  });

  it('revalue-all-tenants shares the per-tenant value-all-assets dedup key with the event cascade', async () => {
    prisma.tenant.findMany.mockResolvedValue([{ id: 'tenant-1' }]);
    const mockQueue = { add: jest.fn().mockResolvedValue({ id: 'q-1' }) };
    getPortfolioQueue.mockReturnValue(mockQueue);

    await processPortfolioJob(makeJob('revalue-all-tenants', {}));

    const valuationCall = mockQueue.add.mock.calls.find(([name]) => name === 'value-all-assets');
    expect(valuationCall[2]).toEqual({
      jobId: expect.stringMatching(/^nightly-revalue-tenant-1-\d{4}-\d{2}-\d{2}-valuation$/),
      deduplication: { id: 'value-all-assets:tenant-1' },
    });
  });

  it('labels every nightly revaluation child job as nightly for processing status (#100, AC4)', async () => {
    prisma.tenant.findMany.mockResolvedValue([{ id: 'tenant-1' }]);
    const mockQueue = { add: jest.fn().mockResolvedValue({ id: 'q-1' }) };
    getPortfolioQueue.mockReturnValue(mockQueue);

    await processPortfolioJob(makeJob('revalue-all-tenants', {}));

    expect(mockQueue.add).toHaveBeenCalledTimes(3);
    for (const [, data] of mockQueue.add.mock.calls) {
      // One run id groups the tenant's three nightly jobs into one history row.
      expect(data).toEqual({ tenantId: 'tenant-1', _trigger: 'nightly', _run: expect.stringMatching(/^nightly-revalue-tenant-1-\d{4}-\d{2}-\d{2}$/) });
    }
  });

  it('attaches a progress reporter as an own property that survives the handler spread (#100)', async () => {
    const job = makeJob('process-portfolio-changes', { tenantId: 'tenant-1' });
    await processPortfolioJob(job);

    const handlerJob = processPortfolioChanges.mock.calls[0][0];
    expect(typeof handlerJob.reportProgress).toBe('function');
    expect(typeof { ...handlerJob }.reportProgress).toBe('function');
    expect(() => handlerJob.reportProgress(1, 2)).not.toThrow();
  });

  it('forwards the chain trigger into the cash processor scope (#100)', async () => {
    const job = makeJob('process-cash-holdings', { tenantId: 'tenant-1', scope: { year: 2026 }, _trigger: 'agent' });
    await processPortfolioJob(job);
    expect(processCashHoldings).toHaveBeenCalledWith('tenant-1', expect.objectContaining({ year: 2026, _trigger: 'agent' }));
  });

  it('handles unknown job types gracefully', async () => {
    const job = makeJob('unknown-job-type', { tenantId: 'tenant-1' });
    await processPortfolioJob(job);

    expect(logger.warn).toHaveBeenCalledWith('Unknown portfolio job name: unknown-job-type');
  });

  it('skips value-all-assets when no investment assets exist', async () => {
    prisma.portfolioItem.findMany.mockResolvedValue([]);

    const job = makeJob('value-all-assets', { tenantId: 'tenant-1' });
    const result = await processPortfolioJob(job);

    expect(result).toEqual({ success: true, processed: 0 });
    expect(generatePortfolioValuation).not.toHaveBeenCalled();
  });

  it.each([
    ['process-simple-liability', 'SIMPLE_LIABILITY'],
    ['process-amortizing-loan', 'AMORTIZING_LOAN'],
  ])('routes %s to the debt processor with the tenant\'s %s items', async (name, processingHint) => {
    const mockDebts = [{ id: 1, symbol: 'Loan', category: { processingHint } }];
    prisma.portfolioItem.findMany.mockResolvedValue(mockDebts);

    await processPortfolioJob(makeJob(name));

    expect(prisma.portfolioItem.findMany).toHaveBeenCalledWith({
      where: { tenantId: 'tenant-1', category: { processingHint } },
      include: { category: true },
    });
    expect(processDebts).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ tenantId: 'tenant-1', debts: mockDebts }) })
    );
  });

  it('skips the debt processor when the tenant has no debts', async () => {
    prisma.portfolioItem.findMany.mockResolvedValue([]);
    expect(await processPortfolioJob(makeJob('process-simple-liability'))).toEqual({ success: true, processed: 0 });
    expect(processDebts).not.toHaveBeenCalled();
  });

  // #191: the valuation engine has no price for a debt and used to store 0.
  it.each(['value-portfolio-items', 'recalculate-portfolio-items'])('%s splits debts from other assets', async (name) => {
    const stock = { id: 1, category: { type: 'Investments', processingHint: 'API_STOCK' } };
    const simple = { id: 2, category: { type: 'Debt', processingHint: 'SIMPLE_LIABILITY' } };
    const loan = { id: 3, category: { type: 'Debt', processingHint: 'AMORTIZING_LOAN' } };
    prisma.portfolioItem.findMany.mockResolvedValue([stock, simple, loan]);

    const result = await processPortfolioJob(makeJob(name, { portfolioItemIds: [1, 2, 3] }));

    expect(generatePortfolioValuation).toHaveBeenCalledTimes(1);
    expect(generatePortfolioValuation.mock.calls[0][0].data.assets).toEqual([stock]);
    expect(processDebts).toHaveBeenCalledTimes(1);
    expect(processDebts.mock.calls[0][0].data.debts).toEqual([simple, loan]);
    expect(result).toEqual({ success: true, processed: 3 });
  });

  it('a single-asset rebuild of a debt never reaches valuation and releases its lock, even when the debt fails (AC5)', async () => {
    prisma.portfolioItem.findMany.mockResolvedValue([{ id: 2, category: { type: 'Debt', processingHint: 'SIMPLE_LIABILITY' } }]);
    processDebts.mockResolvedValueOnce({ success: false, processed: 0, failed: 1 });
    const job = makeJob('value-portfolio-items', { portfolioItemIds: [2], _rebuildMeta: { rebuildType: 'single-asset' } });

    const result = await processPortfolioJob(job);
    expect(result.success).toBe(false);
    expect(generatePortfolioValuation).not.toHaveBeenCalled();

    await onCompleted(job, result);
    expect(release).toHaveBeenCalledWith('rebuild-lock:tenant-1:single-asset');
  });

  it('throws errors up for BullMQ retry handling', async () => {
    processPortfolioChanges.mockRejectedValueOnce(new Error('DB failed'));

    const job = makeJob('process-portfolio-changes', { tenantId: 'tenant-1' });
    await expect(processPortfolioJob(job)).rejects.toThrow('DB failed');
  });
});
