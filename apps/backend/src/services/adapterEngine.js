const Papa = require('papaparse');
const ExcelJS = require('exceljs');
const prisma = require('../../prisma/prisma');
const logger = require('../utils/logger');
const { getRedisConnection } = require('../utils/redis');
const { describeError } = require('@bliss/shared/log-safety');

const ADAPTER_CACHE_TTL = 300; // 5 minutes

// ═══════════════════════════════════════════════════════════════════════════════
// ADAPTER ENGINE
//
// Core logic for CSV adapter detection and file parsing.
// Used by the smart import worker to:
//   1. Detect which adapter matches a given CSV's headers
//   2. Parse/normalize raw CSV rows into a standard format
//
// Adapters are cached in Redis per-tenant (includes global adapters).
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Fetch all active adapters accessible by a tenant (tenant-specific + global).
 * Results are cached in Redis for 5 minutes.
 *
 * @param {string} tenantId
 * @returns {Promise<Array>} — Sorted: tenant-specific first, then by header count desc
 */
async function getAdaptersForTenant(tenantId) {
  const redis = getRedisConnection();
  const cacheKey = `adapters:${tenantId}`;

  // Try Redis cache first
  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      return JSON.parse(cached);
    }
  } catch (err) {
    logger.warn(`Redis cache read failed for adapters: ${describeError(err)}`);
  }

  // Cache miss — query DB
  const adapters = await prisma.importAdapter.findMany({
    where: {
      isActive: true,
      OR: [
        { tenantId },
        { tenantId: null },
      ],
    },
  });

  // Sort: tenant-specific first, then by header count (more specific = higher priority)
  const sorted = sortAdaptersBySpecificity(adapters);

  // Cache in Redis
  try {
    await redis.set(cacheKey, JSON.stringify(sorted), 'EX', ADAPTER_CACHE_TTL);
  } catch (err) {
    logger.warn(`Redis cache write failed for adapters: ${describeError(err)}`);
  }

  return sorted;
}

/**
 * Sort adapters: tenant-specific before global, then by number of match headers descending.
 */
function sortAdaptersBySpecificity(adapters) {
  return adapters.sort((a, b) => {
    // Tenant-specific before global
    if (a.tenantId && !b.tenantId) return -1;
    if (!a.tenantId && b.tenantId) return 1;
    // More headers = more specific
    const aHeaders = a.matchSignature?.headers?.length || 0;
    const bHeaders = b.matchSignature?.headers?.length || 0;
    return bHeaders - aHeaders;
  });
}

/**
 * Invalidate the adapter cache for a tenant (call after creating/updating adapters).
 *
 * @param {string} tenantId
 */
async function invalidateAdapterCache(tenantId) {
  try {
    const redis = getRedisConnection();
    await redis.del(`adapters:${tenantId}`);
    logger.info(`Adapter cache invalidated for tenant ${tenantId}`);
  } catch (err) {
    logger.warn(`Failed to invalidate adapter cache: ${describeError(err)}`);
  }
}

/**
 * Detect which adapter matches the given CSV headers.
 * Uses case-insensitive subset matching — all adapter headers must appear in the CSV.
 *
 * @param {string[]} headers      — CSV column headers
 * @param {Object[]} sampleRows   — First few parsed CSV rows (for preview)
 * @param {string} tenantId
 * @returns {Promise<{matched: boolean, adapter?: Object, confidence?: number, headers?: string[], sampleData?: Object[]}>}
 */
async function detectAdapter(headers, sampleRows, tenantId) {
  const adapters = await getAdaptersForTenant(tenantId);
  const normalizedCsvHeaders = new Set(headers.map((h) => h.trim().toLowerCase()));

  for (const adapter of adapters) {
    const adapterHeaders = adapter.matchSignature?.headers;
    if (!adapterHeaders || !Array.isArray(adapterHeaders)) continue;

    const allMatch = adapterHeaders.every((ah) =>
      normalizedCsvHeaders.has(ah.trim().toLowerCase())
    );

    if (allMatch) {
      const confidence = adapterHeaders.length / headers.length;
      return {
        matched: true,
        adapter: {
          id: adapter.id,
          name: adapter.name,
          columnMapping: adapter.columnMapping,
          dateFormat: adapter.dateFormat,
          amountStrategy: adapter.amountStrategy,
          currencyDefault: adapter.currencyDefault,
          skipRows: adapter.skipRows,
        },
        confidence: Math.round(confidence * 100) / 100,
      };
    }
  }

  // No match found
  return {
    matched: false,
    headers,
    sampleData: sampleRows,
  };
}

