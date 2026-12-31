import { StatusCodes } from 'http-status-codes';
import { cors } from '../../../utils/cors.js';
import { rateLimiters } from '../../../utils/rateLimit.js';
import { getSignupMode, isInviteOnly } from '../../../utils/signupMode.js';
import { getSignupGate } from '../../../services/signupGate.service.js';

const CACHEABLE = 'public, max-age=60';

/**
 * GET /api/auth/signup-mode — public flag for the auth page (#99, #162).
 *
 * The SPA is a static bundle and cannot read SIGNUP_MODE, so it asks here to
 * decide which notice to show. Returns `{ inviteOnly }`, plus `claimable: true`
 * only while a claim-mode instance has no owner yet. Nothing else: no counts,
 * emails, workspace ids, version or env details (unlike the admin-only
 * /api/runtime). The server stays authoritative: signup.js and the Google path
 * enforce the gate themselves.
 *
 * Only claim mode reads the database, so only claim mode is rate limited; the
 * other modes answer synchronously.
 */
export default function handler(req, res) {
  if (cors(req, res)) return;

  if (req.method !== 'GET') {
    res.setHeader('Allow', ['GET']);
    res.status(StatusCodes.METHOD_NOT_ALLOWED).end(`Method ${req.method} Not Allowed`);
    return;
  }

  if (getSignupMode() === 'claim') return respondInClaimMode(req, res);

  res.setHeader('Cache-Control', CACHEABLE);
  res.status(StatusCodes.OK).json({ inviteOnly: isInviteOnly() });
}

async function respondInClaimMode(req, res) {
  await new Promise((resolve, reject) => {
    rateLimiters.signupMode(req, res, (result) => {
      if (result instanceof Error) return reject(result);
      resolve(result);
    });
  });

  try {
    const { inviteRequired, claimable } = await getSignupGate();
    // An unclaimed answer goes stale the moment someone signs up.
    res.setHeader('Cache-Control', claimable ? 'no-store' : CACHEABLE);
    res.status(StatusCodes.OK).json(claimable ? { inviteOnly: false, claimable: true } : { inviteOnly: inviteRequired });
  } catch (error) {
    console.error('Sign-up mode unavailable:', error?.code ?? error?.name);
    res.setHeader('Cache-Control', 'no-store');
    res.status(StatusCodes.SERVICE_UNAVAILABLE).json({ error: 'Sign-up status is unavailable' });
  }
}
