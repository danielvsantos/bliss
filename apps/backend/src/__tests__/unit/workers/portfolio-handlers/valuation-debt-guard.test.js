/** Safety net (#191): the valuation engine must leave debts alone. */
jest.mock('../../../../utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../../../../../prisma/prisma.js', () => ({
  portfolioItem: { update: jest.fn() },
  portfolioHolding: { deleteMany: jest.fn(), createMany: jest.fn() },
  portfolioValueHistory: { deleteMany: jest.fn(), createMany: jest.fn() },
}));
jest.mock('../../../../services/currencyService', () => ({ getOrCreateCurrencyRate: jest.fn(), getRatesForDateRange: jest.fn() }));

const prisma = require('../../../../../prisma/prisma.js');
const logger = require('../../../../utils/logger');
const generatePortfolioValuation = require('../../../../workers/portfolio-handlers/valuation');

it.each(['SIMPLE_LIABILITY', 'AMORTIZING_LOAN'])('writes nothing for a misrouted %s item and logs an error', async (processingHint) => {
  jest.clearAllMocks();
  const assets = [{ id: 9, symbol: 'Loan', currency: 'USD', category: { type: 'Debt', processingHint } }];
  await expect(generatePortfolioValuation({ data: { tenantId: 't1', assets } })).resolves.toEqual({ success: true, snapshotsCreated: 0 });

  expect(prisma.portfolioValueHistory.deleteMany).not.toHaveBeenCalled();
  expect(prisma.portfolioHolding.deleteMany).not.toHaveBeenCalled();
  expect(prisma.portfolioItem.update).not.toHaveBeenCalled();
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('debt item(s)'), { tenantId: 't1', assetIds: [9] });
});
