#!/usr/bin/env node
/**
 * Convert stored review text (#184)
 *
 * New bank-sync and import review rows are written encrypted. This script
 * encrypts the rows written before that, field by field:
 *   PlaidTransaction  name, merchantName, classificationReasoning, processingError
 *   StagedImportRow   description, details, rawData, updateDiff
 *
 * Safe next to a running app: a value is replaced only if it is still what was
 * read. Safe to stop and run again: only readable values are selected.
 * A value that fails is reported by row id and field, and left unchanged.
 *
 * Back up the database first. Full procedure:
 * docs/guides/upgrade-encrypted-review-data.md
 *
 * Usage:
 *   node apps/api/scripts/encrypt-review-data.mjs --dry-run   # counts only
 *   node apps/api/scripts/encrypt-review-data.mjs             # encrypt
 *   REVIEW_ENCRYPTION_WRITES=off node apps/api/scripts/encrypt-review-data.mjs --decrypt   # rollback
 */

import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { PrismaClient } from '@prisma/client';
import { encryptField, decryptField, isReviewCiphertext, reviewEncryptionWritesEnabled } from '@bliss/shared/encryption';
import { describeError } from '@bliss/shared/log-safety';
import { REVIEW_FIELDS, REVIEW_MODELS, countReviewValues, fieldIs, totalOf } from './lib/reviewData.mjs';

const BATCH_SIZE = 500;

/**
 * The new stored text for one value, or throws. `stored` is the column as text;
 * for a Json column that is its JSON source.
 */
export function convertValue(stored, config, decrypting) {
  const value = config.json ? JSON.parse(stored) : stored;
  if (decrypting) {
    const plain = decryptField(value, config);
    if (isReviewCiphertext(plain)) throw new Error('not decryptable with the configured key(s)');
    return config.json ? JSON.stringify(plain) : plain;
  }
  const encrypted = encryptField(value, config);
  if (!isReviewCiphertext(encrypted) || !isDeepStrictEqual(decryptField(encrypted, config), value)) {
    throw new Error('verification failed');
  }
  return config.json ? JSON.stringify(encrypted) : encrypted;
}

/** Replaces the values that are still what was read. Returns how many changed. */
function writeValues(prisma, { model, name, config }, changes) {
  const column = config.json ? `t."${name}"::text` : `t."${name}"`;
  const next = config.json ? 'v.next::jsonb' : 'v.next';
  return prisma.$executeRawUnsafe(
    `UPDATE "${model}" t SET "${name}" = ${next}
       FROM unnest($1::text[], $2::text[], $3::text[]) AS v(id, stored, next)
      WHERE t."id" = v.id AND ${column} = v.stored`,
    changes.map((c) => c.id), changes.map((c) => c.stored), changes.map((c) => c.next),
  );
}

async function convertField(prisma, field, { decrypting, batchSize, onBatch, log }) {
  const { model, name, config } = field;
  const result = { converted: 0, changedMeanwhile: 0, failed: 0 };
  const fail = (id, error) => {
    result.failed++;
    log.error(`  FAILED ${model}#${id}.${name}: ${describeError(error).name}`);
  };

  let cursor = '';
  for (;;) {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT "id", "${name}"::text AS stored FROM "${model}"
        WHERE "id" > $1 AND ${fieldIs(decrypting ? 'encrypted' : 'readable', field)}
        ORDER BY "id" LIMIT ${batchSize}`,
      cursor,
    );
    if (rows.length === 0) break;
    cursor = rows[rows.length - 1].id;

    const changes = [];
    for (const { id, stored } of rows) {
      try {
        changes.push({ id, stored, next: convertValue(stored, config, decrypting) });
      } catch (error) {
        fail(id, error);
      }
    }

    if (changes.length > 0) {
      let written = 0;
      try {
        written = await writeValues(prisma, field, changes);
        result.changedMeanwhile += changes.length - written;
      } catch {
        // One bad row rejects the whole statement: find it, write the others.
        for (const change of changes) {
          try {
            const count = await writeValues(prisma, field, [change]);
            written += count;
            result.changedMeanwhile += 1 - count;
          } catch (error) {
            fail(change.id, error);
          }
        }
      }
      result.converted += written;
    }
    await onBatch?.({ model, name, ...result });
    if (rows.length < batchSize) break;
  }
  return result;
}

function printCounts(counts, log) {
  for (const c of counts) {
    log.log(`  ${`${c.model}.${c.name}`.padEnd(44)} readable=${c.readable} encrypted=${c.encrypted}`);
  }
}

/**
 * @param {{ prisma: object, dryRun?: boolean, decrypting?: boolean, batchSize?: number,
 *   onBatch?: Function, log?: Pick<Console, 'log'|'error'> }} options
 * @returns {Promise<{ converted: number, changedMeanwhile: number, failed: number, left: number }>}
 */
export async function run({ prisma, dryRun = false, decrypting = false, batchSize = BATCH_SIZE, onBatch, log = console }) {
  // The app must agree with the direction, or it keeps writing the other form.
  if (decrypting && reviewEncryptionWritesEnabled()) {
    throw new Error('--decrypt needs REVIEW_ENCRYPTION_WRITES=off here and on every running API and backend instance');
  }
  if (!decrypting && !dryRun && !reviewEncryptionWritesEnabled()) {
    throw new Error('REVIEW_ENCRYPTION_WRITES is off: remove it everywhere and restart the services before converting');
  }

  const leftKey = decrypting ? 'encrypted' : 'readable';
  const before = await countReviewValues(prisma);
  log.log(`Bliss — ${decrypting ? 'decrypt' : 'encrypt'} stored review text${dryRun ? ' [DRY RUN: nothing is written]' : ''}`);
  log.log(`Tables: ${REVIEW_MODELS.join(', ')}\n`);
  printCounts(before, log);

  const totals = { converted: 0, changedMeanwhile: 0, failed: 0 };
  if (dryRun) {
    const left = totalOf(before, leftKey);
    log.log(`\n${left} value(s) would be converted. Run again without --dry-run to apply.`);
    return { ...totals, left };
  }

  for (const field of REVIEW_FIELDS) {
    const result = await convertField(prisma, field, { decrypting, batchSize, onBatch, log });
    for (const key of Object.keys(totals)) totals[key] += result[key];
  }

  const after = await countReviewValues(prisma);
  const left = totalOf(after, leftKey);
  log.log('\nAfter:');
  printCounts(after, log);
  log.log(`\nConverted: ${totals.converted} | changed by the app meanwhile: ${totals.changedMeanwhile} | failed: ${totals.failed}`);
  log.log(`${decrypting ? 'Encrypted' : 'Readable'} values left: ${left}`);
  if (left > 0) log.log('Run the script again. If the number does not go down, look at the failures above.');
  return { ...totals, left };
}

async function main() {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--dry-run' && a !== '--decrypt');
  if (unknown.length > 0) throw new Error(`Unknown option(s): ${unknown.join(', ')}`);

  const prisma = new PrismaClient();
  try {
    const dryRun = args.includes('--dry-run');
    const { failed, left } = await run({ prisma, dryRun, decrypting: args.includes('--decrypt') });
    if (!dryRun && (failed > 0 || left > 0)) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

// realpathSync: Node resolves this module's URL through symlinks, argv[1] doesn't.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main().catch((error) => {
    // Messages thrown above are ours; anything else may quote a row.
    console.error('\nStopped:', error?.constructor === Error ? error.message : String(describeError(error)));
    process.exit(1);
  });
}
