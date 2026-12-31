/** Dispatch and schedule of the import-row cleanup (#184, step 4). */
jest.mock('../../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../../../../prisma/prisma', () => ({}));
jest.mock('@bliss/shared/storage', () => ({ createStorageAdapter: jest.fn() }));
jest.mock('../../../utils/redis', () => ({ getRedisConnection: jest.fn(() => ({})) }));
jest.mock('../../../services/categorizationService', () => ({}));
jest.mock('bullmq', () => ({ Worker: jest.fn(() => ({ on: jest.fn(), close: jest.fn() })) }));
const mockQueue = { add: jest.fn(), upsertJobScheduler: jest.fn() };
jest.mock('../../../queues/smartImportQueue', () => ({ SMART_IMPORT_QUEUE_NAME: 'smart-import', getSmartImportQueue: () => mockQueue }));
const mockSweep = jest.fn();
jest.mock('../../../services/stagedImportCleanup', () => ({ sweepFinishedImports: (...a) => mockSweep(...a), finalizeCommit: jest.fn() }));

const { createStorageAdapter } = require('@bliss/shared/storage');
const logger = require('../../../utils/logger');
const { dispatchJob, startSmartImportWorker } = require('../../../workers/smartImportWorker');
const { resolveActivity } = require('../../../config/activityMap');

beforeEach(() => {
  jest.clearAllMocks();
  mockQueue.add.mockResolvedValue({});
  mockQueue.upsertJobScheduler.mockResolvedValue({});
});

it('routes cleanup-staged-rows to the sweep and never to the file import', async () => {
  mockSweep.mockResolvedValue({ tenants: 0, imports: 0, rowsDeleted: 0 });
  await expect(dispatchJob({ id: '1', name: 'cleanup-staged-rows', data: {} })).resolves.toMatchObject({ rowsDeleted: 0 });
  expect(mockSweep).toHaveBeenCalledTimes(1);
  expect(createStorageAdapter).not.toHaveBeenCalled(); // first thing processSmartImportJob does
});

it('schedules a daily run at 02:00 UTC and one at start-up that outlives a slow migration', async () => {
  startSmartImportWorker();
  await new Promise(setImmediate);
  expect(mockQueue.upsertJobScheduler).toHaveBeenCalledWith('cleanup-staged-rows', { pattern: '0 2 * * *', tz: 'UTC' }, expect.objectContaining({ name: 'cleanup-staged-rows' }));
  const [name, , opts] = mockQueue.add.mock.calls[0];
  expect(name).toBe('cleanup-staged-rows');
  expect(opts).toMatchObject({ removeOnComplete: true, removeOnFail: true });
  expect(opts.attempts).toBeGreaterThan(2);
});

it('starts the worker even when scheduling fails', async () => {
  mockQueue.upsertJobScheduler.mockRejectedValue(new Error('Redis down'));
  expect(startSmartImportWorker()).toBeDefined();
  await new Promise(setImmediate);
  expect(logger.error).toHaveBeenCalledWith('Failed to schedule the staged import cleanup', expect.anything());
});

it('is not shown as tenant activity', () => {
  expect(resolveActivity('smart-import', { name: 'cleanup-staged-rows', data: {} })).toBeNull();
});
