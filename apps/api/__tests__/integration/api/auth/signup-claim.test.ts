/**
 * Claim mode (SIGNUP_MODE=claim, #162) against a real, dedicated Postgres
 * database: open until the first workspace exists, invite-only from then on.
 *
 * App modules are imported dynamically, after the isolated database exists.
 * The rate limiter is a no-op here, as in signup-invite.test.ts.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { createIsolatedDatabase, resetSignupTables, type IsolatedDatabase } from '../../../helpers/isolatedDatabase';

vi.mock('../../../../utils/rateLimit.js', () => ({
  rateLimiters: new Proxy({} as Record<string, unknown>, {
    get: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  }),
  createRateLimiter: vi.fn().mockReturnValue((_req: unknown, _res: unknown, next: () => void) => next()),
}));

const INVITE_REQUIRED = {
  error: 'Sign-up on this instance is by invitation only.',
  code: 'SIGNUP_INVITE_REQUIRED',
};

async function loadApp() {
  return {
    prisma: (await import('../../../../prisma/prisma.js')).default as any,
    signup: (await import('../../../../pages/api/auth/signup.js')).default as any,
    signin: (await import('../../../../pages/api/auth/signin.js')).default as any,
    signupMode: (await import('../../../../pages/api/auth/signup-mode.js')).default as any,
    AuthService: (await import('../../../../services/auth.service.js')).AuthService as any,
    gate: (await import('../../../../services/signupGate.service.js')) as any,
    invites: (await import('../../../../services/signupInvite.service.js')) as any,
  };
}

let db: IsolatedDatabase | undefined;
let app: Awaited<ReturnType<typeof loadApp>>;
let logSpies: ReturnType<typeof vi.spyOn>[] = [];
const savedMode = process.env.SIGNUP_MODE;

beforeAll(async () => {
  db = await createIsolatedDatabase();
  app = await loadApp();
}, 120_000);

afterAll(async () => {
  await app?.prisma.$disconnect();
  await db?.drop();
}, 60_000);

beforeEach(async () => {
  await resetSignupTables(app.prisma);
  process.env.SIGNUP_MODE = 'claim';
  logSpies = (['log', 'warn', 'error'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
});

afterEach(() => {
  if (savedMode === undefined) delete process.env.SIGNUP_MODE;
  else process.env.SIGNUP_MODE = savedMode;
  vi.restoreAllMocks();
});

function makeRes() {
  const res: any = { _headers: {} as Record<string, unknown> };
  res.status = (c: number) => { res._status = c; return res; };
  res.json = (b: unknown) => { res._body = b; return res; };
  res.setHeader = (k: string, v: unknown) => { res._headers[k] = v; return res; };
  res.getHeader = (k: string) => res._headers[k];
  res.end = () => res;
  return res;
}

async function post(handler: any, body: Record<string, unknown>) {
  const res = makeRes();
  await handler({ method: 'POST', headers: { origin: 'http://localhost:8080' }, cookies: {}, query: {}, body }, res);
  return res;
}

const emailSignup = (email: string, from = app) =>
  post(from.signup, {
    email, password: 'password123', name: 'Test', tenantName: 'WS', countries: [], currencies: [], bankIds: [],
  });

const googleSignup = (email: string, from = app) =>
  from.AuthService.findOrCreateGoogleUser({ email, name: 'Test', googleId: `g-${email}`, emailVerified: true });

async function status() {
  const res = makeRes();
  await app.signupMode({ method: 'GET', headers: {}, query: {} }, res);
  return res;
}

const tenantCount = () => app.prisma.tenant.count();
const claimRow = () => app.prisma.instanceClaim.findUnique({ where: { id: 1 } });
const logged = () => logSpies.flatMap((s) => s.mock.calls.map((c) => c.map(String).join(' '))).join('\n');

async function deleteTenants(where = {}) {
  await app.prisma.user.deleteMany({ where: where && 'id' in where ? { tenantId: (where as any).id } : {} });
  await app.prisma.tenant.deleteMany({ where });
}

async function expectBothPathsRefused(tag: string, from = app) {
  const before = await tenantCount();
  const res = await emailSignup(`${tag}-mail@test.bliss`, from);
  expect(res._status).toBe(403);
  expect(res._body).toEqual(INVITE_REQUIRED);
  expect(res._headers['Set-Cookie']).toBeUndefined();
  await expect(googleSignup(`${tag}-google@test.bliss`, from)).rejects.toMatchObject({ code: 'SIGNUP_INVITE_REQUIRED' });
  expect(await tenantCount()).toBe(before);
}

/** Resolves once `n` backends of this database wait for a lock. */
async function waitForBlocked(n: number) {
  await vi.waitFor(async () => {
    const [{ waiting }] = await app.prisma.$queryRawUnsafe(
      `SELECT count(*)::int AS waiting FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    );
    expect(waiting).toBe(n);
  }, { timeout: 3000, interval: 25 });
}

/** Holds the first createUser call, i.e. the winner, inside its transaction. */
function holdFirstCreateUser(outcome: 'succeed' | 'fail' = 'succeed') {
  const original = app.AuthService.createUser.bind(app.AuthService);
  let release!: () => void;
  let reached!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  const holding = new Promise<void>((r) => { reached = r; });
  vi.spyOn(app.AuthService, 'createUser').mockImplementationOnce(async (...args: unknown[]) => {
    reached();
    await released;
    if (outcome === 'fail') throw new Error('boom');
    return original(...args);
  });
  return { release, holding };
}

describe('the InstanceClaim table', () => {
  it('can only ever hold one row', async () => {
    const insert = (id: number) => app.prisma.$executeRawUnsafe(`INSERT INTO "InstanceClaim" ("id") VALUES (${id})`);
    await insert(1);
    await expect(insert(2)).rejects.toThrow(/InstanceClaim_single_row_check/);
    await expect(insert(1)).rejects.toThrow();
  });
});

describe('claiming an empty instance', () => {
  it('lets the first email sign-up in without an invite, then closes both paths', async () => {
    const res = await emailSignup('Owner@Test.Bliss');

    expect(res._status).toBe(201);
    expect(String(res._headers['Set-Cookie'])).toContain('token=');
    expect(String(res._headers['Set-Cookie'])).toContain('bliss_rt=');
    const user = await app.prisma.user.findUnique({ where: { email: 'owner@test.bliss' } });
    expect(user.role).toBe('admin');

    await expectBothPathsRefused('second');
    expect(await tenantCount()).toBe(1);
  });

  it('lets the first Google sign-in in without an invite, then closes both paths', async () => {
    const { user, isNew } = await googleSignup('owner@test.bliss');

    expect(isNew).toBe(true);
    expect(user.role).toBe('admin');
    expect((await claimRow()).claimedByTenantId).toBe(user.tenantId);

    await expectBothPathsRefused('second');
    expect(await tenantCount()).toBe(1);
  });

  it('records when and by which workspace, and logs it without the email', async () => {
    const before = Date.now();
    const res = await emailSignup('owner@test.bliss');
    const tenantId = res._body.user.tenant.id;

    const row = await claimRow();
    expect(row.claimedByTenantId).toBe(tenantId);
    expect(row.claimedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(row.claimedAt.getTime()).toBeLessThanOrEqual(Date.now());

    const line = logged().split('\n').find((l) => l.includes('"instance_claimed"'));
    expect(JSON.parse(line!)).toEqual({
      event: 'instance_claimed', tenantId, claimedAt: row.claimedAt.toISOString(), path: 'credentials',
    });
    expect(logged().toLowerCase()).not.toContain('owner@test.bliss');
  });

  it('leaves the invite of the person who claims unused', async () => {
    await app.invites.createInvite({ email: 'owner@test.bliss' });
    expect((await emailSignup('owner@test.bliss'))._status).toBe(201);
    expect(await app.invites.hasUnusedInvite('owner@test.bliss')).toBe(true);
  });
});

describe('simultaneous first sign-ups', () => {
  it('admits exactly one of six, across both paths', async () => {
    const results = await Promise.allSettled(
      [0, 1, 2].flatMap((i) => [emailSignup(`m${i}@test.bliss`), googleSignup(`g${i}@test.bliss`)]),
    );

    const refused = results.filter((r) =>
      r.status === 'rejected' ? r.reason.code === 'SIGNUP_INVITE_REQUIRED' : r.value._status === 403);
    const admitted = results.filter((r) =>
      r.status === 'fulfilled' && (r.value._status === 201 || r.value.isNew === true));
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(5);
    expect(await tenantCount()).toBe(1);
    expect(await app.prisma.user.count()).toBe(1);
  });

  it('refuses sign-ups that were already waiting when the winner commits', async () => {
    const { release, holding } = holdFirstCreateUser();
    const winner = emailSignup('winner@test.bliss');
    await holding;
    const mail = emailSignup('late-mail@test.bliss');
    const google = googleSignup('late-google@test.bliss').catch((e: unknown) => e);
    await waitForBlocked(2);
    release();

    expect((await winner)._status).toBe(201);
    const late = await mail;
    expect(late._status).toBe(403);
    expect(late._body).toEqual(INVITE_REQUIRED);
    expect(await google).toMatchObject({ code: 'SIGNUP_INVITE_REQUIRED' });
    expect(await tenantCount()).toBe(1);
  });

  it('does not claim when the first sign-up fails; the next one can', async () => {
    vi.spyOn(app.AuthService, 'createUser').mockRejectedValueOnce(new Error('boom'));

    expect((await emailSignup('unlucky@test.bliss'))._status).toBe(500);
    expect(await tenantCount()).toBe(0);
    expect(await claimRow()).toBeNull();

    expect((await emailSignup('owner@test.bliss'))._status).toBe(201);
    expect(await tenantCount()).toBe(1);
  });

  it('hands the claim to a waiting sign-up when the first one fails', async () => {
    const { release, holding } = holdFirstCreateUser('fail');
    const first = emailSignup('unlucky@test.bliss');
    await holding;
    const second = googleSignup('owner@test.bliss');
    await waitForBlocked(1);
    release();

    expect((await first)._status).toBe(500);
    const { user } = await second;
    expect(await tenantCount()).toBe(1);
    expect((await claimRow()).claimedByTenantId).toBe(user.tenantId);
  });

  it('refuses the claim when an ungated replica created a workspace after the check', async () => {
    await app.prisma.tenant.create({ data: { name: 'From an open replica' } });

    await expect(app.prisma.$transaction(async (tx: any) => {
      const tenant = await tx.tenant.create({ data: { name: 'Late' } });
      return app.gate.admitTenantInTx(tx, { email: 'late@test.bliss', tenantId: tenant.id });
    })).rejects.toMatchObject({ code: 'SIGNUP_INVITE_REQUIRED' });

    expect(await tenantCount()).toBe(1);
    expect(await claimRow()).toBeNull();
  });
});

describe('the claim is lasting', () => {
  it('survives a restart, the deletion of the claiming workspace and of every workspace', async () => {
    const owner = await emailSignup('owner@test.bliss');
    const tenantId = owner._body.user.tenant.id;
    await app.invites.createInvite({ email: 'friend@test.bliss' });
    expect((await emailSignup('friend@test.bliss'))._status).toBe(201);
    const claimed = await claimRow();

    // A fresh module graph, as after an API restart.
    vi.resetModules();
    const restarted = await loadApp();
    try {
      expect(restarted.prisma).not.toBe(app.prisma);
      await restarted.gate.recordExistingInstance();
      await expectBothPathsRefused('restart', restarted);
    } finally {
      await restarted.prisma.$disconnect();
    }

    await deleteTenants({ id: tenantId });
    expect(await tenantCount()).toBe(1);
    await expectBothPathsRefused('owner-gone');

    await deleteTenants();
    expect(await tenantCount()).toBe(0);
    await expectBothPathsRefused('all-gone');

    expect(await claimRow()).toEqual(claimed);
    expect(claimed.claimedByTenantId).toBe(tenantId);
  });
});

describe('switching an instance that is already in use', () => {
  beforeEach(async () => {
    process.env.SIGNUP_MODE = 'open';
    expect((await emailSignup('existing@test.bliss'))._status).toBe(201);
    expect(await claimRow()).toBeNull();
    process.env.SIGNUP_MODE = 'claim';
  });

  it('is recorded at startup, so it stays closed after every workspace is deleted', async () => {
    await app.gate.recordExistingInstance();
    await deleteTenants();

    await expectBothPathsRefused('stranger');
    expect((await claimRow()).claimedByTenantId).toBeNull();
    expect(logged()).toContain('{"event":"instance_claim_recorded","reason":"already_in_use"}');
  });

  it('is recorded by the first refused sign-up too', async () => {
    await expectBothPathsRefused('stranger');
    await deleteTenants();

    await expectBothPathsRefused('stranger-again');
    expect((await claimRow()).claimedByTenantId).toBeNull();
  });

  it.each(['open', 'invite_only', 'invite-only'])('records nothing at startup when the mode is %s', async (mode) => {
    process.env.SIGNUP_MODE = mode;
    await app.gate.recordExistingInstance();
    expect(await claimRow()).toBeNull();
  });
});

describe('after the claim', () => {
  beforeEach(async () => {
    expect((await emailSignup('owner@test.bliss'))._status).toBe(201);
  });

  it('admits an invited email once', async () => {
    await app.invites.createInvite({ email: 'friend@test.bliss' });

    const first = await emailSignup('friend@test.bliss');
    expect(first._status).toBe(201);
    expect(logged()).toContain('"event":"signup_invite_consumed"');
    expect(await tenantCount()).toBe(2);

    const second = await emailSignup('friend@test.bliss');
    expect(second._status).toBe(403);
    expect(second._body).toEqual(INVITE_REQUIRED);
    expect(await tenantCount()).toBe(2);
  });

  it('answers registered and unknown emails exactly as invite_only does', async () => {
    const registered = await emailSignup('owner@test.bliss');
    const unknown = await emailSignup('nobody@test.bliss');
    process.env.SIGNUP_MODE = 'invite_only';
    const inviteOnly = await emailSignup('nobody@test.bliss');

    for (const res of [registered, unknown]) {
      expect(res._status).toBe(inviteOnly._status);
      expect(res._body).toEqual(inviteOnly._body);
      expect(res._headers).toEqual(inviteOnly._headers);
    }
    expect(inviteOnly._body).toEqual(INVITE_REQUIRED);
  });

  it('lets existing email and Google users sign in', async () => {
    await app.invites.createInvite({ email: 'friend@test.bliss' });
    await googleSignup('friend@test.bliss');

    const signin = await post(app.signin, { email: 'owner@test.bliss', password: 'password123' });
    expect(signin._status).toBe(200);
    expect((await googleSignup('friend@test.bliss')).isNew).toBe(false);
  });
});

describe('when the claim state cannot be read', () => {
  it('fails both paths and the status endpoint, and creates no workspace', async () => {
    await app.prisma.$executeRawUnsafe('ALTER TABLE "InstanceClaim" RENAME TO "InstanceClaim_hidden"');
    try {
      expect((await emailSignup('owner@test.bliss'))._status).toBe(500);
      const google = await googleSignup('owner@test.bliss').catch((e: unknown) => e);
      expect(google).toBeInstanceOf(Error);
      expect((google as any).code).not.toBe('SIGNUP_INVITE_REQUIRED');

      const res = await status();
      expect(res._status).toBe(503);
      expect(Object.keys(res._body)).toEqual(['error']);
      expect(res._headers['Cache-Control']).toBe('no-store');
      expect(await tenantCount()).toBe(0);
    } finally {
      await app.prisma.$executeRawUnsafe('ALTER TABLE "InstanceClaim_hidden" RENAME TO "InstanceClaim"');
    }
  });
});

describe('GET /api/auth/signup-mode', () => {
  it('says claimable until the claim, then exactly what invite_only says', async () => {
    const before = await status();
    expect(before._status).toBe(200);
    expect(before._body).toEqual({ inviteOnly: false, claimable: true });
    expect(before._headers['Cache-Control']).toBe('no-store');

    await emailSignup('owner@test.bliss');

    const after = await status();
    expect(after._status).toBe(200);
    expect(after._body).toEqual({ inviteOnly: true });
    expect(Object.keys(after._body)).toEqual(['inviteOnly']);
    expect(after._headers['Cache-Control']).toBe('public, max-age=60');
  });
});
