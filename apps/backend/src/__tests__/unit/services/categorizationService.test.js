// Mock all external dependencies before requiring the module under test
jest.mock('../../../utils/descriptionCache', () => ({
  lookupDescription: jest.fn(),
  addDescriptionEntry: jest.fn(),
}));

jest.mock('../../../utils/categoryCache', () => ({
  getCategoriesForTenant: jest.fn(),
}));

jest.mock('../../../services/llm', () => ({
  generateEmbedding: jest.fn(),
  classifyTransaction: jest.fn(),
  isRateLimitError: jest.fn(() => false),
}));

jest.mock('../../../../prisma/prisma', () => ({
  $queryRaw: jest.fn(),
  $executeRaw: jest.fn(),
}));

jest.mock('../../../utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const { lookupDescription, addDescriptionEntry } = require('../../../utils/descriptionCache');
const { getCategoriesForTenant } = require('../../../utils/categoryCache');
const geminiService = require('../../../services/llm');
const prisma = require('../../../../prisma/prisma');
const logger = require('../../../utils/logger');
const { isSafeError } = require('@bliss/shared/log-safety');

const { classify, recordFeedback } = require('../../../services/categorizationService');

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const MOCK_EMBEDDING = new Array(768).fill(0.1);
const MOCK_CATEGORIES = [
  { id: 1, name: 'Food & Dining', type: 'EXPENSE' },
  { id: 2, name: 'Transport', type: 'EXPENSE' },
];

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('categorizationService', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    // Default: no exact match, no vector match, LLM succeeds
    lookupDescription.mockResolvedValue(null);
    geminiService.generateEmbedding.mockResolvedValue(MOCK_EMBEDDING);
    prisma.$queryRaw.mockResolvedValue([]);
    getCategoriesForTenant.mockResolvedValue(MOCK_CATEGORIES);
    geminiService.classifyTransaction.mockResolvedValue({
      categoryId: 1,
      confidence: 0.88,
      reasoning: 'Looks like food',
    });
  });

  describe('classify() — Tier 1: EXACT_MATCH', () => {
    it('returns EXACT_MATCH result when the description cache has a hit', async () => {
      lookupDescription.mockResolvedValue(5);
      const result = await classify('Starbucks', null, 'tenant1');
      expect(result.categoryId).toBe(5);
      expect(result.source).toBe('EXACT_MATCH');
      expect(result.confidence).toBe(1);
    });

    it('does not call Gemini when an exact match is found', async () => {
      lookupDescription.mockResolvedValue(5);
      await classify('Starbucks', null, 'tenant1');
      expect(geminiService.generateEmbedding).not.toHaveBeenCalled();
      expect(geminiService.classifyTransaction).not.toHaveBeenCalled();
    });
  });

  describe('classify() — Tier 2: VECTOR_MATCH', () => {
    it('returns VECTOR_MATCH when similarity is at or above the threshold', async () => {
      prisma.$queryRaw.mockResolvedValue([{ categoryId: 3, similarity: 0.85 }]);
      const result = await classify('Coffee Shop', null, 'tenant1', 0.70);
      expect(result.categoryId).toBe(3);
      expect(result.source).toBe('VECTOR_MATCH');
      expect(result.confidence).toBeCloseTo(0.85);
    });

    it('falls through to LLM when vector similarity is below the threshold', async () => {
      prisma.$queryRaw.mockResolvedValue([{ categoryId: 3, similarity: 0.50 }]);
      const result = await classify('Coffee Shop', null, 'tenant1', 0.70);
      expect(result.source).toBe('LLM');
    });
  });

  describe('classify() — Tier 3: LLM', () => {
    it('returns LLM result when both cache and vector tiers miss', async () => {
      const result = await classify('Brand New Store', 'New Merchant', 'tenant1');
      expect(result.categoryId).toBe(1);
      expect(result.source).toBe('LLM');
      expect(result.reasoning).toBe('Looks like food');
    });

    it('throws when description or tenantId is missing', async () => {
      await expect(classify('', null, 'tenant1')).rejects.toThrow();
      await expect(classify('Starbucks', null, '')).rejects.toThrow();
    });

    it('throws an error that names the kind of failure and never the description (#184)', async () => {
      geminiService.classifyTransaction.mockRejectedValue(new Error('LLM down for "Weird Store"'));
      const error = await classify('Weird Store', null, 'tenant1').catch((e) => e);
      expect(error.message).toBe('Classification failed: the AI provider returned an error');
      expect(isSafeError(error)).toBe(true);
      expect(JSON.stringify([logger.info.mock.calls, logger.warn.mock.calls, logger.error.mock.calls])).not.toContain('Weird Store');
    });

    it('says "timed out" for a timeout, which the review drawer looks for', async () => {
      geminiService.classifyTransaction.mockRejectedValue(new Error('Gemini classification timed out after 20000ms'));
      await expect(classify('Weird Store', null, 'tenant1')).rejects.toThrow('timed out');
    });

    // plaidProcessorWorker runs the provider's own detector on the error that
    // classify() throws: a recognised error must stay recognised, or the row is
    // marked FAILED instead of waiting for the next run.
    it.each([
      ['gemini', new Error('[429 Too Many Requests] for "Weird Store"')],
      ['gemini', new Error('You exceeded your current quota')],
      ['gemini', new Error('Resource has been exhausted')],
      ['gemini', new Error('Rate limit reached')],
      ['openai', Object.assign(new Error('slow down'), { status: 429 })],
      ['openai', Object.assign(new Error('x'), { code: 'rate_limit_exceeded' })],
      ['openai', Object.assign(new Error('x'), { code: 'insufficient_quota' })],
      ['openai', new Error('quota')],
      ['anthropic', Object.assign(new Error('x'), { name: 'RateLimitError' })],
      ['anthropic', Object.assign(new Error('x'), { error: { type: 'overloaded_error' } })],
      ['anthropic', Object.assign(new Error('x'), { type: 'rate_limit_error' })],
      ['anthropic', new Error('Overloaded')],
    ])('%s: a recognised rate limit is still recognised after it is replaced (%s)', async (provider, original) => {
      const { isRateLimitError } = require(`../../../services/llm/${provider}Adapter`);
      expect(isRateLimitError(original)).toBe(true);
      geminiService.isRateLimitError.mockImplementation(isRateLimitError);
      geminiService.classifyTransaction.mockRejectedValue(original);
      const thrown = await classify('Weird Store', null, 'tenant1').catch((e) => e);
      geminiService.isRateLimitError.mockImplementation(() => false);
      expect(isRateLimitError(thrown)).toBe(true);
      expect(thrown.message).toContain('rate limit'); // the review drawer's text
    });

    it('says "rate limit" whenever the provider detector recognises one, whatever the wording', async () => {
      geminiService.isRateLimitError.mockReturnValueOnce(true);
      geminiService.classifyTransaction.mockRejectedValue(new Error('model is overloaded'));
      await expect(classify('Weird Store', null, 'tenant1')).rejects.toThrow('rate limit');
    });

    it('returns source=LLM_UNKNOWN with categoryId=null when the LLM invokes the FALLBACK', async () => {
      // Phase 2: the LLM can decline genuinely ambiguous transactions via a
      // null categoryId. The service surfaces this distinct from a normal LLM
      // result so workers can route it to manual review without inferring
      // intent from a low confidence score.
      geminiService.classifyTransaction.mockResolvedValueOnce({
        categoryId: null,
        confidence: 0,
        reasoning: 'Too ambiguous to classify',
      });

      const result = await classify('ADJUSTMENT 0021', null, 'tenant1');

      expect(result).toEqual({
        categoryId: null,
        confidence: 0,
        source: 'LLM_UNKNOWN',
        reasoning: 'Too ambiguous to classify',
      });
    });

    it('forwards options.amount + options.currency to the LLM adapter', async () => {
      // Phase 2: amount + currency are passed as a disambiguation signal.
      // Workers (plaid + smart-import) read these from the row and pass them
      // through; we verify the service plumbs them through unchanged.
      await classify(
        'Starbucks #1234',
        'Starbucks',
        'tenant1',
        0.7,
        null,
        { amount: 4.85, currency: 'USD' },
      );

      expect(geminiService.classifyTransaction).toHaveBeenCalledWith(
        'Starbucks #1234',
        'Starbucks',
        expect.any(Array),
        null,
        { amount: 4.85, currency: 'USD' },
      );
    });
  });

  describe('recordFeedback()', () => {
    it('calls addDescriptionEntry synchronously with the correct arguments', async () => {
      await recordFeedback('Uber', 7, 'tenant1', 42);
      expect(addDescriptionEntry).toHaveBeenCalledWith('Uber', 7, 'tenant1');
    });

    it('initiates generateEmbedding as a fire-and-forget call', async () => {
      await recordFeedback('Uber', 7, 'tenant1');
      expect(geminiService.generateEmbedding).toHaveBeenCalledWith('Uber');
    });

    it('does not throw when embedding generation fails', async () => {
      geminiService.generateEmbedding.mockRejectedValue(new Error('API error'));
      await expect(recordFeedback('Uber', 7, 'tenant1')).resolves.not.toThrow();
    });

    it('skips cache update and does not throw when required params are missing', async () => {
      await recordFeedback('', 7, 'tenant1');
      expect(addDescriptionEntry).not.toHaveBeenCalled();
    });

    it('threads transactionId into the TransactionEmbedding upsert (FK populated)', async () => {
      // Default category lookup → no defaultCategoryCode (skip GlobalEmbedding branch)
      prisma.findUnique = undefined;
      prisma.category = { findUnique: jest.fn().mockResolvedValue({ defaultCategoryCode: null }) };

      await recordFeedback('Uber', 7, 'tenant1', 12345);
      // Flush the fire-and-forget microtask chain
      await new Promise((resolve) => setImmediate(resolve));

      // Should have used the txId-bearing INSERT path. The query template includes
      // the literal "transactionId" column header on that branch.
      const calls = prisma.$executeRaw.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const sqlTemplate = calls[0][0].join(' ');
      expect(sqlTemplate).toMatch(/"transactionId"/);
      // The transactionId should be one of the interpolated parameters.
      expect(calls[0]).toContain(12345);
    });

    it('uses the no-txId upsert branch when transactionId is omitted', async () => {
      prisma.category = { findUnique: jest.fn().mockResolvedValue({ defaultCategoryCode: null }) };

      await recordFeedback('Uber', 7, 'tenant1');
      await new Promise((resolve) => setImmediate(resolve));

      const calls = prisma.$executeRaw.mock.calls;
      expect(calls.length).toBeGreaterThan(0);
      const sqlTemplate = calls[0][0].join(' ');
      // The no-txId branch's template does NOT mention transactionId at all.
      expect(sqlTemplate).not.toMatch(/"transactionId"/);
    });
  });
});
