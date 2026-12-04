/**
 * Integration token access policy (#84).
 *
 * Integration tokens (`Authorization: Bearer bliss_…`) never carry their own
 * permission model. They resolve to a req.user with a capped role — `viewer`
 * for READ_ONLY, `member` for READ_WRITE, never `admin` — so every existing
 * viewer rule and admin check applies to them unchanged. This module adds the
 * one thing roles cannot express: a small central denylist of non-admin routes
 * a token must never reach (sessions, user profiles, token management, the
 * Plaid connection lifecycle, and account/category/tenant writes). A short,
 * method-scoped exact-path allowance (INTEGRATION_WRITE_ALLOWED) carves the
 * account and bank *creates* back out of it (#98).
 *
 * PURE MODULE: no Node built-ins, no Prisma. It is imported both by withAuth
 * (Node runtime) and by the root Next.js middleware.js (Edge runtime).
 *
 * Every new route under pages/api must be classified in
 * __tests__/unit/middleware/integrationRouteMatrix.data.ts; integrationRouteMatrix.test.ts
 * fails when a route has no asserted outcome for integration tokens.
 */

export const TOKEN_PREFIX = 'bliss_';

export const INTEGRATION_ACCESS_LEVELS = ['READ_ONLY', 'READ_WRITE'];

export const NOT_AVAILABLE_TO_INTEGRATIONS = 'NOT_AVAILABLE_TO_INTEGRATIONS';

/**
 * Denied path prefixes, matched on whole path segments. `methods: 'ALL'`
 * blocks every method; `methods: 'NON_GET'` blocks everything except GET
 * (and HEAD, which Next serves through the GET handler).
 */
export const INTEGRATION_DENYLIST = Object.freeze([
  // Sessions, sign-in, password changes.
  { prefix: '/api/auth', methods: 'ALL' },
  // A member can edit their own profile; a token must not edit the creating admin's.
  { prefix: '/api/users', methods: 'ALL' },
  // Tokens cannot manage tokens.
  { prefix: '/api/integrations', methods: 'ALL' },
  // …nor mint them through OAuth (#89): consent is for signed-in users only.
  { prefix: '/api/oauth', methods: 'ALL' },
  // Invite-only sign-up allowlist (#99): operator-only (ADMIN_API_KEY).
  { prefix: '/api/admin/invites', methods: 'ALL' },
  // Plaid connection lifecycle. The review queue (/api/plaid/transactions/*)
  // stays available to read-write tokens.
  { prefix: '/api/plaid/create-link-token', methods: 'ALL' },
  { prefix: '/api/plaid/exchange-public-token', methods: 'ALL' },
  { prefix: '/api/plaid/disconnect', methods: 'ALL' },
  { prefix: '/api/plaid/rotate-token', methods: 'ALL' },
  { prefix: '/api/plaid/items/hard-delete', methods: 'ALL' },
  { prefix: '/api/plaid/resync', methods: 'ALL' },
  { prefix: '/api/plaid/sync-accounts', methods: 'ALL' },
  { prefix: '/api/plaid/fetch-historical', methods: 'ALL' },
  // PATCH resets connection status after re-auth — lifecycle, not data.
  { prefix: '/api/plaid/items', methods: 'NON_GET' },
  // Enable Banking connection lifecycle (#132): connect, callback, mapping,
  // sync and disconnect act on a person's own PSD2 consent. A prefix is fine
  // on the denylist (the no-prefix rule is for INTEGRATION_WRITE_ALLOWED).
  { prefix: '/api/enablebanking', methods: 'ALL' },
  // eToro copy trading connections and the convert action (#143): session only.
  { prefix: '/api/etoro', methods: 'ALL' },
  // No account/category/tenant writes for tokens (account create excepted,
  // see INTEGRATION_WRITE_ALLOWED).
  { prefix: '/api/accounts', methods: 'NON_GET' },
  { prefix: '/api/categories', methods: 'NON_GET' },
  { prefix: '/api/tenants', methods: 'NON_GET' },
  // FX rates are a global table shared by every tenant (#78 H4).
  { prefix: '/api/currency-rates', methods: 'NON_GET' },
]);

/**
 * Exact (normalised) paths where a read-only token may POST (#89). The MCP
 * endpoint is JSON-RPC over POST but never writes by itself: every tool calls
 * the real REST route over loopback, where this viewer rule applies again.
 * Exact match only — never a prefix.
 */
export const VIEWER_POST_ALLOWED = Object.freeze(['/api/mcp']);

/**
 * Exact (normalised) path + method pairs a token may reach even though a
 * denylist prefix covers them (#98): creating banks and manual accounts, so an
 * agent can set up a workspace. `/api/accounts` serves GET/POST/PUT/DELETE on
 * the same path, so entries are method-scoped — PUT/DELETE stay denied.
 * Exact match only — never a prefix. A prefix-style entry here is a review
 * blocker. Read-only tokens are still refused by withAuth's viewer rule.
 */
