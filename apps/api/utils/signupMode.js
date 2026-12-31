/**
 * Sign-up mode (#99, #162): who may create a new tenant on this instance.
 *
 *   SIGNUP_MODE unset / '' / 'open'  → open (anyone; the self-host default)
 *   SIGNUP_MODE = 'invite_only'      → only an email with an unused SignupInvite
 *   SIGNUP_MODE = 'claim'            → open until the first workspace exists,
 *                                      then the same as invite_only
 *   any other non-empty value        → invite_only (FAIL CLOSED)
 *
 * A typo such as `invite-only` locks sign-up rather than silently leaving it
 * open; validateEnv.js warns about it at boot.
 *
 * This module is the ONLY reader of `process.env.SIGNUP_MODE`, and it reads
 * on every call (never cached at module load) so operators and tests can
 * toggle the mode without a restart.
 *
 * It only knows the configured mode. Whether a `claim` instance is still
 * unclaimed lives in the database: ask services/signupGate.service.js.
 */

const OPEN = 'open';
const INVITE_ONLY = 'invite_only';
const CLAIM = 'claim';

function rawSignupMode() {
  return (process.env.SIGNUP_MODE ?? '').trim().toLowerCase();
}

/** @returns {'open'|'invite_only'|'claim'} */
export function getSignupMode() {
  const raw = rawSignupMode();
  if (raw === '' || raw === OPEN) return OPEN;
  if (raw === CLAIM) return CLAIM;
  return INVITE_ONLY; // 'invite_only' and any unknown value → fail closed
}

/**
 * True for every mode except `open`, `claim` included: a caller that forgets
 * the claim logic stays closed.
 */
export function isInviteOnly() {
  return getSignupMode() !== OPEN;
}

/** True when SIGNUP_MODE is set to something other than open/invite_only/claim. */
export function isUnknownSignupMode() {
  const raw = rawSignupMode();
  return raw !== '' && raw !== OPEN && raw !== INVITE_ONLY && raw !== CLAIM;
}
