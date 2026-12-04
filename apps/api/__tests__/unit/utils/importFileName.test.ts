import { describe, it, expect } from 'vitest';
import { displayFileName, storageExtension } from '../../../utils/importFileName.js';

describe('storageExtension (#78)', () => {
  it('keeps an allow-listed extension, lowercased', () => {
    expect(storageExtension({ originalFilename: 'Statement.XLSX', mimetype: 'text/csv' })).toBe('.xlsx');
    expect(storageExtension({ originalFilename: 'a.csv', mimetype: 'text/csv' })).toBe('.csv');
  });

  it('falls back to the MIME type for anything else', () => {
    expect(storageExtension({ originalFilename: 'x.js', mimetype: 'text/csv' })).toBe('.csv');
    expect(storageExtension({ originalFilename: '../../evil', mimetype: 'application/vnd.ms-excel' })).toBe('.xls');
    expect(storageExtension({})).toBe('.csv');
  });
});

describe('displayFileName (#78)', () => {
  it('keeps the base name only', () => {
    expect(displayFileName('../../../etc/cron.d/pwn')).toBe('pwn');
    expect(displayFileName('..\\..\\windows\\x.csv')).toBe('x.csv');
  });

  it('strips control characters and caps the length', () => {
    expect(displayFileName('a\u0000b\nc.csv')).toBe('abc.csv');
    expect(displayFileName('x'.repeat(400))).toHaveLength(255);
  });

  it('never returns an empty name', () => {
    expect(displayFileName('')).toBe('unknown.csv');
    expect(displayFileName(undefined)).toBe('unknown.csv');
    expect(displayFileName('../')).toBe('unknown.csv');
  });
});