// ─── Date Parsing ────────────────────────────────────────────────────────────

/**
 * Inspect an array of raw date strings from the date column and determine
 * whether the format is DD/MM/YYYY or MM/DD/YYYY.
 *
 * Strategy: find the first string where one of the first two numeric parts
 * is unambiguously > 12. A value > 12 in position 0 means it must be a day
 * (DD/MM), in position 1 means it must be a month value that exceeds 12 which
 * is invalid — so the other position is the month (MM/DD).
 *
 * Returns null when every sample has both day and month parts ≤ 12 (genuinely
 * ambiguous — caller should prompt the user to confirm).
 *
 * IMPORTANT: Keep in sync with apps/web/src/lib/adapter-preview.ts
 *
 * @param {string[]} dateStrings
 * @returns {'DD/MM/YYYY' | 'MM/DD/YYYY' | null}
 */
function inferDateFormat(dateStrings) {
  for (const raw of dateStrings) {
    if (!raw || typeof raw !== 'string') continue;
    // Strip time component before analysing
    const datePart = raw.trim().split(/[\sT]/)[0];
    const parts = datePart.split(/[/\-.]/);
    if (parts.length < 3) continue;
    const [p0, p1] = parts;
    // Skip YYYY-first formats — they are already unambiguous
    if (p0.length === 4) continue;
    const n0 = parseInt(p0, 10);
    const n1 = parseInt(p1, 10);
    if (isNaN(n0) || isNaN(n1)) continue;
    if (n0 > 12) return 'DD/MM/YYYY'; // first part can only be a day
    if (n1 > 12) return 'MM/DD/YYYY'; // second part > 12 → first part must be month
  }
  return null;
}

/**
 * Parse a date string, optionally using a known format.
 * Returns { date: Date|null, hasTime: boolean }.
 */
function parseDate(dateStr, format) {
  if (!dateStr || typeof dateStr !== 'string') return { date: null, hasTime: false };

  const trimmed = dateStr.trim();
  if (!trimmed) return { date: null, hasTime: false };

  // Check if the raw string contains a time component
  const hasTimeInString = /\d{1,2}:\d{2}/.test(trimmed);

  if (format) {
    const parsed = parseDateWithFormat(trimmed, format);
    if (parsed) {
      // Use data-driven hasTime rather than format-driven: a date-only format
      // string (e.g. YYYY-MM-DD) should still record hasTime=true when the
      // actual cell contains "2024-01-15 14:30:00".
      return { date: parsed, hasTime: hasTimeInString };
    }
  }

  // Auto-detect: try ISO / JS native first
  const native = new Date(trimmed);
  if (!isNaN(native.getTime())) {
    // When the string has no time component, normalize to UTC midnight.
    // new Date("11/12/2010") parses as local time, shifting the UTC date by ±1 day
    // depending on the server timezone. Force UTC to match the hash computation.
    if (!hasTimeInString) {
      const utcNormalized = new Date(Date.UTC(native.getFullYear(), native.getMonth(), native.getDate()));
      return { date: utcNormalized, hasTime: false };
    }
    return { date: native, hasTime: hasTimeInString };
  }

  // Fallback: strip time component first, then try DD/MM/YYYY and variants.
  // Without stripping, "15/01/2024 09:45:23" splits as ["15", "01", "2024 09", "45", "23"]
  // and parts[2] becomes "2024 09" — parseInt still works (stops at space) but it's fragile.
  const dateOnlyStr = trimmed.split(/[\sT]/)[0];
  const parts = dateOnlyStr.split(/[/\-.]/);
  if (parts.length >= 3) {
    const [p0, p1, p2] = parts;
    let year, month, day;

    if (p2 && p2.length === 2) {
      // Two-digit year
      year = 2000 + parseInt(p2, 10);
    }

    if (p0.length === 4) {
      // YYYY-MM-DD
      year = parseInt(p0, 10);
      month = parseInt(p1, 10) - 1;
      day = parseInt(p2, 10);
    } else if (parseInt(p0, 10) > 12) {
      // DD/MM/YYYY (day > 12 disambiguates)
      day = parseInt(p0, 10);
      month = parseInt(p1, 10) - 1;
      year = year || parseInt(p2, 10);
    } else {
      // Ambiguous — assume DD/MM/YYYY (international)
      day = parseInt(p0, 10);
      month = parseInt(p1, 10) - 1;
      year = year || parseInt(p2, 10);
    }

    const fallback = new Date(Date.UTC(year, month, day));
    if (!isNaN(fallback.getTime())) {
      return { date: fallback, hasTime: hasTimeInString };
    }
  }

  return { date: null, hasTime: false };
}

