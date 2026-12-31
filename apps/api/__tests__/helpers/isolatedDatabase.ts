/**
 * A dedicated, empty database for one test file.
 *
 * Integration files run in parallel on the shared bliss_test database, so a
 * suite that depends on "no tenant exists" (claim mode, #162) needs its own.
 *
 * Call createIsolatedDatabase() in beforeAll and import app modules
 * DYNAMICALLY afterwards: prisma/prisma.js reads DATABASE_URL when it is first
 * loaded, so a static import would connect to the shared database.
 */

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { PrismaClient } from '@prisma/client';

const PREFIX = 'bliss_claim_';
const API_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

type RawClient = {
  $queryRawUnsafe: <T>(sql: string) => Promise<T>;
  $executeRawUnsafe: (sql: string) => Promise<number>;
};

export interface IsolatedDatabase {
  name: string;
  /** Restores DATABASE_URL and drops the database. Disconnect clients first. */
  drop: () => Promise<void>;
}

export async function createIsolatedDatabase(): Promise<IsolatedDatabase> {
  const originalUrl = process.env.DATABASE_URL;
  if (!originalUrl) throw new Error('DATABASE_URL is required to create an isolated test database');

  const name = `${PREFIX}${crypto.randomBytes(6).toString('hex')}`;
  const url = new URL(originalUrl);
  url.pathname = `/${name}`;

  const admin = new PrismaClient({ datasources: { db: { url: originalUrl } } });
  const drop = async () => {
    process.env.DATABASE_URL = originalUrl;
    try {
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.$disconnect();
    }
  };

  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    await promisify(execFile)(
      resolve(API_ROOT, 'node_modules/.bin/prisma'),
      ['migrate', 'deploy', '--schema=../../prisma/schema.prisma'],
      { cwd: API_ROOT, env: { ...process.env, DATABASE_URL: url.toString() } },
    );
  } catch (error) {
    await drop();
    throw error;
  }

  process.env.DATABASE_URL = url.toString();
  return { name, drop };
}

/** Empties the sign-up tables. Refuses any database this helper did not create. */
export async function resetSignupTables(prisma: RawClient): Promise<void> {
  const [{ name }] = await prisma.$queryRawUnsafe<{ name: string }[]>('SELECT current_database()::text AS name');
  if (!name.startsWith(PREFIX)) throw new Error(`Refusing to truncate "${name}": not an isolated test database`);
  await prisma.$executeRawUnsafe('TRUNCATE "Tenant", "User", "SignupInvite", "InstanceClaim" CASCADE');
}
