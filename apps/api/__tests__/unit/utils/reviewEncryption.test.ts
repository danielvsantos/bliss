/** Review-text encryption helpers (#184), ESM build. The full matrix is in the backend twin. */
import { describe, it, expect, vi } from 'vitest';
import crypto from 'crypto';

describe('review text encryption (ESM build)', () => {
  it('round-trips text and JSON, reads mixed values, and derives the key once for 1,000 values', async () => {
    vi.resetModules();
    const spy = vi.spyOn(crypto, 'pbkdf2Sync');
    const { encryptField, decryptField, isReviewCiphertext, encryptedFields } = await import('@bliss/shared/encryption');
    const text = encryptedFields.PlaidTransaction.name;
    const json = encryptedFields.StagedImportRow.updateDiff;

    const stored = Array.from({ length: 1000 }, (_, i) => encryptField(`Shop ${i}`, text));
    expect(stored.every((v) => isReviewCiphertext(v))).toBe(true);
    expect(stored.map((v) => decryptField(v, text))).toEqual(Array.from({ length: 1000 }, (_, i) => `Shop ${i}`));
    expect(spy.mock.calls.length).toBeLessThanOrEqual(1);

    const diff = { description: { old: 'a', new: 'b' } };
    expect(decryptField(encryptField(diff, json), json)).toEqual(diff);
    expect(decryptField('Readable shop', text)).toBe('Readable shop');
    expect(decryptField(diff, json)).toEqual(diff);
    spy.mockRestore();
  });
});