/**
 * Parse a date string using a known format pattern.
 * Supports: YYYY-MM-DD, DD/MM/YYYY, MM/DD/YYYY, with optional HH:mm:ss
 */
function parseDateWithFormat(str, format) {
  const hasTime = format.includes('HH') || format.includes('hh');
  const dateTimeParts = str.split(/[\sT]+/);
  const datePart = dateTimeParts[0];
  const timePart = dateTimeParts[1] || null;

  const separators = datePart.match(/[/\-.]/);
  const sep = separators ? separators[0] : '-';
  const parts = datePart.split(sep);

  if (parts.length < 3) return null;

  // Determine order from format
  const formatNorm = format.toUpperCase();
  let year, month, day;

  if (formatNorm.startsWith('YYYY')) {
    year = parseInt(parts[0], 10);
    month = parseInt(parts[1], 10) - 1;
    day = parseInt(parts[2], 10);
  } else if (formatNorm.startsWith('DD')) {
    day = parseInt(parts[0], 10);
    month = parseInt(parts[1], 10) - 1;
    year = parseInt(parts[2], 10);
  } else if (formatNorm.startsWith('MM')) {
    month = parseInt(parts[0], 10) - 1;
    day = parseInt(parts[1], 10);
    year = parseInt(parts[2], 10);
  } else {
    return null;
  }

  // Handle 2-digit year
  if (year < 100) year += 2000;

  let hours = 0, minutes = 0, seconds = 0;
  if (hasTime && timePart) {
    const tp = timePart.split(':');
    hours = parseInt(tp[0], 10) || 0;
    minutes = parseInt(tp[1], 10) || 0;
    seconds = parseInt(tp[2], 10) || 0;
  }

  const date = new Date(Date.UTC(year, month, day, hours, minutes, seconds));
  return isNaN(date.getTime()) ? null : date;
}

// ─── Amount Parsing ──────────────────────────────────────────────────────────

function parseDecimal(value) {
  if (value === null || value === undefined) return null;
  const str = String(value).trim();
  if (str === '') return null;
  // Handle comma as decimal separator
  const normalized = str.replace(/,/g, '.');
  const parsed = parseFloat(normalized);
  return isNaN(parsed) ? null : parsed;
}

/**
 * Resolve amount into { debit, credit } based on the adapter's amountStrategy.
 */
function resolveAmount(row, columnMapping, amountStrategy) {
  switch (amountStrategy) {
    case 'SINGLE_SIGNED': {
      const amount = parseDecimal(getColumnValue(row, columnMapping.amount));
      if (amount === null) return { debit: null, credit: null };
      if (amount < 0) return { debit: Math.abs(amount), credit: null };
      if (amount > 0) return { debit: null, credit: amount };
      return { debit: 0, credit: null }; // Zero amount → debit side
    }

    case 'DEBIT_CREDIT_COLUMNS': {
      const debit = parseDecimal(getColumnValue(row, columnMapping.debit));
      const credit = parseDecimal(getColumnValue(row, columnMapping.credit));
      return { debit: debit || null, credit: credit || null };
    }

    case 'SINGLE_SIGNED_INVERTED': {
      // Inverted sign convention (e.g. American Express): positive = expense, negative = payment/refund
      const invAmount = parseDecimal(getColumnValue(row, columnMapping.amount));
      if (invAmount === null) return { debit: null, credit: null };
      if (invAmount > 0) return { debit: invAmount, credit: null };
      if (invAmount < 0) return { debit: null, credit: Math.abs(invAmount) };
      return { debit: 0, credit: null };
    }

    case 'AMOUNT_WITH_TYPE': {
      const amount = parseDecimal(getColumnValue(row, columnMapping.amount));
      const type = (getColumnValue(row, columnMapping.type) || '').toLowerCase().trim();
      if (amount === null) return { debit: null, credit: null };
      const absAmount = Math.abs(amount);
      if (type.includes('debit') || type.includes('expense') || type.includes('payment')) {
        return { debit: absAmount, credit: null };
      }
      if (type.includes('credit') || type.includes('income') || type.includes('deposit')) {
        return { debit: null, credit: absAmount };
      }
      // Fallback: treat as signed
      if (amount < 0) return { debit: Math.abs(amount), credit: null };
      return { debit: null, credit: amount };
    }

    default:
      logger.warn(`Unknown amountStrategy: ${amountStrategy}`);
      return { debit: null, credit: null };
  }
}

