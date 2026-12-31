/**
 * Import rows do not outlive their use (#184).
 *
 * A finished import (`COMMITTED`) keeps its record and commit result as
 * history, but its rows hold descriptions and the original file content:
 *   - resolved rows are deleted as soon as the import finishes;
 *   - unresolved rows (no category, held back, in error) stay read-only for
 *     UNRESOLVED_ROW_RETENTION_DAYS so the user can see what was left out.
 */

const prisma = require('../../prisma/prisma');
const logger = require('../utils/logger');
const { SafeError, describeError } = require('@bliss/shared/log-safety');

const UNRESOLVED_ROW_RETENTION_DAYS = 30;

/**
 * An allowlist on purpose: committed rows are marked SKIPPED, so these two are
 * the only statuses that are done with. A status added later is kept until the
 * retention ends, never deleted by accident.
 */
const RESOLVED_ROW_STATUSES = ['SKIPPED', 'DUPLICATE'];

const TRANSACTION_OPTIONS = { timeout: 60_000 };

const expiryFrom = (now) => new Date(now.getTime() + UNRESOLVED_ROW_RETENTION_DAYS * 24 * 3600 * 1000);

const deleteResolvedRows = (tx, stagedImportId) => tx.stagedImportRow.deleteMany({
    where: { stagedImportId, status: { in: RESOLVED_ROW_STATUSES } },
});

/**
 * Record the outcome of a commit and, when the import is finished, clean up its
 * rows. One database transaction: the status and the rows change together.
 *
 * @param {{ stagedImportId: string, status: 'COMMITTED'|'READY', commitResult: object, now?: Date }} params
 */
async function finalizeCommit({ stagedImportId, status, commitResult, now = new Date() }) {
    await prisma.$transaction(async (tx) => {
        let rowsExpireAt = null;
        if (status === 'COMMITTED') {
            await deleteResolvedRows(tx, stagedImportId);
            const unresolved = await tx.stagedImportRow.count({ where: { stagedImportId } });
            if (unresolved > 0) rowsExpireAt = expiryFrom(now);
        }
        await tx.stagedImport.update({
            where: { id: stagedImportId },
            data: { status, progress: 100, errorDetails: { commitResult }, rowsExpireAt },
        });
    }, TRANSACTION_OPTIONS);
}

async function sweepImport({ id, rowsExpireAt }, now) {
    return prisma.$transaction(async (tx) => {
        if (rowsExpireAt && rowsExpireAt <= now) {
            const { count } = await tx.stagedImportRow.deleteMany({ where: { stagedImportId: id } });
            return count;
        }
        const { count } = await deleteResolvedRows(tx, id);
        if (!rowsExpireAt) {
            const unresolved = await tx.stagedImportRow.count({ where: { stagedImportId: id } });
            // Finished before this column existed: the retention starts now.
            if (unresolved > 0) {
                await tx.stagedImport.update({ where: { id }, data: { rowsExpireAt: expiryFrom(now) } });
            }
        }
        return count;
    }, TRANSACTION_OPTIONS);
}

/**
 * Daily sweep over every finished import that still holds rows. Idempotent, and
 * one failing import never stops the others.
 *
 * @param {{ now?: Date }} [options]
 * @returns {Promise<{ tenants: number, imports: number, rowsDeleted: number }>}
 */
async function sweepFinishedImports({ now = new Date() } = {}) {
    const withRows = { status: 'COMMITTED', rows: { some: {} } };
    const tenants = await prisma.stagedImport.groupBy({ by: ['tenantId'], where: withRows });

    const totals = { tenants: tenants.length, imports: 0, rowsDeleted: 0 };
    let failed = 0;
    for (const { tenantId } of tenants) {
        const imports = await prisma.stagedImport.findMany({
            where: { tenantId, ...withRows },
            select: { id: true, rowsExpireAt: true },
        });
        for (const stagedImport of imports) {
            try {
                totals.rowsDeleted += await sweepImport(stagedImport, now);
                totals.imports++;
            } catch (error) {
                failed++;
                logger.error(`[ImportCleanup] Failed for staged import ${stagedImport.id}, tenant ${tenantId}: ${describeError(error)}`);
            }
        }
    }

    logger.info('[ImportCleanup] Sweep finished', { ...totals, failed });
    if (failed > 0) throw new SafeError(`Import cleanup failed for ${failed} import(s)`, { code: 'CLEANUP_FAILED' });
    return totals;
}

module.exports = {
    finalizeCommit,
    sweepFinishedImports,
    RESOLVED_ROW_STATUSES,
    UNRESOLVED_ROW_RETENTION_DAYS,
};
