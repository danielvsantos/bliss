const { describeError, isSafeError } = require('@bliss/shared/log-safety');

/**
 * `StagedImport.errorDetails` of a failed import (#184). The message is stored
 * only when our own code wrote it; any other error can quote a row, so only its
 * code (or name) is kept. The import page shows a translated fallback then.
 */
function stagedImportErrorDetails(error) {
    const { name, code } = describeError(error);
    return isSafeError(error)
        ? { message: error.message, ...(code !== undefined && { code }) }
        : { code: String(code ?? name) };
}

module.exports = { stagedImportErrorDetails };
