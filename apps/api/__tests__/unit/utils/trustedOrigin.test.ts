import { describe, it, expect, vi, afterEach } from 'vitest';

import { isTrustedOrigin, isUntrustedCookieWrite, requireTrustedOrigin } from '../../../utils/trustedOrigin.js';

const saved = { NODE_ENV: process.env.NODE_ENV, FRONTEND_URL: process.env.FRONTEND_URL };

function req(headers: Record<string, string>) {
  return { headers } as any;
}

afterEach(() => {
  process.env.NODE_ENV = saved.NODE_ENV;
  process.env.FRONTEND_URL = saved.FRONTEND_URL;
});

describe('trustedOrigin (#156)', () => {
  it('accepts the configured frontend origin, ignoring a trailing slash in FRONTEND_URL', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.blissfinance.co/';
    expect(isTrustedOrigin(req({ origin: 'https://app.blissfinance.co' }))).toBe(true);
  });

  it('rejects a foreign Origin even when the Referer is trusted', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.blissfinance.co';
    expect(isTrustedOrigin(req({ origin: 'https://evil.example', referer: 'https://app.blissfinance.co/x' }))).toBe(false);
  });

  it('rejects the opaque "null" origin', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.blissfinance.co';
    expect(isTrustedOrigin(req({ origin: 'null' }))).toBe(false);
  });

  it('falls back to the Referer origin when Origin is absent', () => {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = 'https://app.blissfinance.co';
    expect(isTrustedOrigin(req({ referer: 'https://app.blissfinance.co/settings' }))).toBe(true);
    expect(isTrustedOrigin(req({ referer: 'https://evil.example/' }))).toBe(false);
  });

  it('rejects a request with neither header', () => {
    expect(isTrustedOrigin(req({}))).toBe(false);
  });

  it('trusts localhost dev servers outside production only', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.FRONTEND_URL;
    expect(isTrustedOrigin(req({ origin: 'http://localhost:8080' }))).toBe(true);
    process.env.NODE_ENV = 'production';
    expect(isTrustedOrigin(req({ origin: 'http://localhost:8080' }))).toBe(false);
  });

  it('requireTrustedOrigin answers 403 UNTRUSTED_ORIGIN', () => {
    const res: any = { status: vi.fn(() => res), json: vi.fn(() => res) };
    expect(requireTrustedOrigin(req({ origin: 'https://evil.example' }), res)).toBe(false);
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'UNTRUSTED_ORIGIN' }));
  });
});

describe('isUntrustedCookieWrite (#78 H2)', () => {
  const FRONT = 'https://app.blissfinance.co';

  function prod() {
    process.env.NODE_ENV = 'production';
    process.env.FRONTEND_URL = FRONT;
  }

  it('allows the trusted frontend Origin', () => {
    prod();
    expect(isUntrustedCookieWrite(req({ origin: FRONT }))).toBe(false);
  });

  it('refuses a foreign Origin (a cross-site form POST)', () => {
    prod();
    expect(isUntrustedCookieWrite(req({ origin: 'https://evil.example' }))).toBe(true);
  });

  it('refuses the opaque "null" Origin and a malformed one', () => {
    prod();
    expect(isUntrustedCookieWrite(req({ origin: 'null' }))).toBe(true);
    expect(isUntrustedCookieWrite(req({ origin: 'not a url' }))).toBe(true);
  });

  it('refuses a foreign Origin even with a trusted Referer', () => {
    prod();
    expect(isUntrustedCookieWrite(req({ origin: 'https://evil.example', referer: `${FRONT}/x` }))).toBe(true);
  });

  it('falls back to the Referer when Origin is absent', () => {
    prod();
    expect(isUntrustedCookieWrite(req({ referer: `${FRONT}/transactions` }))).toBe(false);
    expect(isUntrustedCookieWrite(req({ referer: 'https://evil.example/x' }))).toBe(true);
  });

  it('allows a request with neither header (a non-browser client)', () => {
    prod();
    expect(isUntrustedCookieWrite(req({}))).toBe(false);
  });

  it('does not trust the dev localhost origins in production', () => {
    prod();
    expect(isUntrustedCookieWrite(req({ origin: 'http://localhost:8080' }))).toBe(true);
  });
});
