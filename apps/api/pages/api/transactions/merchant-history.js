/**
 * GET /api/transactions/merchant-history?description=<text>&limit=<n>
 *
 * Returns recent promoted transactions matching a merchant name.
 * Used by the Transaction Review inbox to show "History with this merchant".
 *
 * NOTE: descriptions are encrypted, so SQL cannot search them. Transaction uses
 * one salt per value (slow to decrypt in bulk); PlaidTransaction uses the shared
 * review salt, so its promoted rows are read, decrypted and matched in this
 * process, then the associated category is looked up.
 */

import { StatusCodes } from 'http-status-codes';
import { cors } from '../../../utils/cors';
import { rateLimiters } from '../../../utils/rateLimit';
import * as Sentry from '@sentry/nextjs';
import prisma from '../../../prisma/prisma';
import { withAuth } from '../../../utils/withAuth.js';
import { createContainsMatcher } from '../../../utils/likeMatch.js';
import { describeError } from '@bliss/shared/log-safety';

// Rows decrypted per round trip while looking for matches.
const SCAN_PAGE_SIZE = 2000;

export default withAuth(async function handler(req, res) {
  await new Promise((resolve, reject) => {
    const limiter = rateLimiters.accounts || rateLimiters.common;
    if (limiter) {
      limiter(req, res, (result) => {
        if (result instanceof Error) return reject(result);
        resolve(result);
      });
    } else {
      resolve();
    }
  });

  if (cors(req, res)) return;

  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    return res.status(StatusCodes.METHOD_NOT_ALLOWED).end();
  }

  const { description, limit } = req.query;
  if (!description) {
    return res.status(StatusCodes.BAD_REQUEST).json({ error: 'Missing description query parameter' });
  }

  try {
    const user = req.user;
    const take = Math.max(1, Math.min(parseInt(limit) || 10, 50));
    const normalised = description.trim().toLowerCase();

    // Get tenant's Plaid items for scoping
    const tenantPlaidItems = await prisma.plaidItem.findMany({
      where: { tenantId: user.tenantId },
      select: { id: true },
    });
    const plaidItemIds = tenantPlaidItems.map((pi) => pi.id);

    if (plaidItemIds.length === 0) {
      return res.status(StatusCodes.OK).json([]);
    }

    // Only promoted transactions (already committed to the ledger), newest first.
    // `name` and `merchantName` are encrypted (#184), so the match happens here:
    // read a page, decrypt, match, and stop as soon as `take` rows are found.
    const matchesTerm = createContainsMatcher(normalised);
    const plaidHistory = [];
    let cursor;
    while (plaidHistory.length < take) {
      const page = await prisma.plaidTransaction.findMany({
        where: { plaidItemId: { in: plaidItemIds }, promotionStatus: 'PROMOTED' },
        select: {
          id: true,
          date: true,
          merchantName: true,
          name: true,
          amount: true,
          isoCurrencyCode: true,
          suggestedCategoryId: true,
          matchedTransactionId: true,
        },
        // `id` breaks ties between rows of one day, so paging is stable.
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        take: SCAN_PAGE_SIZE,
        ...(cursor && { cursor: { id: cursor }, skip: 1 }),
      });
      for (const row of page) {
        if (plaidHistory.length >= take) break;
        if (matchesTerm(row.merchantName) || matchesTerm(row.name)) plaidHistory.push(row);
      }
      if (page.length < SCAN_PAGE_SIZE) break;
      cursor = page[page.length - 1].id;
    }

    // Batch-fetch categories for the results
    const categoryIds = [
      ...new Set(plaidHistory.map((pt) => pt.suggestedCategoryId).filter(Boolean)),
    ];
    const categoriesMap = new Map();
    if (categoryIds.length > 0) {
      const cats = await prisma.category.findMany({
        where: { id: { in: categoryIds } },
        select: { id: true, name: true, group: true },
      });
      for (const cat of cats) {
        categoriesMap.set(cat.id, cat);
      }
    }

    // Map to the response shape expected by the frontend (MerchantHistoryTransaction)
    const results = plaidHistory.map((pt) => {
      const plaidAmount = Number(pt.amount);
      return {
        id: pt.matchedTransactionId ?? pt.id,
        transaction_date: pt.date,
        description: pt.merchantName || pt.name,
        debit: plaidAmount > 0 ? Math.abs(plaidAmount) : null,
        credit: plaidAmount < 0 ? Math.abs(plaidAmount) : null,
        currency: pt.isoCurrencyCode || 'USD',
        source: 'PLAID',
        category: pt.suggestedCategoryId
          ? categoriesMap.get(pt.suggestedCategoryId) ?? null
          : null,
        account: null,
      };
    });

    return res.status(StatusCodes.OK).json(results);
  } catch (error) {
    Sentry.captureException(error);
    console.error('Merchant history error:', describeError(error));
    return res.status(StatusCodes.INTERNAL_SERVER_ERROR).json({
      error: 'Failed to fetch merchant history',
      ...(process.env.NODE_ENV === 'development' && { details: error.message }),
    });
  }
});
