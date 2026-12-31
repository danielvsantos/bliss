import crypto from 'crypto';

const ENCRYPTION_SECRET = process.env.ENCRYPTION_SECRET;
const ENCRYPTION_SECRET_PREVIOUS = process.env.ENCRYPTION_SECRET_PREVIOUS || null;
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const SALT_LENGTH = 16;

if (!ENCRYPTION_SECRET) {
  throw new Error('ENCRYPTION_SECRET environment variable is required for data encryption');
}

// ─── Key derivation cache ─────────────────────────────────────────────────────
// PBKDF2 with 100k iterations is expensive (~50-80ms per call).
// During batch processing (500+ transactions) this becomes a bottleneck.
// Cache derived keys in memory keyed by salt hex. LRU-style with max size.
const KEY_CACHE_MAX_SIZE = 500;
const keyCache = new Map();

// ─── Review text: one shared salt (#184) ──────────────────────────────────────
// The review tables (PlaidTransaction, StagedImportRow) are read hundreds of
// rows at a time. With a random salt per value every read needs its own PBKDF2
// run (tens of ms each), so these fields share one fixed salt: the key is
// derived once per process and each value then costs microseconds. The IV stays
// random, so equal texts still produce different ciphertext, and the layout is
// the same as every other field, so decrypt() can read it.
// The salt is public and identical for every install: it adds no protection to
// a weak ENCRYPTION_SECRET.
export const REVIEW_SALT = crypto.createHash('sha256').update('bliss:review-text:v1').digest().subarray(0, SALT_LENGTH);

// 15 of the 16 salt bytes are exactly 20 base64 characters: every review
// ciphertext starts with them, whichever key was used. This is the "already
// encrypted" test, in code and in SQL (LIKE prefix || '%').
export const REVIEW_CIPHERTEXT_PREFIX = REVIEW_SALT.subarray(0, 15).toString('base64');

// Keys derived from REVIEW_SALT, at most one per secret. Kept apart from
// keyCache so a large Transaction read can never evict them.
const reviewKeyCache = new Map();