export const INTEGRATION_WRITE_ALLOWED = Object.freeze([
  Object.freeze({ path: '/api/accounts', methods: Object.freeze(['POST']) }),
  Object.freeze({ path: '/api/banks', methods: Object.freeze(['POST']) }),
]);

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/**
 * Normalise a request URL to a comparable API path: query string and fragment
 * removed, percent-decoded, lowercased, duplicate and trailing slashes
 * dropped, and `.` / `..` segments resolved. This closes the obvious bypasses
 * (`/api/Users`, `/api//users/`, `/api/%75sers`, `/api/x/../users`).
 *
 * @param {string|undefined|null} url
 * @returns {string}
 */
export function normalizeApiPath(url) {
  if (typeof url !== 'string' || url.length === 0) return '';

  let path = url.split('?')[0].split('#')[0];
  // Absolute URLs (some proxies) → keep only the pathname.
  const schemeMatch = path.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i);
  if (schemeMatch) path = path.slice(schemeMatch[0].length);

  const out = [];
  for (const raw of path.replace(/\\/g, '/').split('/')) {
    const segment = safeDecode(raw).toLowerCase();
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      out.pop();
      continue;
    }
    out.push(segment);
  }
  return `/${out.join('/')}`;
}

function matchesPrefix(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * @param {string} url     Raw request URL or path.
 * @param {string} method  HTTP method.
 * @returns {boolean} true when this exact path + method is on
 *   INTEGRATION_WRITE_ALLOWED.
 */
export function isIntegrationWriteAllowed(url, method) {
  const path = normalizeApiPath(url);
  const upper = String(method || '').toUpperCase();
  return INTEGRATION_WRITE_ALLOWED.some((entry) => entry.path === path && entry.methods.includes(upper));
}

/**
 * @param {string} url     Raw request URL or path.
 * @param {string} method  HTTP method.
 * @returns {boolean} true when an integration token must be refused.
 */
export function isDeniedForIntegration(url, method) {
  const path = normalizeApiPath(url);
  // Fail closed: a token request whose path cannot be determined is refused.
  if (!path || path === '/') return true;

  const upper = String(method || 'GET').toUpperCase();
  if (isIntegrationWriteAllowed(path, upper)) return false;
  const isRead = upper === 'GET' || upper === 'HEAD';

  return INTEGRATION_DENYLIST.some(({ prefix, methods }) => {
    if (!matchesPrefix(path, prefix)) return false;
    return methods === 'ALL' || !isRead;
  });
}

/**
 * Role a token acts with. READ_ONLY → viewer. READ_WRITE → member, unless the
 * creating user has since been demoted to viewer, in which case viewer: an
 * integration never exceeds its creator's current rights. Never `admin`.
 *
 * @param {string} creatorRole
 * @param {string} accessLevel
 * @returns {'viewer'|'member'}
 */
export function effectiveRole(creatorRole, accessLevel) {
  if (accessLevel !== 'READ_WRITE') return 'viewer';
  if (creatorRole === 'viewer') return 'viewer';
  return 'member';
}

/**
 * @param {string} url     Raw request URL or path.
 * @param {string} method  HTTP method.
 * @returns {boolean} true when a read-only (viewer) token may send this
 *   non-GET request anyway. Only POST to an exact VIEWER_POST_ALLOWED path.
 */
export function isViewerPostAllowed(url, method) {
  if (String(method || '').toUpperCase() !== 'POST') return false;
  return VIEWER_POST_ALLOWED.includes(normalizeApiPath(url));
}

const INTEGRATION_BEARER = /^bearer\s+(bliss_.*)$/i;

/**
 * Extract a Bliss integration token from an Authorization header. The scheme
 * is case-insensitive (RFC 7235); the token itself must start with `bliss_`.
 *
 * @param {string|undefined} authHeader
 * @returns {string|null} the raw token, or null when the header is not one.
 */
export function extractIntegrationToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const match = authHeader.match(INTEGRATION_BEARER);
  return match ? match[1] : null;
}

/**
 * @param {string|undefined} authHeader
 * @returns {boolean} true when the header carries a Bliss integration token.
 */
export function isIntegrationToken(authHeader) {
  return extractIntegrationToken(authHeader) !== null;
}

const TOKEN_IN_TEXT = /bliss_(?:[A-Za-z0-9]{8}|rt)_[A-Za-z0-9]{8,}/g;

/**
 * Redact integration tokens and OAuth refresh tokens (`bliss_rt_…`, #89)
 * from free text before it is logged.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function redactIntegrationTokens(text) {
  return String(text ?? '').replace(TOKEN_IN_TEXT, 'bliss_[redacted]');
}
