import { describe, it, expect } from 'vitest';
import { createContainsMatcher } from '../../../utils/likeMatch.js';

const hit = (term: string, value: string | null) => createContainsMatcher(term)(value);

describe("createContainsMatcher — SQL ILIKE '%term%'", () => {
  it.each([
    ['tesco', 'TESCO Stores 3372', true],
    ['café', 'CAFÉ Central', true],
    ['cafe', 'CAFÉ Central', false],
    ['', 'anything', true],
    ['te%33', 'Tesco Stores 3372', true],
    ['te%99', 'Tesco Stores 3372', false],
    ['t_sco', 'TESCO', true],
    ['t__sco', 'TESCO', false],
    ['100\\%', '100% Juice', true],
    ['100\\%', '1000 Juice', false],
    ['a\\_b', 'A_B', true],
    ['a\\_b', 'AxB', false],
    ['a\\\\b', 'a\\b', true],
    // A trailing backslash escapes the appended %, as in SQL: ends with a literal %.
    ['50\\', 'save 50%', true],
    ['50\\', '50% off', false],
    ['_', '', false],
    ['s%e', 'x\ns\ne', true],
    ['_😀', 'a😀', true],
  ])('%j in %j → %s', (term, value, expected) => {
    expect(hit(term, value)).toBe(expected);
  });

  it('never matches null', () => {
    expect(hit('', null)).toBe(false);
    expect(hit('%', null)).toBe(false);
  });

  it('stays fast on a pattern that would make a regex explode', () => {
    const start = performance.now();
    expect(hit(`${'%a'.repeat(30)}%b`, 'a'.repeat(5000))).toBe(false);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
