/**
 * Unit tests for /api/currency-rates
 *
 * Mocked handler pattern: withAuth, cors, rateLimit, Sentry, and Prisma
 * are all mocked so we test handler logic in isolation.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';

// ---------------------------------------------------------------------------
// Mocks — must come before handler import
// ---------------------------------------------------------------------------

vi.mock('../../../utils/rateLimit.js', () => ({
  rateLimiters: new Proxy({} as Record<string, unknown>, {
    get: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  }),
}));

const mockUser = { id: 1, tenantId: 'test-tenant-123', role: 'admin', email: 'admin@test.com' };
const userOverride: { role?: string } = {};

vi.mock('../../../utils/withAuth.js', () => ({
  withAuth: (handler: any) => {
    return async (req: any, res: any) => {
      req.user = { ...mockUser, ...userOverride };
      return handler(req, res);
    };
  },
}));

vi.mock('../../../utils/cors.js', () => ({
  cors: (_req: unknown, _res: unknown) => false,
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  init: vi.fn(),
}));

const { mockPrisma } = vi.hoisted(() => ({
  mockPrisma: {
    currencyRate: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      upsert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
    },
    tenantCurrency: {
      findFirst: vi.fn(),
      findMany: vi.fn(),
    },
  },
}));

vi.mock('../../../prisma/prisma.js', () => ({
  default: mockPrisma,
}));

import handler from '../../../pages/api/currency-rates.js';

// ---------------------------------------------------------------------------
// req / res factories
// ---------------------------------------------------------------------------

function makeReq(overrides: Partial<NextApiRequest> = {}): NextApiRequest {
  return {
    method: 'GET',
    headers: {},
    cookies: {},
    body: {},
    query: {},
    ...overrides,
  } as unknown as NextApiRequest;
}

function makeRes() {
  const res: any = {};
  res._status = undefined;
  res._body = undefined;
  res.status = vi.fn((code: number) => { res._status = code; return res; });
  res.json = vi.fn((body: unknown) => { res._body = body; return res; });
  res.end = vi.fn(() => res);
  res.setHeader = vi.fn(() => res);
  return res;
}

beforeEach(() => {
  vi.clearAllMocks();
  delete userOverride.role;
});

// ---------------------------------------------------------------------------
// Helper: mock tenant currency validation (both valid)
// ---------------------------------------------------------------------------

function mockValidCurrencies() {
  mockPrisma.tenantCurrency.findFirst
    .mockResolvedValueOnce({ currencyId: 'USD', currency: { id: 'USD', name: 'US Dollar' } })
    .mockResolvedValueOnce({ currencyId: 'EUR', currency: { id: 'EUR', name: 'Euro' } });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('GET /api/currency-rates', () => {
  it('returns rates for tenant', async () => {
    const tenantCurrencies = [{ currencyId: 'USD' }, { currencyId: 'EUR' }];
    mockPrisma.tenantCurrency.findMany.mockResolvedValueOnce(tenantCurrencies);

    const rates = [
      { id: 1, year: 2026, month: 1, day: 15, currencyFrom: 'USD', currencyTo: 'EUR', value: 0.92 },
    ];
    mockPrisma.currencyRate.findMany.mockResolvedValueOnce(rates);

    const req = makeReq({ method: 'GET', query: {} });
    const res = makeRes();

    await handler(req as NextApiRequest, res as unknown as NextApiResponse);

    expect(res._status).toBe(200);
    expect(res._body).toEqual(rates);
  });
});

describe('POST /api/currency-rates', () => {
  it('creates/upserts rate', async () => {
    mockValidCurrencies();

    const newRate = {
      id: 10, year: 2026, month: 3, day: 1,
      currencyFrom: 'USD', currencyTo: 'EUR', value: 0.93, provider: 'manual',
    };
    mockPrisma.currencyRate.upsert.mockResolvedValueOnce(newRate);

    const req = makeReq({
      method: 'POST',
      body: {
        year: 2026, month: 3, day: 1,
        currencyFrom: 'USD', currencyTo: 'EUR', value: 0.93, provider: 'manual',
      },
    });
    const res = makeRes();

    await handler(req as NextApiRequest, res as unknown as NextApiResponse);

    expect(res._status).toBe(201);
    expect(res._body).toEqual(newRate);
  });

  it('returns 400 for same-currency conversion', async () => {
    mockPrisma.tenantCurrency.findFirst
      .mockResolvedValueOnce({ currencyId: 'USD', currency: { id: 'USD' } })
      .mockResolvedValueOnce({ currencyId: 'USD', currency: { id: 'USD' } });

    const req = makeReq({
      method: 'POST',
      body: {
        year: 2026, month: 3, day: 1,
        currencyFrom: 'USD', currencyTo: 'USD', value: 1.0,
      },
    });
    const res = makeRes();

    await handler(req as NextApiRequest, res as unknown as NextApiResponse);

    expect(res._status).toBe(400);
    expect(res._body.error).toBe('Invalid currency pair');
  });
});

describe('DELETE /api/currency-rates', () => {
  it('removes rate', async () => {
    const existing = { id: 5, currencyFrom: 'USD', currencyTo: 'EUR' };
    mockPrisma.currencyRate.findUnique.mockResolvedValueOnce(existing);
    mockValidCurrencies();
    mockPrisma.currencyRate.delete.mockResolvedValueOnce(existing);

    const req = makeReq({ method: 'DELETE', query: { id: '5' } });
    const res = makeRes();

    await handler(req as NextApiRequest, res as unknown as NextApiResponse);

    expect(res._status).toBe(204);
    expect(mockPrisma.currencyRate.delete).toHaveBeenCalledWith({ where: { id: 5 } });
  });
});

describe('Global FX rates are protected (#78 H4)', () => {
  const BODY = { year: 2026, month: 3, day: 1, currencyFrom: 'USD', currencyTo: 'EUR', value: 0.93 };

  it.each([
    ['POST', {}],
    ['PUT', { id: '5' }],
    ['DELETE', { id: '5' }],
  ])('refuses %s from a non-admin', async (method, query) => {
    userOverride.role = 'member';
    const res = makeRes();
    await handler(makeReq({ method, query, body: BODY }) as NextApiRequest, res as unknown as NextApiResponse);
    expect(res._status).toBe(403);
    expect(mockPrisma.currencyRate.upsert).not.toHaveBeenCalled();
    expect(mockPrisma.currencyRate.update).not.toHaveBeenCalled();
    expect(mockPrisma.currencyRate.delete).not.toHaveBeenCalled();
  });

  it('stores a manual rate as provider "manual", whatever the client sends', async () => {
    mockValidCurrencies();
    mockPrisma.currencyRate.findUnique.mockResolvedValueOnce(null);
    mockPrisma.currencyRate.upsert.mockResolvedValueOnce({ id: 1 });
    const res = makeRes();
    await handler(makeReq({ method: 'POST', body: { ...BODY, provider: 'twelvedata' } }) as NextApiRequest, res as unknown as NextApiResponse);
    expect(res._status).toBe(201);
    const args = mockPrisma.currencyRate.upsert.mock.calls[0][0];
    expect(args.create.provider).toBe('manual');
    expect(args.update.provider).toBe('manual');
  });

  it("refuses to overwrite a provider's rate on POST", async () => {
    mockValidCurrencies();
    mockPrisma.currencyRate.findUnique.mockResolvedValueOnce({ id: 9, provider: 'twelvedata' });
    const res = makeRes();
    await handler(makeReq({ method: 'POST', body: BODY }) as NextApiRequest, res as unknown as NextApiResponse);
    expect(res._status).toBe(409);
    expect(res._body.code).toBe('PROVIDER_RATE');
    expect(mockPrisma.currencyRate.upsert).not.toHaveBeenCalled();
  });

  it("refuses to edit a provider's rate", async () => {
    mockValidCurrencies();
    mockPrisma.currencyRate.findUnique.mockResolvedValueOnce({ id: 5, provider: 'CurrencyLayer' });
    const res = makeRes();
    await handler(makeReq({ method: 'PUT', query: { id: '5' }, body: BODY }) as NextApiRequest, res as unknown as NextApiResponse);
    expect(res._status).toBe(409);
    expect(mockPrisma.currencyRate.update).not.toHaveBeenCalled();
  });

  it("refuses to delete a provider's rate", async () => {
    mockPrisma.currencyRate.findUnique.mockResolvedValueOnce({ id: 5, provider: 'twelvedata', currencyFrom: 'USD', currencyTo: 'EUR' });
    const res = makeRes();
    await handler(makeReq({ method: 'DELETE', query: { id: '5' } }) as NextApiRequest, res as unknown as NextApiResponse);
    expect(res._status).toBe(409);
    expect(mockPrisma.currencyRate.delete).not.toHaveBeenCalled();
  });

  it('refuses a future-dated or impossible rate', async () => {
    const next = new Date();
    next.setUTCDate(next.getUTCDate() + 2);
    for (const date of [
      { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() },
      { year: 2026, month: 2, day: 30 },
    ]) {
      const res = makeRes();
      await handler(makeReq({ method: 'POST', body: { ...BODY, ...date } }) as NextApiRequest, res as unknown as NextApiResponse);
      expect(res._status).toBe(400);
    }
    expect(mockPrisma.currencyRate.upsert).not.toHaveBeenCalled();
  });
});

describe('Method validation', () => {
  it('returns 405 for unsupported methods', async () => {
    const req = makeReq({ method: 'PATCH' });
    const res = makeRes();

    await handler(req as NextApiRequest, res as unknown as NextApiResponse);

    expect(res._status).toBe(405);
    expect(res.setHeader).toHaveBeenCalledWith('Allow', ['GET', 'POST', 'PUT', 'DELETE']);
  });
});
