/**
 * p-limit is ESM-only, and Jest cannot run a dynamic import() from CommonJS.
 * Keeping the import in one place lets tests mock this module and run the
 * workers from start to finish.
 *
 * @returns {Promise<typeof import('p-limit').default>}
 */
async function loadPLimit() {
    const { default: pLimit } = await import('p-limit');
    return pLimit;
}

module.exports = { loadPLimit };