// ─── Column Value Extraction ─────────────────────────────────────────────────

/**
 * Get a column value from a row using the mapping.
 * Supports string (single column) or array (concatenation).
 */
/**
 * Undo the spreadsheet formula guard the transaction export adds (#78 L1):
 * a cell written as `'=…`, `'+…`, `'-…` or `'@…` reads back without the
 * apostrophe, so a Bliss export re-imports unchanged.
 */
function unguardFormula(value) {
  return /^'[=+\-@\t\r]/.test(value) ? value.slice(1) : value;
}

function getColumnValue(row, mapping) {
  if (!mapping) return null;

  if (Array.isArray(mapping)) {
    // Concatenate multiple columns
    const parts = mapping
      .map((col) => unguardFormula(String(row[col] || '').trim()))
      .filter((v) => v.length > 0);
    return parts.length > 0 ? parts.join(' - ') : null;
  }

  return row[mapping] !== undefined ? unguardFormula(String(row[mapping]).trim()) : null;
}

// ─── File Parsing ────────────────────────────────────────────────────────────

/**
 * Parse a CSV or XLSX file buffer using a specific adapter configuration.
 * Returns normalized rows ready for staging.
 *
 * @param {Buffer|string} fileContent — Raw file content
 * @param {Object} adapter            — ImportAdapter record from DB
 * @param {string} [fileType='csv']   — 'csv', 'xlsx', or 'xls'
 * @returns {Promise<{ rows: Array<Object>, hasTimeInDates: boolean }>}
 */
