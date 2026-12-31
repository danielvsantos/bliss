/** Review-text encryption helpers (#184), CommonJS build. Twin: apps/api reviewEncryption.test.ts. */
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const {
  encryptField, decryptField, isReviewCiphertext, encryptedFields, encrypt, decrypt,
} = require('@bliss/shared/encryption');

const TEXT = encryptedFields.StagedImportRow.description;
const JSON_FIELD = encryptedFields.StagedImportRow.rawData;

describe('encryptField / decryptField on review text', () => {
  afterEach(() => { delete process.env.REVIEW_ENCRYPTION_WRITES; });

  it('registers the 8 fields', () => {
    const shared = Object.entries(encryptedFields).flatMap(([model, fields]) => Object.entries(fields)
      .filter(([, c]) => c.sharedSalt).map(([name]) => `${model}.${name}`));
    expect(shared.sort()).toEqual([
      'PlaidTransaction.classificationReasoning', 'PlaidTransaction.merchantName', 'PlaidTransaction.name', 'PlaidTransaction.processingError',
      'StagedImportRow.description', 'StagedImportRow.details', 'StagedImportRow.rawData', 'StagedImportRow.updateDiff',
    ]);
  });

  it('round-trips text, and equal texts give different ciphertext with the same prefix', () => {
    const a = encryptField('Café ☕ 12', TEXT);
    const b = encryptField('Café ☕ 12', TEXT);
    expect(a).not.toBe(b);
    expect(a.slice(0, 20)).toBe(b.slice(0, 20));
    expect(isReviewCiphertext(a)).toBe(true);
    expect(decryptField(a, TEXT)).toBe('Café ☕ 12');
    expect(decrypt(a)).toBe('Café ☕ 12'); // same layout as every other field
  });

  it.each([[{ Memo: 'x', n: 1.5, nested: [null, 'é'] }], [{}], [[]], ['a string'], [0], [false]])('round-trips JSON %j as a string', (value) => {
    const stored = encryptField(value, JSON_FIELD);
    expect(isReviewCiphertext(stored)).toBe(true);
    expect(decryptField(stored, JSON_FIELD)).toEqual(value);
  });

  it('leaves null, undefined, empty and Prisma null markers alone', () => {
    const dbNull = { _getName: () => 'DbNull' };
    for (const v of [null, undefined, '', dbNull]) {
      expect(encryptField(v, JSON_FIELD)).toBe(v);
      expect(decryptField(v, JSON_FIELD)).toBe(v);
    }
  });

  it('returns readable values untouched, without deriving a key', () => {
    const spy = jest.spyOn(crypto, 'pbkdf2Sync');
    const long = 'A readable description that is long enough to look like ciphertext to decrypt() '.repeat(3);
    expect(decryptField(long, TEXT)).toBe(long);
    expect(decryptField({ Memo: 'x' }, JSON_FIELD)).toEqual({ Memo: 'x' });
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('returns a value as stored when it has the prefix but cannot be decrypted', () => {
    const fake = `${encryptField('x', TEXT).slice(0, 20)} is a readable text that starts like ciphertext, by accident`;
    expect(decryptField(fake, TEXT)).toBe(fake);
    expect(decryptField(fake, JSON_FIELD)).toBe(fake);
    // ... and it is still encrypted on write
    expect(decryptField(encryptField(fake, TEXT), TEXT)).toBe(fake);
  });

  it.each([['off', false], [' OFF ', false], ['on', true], ['', true], ['false', true]])('REVIEW_ENCRYPTION_WRITES=%j → encrypted: %s', (value, encrypted) => {
    process.env.REVIEW_ENCRYPTION_WRITES = value;
    expect(isReviewCiphertext(encryptField('x', TEXT))).toBe(encrypted);
    // Other fields never follow the switch.
    expect(encryptField('secret', encryptedFields.Transaction.description)).not.toBe('secret');
  });

  it('keeps the old scheme for every other field', () => {
    const stored = encryptField('secret', encryptedFields.Transaction.description);
    expect(isReviewCiphertext(stored)).toBe(false);
    expect(decryptField(stored, encryptedFields.Transaction.description)).toBe('secret');
    expect(encryptField('a@b.c', encryptedFields.User.email)).toBe(encrypt('a@b.c', true));
  });
});

describe('in a fresh process', () => {
  const run = (script, env) => execFileSync(process.execPath, ['-e', script], {
    cwd: __dirname, env: { ...process.env, ...env }, encoding: 'utf8',
  }).trim();

  it('derives the key once for 1,000 values, even while other salts fill the key cache', () => {
    const out = run(`
      const crypto = require('crypto'); const real = crypto.pbkdf2Sync; let shared = 0; let salt;
      crypto.pbkdf2Sync = (s, sa, ...rest) => { if (salt && sa.equals(salt)) shared++; return real(s, sa, 1, 32, 'sha256'); };
      const e = require('@bliss/shared/encryption'); salt = e.REVIEW_SALT;
      const c = e.encryptedFields.PlaidTransaction.name;
      const values = Array.from({ length: 1000 }, (_, i) => e.encryptField('v' + i, c));
      for (let i = 0; i < 600; i++) e.encrypt('other');
      console.log(values.every((v, i) => e.decryptField(v, c) === 'v' + i), shared);`);
    expect(out).toBe('true 1');
  });

  it('falls back to the previous key during a rotation', () => {
    const script = (body) => `const e = require('@bliss/shared/encryption'); const c = e.encryptedFields.StagedImportRow.rawData; ${body}`;
    const stored = run(script('console.log(e.encryptField({ a: 1 }, c))'), { ENCRYPTION_SECRET: 'old-secret-old-secret-old-secret!' });
    const read = script(`console.log(JSON.stringify(e.decryptField(${JSON.stringify(stored)}, c)))`);
    expect(run(read, { ENCRYPTION_SECRET: 'new-secret-new-secret-new-secret!', ENCRYPTION_SECRET_PREVIOUS: 'old-secret-old-secret-old-secret!' })).toBe('{"a":1}');
    expect(run(read, { ENCRYPTION_SECRET: 'new-secret-new-secret-new-secret!', ENCRYPTION_SECRET_PREVIOUS: '' })).toBe(JSON.stringify(stored));
  });
});
