/**
 * Static log check (#184, R13) for the API. Same rule as the backend's, see
 * packages/shared/test-fixtures/log-safety/rule.cjs.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import { Linter } from 'eslint';

const require = createRequire(import.meta.url);
const { checkPaths } = require('../../../../../packages/shared/test-fixtures/log-safety/rule.cjs');

const ROOT = path.resolve(import.meta.dirname, '../../..');

describe('API logs', () => {
  it('no log call carries transaction text or a raw error', () => {
    const { files, problems } = checkPaths(Linter, ROOT, [
      'pages', 'services', 'utils', 'lib', 'prisma', 'middleware.js', 'instrumentation.js',
    ]);
    expect(files).toBeGreaterThan(150);
    expect(problems).toEqual([]);
  });
});
