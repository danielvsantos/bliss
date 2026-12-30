import { renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { api } from '@/lib/api';
import React from 'react';
import { useDashboardMetrics } from './use-dashboard-metrics';
import { netWorthFromEntry } from '@/lib/net-worth';
import * as UsePortfolio from './use-portfolio-items';
import * as FinancialLib from '@/lib/financial-summary';
import { mockQueryResult } from '@/test/mock-helpers';

vi.mock('@/lib/api');
vi.mock('./use-portfolio-items');
vi.mock('@/lib/financial-summary');
vi.mock('@/lib/portfolio-utils', () => ({
  getDisplayData: (item: { currentPrice: number }) => ({ marketValue: item.currentPrice }),
  parseDecimal: (val: unknown) => Number(val) || 0,
}));

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    )
  };
};

describe('useDashboardMetrics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('computes netWorth and financial metrics correctly', async () => {
    // Mock Portfolio
    vi.mocked(UsePortfolio.usePortfolioItems).mockReturnValue(
      mockQueryResult({
        portfolioCurrency: 'USD',
        items: [
          { id: 1, name: 'House', quantity: 1, currentPrice: 500000, currency: 'USD', category: { type: 'Asset' } },
          { id: 2, name: 'Mortgage', quantity: 1, currentPrice: -300000, currency: 'USD', category: { type: 'Debt' } },
          { id: 3, name: 'Checking', quantity: 1, currentPrice: 25000, currency: 'EUR', category: { type: 'Asset', group: 'Cash' } },
        ]
      }),
    );

    // Mock API — return shape doesn't matter since processor is also mocked
    vi.mocked(api.getAnalytics).mockResolvedValueOnce(
      {} as unknown as Awaited<ReturnType<typeof api.getAnalytics>>,
    );

    // Mock Financial Statement processor
    vi.mocked(FinancialLib.processAnalyticsIntoFinancialStatement).mockReturnValue({
      statement: {
        types: [
          { name: 'Income', totals: { '2023': 10000 } },
          { name: 'Essentials', totals: { '2023': -4000 } },
          { name: 'Lifestyle', totals: { '2023': -2000 } },
          { name: 'Growth', totals: { '2023': -1000 } },
        ]
      }
    } as unknown as ReturnType<typeof FinancialLib.processAnalyticsIntoFinancialStatement>);

    const { wrapper } = createWrapper();
    const { result } = renderHook(() => useDashboardMetrics('2023', 'USD'), { wrapper });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // net worth: 500,000 asset + 25,000 cash (#144) - 300,000 debt = 225,000
    expect(result.current.data.netWorth).toBe(225000);
    // The same holdings as a history day give the same net worth (#191, AC11).
    expect(netWorthFromEntry({
      date: '2023-12-31',
      totalUSD: 225000,
      Asset: { total: 525000, groups: { 'Real Estate': 500000, Cash: 25000 } },
      Debt: { total: -300000, groups: { 'Real Estate Loan': -300000 } },
    })).toBe(result.current.data.netWorth);

    // Financial metrics:
    // netIncome = 10000
    // discretionaryIncome = 10000 - |-4000| = 6000
    // netSavings = 6000 - |-2000| - |-1000| = 3000
    expect(result.current.data.netIncome).toBe(10000);
    expect(result.current.data.discretionaryIncome).toBe(6000);
    expect(result.current.data.netSavings).toBe(3000);
  });
});
