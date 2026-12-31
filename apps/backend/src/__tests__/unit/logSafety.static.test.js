/**
 * Static log check (#184, R13): no log call in the backend may carry a
 * transaction description, a merchant, a raw row, a description-based symbol or
 * a third-party error message. The rule and its fixtures live in packages/shared.
 */

const path = require('path');
const { Linter } = require('eslint');
const { checkPaths, checkSource } = require('../../../../../packages/shared/test-fixtures/log-safety/rule.cjs');

const ROOT = path.resolve(__dirname, '../../..');

it('no backend log call carries transaction text', () => {
  const { files, problems } = checkPaths(Linter, ROOT, ['src', 'prisma'], { sourceType: 'commonjs' });
  expect(files).toBeGreaterThan(100);
  expect(problems).toEqual([]);
});

describe('the rule itself', () => {
  it.each([
    'logger.info(`Seen ${description}`)',
    'logger.info(`Seen ${row.description.substring(0, 5)}`)',
    'logger.warn("x", { merchantName })',
    'logger.warn("x", { why: result.reasoning || null })',
    'logger.debug("row", rawData)',
    'console.log("row", JSON.stringify(row.rawData))',
    'logger.info(`Price for ${symbol}`)',
    'logger.info("x", { symbol: asset.symbol })',
    'logger.error("x", err)',
    'logger.error("x", { error })',
    'logger.error(`x: ${error.message}`)',
    'logger.error(`x: ${error?.message}`)',
    'logger.error("x", { stack: err.stack })',
    'logger.error("x", response.data)',
    'logger.info("x", { data: job.data })',
    'logger.info("x " + (ok ? "fine" : description))',
  ])('reports %s', (code) => {
    expect(checkSource(Linter, code)).not.toEqual([]);
  });

  it.each([
    'logger.info(`Row ${row.id}: ${rows.length} rows`)',
    'logger.info("x", { hasText: !!description, chars: description.length })',
    'logger.error(`x: ${describeError(error)}`)',
    'logger.info("x", { symbol: safeSymbol(symbol), all: symbols.map(safeSymbol) })',
    'logger.error("x", { code: err.code, status: err.response?.status })',
    'logger.info("x", { fields: Object.keys(data) })',
    'notALogger.send(description)',
  ])('accepts %s', (code) => {
    expect(checkSource(Linter, code)).toEqual([]);
  });

  it('cannot be switched off with an inline comment', () => {
    expect(checkSource(Linter, '// eslint-disable-next-line\nlogger.info(description)')).not.toEqual([]);
  });
});
