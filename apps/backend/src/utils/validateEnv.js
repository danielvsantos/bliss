const logger = require('./logger');
const { retiredEnvVars } = require('@bliss/shared/enablebanking');
const { parseCreditsPerMinute, DEFAULT_CREDITS_PER_MINUTE } = require('../config/twelveDataCredits');

const UNSAFE_DEFAULTS = ['your-default-api-key', 'your-secret-key', 'changeme'];

// Minimum length for the secrets that guard everything else. Length only — no
// entropy heuristic, which produces false negatives on legitimately random
// strings and would be a boot-time landmine on a running instance.
// scripts/setup.sh generates 48/48/48/32, so real installs pass.
// Keep in sync with apps/api/utils/validateEnv.js.
const MIN_SECRET_LENGTH = 32;

/**
 * Push a length error for a secret that is present but too short.
 * Missing values are reported separately by the caller.
 */
function checkSecretLength(name, value, errors) {
  if (value && value.length < MIN_SECRET_LENGTH) {
    errors.push(
      `${name} must be at least ${MIN_SECRET_LENGTH} characters (got ${value.length}). ` +
        'Generate one with: openssl rand -base64 48'
    );
  }
}

const SUPPORTED_LLM_PROVIDERS = ['gemini', 'openai', 'anthropic'];
const EMBEDDING_CAPABLE_PROVIDERS = ['gemini', 'openai'];

// FX-rate provider abstraction (mirrors STOCK_PROVIDER). Twelve Data is the
// default and also powers equity/crypto pricing; CurrencyLayer is legacy.
const SUPPORTED_CURRENCY_PROVIDERS = ['TWELVE_DATA', 'CURRENCYLAYER'];

/**
 * Resolve the active FX-rate provider using the same precedence as
 * currencyService.resolveCurrencyProvider(): explicit CURRENCY_PROVIDER wins,
 * else prefer Twelve Data when its key is present, else CurrencyLayer when its
 * key is present, else default to Twelve Data.
 * @returns {'TWELVE_DATA'|'CURRENCYLAYER'}
 */
function resolveCurrencyProvider() {
  const explicit = (process.env.CURRENCY_PROVIDER || '').trim().toUpperCase();
  if (explicit && SUPPORTED_CURRENCY_PROVIDERS.includes(explicit)) return explicit;
  if (process.env.TWELVE_DATA_API_KEY) return 'TWELVE_DATA';
  if (process.env.CURRENCYLAYER_API_KEY) return 'CURRENCYLAYER';
  return 'TWELVE_DATA';
}

const PROVIDER_KEY_VAR = {
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
};

/**
 * Validate multi-LLM provider configuration.
 *
 * Writes into `errors` (fatal) and `warnings` (non-fatal) arrays. The caller
 * decides whether to throw based on NODE_ENV.
 *
 * Rules:
 *   - LLM_PROVIDER, if set, must be one of gemini | openai | anthropic.
 *   - EMBEDDING_PROVIDER, if set, must be gemini | openai. Anthropic is
 *     rejected because it has no embedding API.
 *   - LLM_PROVIDER=anthropic requires EMBEDDING_PROVIDER to be explicitly set
 *     (to gemini or openai).
 *   - The API key matching LLM_PROVIDER is warned-if-missing (graceful
 *     degradation, matches the existing GEMINI_API_KEY behaviour).
 *   - The API key matching EMBEDDING_PROVIDER (when different from the
 *     primary) is a hard error — the operator explicitly asked for it.
 */
