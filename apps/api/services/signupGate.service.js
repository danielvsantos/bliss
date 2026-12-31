import prisma from '../prisma/prisma.js';
import { getSignupMode } from '../utils/signupMode.js';
import { InviteRequiredError, consumeInviteInTx, logInviteConsumed } from './signupInvite.service.js';

/**
 * The sign-up gate (#162): the one place that decides whether a new tenant may
 * be created. Both tenant-creating paths (POST /api/auth/signup and the create
 * branch of AuthService.findOrCreateGoogleUser) use it before and inside their
 * transaction, so they cannot drift apart.
 *
 * In `claim` mode the single `InstanceClaim` row records that the instance is
 * taken. Whoever inserts it, inside the transaction that creates their tenant,
 * has claimed the instance. `open` and `invite_only` never touch that table.
 *
 * Database errors are never caught here: when the claim state cannot be read,
 * no tenant is created. Nothing is cached either, so a database reset is never
 * hidden by a stale value.
 */

const CLAIM_ID = 1;

/**
 * Whether the instance is claimed. An instance that already has tenants counts
 * as claimed; that is recorded with no tenant, because we cannot know which
 * one belongs to the host.
 *
 * A claim that commits between the first read and the insert is safe: the
 * insert finds the row and changes nothing.
 *
 * @returns {Promise<{ claimed: boolean }>}
 */
export async function readClaimState() {
  const claim = await prisma.instanceClaim.findUnique({ where: { id: CLAIM_ID }, select: { id: true } });
  if (claim) return { claimed: true };

  const tenant = await prisma.tenant.findFirst({ select: { id: true } });
  if (!tenant) return { claimed: false };

  const { count } = await prisma.instanceClaim.createMany({
    data: [{ id: CLAIM_ID, claimedByTenantId: null }],
    skipDuplicates: true,
  });
  if (count === 1) {
    console.log(JSON.stringify({ event: 'instance_claim_recorded', reason: 'already_in_use' }));
  }
  return { claimed: true };
}

/**
 * Pre-transaction check. `inviteRequired`: refuse an email without an unused
 * invite. `claimable`: the next sign-up will own this instance.
 *
 * @returns {Promise<{ inviteRequired: boolean, claimable: boolean }>}
 */
export async function getSignupGate() {
  const mode = getSignupMode();
  if (mode === 'open') return { inviteRequired: false, claimable: false };
  if (mode === 'invite_only') return { inviteRequired: true, claimable: false };

  const { claimed } = await readClaimState();
  return { inviteRequired: claimed, claimable: !claimed };
}

/**
 * Admit the tenant being created, or throw. Call it immediately after
 * `tx.tenant.create`, in the same transaction.
 *
 * In claim mode the insert is the lock: a concurrent sign-up waits on it until
 * the first one commits (0 rows: it now needs an invite) or rolls back (it
 * gets the claim).
 *
 * @param {object} tx Prisma interactive-transaction client
 * @param {{ email: string, tenantId: string }} signup
 * @returns {Promise<{ kind: 'open'|'invite'|'claim', inviteId?: string|null, claimedAt?: Date }>}
 * @throws {InviteRequiredError}
 */
export async function admitTenantInTx(tx, { email, tenantId }) {
  const mode = getSignupMode();
  if (mode === 'open') return { kind: 'open' };

  if (mode === 'claim') {
    const claimedAt = new Date();
    const { count } = await tx.instanceClaim.createMany({
      data: [{ id: CLAIM_ID, claimedAt, claimedByTenantId: tenantId }],
      skipDuplicates: true,
    });
    if (count === 1) {
      // Another tenant can only exist here if something created it without the
      // gate since our check, e.g. an older replica still running in open mode.
      const other = await tx.tenant.findFirst({ where: { id: { not: tenantId } }, select: { id: true } });
      if (other) throw new InviteRequiredError();
      return { kind: 'claim', claimedAt };
    }
  }

  return { kind: 'invite', inviteId: await consumeInviteInTx(tx, email, tenantId) };
}

/**
 * Log how a tenant was admitted. Call it only after the transaction has
 * committed. Never logs the email.
 *
 * @param {'credentials'|'google'} path
 * @param {{ kind: 'open'|'invite'|'claim', inviteId?: string|null, claimedAt?: Date }} admission
 * @param {string} tenantId
 */
export function logAdmission(path, admission, tenantId) {
  if (admission.kind === 'invite') {
    logInviteConsumed(path, admission.inviteId, tenantId);
  } else if (admission.kind === 'claim') {
    console.log(JSON.stringify({ event: 'instance_claimed', tenantId, claimedAt: admission.claimedAt, path }));
  }
}

/**
 * Startup: record an instance that already has tenants as claimed, so it stays
 * closed even if they are all deleted before anyone tries to sign up. Does
 * nothing unless the mode is `claim`.
 */
export async function recordExistingInstance() {
  if (getSignupMode() !== 'claim') return;
  await readClaimState();
}
