import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { validateEnv, MIN_SECRET_LENGTH } from '../../../utils/validateEnv.js';

describe('validateEnv', () => {
  const savedEnv: Record<string, string | undefined> = {};

  // Keys that validateEnv reads
  const envKeys = [
    'NODE_ENV',
    'DATABASE_URL',
    'JWT_SECRET_CURRENT',
    'ENCRYPTION_SECRET',
    'INTERNAL_API_KEY',
    'NEXTAUTH_SECRET',
    'BACKEND_URL',
    'PLAID_CLIENT_ID',
    'PLAID_SECRET',
    'REDIS_URL',
    'SENTRY_DSN',
    'ENABLE_BANKING_APP_ID',
    'ENABLE_BANKING_PRIVATE_KEY',
    'ENABLE_BANKING_PRIVATE_KEY_PATH',
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    // Save all env vars we will modify
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
  });

  afterEach(() => {
    // Restore env vars
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  /**
   * Sets all required env vars to valid values.
   * Every secret is >= MIN_SECRET_LENGTH — the length floor is an error, so
   * shorter fixtures would make every unrelated assertion below fail.
   */
  function setAllRequired() {
    process.env.DATABASE_URL = 'postgresql://localhost:5432/bliss';
    process.env.JWT_SECRET_CURRENT = 'a-real-secret-key-for-testing-32c';
    process.env.ENCRYPTION_SECRET = 'test-secret-that-is-exactly-32-by';
    process.env.INTERNAL_API_KEY = 'a-real-internal-api-key-32-chars!';
    process.env.NEXTAUTH_SECRET = 'a-nextauth-secret-of-32-chars-ok!';
  }

  /** Sets all optional vars too */
  function setAllOptional() {
    process.env.BACKEND_URL = 'http://localhost:3001';
    process.env.PLAID_CLIENT_ID = 'plaid-client-id';
    process.env.PLAID_SECRET = 'plaid-secret';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.SENTRY_DSN = 'https://sentry.io/dsn';
  }

  describe('when all required vars are set', () => {
    it('does not throw or warn on errors', () => {
      setAllRequired();
      setAllOptional();
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      // Should not have any error-level warnings (may have optional warnings)
      const errorWarns = warnSpy.mock.calls.filter((c) =>
        String(c[0]).includes('validation failed'),
      );
      expect(errorWarns).toHaveLength(0);
      warnSpy.mockRestore();
    });
  });

  describe('optional vars warnings', () => {
    it('warns when BACKEND_URL is missing', () => {
      setAllRequired();
      delete process.env.BACKEND_URL;
      process.env.PLAID_CLIENT_ID = 'x';
      process.env.PLAID_SECRET = 'x';
      process.env.REDIS_URL = 'redis://localhost';
      process.env.SENTRY_DSN = 'https://sentry.io';
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('BACKEND_URL'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('warns when Plaid credentials are missing', () => {
      setAllRequired();
      setAllOptional();
      delete process.env.PLAID_CLIENT_ID;
      delete process.env.PLAID_SECRET;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('Plaid'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('warns that retired Enable Banking env vars are ignored (#148)', () => {
      setAllRequired();
      setAllOptional();
      process.env.ENABLE_BANKING_APP_ID = 'app';
      process.env.ENABLE_BANKING_PRIVATE_KEY_PATH = '/keys/eb.pem';
      delete process.env.ENABLE_BANKING_PRIVATE_KEY;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      const msg = msgs.find((m) => m.includes('ENABLE_BANKING_APP_ID'));
      expect(msg).toContain('ENABLE_BANKING_PRIVATE_KEY_PATH');
      expect(msg).toContain('Settings → Bank sync');
      expect(msg).not.toContain('/keys/eb.pem');
      warnSpy.mockRestore();
    });

    it('does not mention Enable Banking when no retired env var is set', () => {
      setAllRequired();
      setAllOptional();
      delete process.env.ENABLE_BANKING_APP_ID;
      delete process.env.ENABLE_BANKING_PRIVATE_KEY;
      delete process.env.ENABLE_BANKING_PRIVATE_KEY_PATH;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('ENABLE_BANKING'))).toBe(false);
      warnSpy.mockRestore();
    });

    it('warns when REDIS_URL is missing', () => {
      setAllRequired();
      setAllOptional();
      delete process.env.REDIS_URL;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('REDIS_URL'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('warns when SENTRY_DSN is missing', () => {
      setAllRequired();
      setAllOptional();
      delete process.env.SENTRY_DSN;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('SENTRY_DSN'))).toBe(true);
      warnSpy.mockRestore();
    });
  });

  describe('missing critical vars (development)', () => {
    it('warns (does not throw) on missing DATABASE_URL in dev', () => {
      setAllRequired();
      delete process.env.DATABASE_URL;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('DATABASE_URL'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('warns on missing JWT_SECRET_CURRENT in dev', () => {
      setAllRequired();
      delete process.env.JWT_SECRET_CURRENT;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('JWT_SECRET_CURRENT'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('warns on missing ENCRYPTION_SECRET in dev', () => {
      setAllRequired();
      delete process.env.ENCRYPTION_SECRET;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('ENCRYPTION_SECRET'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('warns on missing INTERNAL_API_KEY in dev', () => {
      setAllRequired();
      delete process.env.INTERNAL_API_KEY;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('INTERNAL_API_KEY'))).toBe(true);
      warnSpy.mockRestore();
    });
  });

  describe('missing critical vars (production)', () => {
    it('throws on missing DATABASE_URL', () => {
      setAllRequired();
      delete process.env.DATABASE_URL;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('Environment validation failed');
      expect(() => validateEnv()).toThrow('DATABASE_URL');
      warnSpy.mockRestore();
    });

    it('throws on missing JWT_SECRET_CURRENT', () => {
      setAllRequired();
      delete process.env.JWT_SECRET_CURRENT;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('JWT_SECRET_CURRENT');
      warnSpy.mockRestore();
    });

    it('throws on missing ENCRYPTION_SECRET', () => {
      setAllRequired();
      delete process.env.ENCRYPTION_SECRET;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('ENCRYPTION_SECRET');
      warnSpy.mockRestore();
    });

    it('throws on missing INTERNAL_API_KEY', () => {
      setAllRequired();
      delete process.env.INTERNAL_API_KEY;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('INTERNAL_API_KEY');
      warnSpy.mockRestore();
    });

    it('throws on missing NEXTAUTH_SECRET', () => {
      setAllRequired();
      delete process.env.NEXTAUTH_SECRET;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('NEXTAUTH_SECRET');
      warnSpy.mockRestore();
    });
  });

  describe('unsafe default values in production', () => {
    it('throws when JWT_SECRET_CURRENT is an unsafe default', () => {
      setAllRequired();
      process.env.JWT_SECRET_CURRENT = 'changeme';
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('JWT_SECRET_CURRENT must not use a default value');
      warnSpy.mockRestore();
    });

    it('throws when JWT_SECRET_CURRENT is "your-secret-key"', () => {
      setAllRequired();
      process.env.JWT_SECRET_CURRENT = 'your-secret-key';
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('JWT_SECRET_CURRENT must not use a default value');
      warnSpy.mockRestore();
    });

    it('throws when INTERNAL_API_KEY is an unsafe default', () => {
      setAllRequired();
      process.env.INTERNAL_API_KEY = 'your-default-api-key';
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('INTERNAL_API_KEY must not use a default value');
      warnSpy.mockRestore();
    });

    it('does not throw for unsafe defaults in development', () => {
      setAllRequired();
      process.env.JWT_SECRET_CURRENT = 'changeme';
      process.env.INTERNAL_API_KEY = 'your-default-api-key';
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      warnSpy.mockRestore();
    });
  });

  describe('secret strength (minimum length)', () => {
    const shortSecret = 'too-short';

    it.each([
      'ENCRYPTION_SECRET',
      'JWT_SECRET_CURRENT',
      'NEXTAUTH_SECRET',
      'INTERNAL_API_KEY',
    ])('throws in production when %s is shorter than the minimum', (key) => {
      setAllRequired();
      setAllOptional();
      process.env[key] = shortSecret;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow(
        new RegExp(`${key} must be at least ${MIN_SECRET_LENGTH} characters`),
      );
      warnSpy.mockRestore();
    });

    it('warns instead of throwing in development', () => {
      setAllRequired();
      setAllOptional();
      process.env.INTERNAL_API_KEY = shortSecret;
      process.env.NODE_ENV = 'development';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      const msgs = warnSpy.mock.calls.map((c) => String(c[0]));
      expect(msgs.some((m) => m.includes('INTERNAL_API_KEY must be at least'))).toBe(true);
      warnSpy.mockRestore();
    });

    it('accepts a secret exactly at the minimum length', () => {
      setAllRequired();
      setAllOptional();
      process.env.INTERNAL_API_KEY = 'x'.repeat(MIN_SECRET_LENGTH);
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      warnSpy.mockRestore();
    });

    it('reports the missing-var error, not a length error, when a secret is absent', () => {
      setAllRequired();
      setAllOptional();
      delete process.env.NEXTAUTH_SECRET;
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).toThrow('NEXTAUTH_SECRET is required');
      try {
        validateEnv();
      } catch (e) {
        expect((e as Error).message).not.toContain('NEXTAUTH_SECRET must be at least');
      }
      warnSpy.mockRestore();
    });

    it('passes for the lengths scripts/setup.sh generates (48/48/48/32)', () => {
      setAllRequired();
      setAllOptional();
      process.env.ENCRYPTION_SECRET = 'e'.repeat(48);
      process.env.JWT_SECRET_CURRENT = 'j'.repeat(48);
      process.env.NEXTAUTH_SECRET = 'n'.repeat(48);
      process.env.INTERNAL_API_KEY = 'i'.repeat(32);
      process.env.NODE_ENV = 'production';

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(() => validateEnv()).not.toThrow();
      warnSpy.mockRestore();
    });
  });

  describe('REVIEW_ENCRYPTION_WRITES (#184)', () => {
    afterEach(() => { delete process.env.REVIEW_ENCRYPTION_WRITES; });

    it.each([
      ['off', /stored readable/],
      ['false', /is not "on" or "off" — encryption stays on/],
      ['on', null],
      ['', null],
    ])('%j', (value, expected) => {
      setAllRequired();
      setAllOptional();
      process.env.REVIEW_ENCRYPTION_WRITES = value;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      validateEnv();
      const lines = warnSpy.mock.calls.flat().filter((l) => String(l).includes('REVIEW_ENCRYPTION_WRITES'));
      warnSpy.mockRestore();
      if (expected) expect(lines.join()).toMatch(expected);
      else expect(lines).toEqual([]);
    });
  });
});