function validateLlmConfig({ errors, warnings }) {
  const primary = (process.env.LLM_PROVIDER || 'gemini').toLowerCase();
  const explicitEmbedding = process.env.EMBEDDING_PROVIDER;
  const embedding = (explicitEmbedding || primary).toLowerCase();

  if (!SUPPORTED_LLM_PROVIDERS.includes(primary)) {
    errors.push(
      `LLM_PROVIDER="${primary}" is invalid. Supported: ${SUPPORTED_LLM_PROVIDERS.join(', ')}`
    );
    return;
  }

  // If primary=anthropic and embedding was defaulted (not explicitly set), the
  // operator omitted a required value. Emit the specific guidance so they know
  // they need to add EMBEDDING_PROVIDER rather than the generic "anthropic is
  // not an embedding provider" message.
  if (primary === 'anthropic' && !explicitEmbedding) {
    errors.push(
      'LLM_PROVIDER=anthropic requires EMBEDDING_PROVIDER to be set explicitly ' +
        '(to "gemini" or "openai"), because Anthropic has no embedding API.'
    );
    return;
  }

  if (embedding === 'anthropic') {
    errors.push(
      'EMBEDDING_PROVIDER cannot be "anthropic" — Anthropic has no embedding API. ' +
        'Set EMBEDDING_PROVIDER to "gemini" or "openai".'
    );
    return;
  }

  if (!EMBEDDING_CAPABLE_PROVIDERS.includes(embedding)) {
    errors.push(
      `EMBEDDING_PROVIDER="${embedding}" is invalid. Supported: ${EMBEDDING_CAPABLE_PROVIDERS.join(', ')}`
    );
    return;
  }

  // Primary-provider key: warn-if-missing (graceful degradation).
  const primaryKeyVar = PROVIDER_KEY_VAR[primary];
  if (!process.env[primaryKeyVar]) {
    warnings.push(
      `${primaryKeyVar} not set — AI classification and insights will be unavailable ` +
        `(LLM_PROVIDER=${primary}).`
    );
  }

  // Embedding-provider key (only when it differs from the primary): hard error.
  // The operator explicitly opted in to a second provider.
  if (embedding !== primary) {
    const embeddingKeyVar = PROVIDER_KEY_VAR[embedding];
    if (!process.env[embeddingKeyVar]) {
      errors.push(
        `${embeddingKeyVar} is required when EMBEDDING_PROVIDER=${embedding} ` +
          '(you opted in explicitly).'
      );
    }
  }
}

/**
 * Validates required environment variables at startup.
 * In production: throws on missing critical vars.
 * In development: logs warnings.
 */