async function parseFile(fileContent, adapter, fileType = 'csv') {
  const { columnMapping, dateFormat, amountStrategy, currencyDefault, skipRows } = adapter;

  let parsedData;

  if (fileType === 'xlsx' || fileType === 'xls') {
    // ── XLSX/XLS parsing via ExcelJS ──
    const buffer = Buffer.isBuffer(fileContent) ? fileContent : Buffer.from(fileContent);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(buffer);

    // Use adapter's matchSignature.sheet if specified, otherwise first sheet
    const adapterSheet = adapter.matchSignature?.sheet;
    const worksheet = (adapterSheet && workbook.getWorksheet(adapterSheet))
      ? workbook.getWorksheet(adapterSheet)
      : workbook.worksheets[0];

    if (!worksheet) {
      logger.warn('XLSX: no worksheets found in file');
      return { rows: [], hasTimeInDates: false };
    }
    logger.info(`XLSX: using sheet "${worksheet.name}" (adapter specified: "${adapterSheet || 'none'}")`);

    // Extract headers from first row
    const headerRow = worksheet.getRow(1);
    const headers = [];
    headerRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      const val = cell.value !== null && cell.value !== undefined ? String(cell.value).trim() : '';
      headers[colNumber - 1] = val;
    });

    // Build row objects, converting cell values to plain JS types
    let rawRows = [];
    worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1) return; // Skip header row
      const rowData = {};
      row.eachCell({ includeEmpty: true }, (cell, colNumber) => {
        const header = headers[colNumber - 1];
        if (!header) return;
        let value = cell.value;
        // Normalize ExcelJS value types to plain strings/numbers
        if (value !== null && value !== undefined) {
          if (value instanceof Date) {
            // Convert Date objects to ISO string for parseDate()
            value = isNaN(value.getTime()) ? '' : value.toISOString();
          } else if (typeof value === 'object' && value.text !== undefined) {
            value = value.text; // Rich text
          } else if (typeof value === 'object' && value.result !== undefined) {
            value = value.result; // Formula result
          }
        }
        rowData[header] = value !== null && value !== undefined ? value : '';
      });
      rawRows.push(rowData);
    });

    // Handle skipRows (after header)
    if (skipRows > 0) {
      rawRows = rawRows.slice(skipRows);
    }

    parsedData = rawRows;
  } else {
    // ── CSV parsing via PapaParse ──
    const content = Buffer.isBuffer(fileContent) ? fileContent.toString('utf8') : fileContent;

    let csvContent = content;
    if (skipRows > 0) {
      const lines = content.split('\n');
      csvContent = lines.slice(skipRows).join('\n');
    }

    const parsed = Papa.parse(csvContent, {
      header: true,
      skipEmptyLines: true,
      transformHeader: (h) => h.trim(),
    });

    if (parsed.errors.length > 0) {
      logger.warn(`PapaParse encountered ${parsed.errors.length} errors during parsing`);
    }

    parsedData = parsed.data;
  }

  // When dateFormat is empty (auto-detect), pre-scan up to 20 date column
  // values to disambiguate DD/MM/YYYY vs MM/DD/YYYY before the per-row loop.
  // Without this, "01/02/2024" is indistinguishable row-by-row and the fallback
  // always assumes DD/MM (international). The scan finds the first decisive sample
  // (a value where day or month > 12) and uses it as the effective format for the
  // entire file.
  let resolvedDateFormat = dateFormat;
  if (!dateFormat && columnMapping.date) {
    const sampleDateValues = parsedData
      .slice(0, 20)
      .map((r) => getColumnValue(r, columnMapping.date))
      .filter(Boolean);
    const inferred = inferDateFormat(sampleDateValues);
    if (inferred) {
      resolvedDateFormat = inferred;
      logger.info(`Auto-detected date format "${inferred}" from column samples`);
    }
  }

  let globalHasTime = false;
  const rows = [];

  for (let i = 0; i < parsedData.length; i++) {
    const raw = parsedData[i];

    // Date
    const dateValue = getColumnValue(raw, columnMapping.date);
    const { date, hasTime } = parseDate(dateValue, resolvedDateFormat);
    if (hasTime) globalHasTime = true;

    // Description
    const description = getColumnValue(raw, columnMapping.description);

    // Amount
    const { debit, credit } = resolveAmount(raw, columnMapping, amountStrategy);

    // Currency
    const currency = getColumnValue(raw, columnMapping.currency) || currencyDefault || null;

    // Optional: ticker (for investment adapters like eToro)
    // Validate ticker is a meaningful symbol (must contain at least one letter — pure numeric
    // values like "0" are common CSV placeholders for "not applicable" and are not valid tickers).
    const rawTicker = getColumnValue(raw, columnMapping.ticker);
    const ticker = rawTicker && /[a-zA-Z]/.test(String(rawTicker).trim()) ? String(rawTicker).trim() : null;

    // Optional: native-adapter fields (account, category, details, investment data)
    // Non-native adapters that don't define these in columnMapping will receive null — zero behaviour change.
    const account  = getColumnValue(raw, columnMapping.account)   ? String(getColumnValue(raw, columnMapping.account)).trim()   || null : null;
    const category = getColumnValue(raw, columnMapping.category)  ? String(getColumnValue(raw, columnMapping.category)).trim()  || null : null;
    const details  = getColumnValue(raw, columnMapping.details)   ? String(getColumnValue(raw, columnMapping.details)).trim()   || null : null;
    const assetQtyRaw   = getColumnValue(raw, columnMapping.assetQuantity);
    const assetPriceRaw = getColumnValue(raw, columnMapping.assetPrice);
    const assetQuantity = assetQtyRaw   ? (parseFloat(assetQtyRaw)   || null) : null;
    const assetPrice    = assetPriceRaw ? (parseFloat(assetPriceRaw) || null) : null;

    // Optional: tags (comma-separated string in a single CSV cell → string array)
    const rawTagsValue = getColumnValue(raw, columnMapping.tags);
    const tags = rawTagsValue
      ? String(rawTagsValue).split(',').map(t => t.trim()).filter(Boolean)
      : null;

    rows.push({
      date,
      description,
      debit,
      credit,
      currency: currency ? currency.toUpperCase() : null,
      ticker,
      account,
      category,
      details,
      assetQuantity,
      assetPrice,
      tags,
      hasTime,
      rawData: raw,
    });
  }

  logger.info(`Parsed ${rows.length} rows using adapter "${adapter.name}". hasTimeInDates: ${globalHasTime}`);

  return { rows, hasTimeInDates: globalHasTime };
}

module.exports = {
  getAdaptersForTenant,
  getColumnValue,
  invalidateAdapterCache,
  detectAdapter,
  parseFile,
  parseDate,
  parseDecimal,
  inferDateFormat,
  sortAdaptersBySpecificity,
};