// Derive a key from the master secret and salt (with in-memory caching).
// The cache key is namespaced by which secret is in use so current and
// previous keys never share cache entries.
function deriveKey(salt, secret = ENCRYPTION_SECRET) {
  const ns = secret === ENCRYPTION_SECRET ? 'cur' : 'prv';

  if (salt.equals(REVIEW_SALT)) {
    let reviewKey = reviewKeyCache.get(ns);
    if (!reviewKey) {
      reviewKey = crypto.pbkdf2Sync(secret, salt, 100000, 32, 'sha256');
      reviewKeyCache.set(ns, reviewKey);
    }
    return reviewKey;
  }

  const cacheKey = `${ns}:${salt.toString('hex')}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;

  const derived = crypto.pbkdf2Sync(secret, salt, 100000, 32, 'sha256');

  // Simple LRU: evict oldest entry when cache is full
  if (keyCache.size >= KEY_CACHE_MAX_SIZE) {
    const firstKey = keyCache.keys().next().value;
    keyCache.delete(firstKey);
  }
  keyCache.set(cacheKey, derived);

  return derived;
}

// Generate deterministic salt and IV for searchable fields
function generateSearchComponents(text) {
  const textBuffer = Buffer.from(text, 'utf8');
  const salt = crypto.createHash('sha256').update(textBuffer).digest().subarray(0, SALT_LENGTH);
  const iv = crypto.createHash('sha256').update(salt).digest().subarray(0, IV_LENGTH);
  return { salt, iv };
}

// Encrypt a value with option for searchable encryption
export function encrypt(text, isSearchable = false) {
  if (!text) return text;

  let salt, iv;
  if (isSearchable) {
    const components = generateSearchComponents(text);
    salt = components.salt;
    iv = components.iv;
  } else {
    salt = crypto.randomBytes(SALT_LENGTH);
    iv = crypto.randomBytes(IV_LENGTH);
  }

  return seal(text, salt, iv);
}

function seal(text, salt, iv) {
  const key = deriveKey(salt);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);

  const encrypted = Buffer.concat([
    cipher.update(text, 'utf8'),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  // Layout: salt (16) + iv (12) + authTag (16) + encrypted data
  return Buffer.concat([salt, iv, authTag, encrypted]).toString('base64');
}

// Internal: attempt decryption with a specific secret — throws on auth-tag failure.
function decryptWithSecret(encryptedText, secret) {
  const MIN_ENCRYPTED_LENGTH = SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH + 1;
  const buffer = Buffer.from(encryptedText, 'base64');
  if (buffer.length < MIN_ENCRYPTED_LENGTH) return encryptedText; // plain text / legacy

  const salt      = buffer.subarray(0, SALT_LENGTH);
  const iv        = buffer.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
  const authTag   = buffer.subarray(SALT_LENGTH + IV_LENGTH, SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH);
  const encrypted = buffer.subarray(SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH);

  const key = deriveKey(salt, secret);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

// Decrypt a value — tries ENCRYPTION_SECRET first; if that fails and
// ENCRYPTION_SECRET_PREVIOUS is set (key rotation in progress), falls back
// to the previous secret so data encrypted under either key can be read.
export function decrypt(encryptedText) {
  if (!encryptedText) return encryptedText;

  try {
    return decryptWithSecret(encryptedText, ENCRYPTION_SECRET);
  } catch (primaryError) {
    if (ENCRYPTION_SECRET_PREVIOUS) {
      try {
        return decryptWithSecret(encryptedText, ENCRYPTION_SECRET_PREVIOUS);
      } catch {
        // Both keys failed — fall through
      }
    }
    if (process.env.NODE_ENV === 'development') {
      console.error('Decryption failed:', primaryError);
    }
    return encryptedText;
  }
}

// ─── Registry-driven field helpers ────────────────────────────────────────────
// Used by both Prisma extensions and the encryption scripts, so a field's
// config in `encryptedFields` is the only place that says how it is stored.

/** True when a stored value is review ciphertext (`sharedSalt` fields). */
export function isReviewCiphertext(value) {
  return typeof value === 'string' && value.startsWith(REVIEW_CIPHERTEXT_PREFIX);
}

/**
 * Temporary upgrade switch (#184): `REVIEW_ENCRYPTION_WRITES=off` stores review
 * text readable, so an older version running next to this one never picks up a
 * value it cannot read. Reads always understand both forms.
 */
export function reviewEncryptionWritesEnabled() {
  return String(process.env.REVIEW_ENCRYPTION_WRITES ?? '').trim().toLowerCase() !== 'off';
}

// Prisma.DbNull / JsonNull / AnyNull are marker objects, not data.
const isPrismaNull = (value) => typeof value === 'object' && typeof value?._getName === 'function';

/** Encrypt a value for storage, following its `encryptedFields` config. */
export function encryptField(value, config = {}) {
  if (!config.sharedSalt) return value ? encrypt(value, config.searchable) : value;

  if (value === null || value === undefined || value === '' || isPrismaNull(value)) return value;
  if (!reviewEncryptionWritesEnabled()) return value;
  return seal(config.json ? JSON.stringify(value) : String(value), REVIEW_SALT, crypto.randomBytes(IV_LENGTH));
}

/**
 * Read a stored value, following its `encryptedFields` config. Readable review
 * values are returned untouched without deriving a key. A value that cannot be
 * decrypted is returned as stored, like decrypt() does.
 */
export function decryptField(value, config = {}) {
  if (!config.sharedSalt) return value ? decrypt(value) : value;

  if (!isReviewCiphertext(value)) return value;
  const text = decrypt(value);
  if (!config.json || text === value) return text;
  try {
    return JSON.parse(text);
  } catch {
    return value;
  }
}

// SHA-256 prefix identifying which secret a running service has loaded, without
// exposing the secret itself. Used at startup (see instrumentation.js /
// index.js) and by the rotation/verification scripts so an operator can
// confirm which key is active. Matches the prefix rotate-encryption-key.mjs
// has always printed.
export function keyFingerprint(secret = ENCRYPTION_SECRET) {
  return crypto.createHash('sha256').update(secret).digest('hex').slice(0, 16);
}

// Fields that should be encrypted for each model.
//   searchable — deterministic ciphertext, so equality lookups work
//   sharedSalt — review text: one fixed salt, fast to read in bulk (see above)
//   json       — a Json column: serialised, encrypted, stored as a JSON string
export const encryptedFields = {
  User: {
    email: { searchable: true },
  },
  Account: {
    accountNumber: { searchable: false },
  },
  Transaction: {
    details: { searchable: false },
    description: { searchable: false },
  },
  PlaidItem: {
    accessToken: { searchable: false },
  },
  PlaidTransaction: {
    // Bank-sync review rows, Plaid and Enable Banking (#184). The last two can
    // quote the merchant. rawJson is encrypted by hand in the sync workers.
    name: { searchable: false, sharedSalt: true },
    merchantName: { searchable: false, sharedSalt: true },
    classificationReasoning: { searchable: false, sharedSalt: true },
    processingError: { searchable: false, sharedSalt: true },
  },
  StagedImportRow: {
    // Import review rows (#184). updateDiff holds old and new descriptions.
    description: { searchable: false, sharedSalt: true },
    details: { searchable: false, sharedSalt: true },
    rawData: { searchable: false, sharedSalt: true, json: true },
    updateDiff: { searchable: false, sharedSalt: true, json: true },
  },
  RecurringCharge: {
    // Human-readable merchant name for a detected subscription. Grouping/lookup
    // is done on the non-encrypted descriptionHash, so this never needs to be
    // searchable.
    merchantLabel: { searchable: false },
  },
  EnableBankingAccount: {
    // Enable Banking (#132): the account IBAN returned at session creation.
    // Matching uses the plaintext ibanLast4 column, so never searchable.
    iban: { searchable: false },
  },
  EnableBankingCredential: {
    // Per-tenant Enable Banking app (#148). The private key is write-only (no
    // API returns it); app-change comparison uses the plaintext appIdHash.
    appId: { searchable: false },
    privateKey: { searchable: false },
  },
  EnableBankingCredentialEvent: {
    appId: { searchable: false },
  },
  EtoroConnection: {
    // eToro Read key pair (#143). Never returned by any API (keyLast4 only);
    // wiped to '' when the connection is removed.
    apiKey: { searchable: false },
    userKey: { searchable: false },
  },
  SignupInvite: {
    // Invite-only sign-up allowlist (#99). Searchable (deterministic) like
    // User.email so the gate can look an invite up by normalized address.
    email: { searchable: true },
  },
  UserSession: {
    // Signed-in device data (#156): user-agent summary and IP. Never logged.
    userAgent: { searchable: false },
    ipAddress: { searchable: false },
  },
};
