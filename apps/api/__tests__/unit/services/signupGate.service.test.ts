/**
 * signupGate.service (#162): decisions per mode, with Prisma mocked. The
 * locking behaviour is covered on a real database in signup-claim.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockPrisma, mockTx } = vi.hoisted(() => ({
  mockPrisma: {
    instanceClaim: { findUnique: vi.fn(), createMany: vi.fn() },
    tenant: { findFirst: vi.fn() },
  },
  mockTx: {
    instanceClaim: { createMany: vi.fn() },
    tenant: { findFirst: vi.fn() },
    signupInvite: { updateMany: vi.fn(), findUnique: vi.fn() },
  },
}));

vi.mock('../../../prisma/prisma.js', () => ({ default: mockPrisma }));

import {
  admitTenantInTx,
  getSignupGate,
  logAdmission,
  readClaimState,
  recordExistingInstance,
} from '../../../services/signupGate.service.js';

const saved = process.env.SIGNUP_MODE;
let log: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetAllMocks();
  mockPrisma.instanceClaim.findUnique.mockResolvedValue(null);
  mockPrisma.instanceClaim.createMany.mockResolvedValue({ count: 1 });
  mockPrisma.tenant.findFirst.mockResolvedValue(null);
  mockTx.instanceClaim.createMany.mockResolvedValue({ count: 1 });
  mockTx.tenant.findFirst.mockResolvedValue(null);
  mockTx.signupInvite.updateMany.mockResolvedValue({ count: 1 });
  mockTx.signupInvite.findUnique.mockResolvedValue({ id: 'invite-1' });
  log = vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  if (saved === undefined) delete process.env.SIGNUP_MODE;
  else process.env.SIGNUP_MODE = saved;
  log.mockRestore();
});

const signup = { email: ' Ana@Example.com ', tenantId: 't-1' };

describe('modes other than claim never touch InstanceClaim', () => {
  it.each([
    ['', false, { kind: 'open' }],
    ['open', false, { kind: 'open' }],
    ['invite_only', true, { kind: 'invite', inviteId: 'invite-1' }],
    ['invite-only', true, { kind: 'invite', inviteId: 'invite-1' }],
  ])('SIGNUP_MODE=%j', async (mode, inviteRequired, admission) => {
    process.env.SIGNUP_MODE = mode;

    expect(await getSignupGate()).toEqual({ inviteRequired, claimable: false });
    expect(await admitTenantInTx(mockTx, signup)).toEqual(admission);
    await recordExistingInstance();

    expect(mockPrisma.instanceClaim.findUnique).not.toHaveBeenCalled();
    expect(mockPrisma.tenant.findFirst).not.toHaveBeenCalled();
    expect(mockTx.instanceClaim.createMany).not.toHaveBeenCalled();
  });
});

describe('claim mode', () => {
  beforeEach(() => {
    process.env.SIGNUP_MODE = 'claim';
  });

  it('is claimable with no claim and no tenant, and writes nothing', async () => {
    expect(await getSignupGate()).toEqual({ inviteRequired: false, claimable: true });
    expect(mockPrisma.instanceClaim.createMany).not.toHaveBeenCalled();
  });

  it('requires an invite once claimed, without looking at tenants', async () => {
    mockPrisma.instanceClaim.findUnique.mockResolvedValue({ id: 1 });
    expect(await getSignupGate()).toEqual({ inviteRequired: true, claimable: false });
    expect(mockPrisma.tenant.findFirst).not.toHaveBeenCalled();
  });

  it('records an instance already in use with no tenant', async () => {
    mockPrisma.tenant.findFirst.mockResolvedValue({ id: 'old' });
    expect(await readClaimState()).toEqual({ claimed: true });
    expect(mockPrisma.instanceClaim.createMany).toHaveBeenCalledWith({
      data: [{ id: 1, claimedByTenantId: null }],
      skipDuplicates: true,
    });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('logs nothing when a concurrent claim won between the read and the insert', async () => {
    mockPrisma.tenant.findFirst.mockResolvedValue({ id: 'new' });
    mockPrisma.instanceClaim.createMany.mockResolvedValue({ count: 0 });
    expect(await readClaimState()).toEqual({ claimed: true });
    expect(log).not.toHaveBeenCalled();
  });

  it('lets database errors through', async () => {
    mockPrisma.instanceClaim.findUnique.mockRejectedValue(new Error('db down'));
    await expect(getSignupGate()).rejects.toThrow('db down');
    await expect(recordExistingInstance()).rejects.toThrow('db down');
  });

  it('admits the claimer without touching invites', async () => {
    expect(await admitTenantInTx(mockTx, signup)).toEqual({ kind: 'claim', claimedAt: expect.any(Date) });
    expect(mockTx.signupInvite.updateMany).not.toHaveBeenCalled();
  });

  it('refuses the claim when another tenant exists', async () => {
    mockTx.tenant.findFirst.mockResolvedValue({ id: 'other' });
    await expect(admitTenantInTx(mockTx, signup)).rejects.toMatchObject({ code: 'SIGNUP_INVITE_REQUIRED' });
  });

  it('falls back to the invite when already claimed', async () => {
    mockTx.instanceClaim.createMany.mockResolvedValue({ count: 0 });
    expect(await admitTenantInTx(mockTx, signup)).toEqual({ kind: 'invite', inviteId: 'invite-1' });

    mockTx.signupInvite.updateMany.mockResolvedValue({ count: 0 });
    await expect(admitTenantInTx(mockTx, signup)).rejects.toMatchObject({ code: 'SIGNUP_INVITE_REQUIRED' });
  });
});

describe('logAdmission', () => {
  it('logs a claim or an invite, and nothing for open mode', () => {
    logAdmission('google', { kind: 'open' }, 't-1');
    expect(log).not.toHaveBeenCalled();

    const claimedAt = new Date('2026-12-30T10:00:00.000Z');
    logAdmission('google', { kind: 'claim', claimedAt }, 't-1');
    expect(JSON.parse(log.mock.calls[0][0] as string)).toEqual({
      event: 'instance_claimed', tenantId: 't-1', claimedAt: '2026-12-30T10:00:00.000Z', path: 'google',
    });

    logAdmission('credentials', { kind: 'invite', inviteId: 'i-1' }, 't-1');
    expect(JSON.parse(log.mock.calls[1][0] as string)).toEqual({
      event: 'signup_invite_consumed', inviteId: 'i-1', tenantId: 't-1', path: 'credentials',
    });
  });
});