function validateEnv() {
  const isProduction = process.env.NODE_ENV === 'production';
  const errors = [];
  const warnings = [];

  // ─── Critical (required in all environments) ─────────────────────────────
  if (!process.env.DATABASE_URL) {
    errors.push('DATABASE_URL is required');
  }
  if (!process.env.REDIS_URL) {
    errors.push('REDIS_URL is required');
  }

  // ─── Security-sensitive (must not use defaults in production) ─────────────
  const apiKey = process.env.INTERNAL_API_KEY;
  if (!apiKey) {
    errors.push('INTERNAL_API_KEY is required');
  } else if (isProduction && UNSAFE_DEFAULTS.includes(apiKey)) {
    errors.push('INTERNAL_API_KEY must not use a default value in production');
  }

  const encryptionSecret = process.env.ENCRYPTION_SECRET;
  if (!encryptionSecret) {
    errors.push('ENCRYPTION_SECRET is required');
  }

  // ─── Secret strength ─────────────────────────────────────────────────────
  // The backend reads only these two of the four; the API layer validates all
  // four (JWT_SECRET_CURRENT and NEXTAUTH_SECRET are not part of this service).
  checkSecretLength('ENCRYPTION_SECRET', encryptionSecret, errors);
  checkSecretLength('INTERNAL_API_KEY', apiKey, errors);

  // ─── LLM provider configuration ──────────────────────────────────────────
  validateLlmConfig({ errors, warnings });

  // ─── Optional integrations ───────────────────────────────────────────────
  if (!process.env.TWELVE_DATA_API_KEY) {
    warnings.push('TWELVE_DATA_API_KEY not set — stock price fetching will be unavailable');
  }
  if (Number.isNaN(parseCreditsPerMinute(process.env.TWELVE_DATA_CREDITS_PER_MINUTE))) {
    warnings.push(
      `TWELVE_DATA_CREDITS_PER_MINUTE="${process.env.TWELVE_DATA_CREDITS_PER_MINUTE}" is not a positive integer — ` +
      `using the default of ${DEFAULT_CREDITS_PER_MINUTE} credits/min`,
    );
  }

  // FX-rate provider: validate CURRENCY_PROVIDER and warn (do not error — this
  // matches STOCK_PROVIDER's leniency) when the resolved provider has no key,
  // in which case automatic FX rate fetching is disabled but manual currency
  // rate entry via /api/currency-rates still works.
  const rawCurrencyProvider = (process.env.CURRENCY_PROVIDER || '').trim().toUpperCase();
  if (rawCurrencyProvider && !SUPPORTED_CURRENCY_PROVIDERS.includes(rawCurrencyProvider)) {
    warnings.push(
      `CURRENCY_PROVIDER="${process.env.CURRENCY_PROVIDER}" is not recognised. ` +
        `Supported: ${SUPPORTED_CURRENCY_PROVIDERS.join(', ')} (default TWELVE_DATA). ` +
        'Falling back to auto-detection.'
    );
  }
  const activeCurrencyProvider = resolveCurrencyProvider();
  if (activeCurrencyProvider === 'TWELVE_DATA' && !process.env.TWELVE_DATA_API_KEY) {
    warnings.push(
      'CURRENCY_PROVIDER=TWELVE_DATA but TWELVE_DATA_API_KEY is not set — ' +
        'automatic FX rate fetching will be unavailable (manual entry still works).'
    );
  } else if (activeCurrencyProvider === 'CURRENCYLAYER' && !process.env.CURRENCYLAYER_API_KEY) {
    warnings.push(
      'CURRENCY_PROVIDER=CURRENCYLAYER but CURRENCYLAYER_API_KEY is not set — ' +
        'automatic FX rate fetching will be unavailable (manual entry still works).'
    );
  }
  if (!process.env.PLAID_CLIENT_ID || !process.env.PLAID_SECRET) {
    warnings.push('Plaid credentials not set — Plaid integration will be unavailable');
  }
  if (!process.env.SENTRY_DSN) {
    warnings.push('SENTRY_DSN not set — error tracking will be disabled');
  }
  // Enable Banking credentials are per tenant since #148: the deployment-level
  // app is retired and never read, so leftovers are worth a warning.
  const retired = retiredEnvVars();
  if (retired.length > 0) {
    warnings.push(
      `${retired.join(' / ')} ${retired.length === 1 ? 'is' : 'are'} ignored — Enable Banking credentials are ` +
        'per tenant now: enter them in Settings → Bank sync, then remove these variables.'
    );
  }

  // ─── Review text encryption (#184) ───────────────────────────────────────
  const reviewWrites = (process.env.REVIEW_ENCRYPTION_WRITES ?? '').trim().toLowerCase();
  if (reviewWrites === 'off') {
    warnings.push(
      'REVIEW_ENCRYPTION_WRITES=off — new bank-sync and import review rows are stored readable. ' +
        'Remove it once every instance runs this version (docs/guides/upgrade-encrypted-review-data.md).'
    );
  } else if (reviewWrites && reviewWrites !== 'on') {
    warnings.push(`REVIEW_ENCRYPTION_WRITES="${process.env.REVIEW_ENCRYPTION_WRITES}" is not "on" or "off" — encryption stays on`);
  }

  // ─── Report ──────────────────────────────────────────────────────────────
  for (const w of warnings) {
    logger.warn(`[env] ${w}`);
  }

  if (errors.length > 0) {
    const msg = `Environment validation failed:\n  - ${errors.join('\n  - ')}`;
    if (isProduction) {
      throw new Error(msg);
    }
    logger.warn(`[env] ${msg}`);
  }
}

module.exports = {
  validateEnv,
  // Exported for test isolation
  validateLlmConfig,
  resolveCurrencyProvider,
  SUPPORTED_LLM_PROVIDERS,
  EMBEDDING_CAPABLE_PROVIDERS,
  SUPPORTED_CURRENCY_PROVIDERS,
  PROVIDER_KEY_VAR,
  MIN_SECRET_LENGTH,
};
